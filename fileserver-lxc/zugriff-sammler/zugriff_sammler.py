#!/usr/bin/env python3
"""zugriff-sammler: Datei-Zugriffe von Samba (full_audit) und Nextcloud
(admin_audit) einsammeln und an die Haupt-API schicken.

Plan: docs/plans/zugriffsprotokolle.md (Abschnitte 3–6), Gegenstück in der
API: api/routes/zugriffe.js (POST /api/intern/zugriffe, Welle 1).

Nur Python-Standardbibliothek (Debian 12/13 im LXC, kein pip).

Zwei Modi (Konfig `modus`):
  samba      folgt `journalctl -f -o json SYSLOG_FACILITY=21 _UID=0` (LOCAL5, nur smbd als root),
             Stelle per Journal-Cursor gemerkt.
  nextcloud  folgt /var/log/nextcloud/audit.log (JSON-Zeilen), Stelle per
             Inode + Versatz gemerkt, übersteht logrotate (copytruncate und create).

Grundsätze:
  - Nur Änderungen, kein Lesen (Entscheid Stefan 20.12.2026).
  - Nie Inhalte, Passwörter, Tokens oder Freigabe-Link-Geheimnisse übernehmen.
  - Eigene Logs enthalten nur Zähler: keine Pfade, keine Konten, kein Token.
  - Zustand (Lesestelle, offene Zusammenfassungen, noch nicht gesendete
    Einträge) wird atomar in eine Datei geschrieben. Nach einem Neustart geht
    nichts verloren; nach einem harten Absturz kann höchstens der letzte
    Stapel doppelt ankommen (mindestens einmal statt höchstens einmal).
"""

import argparse
import collections
import configparser
import ipaddress
import json
import os
import re
import selectors
import signal
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

# ─── Regeln der API (api/routes/zugriffe.js), hier gespiegelt ─────────
MAX_EINTRAEGE = 1000
QUELLEN = {"samba", "nextcloud"}
AKTIONEN = {
    "angelegt", "geaendert", "umbenannt", "geloescht", "ordner_angelegt", "ordner_geloescht",
    "wiederhergestellt", "anmeldung", "anmeldung_fehlgeschlagen", "freigabe_angelegt",
    "freigabe_geaendert", "freigabe_entfernt", "konto_geaendert", "app_geaendert",
}
ERGEBNISSE = {"ok", "fehler"}
FELDER = {"zeit", "quelle", "konto", "ip", "aktion", "freigabe", "pfad", "pfad_neu", "ergebnis", "anzahl"}
LAENGE = {"konto": 128, "freigabe": 80, "pfad": 1024, "pfad_neu": 1024}
STEUERZEICHEN = re.compile(r"[\x00-\x1f\x7f]")

API_PFAD = "/api/intern/zugriffe"
STANDARD_KONFIG = "/etc/zugriff-sammler/sammler.conf"


def log(text):
    """Nur Zähler und feste Texte, nie Pfade, Konten oder Token."""
    print(f"zugriff-sammler: {text}", file=sys.stderr, flush=True)


def jetzt_iso(ts=None):
    t = datetime.fromtimestamp(ts if ts is not None else time.time(), tz=timezone.utc)
    return t.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def ip_normal(roh):
    """Gültige IPv4/IPv6 oder None. IPv4-gemappte IPv6 (::ffff:a.b.c.d) → IPv4."""
    if not roh:
        return None
    roh = str(roh).strip()
    if roh.startswith("[") and roh.endswith("]"):
        roh = roh[1:-1]
    roh = roh.split("%", 1)[0]  # Zonenkennung (fe80::1%eth0) weg
    try:
        a = ipaddress.ip_address(roh)
    except ValueError:
        return None
    if a.version == 6 and a.ipv4_mapped:
        return str(a.ipv4_mapped)
    return str(a)


def kuerzen(text, laenge):
    """Zu lange Pfade kürzen statt den Eintrag zu verlieren (Ende bleibt sichtbar)."""
    if len(text) <= laenge:
        return text
    return "…" + text[-(laenge - 1):]


def eintrag_pruefen(e):
    """Dieselben Regeln wie eintragPruefen() in der API.

    Gibt (eintrag, None) oder (None, fehler) zurück. Pfade werden gekürzt,
    Steuerzeichen ersetzt; alles andere Ungültige wird verworfen, damit die
    API nichts abweisen muss.
    """
    if not isinstance(e, dict):
        return None, "kein Objekt"
    for k in e:
        if k not in FELDER:
            return None, "unbekanntes Feld"
    z = dict(e)
    if not isinstance(z.get("zeit"), str) or len(z["zeit"]) > 40:
        return None, "zeit fehlt"
    try:
        ts = datetime.fromisoformat(z["zeit"].replace("Z", "+00:00"))
    except ValueError:
        return None, "zeit ungültig"
    if ts.tzinfo is None:
        return None, "zeit ohne Zeitzone"
    if ts.timestamp() > time.time() + 3600:
        return None, "zeit liegt in der Zukunft"
    if z.get("quelle") not in QUELLEN:
        return None, "quelle ungültig"
    if z.get("aktion") not in AKTIONEN:
        return None, "aktion ungültig"
    z.setdefault("ergebnis", "ok")
    if z["ergebnis"] not in ERGEBNISSE:
        return None, "ergebnis ungültig"
    if z.get("ip") in (None, ""):
        z.pop("ip", None)
    else:
        ip = ip_normal(z["ip"])
        if ip is None:
            return None, "ip ungültig"
        z["ip"] = ip
    if "anzahl" in z:
        a = z["anzahl"]
        if not isinstance(a, int) or isinstance(a, bool) or a < 1 or a > 1000000:
            return None, "anzahl ungültig"
    for feld in ("konto", "freigabe", "pfad", "pfad_neu"):
        w = z.get(feld)
        if w in (None, ""):
            z.pop(feld, None)
            continue
        if not isinstance(w, str):
            return None, f"{feld} ist kein Text"
        w = STEUERZEICHEN.sub("?", w)
        if len(w) > LAENGE[feld]:
            if feld in ("pfad", "pfad_neu"):
                w = kuerzen(w, LAENGE[feld])
            elif feld == "freigabe":
                w = w[:LAENGE[feld] - 1] + "…"
            else:
                return None, f"{feld} zu lang"
        z[feld] = w
    if z["aktion"] == "umbenannt" and "pfad_neu" not in z:
        return None, "pfad_neu fehlt"
    if "pfad_neu" in z and z["aktion"] != "umbenannt":
        return None, "pfad_neu nur bei umbenannt"
    return z, None


# ─── Samba full_audit ────────────────────────────────────────────────
#
# Zeilenformat (Samba 4.17 bis 4.22, source3/modules/vfs_full_audit.c, do_log()):
#     syslog(prio, "%s|%s|%s|%s\n", <prefix>, <op>, "ok" | "fail (<strerror>)", <op_msg>)
# mit prefix = "%u|%I|%S|%P" (samba-audit.conf) und op_msg je Operation:
#     openat    "<r|w>|<absoluter Pfad>"   w bei O_WRONLY oder O_RDWR
#     renameat  "<alt absolut>|<neu absolut>"
#     unlinkat  "<absoluter Pfad>"         (auch Ordner: AT_REMOVEDIR steht NICHT in der Zeile)
#     mkdirat   "<absoluter Pfad>"
# Pfade baut smb_fname_str_do_log() absolut aus dem Freigabe-Verzeichnis,
# Datenströme hängen als ":<name>:$DATA" an.

SAMBA_OPS = {"openat", "renameat", "unlinkat", "mkdirat"}
DATENSTROM = re.compile(r":[^/:]*:\$DATA$")


def konto_normal(roh):
    """DOMAIN\\user, DOMAIN+user, user@realm → sAMAccountName (klein)."""
    k = (roh or "").strip()
    for trenner in ("\\", "+"):
        if trenner in k:
            k = k.rsplit(trenner, 1)[1]
    k = k.split("@", 1)[0]
    return k.lower()


class SambaLeser:
    """Wandelt full_audit-Zeilen in Einträge um.

    prefix_felder: 4 bei prefix = %u|%I|%S|%P (empfohlen), 3 bei %u|%I|%S;
    dann wird das Freigabe-Verzeichnis aus `freigaben` (Konfig) genommen.
    """

    def __init__(self, prefix_felder=4, ausgeschlossen=("profiles",), freigaben=None, ordner_max=50000):
        self.prefix_felder = prefix_felder
        self.ausgeschlossen = {s.lower() for s in ausgeschlossen}
        self.freigaben = {k.lower(): v.rstrip("/") for k, v in (freigaben or {}).items()}
        # Bekannte Ordner (Freigabe, relativer Pfad): unlinkat sagt nicht, ob es
        # ein Ordner war. Jeder gesehene Pfad macht seine Elternordner bekannt,
        # mkdirat den Ordner selbst. Begrenzt, älteste fallen heraus.
        self.ordner = collections.OrderedDict()
        self.ordner_max = ordner_max
        self.zaehler = collections.Counter()

    def _ordner_merken(self, freigabe, pfad):
        schluessel = (freigabe, pfad)
        self.ordner[schluessel] = True
        self.ordner.move_to_end(schluessel)
        while len(self.ordner) > self.ordner_max:
            self.ordner.popitem(last=False)

    def _eltern_merken(self, freigabe, pfad):
        teile = pfad.split("/")[:-1]
        for i in range(len(teile), 0, -1):
            self._ordner_merken(freigabe, "/".join(teile[:i]))

    def _relativ(self, pfad, wurzel):
        if wurzel:
            if pfad == wurzel:
                return ""
            if pfad.startswith(wurzel + "/"):
                return pfad[len(wurzel) + 1:]
        return pfad.lstrip("/")

    @staticmethod
    def _rename_teilen(rest, wurzel):
        """'<alt>|<neu>' trennen; Dateinamen dürfen selbst '|' enthalten."""
        stellen = [i for i, c in enumerate(rest) if c == "|" and rest[i + 1:i + 2] == "/"]
        if not stellen:
            return None
        if len(stellen) > 1 and wurzel:
            passend = [i for i in stellen if rest[i + 1:].startswith(wurzel + "/") and rest.startswith(wurzel)]
            if passend:
                stellen = passend
        i = stellen[len(stellen) // 2] if len(stellen) > 1 and not wurzel else stellen[0]
        return rest[:i], rest[i + 1:]

    def zeile(self, nachricht, zeit_ts):
        """Eine full_audit-Nachricht → Eintrag (dict) oder None."""
        n = nachricht.rstrip("\n")
        k = self.prefix_felder
        teile = n.split("|", k + 2)
        if len(teile) < k + 3:
            self.zaehler["samba_unlesbar"] += 1
            return None
        konto_roh, ip_roh, freigabe = teile[0], teile[1], teile[2]
        wurzel = teile[3].rstrip("/") if k >= 4 else self.freigaben.get(freigabe.lower(), "")
        op, ergebnis_roh, rest = teile[k], teile[k + 1], teile[k + 2]
        if op not in SAMBA_OPS:
            self.zaehler["samba_andere_op"] += 1
            return None
        if freigabe.lower() in self.ausgeschlossen:
            self.zaehler["samba_ausgeschlossen"] += 1
            return None
        konto = konto_normal(konto_roh)
        if konto.endswith("$"):
            self.zaehler["samba_maschinenkonto"] += 1
            return None
        ergebnis = "ok" if ergebnis_roh == "ok" else "fehler"

        e = {"zeit": jetzt_iso(zeit_ts), "quelle": "samba", "konto": konto or None,
             "ip": ip_normal(ip_roh), "freigabe": freigabe, "ergebnis": ergebnis}

        if op == "openat":
            modus, _, pfad_abs = rest.partition("|")
            if DATENSTROM.search(pfad_abs):
                self.zaehler["samba_datenstrom"] += 1
                return None
            pfad = self._relativ(pfad_abs, wurzel)
            self._eltern_merken(freigabe, pfad)
            if modus != "w":
                self.zaehler["samba_lesen"] += 1
                return None
            e.update(aktion="geaendert", pfad=pfad)
        elif op == "renameat":
            paar = self._rename_teilen(rest, wurzel)
            if not paar:
                self.zaehler["samba_unlesbar"] += 1
                return None
            if DATENSTROM.search(paar[0]) or DATENSTROM.search(paar[1]):
                self.zaehler["samba_datenstrom"] += 1
                return None
            alt, neu = self._relativ(paar[0], wurzel), self._relativ(paar[1], wurzel)
            self._eltern_merken(freigabe, alt)
            self._eltern_merken(freigabe, neu)
            if self.ordner.pop((freigabe, alt), None):
                self._ordner_merken(freigabe, neu)
            e.update(aktion="umbenannt", pfad=alt, pfad_neu=neu)
        elif op == "unlinkat":
            if DATENSTROM.search(rest):
                self.zaehler["samba_datenstrom"] += 1
                return None
            pfad = self._relativ(rest, wurzel)
            self._eltern_merken(freigabe, pfad)
            war_ordner = self.ordner.pop((freigabe, pfad), None) is not None
            e.update(aktion="ordner_geloescht" if war_ordner else "geloescht", pfad=pfad)
        else:  # mkdirat
            pfad = self._relativ(rest, wurzel)
            self._eltern_merken(freigabe, pfad)
            self._ordner_merken(freigabe, pfad)
            e.update(aktion="ordner_angelegt", pfad=pfad)
        self.zaehler[f"samba_{e['aktion']}"] += 1
        return {k2: v for k2, v in e.items() if v is not None}

    def journal_zeile(self, roh):
        """Eine Zeile aus `journalctl -o json` → (Eintrag|None, Cursor|None)."""
        try:
            j = json.loads(roh)
        except ValueError:
            self.zaehler["journal_unlesbar"] += 1
            return None, None
        cursor = j.get("__CURSOR")
        # Nur Zeilen, die smbd selbst als root geschrieben hat. Die Felder mit
        # Unterstrich setzt journald, ein Programm kann sie nicht fälschen.
        # Sonst könnte jeder lokale Benutzer mit `logger -p local5.notice`
        # falsche Einträge einschleusen.
        if not echtes_smbd(j):
            self.zaehler["journal_fremd"] += 1
            return None, cursor
        msg = j.get("MESSAGE")
        if isinstance(msg, list):  # journalctl gibt nicht-UTF-8 als Bytefeld aus
            try:
                msg = bytes(msg).decode("utf-8", "replace")
            except (TypeError, ValueError):
                msg = None
        if not isinstance(msg, str):
            self.zaehler["journal_unlesbar"] += 1
            return None, cursor
        try:
            ts = int(j.get("__REALTIME_TIMESTAMP")) / 1e6
        except (TypeError, ValueError):
            ts = time.time()
        return self.zeile(msg, ts), cursor


# ─── Nextcloud admin_audit ───────────────────────────────────────────
#
# Nachrichten aus apps/admin_audit (Nextcloud 31, lib/Actions/*.php und
# lib/Listener/*.php). Was nicht in dieser Liste steht, wird verworfen und
# nur gezählt. Achtung: zwei Nachrichten enthalten das Link-Geheimnis
# (Share-Token): «The shared %s with the token …» (Zugriff, wird verworfen)
# und «The password of the publicly shared %s "<TOKEN>" …» (der zweite
# Platzhalter ist der Token, wird nie übernommen).

Q = r'"(.*)"'  # Platzhalter in Anführungszeichen (gierig: Pfade dürfen " enthalten)

NC_MUSTER = [
    # (Regex, Aktion, Umwandlung der Gruppen → Felder)
    (re.compile(r'^Login successful: "(.*)"$'), "anmeldung", lambda m: {"konto": m[1]}),
    (re.compile(r'^Login failed: "(.*)"$'), "anmeldung_fehlgeschlagen",
     lambda m: {"konto": m[1], "ergebnis": "fehler"}),
    (re.compile(r'^File with id "\d*" created: ' + Q + r"$"), "angelegt", lambda m: {"pfad": m[1]}),
    (re.compile(r'^File with id "\d*" written to: ' + Q + r"$"), "geaendert", lambda m: {"pfad": m[1]}),
    (re.compile(r'^File with id "\d*" deleted: ' + Q + r"$"), "geloescht", lambda m: {"pfad": m[1]}),
    (re.compile(r'^File renamed with id "\d*" from "(.*)" to "(.*)"$'), "umbenannt",
     lambda m: {"pfad": m[1], "pfad_neu": m[2]}),
    (re.compile(r'^File id copied from: "\d*" to "\d*", path from "(.*)" to "(.*)"$'), "angelegt",
     lambda m: {"pfad": m[2]}),
    (re.compile(r'^File "(.*)" restored from trash bin\.$'), "wiederhergestellt", lambda m: {"pfad": m[1]}),
    (re.compile(r'^File "(.*)" deleted from trash bin\.$'), "geloescht", lambda m: {"pfad": m[1]}),
    (re.compile(r'^Version "[^"]*" of "(.*)" was restored\.$'), "wiederhergestellt", lambda m: {"pfad": m[1]}),
    # Freigaben anlegen / entfernen: Ziel (Benutzer, Gruppe, …) und Share-ID kommen in «freigabe»
    (re.compile(r'^The (?:file|folder) "(.*)" with ID "\d*" has been shared via link with permissions "\d*" \(Share ID: (\d+)\)$'),
     "freigabe_angelegt", lambda m: {"pfad": m[1], "freigabe": f"Link #{m[2]}"}),
    (re.compile(r'^The (?:file|folder) "(.*)" with ID "\d*" has been shared to the ([a-z ]+?) "(.*)" with permissions "\d*" +\(Share ID: (\d+)\)$'),
     "freigabe_angelegt", lambda m: {"pfad": m[1], "freigabe": f"{m[2]} {m[3]} #{m[4]}"}),
    (re.compile(r'^The (?:file|folder) "(.*)" with ID "\d*" has been unshared \(Share ID: (\d+)\)$'),
     "freigabe_entfernt", lambda m: {"pfad": m[1], "freigabe": f"#{m[2]}"}),
    (re.compile(r'^The (?:file|folder) "(.*)" with ID "\d*" has been unshared from the ([a-z ]+?) "(.*)" \(Share ID: (\d+)\)$'),
     "freigabe_entfernt", lambda m: {"pfad": m[1], "freigabe": f"{m[2]} {m[3]} #{m[4]}"}),
    # Freigaben ändern
    (re.compile(r'^The permissions of the shared (?:file|folder) "(.*)" with ID "\d*" have been changed to "\d*"$'),
     "freigabe_geaendert", lambda m: {"pfad": m[1], "freigabe": "Rechte"}),
    # Der zweite Platzhalter ist das Link-Geheimnis: wird NICHT übernommen.
    (re.compile(r'^The password of the publicly shared (?:file|folder) ".*" with ID "(\d*)" has been changed$'),
     "freigabe_geaendert", lambda m: {"freigabe": f"Link-Passwort, Objekt {m[1]}"}),
    (re.compile(r'^The expiration date of the publicly shared (?:file|folder) with ID "(\d*)" has been (?:removed|changed to ".*")$'),
     "freigabe_geaendert", lambda m: {"freigabe": f"Ablaufdatum, Objekt {m[1]}"}),
    # Benutzer und Gruppen: die Nachricht selbst nennt nur Kontonamen/Gruppen
    (re.compile(r'^(?:User created|User deleted|User enabled|User disabled|UserID assigned|UserID unassigned|Group created|Group deleted): ".*"$'),
     "konto_geaendert", lambda m: {"pfad": m[0]}),
    (re.compile(r'^User ".*" (?:added to|removed from) group ".*"$'), "konto_geaendert", lambda m: {"pfad": m[0]}),
    (re.compile(r'^Password of user ".*" has been changed$'), "konto_geaendert", lambda m: {"pfad": m[0]}),
    (re.compile(r"^Email address changed for user \S+$"), "konto_geaendert", lambda m: {"pfad": m[0]}),
    # Apps
    (re.compile(r'^App ".*" (?:enabled|disabled|updated)$'), "app_geaendert", lambda m: {"pfad": m[0]}),
    (re.compile(r'^App ".*" enabled for groups: .*$'), "app_geaendert", lambda m: {"pfad": m[0]}),
]

# Bekannt, aber bewusst nicht übernommen (Lesen, Doppelmeldungen, Link-Zugriffe mit Token).
NC_BEWUSST_WEG = [
    re.compile(r"^Login attempt: "),
    re.compile(r"^Logout occurred$"),
    re.compile(r'^File with id "\d*" accessed: '),
    re.compile(r"^Preview accessed: "),
    re.compile(r"^The shared (?:file|folder) with the token "),
    re.compile(r'^Version "[^"]*" was deleted\.$'),
]


def nc_zeit(roh):
    """Nextcloud-Zeit (logdateformat, Standard ISO 8601 mit Zone) → ISO UTC."""
    if isinstance(roh, (int, float)):
        return jetzt_iso(float(roh))
    try:
        t = datetime.fromisoformat(str(roh).replace("Z", "+00:00"))
    except ValueError:
        try:
            t = datetime.strptime(str(roh), "%B %d, %Y %H:%M:%S")
        except ValueError:
            return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return jetzt_iso(t.timestamp())


class NextcloudLeser:
    def __init__(self):
        self.zaehler = collections.Counter()

    def zeile(self, roh):
        """Eine JSON-Zeile aus audit.log → Eintrag oder None."""
        try:
            j = json.loads(roh)
        except ValueError:
            self.zaehler["nc_unlesbar"] += 1
            return None
        if not isinstance(j, dict) or not isinstance(j.get("message"), str):
            self.zaehler["nc_unlesbar"] += 1
            return None
        if j.get("app") not in (None, "admin_audit"):
            self.zaehler["nc_andere_app"] += 1
            return None
        msg = j["message"]
        for muster, aktion, felder in NC_MUSTER:
            m = muster.match(msg)
            if not m:
                continue
            zeit = nc_zeit(j.get("time"))
            if not zeit:
                self.zaehler["nc_unlesbar"] += 1
                return None
            e = {"zeit": zeit, "quelle": "nextcloud", "aktion": aktion, "ergebnis": "ok"}
            benutzer = j.get("user")
            if isinstance(benutzer, str) and benutzer not in ("", "--"):
                e["konto"] = benutzer
            ip = ip_normal(j.get("remoteAddr"))
            if ip:
                e["ip"] = ip
            e.update(felder(m))
            self.zaehler[f"nc_{aktion}"] += 1
            return {k: v for k, v in e.items() if v not in (None, "")}
        if any(w.match(msg) for w in NC_BEWUSST_WEG):
            self.zaehler["nc_bewusst_weg"] += 1
        else:
            self.zaehler["nc_unbekannt"] += 1
        return None


# ─── Zusammenfassen (Plan Abschnitt 4) ───────────────────────────────

ZUSAMMEN_AKTIONEN = {"geaendert", "angelegt"}


class Zusammenfasser:
    """Schreibzugriffe von Person + Datei innerhalb von `fenster` Sekunden → ein Eintrag.

    Das Fenster zählt ab dem ersten Zugriff (Ereigniszeit). Wer eine Datei
    ununterbrochen schreibt, erzeugt also einen Eintrag je Fenster. Beginnt
    die Gruppe mit «angelegt», bleibt es «angelegt» (Nextcloud meldet beim
    Hochladen created + written).
    """

    def __init__(self, fenster=60, uhr=time.monotonic):
        self.fenster = fenster
        self.uhr = uhr
        self.gruppen = collections.OrderedDict()  # Schlüssel → [eintrag, t0_ereignis, ankunft]

    @staticmethod
    def _schluessel(e):
        return (e.get("quelle"), e.get("konto"), e.get("freigabe"), e.get("pfad"), e.get("ergebnis"))

    def hinzu(self, e):
        """Gibt die jetzt fertigen Einträge zurück (Liste)."""
        if e["aktion"] not in ZUSAMMEN_AKTIONEN:
            return [e]
        fertig = []
        s = self._schluessel(e)
        t = datetime.fromisoformat(e["zeit"].replace("Z", "+00:00")).timestamp()
        g = self.gruppen.get(s)
        if g is not None:
            if 0 <= t - g[1] <= self.fenster:
                g[0]["anzahl"] = g[0].get("anzahl", 1) + 1
                return fertig
            fertig.append(self._abschliessen(s))
        neu = dict(e)
        neu["anzahl"] = 1
        self.gruppen[s] = [neu, t, self.uhr()]
        return fertig

    def _abschliessen(self, s):
        e = self.gruppen.pop(s)[0]
        if e.get("anzahl") == 1:
            e.pop("anzahl")
        return e

    def faellige(self, alle=False):
        """Gruppen, deren Fenster (Wanduhr ab Ankunft) abgelaufen ist."""
        jetzt = self.uhr()
        fertig = []
        for s in list(self.gruppen):
            if alle or jetzt - self.gruppen[s][2] >= self.fenster:
                fertig.append(self._abschliessen(s))
        return fertig

    def zustand(self):
        return [g[0] | {"_t0": g[1]} for g in self.gruppen.values()]

    def laden(self, liste):
        for z in liste or []:
            z = dict(z)
            t0 = z.pop("_t0", None)
            if t0 is None:
                continue
            self.gruppen[self._schluessel(z)] = [z, t0, self.uhr()]


# ─── Plattenpuffer ───────────────────────────────────────────────────


class Puffer:
    """JSON-Lines-Datei mit Lesestelle. Höchstens `max_bytes`; beim Überlauf
    fallen die ältesten Einträge heraus und werden als `verloren` gezählt."""

    def __init__(self, pfad, max_bytes=50 * 1024 * 1024):
        self.pfad = pfad
        self.max_bytes = max_bytes
        self.pos = 0  # Byte-Stelle des ältesten noch nicht gesendeten Eintrags

    def groesse(self):
        try:
            return os.path.getsize(self.pfad)
        except OSError:
            return 0

    def leer(self):
        return self.groesse() <= self.pos

    def anhaengen(self, eintraege):
        """Gibt die Zahl der dabei verworfenen (ältesten) Einträge zurück."""
        if not eintraege:
            return 0
        daten = "".join(json.dumps(e, ensure_ascii=False, separators=(",", ":")) + "\n" for e in eintraege).encode()
        verloren = 0
        if self.groesse() - self.pos + len(daten) > self.max_bytes:
            verloren = self._platz_machen(len(daten))
            if len(daten) > self.max_bytes:  # mehr als der ganze Puffer: vorne abschneiden
                zeilen = daten.splitlines(keepends=True)
                while zeilen and sum(map(len, zeilen)) > self.max_bytes:
                    zeilen.pop(0)
                    verloren += 1
                daten = b"".join(zeilen)
        fd = os.open(self.pfad, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.write(fd, daten)
            os.fsync(fd)
        finally:
            os.close(fd)
        return verloren

    def _platz_machen(self, neu):
        """Älteste Zeilen verwerfen, bis `neu` Bytes Platz haben; Datei neu schreiben."""
        verloren = 0
        try:
            with open(self.pfad, "rb") as f:
                f.seek(self.pos)
                zeilen = f.readlines()
        except OSError:
            zeilen = []
        rest = sum(map(len, zeilen))
        while zeilen and rest + neu > self.max_bytes:
            rest -= len(zeilen.pop(0))
            verloren += 1
        tmp = self.pfad + ".neu"
        with open(tmp, "wb") as f:
            f.writelines(zeilen)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.pfad)
        self.pos = 0
        return verloren

    def lesen(self, n):
        """Bis zu n Einträge ab der Lesestelle → (liste, neue_pos)."""
        aus = []
        pos = self.pos
        try:
            with open(self.pfad, "rb") as f:
                f.seek(pos)
                while len(aus) < n:
                    z = f.readline()
                    if not z or not z.endswith(b"\n"):
                        break
                    pos += len(z)
                    try:
                        aus.append(json.loads(z))
                    except ValueError:
                        continue
        except OSError:
            pass
        return aus, pos

    def bestaetigen(self, pos):
        self.pos = pos
        if self.pos >= self.groesse():
            try:
                os.truncate(self.pfad, 0)
            except OSError:
                pass
            self.pos = 0


# ─── Versand ─────────────────────────────────────────────────────────


class Versand:
    """Schickt Stapel an die API, puffert bei Ausfall und sendet später nach."""

    BACKOFF_MIN = 30
    BACKOFF_MAX = 900

    def __init__(self, api_url, token_datei, puffer, uhr=time.monotonic, timeout=20, ssl_kontext=None):
        self.url = api_url.rstrip("/") + API_PFAD
        self.token_datei = token_datei
        self.puffer = puffer
        self.uhr = uhr
        self.timeout = timeout
        self.ssl_kontext = ssl_kontext or ssl.create_default_context()
        self.verloren = 0
        self.backoff = 0
        self.naechster_versuch = 0.0
        self.zaehler = collections.Counter()

    def token(self):
        st = os.stat(self.token_datei)
        if st.st_mode & 0o077:
            raise PermissionError("Token-Datei ist für andere lesbar (Rechte 600 nötig)")
        with open(self.token_datei, encoding="utf-8") as f:
            return f.read().strip()

    def _post(self, eintraege):
        """→ (status, antwort-dict). status 0 = Netzfehler."""
        body = {"eintraege": eintraege}
        if self.verloren:
            body["verloren"] = self.verloren
        daten = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
        try:
            token = self.token()
        except OSError as err:
            log(f"Token nicht lesbar ({type(err).__name__})")
            return 0, {}
        req = urllib.request.Request(self.url, data=daten, method="POST", headers={
            "Content-Type": "application/json; charset=utf-8",
            "Authorization": f"Bearer {token}",
            "User-Agent": "zugriff-sammler/1",
        })
        try:
            with urllib.request.urlopen(req, timeout=self.timeout, context=self.ssl_kontext) as r:
                roh = r.read(1024 * 1024)
                status = r.status
        except urllib.error.HTTPError as err:
            status = err.code
            roh = err.read(64 * 1024) if err.fp else b""
        except (urllib.error.URLError, OSError, ValueError) as err:
            log(f"API nicht erreichbar ({type(err).__name__})")
            return 0, {}
        try:
            antwort = json.loads(roh or b"{}")
        except ValueError:
            antwort = {}
        return status, antwort if isinstance(antwort, dict) else {}

    def _stapel(self, eintraege):
        """Einen Stapel senden, bei 400/413 halbieren.

        → True (angenommen oder endgültig verworfen) / False (später nochmal).
        """
        warteschlange = [eintraege]
        while warteschlange:
            teil = warteschlange.pop(0)
            status, antwort = self._post(teil)
            if 200 <= status < 300:
                self.verloren = 0
                self.zaehler["gesendet"] += int(antwort.get("eingetragen") or 0)
                abgewiesen = antwort.get("abgewiesen") or []
                if abgewiesen:
                    self.zaehler["abgewiesen"] += len(abgewiesen)
                    # Nur Index und Fehlertext der API (nennt Felder, nie Inhalte)
                    kurz = ", ".join(f"{a.get('index')}:{str(a.get('fehler'))[:40]}"
                                     for a in abgewiesen[:10] if isinstance(a, dict))
                    log(f"{len(abgewiesen)} Einträge von der API abgewiesen ({kurz})")
                continue
            if status in (400, 413):
                if len(teil) > 1:
                    mitte = len(teil) // 2
                    warteschlange[:0] = [teil[:mitte], teil[mitte:]]
                    self.zaehler["halbiert"] += 1
                else:
                    self.zaehler["verworfen_api"] += 1
                    log(f"Eintrag von der API abgelehnt (HTTP {status}), verworfen")
                continue
            # 401, 5xx, Netzfehler, alles andere: später nochmal
            if status:
                log(f"API antwortet HTTP {status}, Einträge bleiben im Puffer")
            rest = [teil] + warteschlange
            return False, [e for t in rest for e in t]
        return True, []

    def faellig(self):
        return self.uhr() >= self.naechster_versuch

    def senden(self, ausgang):
        """Erst den Plattenpuffer, dann `ausgang`. Gibt nicht Gesendetes zurück
        (wird in den Plattenpuffer geschrieben); Rückgabe True wenn alles weg ist."""
        if not self.faellig():
            self._in_puffer(ausgang)
            return False
        # 1) Plattenpuffer, älteste zuerst
        while not self.puffer.leer():
            stapel, pos = self.puffer.lesen(MAX_EINTRAEGE)
            if not stapel:
                self.puffer.bestaetigen(pos)
                break
            ok, _ = self._stapel(stapel)
            if not ok:
                self._fehlschlag()
                self._in_puffer(ausgang)
                return False
            self.puffer.bestaetigen(pos)
        # 2) Neue Einträge
        for i in range(0, len(ausgang), MAX_EINTRAEGE):
            ok, rest = self._stapel(ausgang[i:i + MAX_EINTRAEGE])
            if not ok:
                self._fehlschlag()
                self._in_puffer(rest + ausgang[i + MAX_EINTRAEGE:])
                return False
        self.backoff = 0
        self.naechster_versuch = 0.0
        return True

    def _in_puffer(self, eintraege):
        if eintraege:
            n = self.puffer.anhaengen(eintraege)
            if n:
                self.verloren += n
                log(f"Puffer voll: {n} älteste Einträge verworfen (als verloren gemeldet)")

    def _fehlschlag(self):
        self.backoff = min(self.BACKOFF_MAX, max(self.BACKOFF_MIN, self.backoff * 2))
        self.naechster_versuch = self.uhr() + self.backoff
        self.zaehler["fehlschlaege"] += 1


# ─── Quellen ─────────────────────────────────────────────────────────


class DateiFolger:
    """Folgt einer Logdatei wie `tail -F`, merkt sich Inode + Versatz.

    - create-Rotation: der Pfad zeigt auf einen neuen Inode → Rest der alten
      Datei zu Ende lesen, dann die neue von vorn.
    - copytruncate: die Datei ist kürzer als der Versatz → von vorn.
    - Neustart nach einer Rotation: die alte Datei wird unter <pfad>.1 gesucht.
    """

    def __init__(self, pfad, inode=None, versatz=0):
        self.pfad = pfad
        self.inode = inode
        self.versatz = versatz
        self.f = None
        self.rest = b""

    def _oeffnen(self, pfad, versatz):
        if self.f:
            self.f.close()
        self.f = open(pfad, "rb")
        st = os.fstat(self.f.fileno())
        self.inode = st.st_ino
        self.versatz = versatz if versatz <= st.st_size else 0
        self.f.seek(self.versatz)
        self.rest = b""

    def starten(self):
        if self.inode is not None:
            for kandidat in (self.pfad, self.pfad + ".1"):
                try:
                    if os.stat(kandidat).st_ino == self.inode:
                        self._oeffnen(kandidat, self.versatz)
                        return
                except OSError:
                    continue
        try:
            self._oeffnen(self.pfad, 0)
        except OSError:
            self.f = None
            self.inode = None
            self.versatz = 0

    def _lesen_bis_ende(self):
        zeilen = []
        while True:
            stueck = self.f.read(1024 * 1024)
            if not stueck:
                break
            daten = self.rest + stueck
            teile = daten.split(b"\n")
            self.rest = teile.pop()
            for t in teile:
                self.versatz += len(t) + 1
                zeilen.append(t.decode("utf-8", "replace"))
        return zeilen

    def zeilen(self):
        """Neue vollständige Zeilen seit dem letzten Aufruf."""
        if self.f is None:
            self.starten()
            if self.f is None:
                return []
        aus = self._lesen_bis_ende()
        try:
            st_pfad = os.stat(self.pfad)
        except OSError:
            return aus  # gerade rotiert, neue Datei noch nicht da
        st_offen = os.fstat(self.f.fileno())
        if st_pfad.st_ino != st_offen.st_ino:
            aus += self._lesen_bis_ende()
            self._oeffnen(self.pfad, 0)
            aus += self._lesen_bis_ende()
        elif st_offen.st_size < self.versatz + len(self.rest):
            self._oeffnen(self.pfad, 0)  # copytruncate
            aus += self._lesen_bis_ende()
        return aus

    def schliessen(self):
        if self.f:
            self.f.close()
            self.f = None


def echtes_smbd(j):
    """True, wenn der Journal-Eintrag von smbd mit UID 0 stammt (_UID, _EXE von journald)."""
    if str(j.get("_UID")) != "0":
        return False
    exe = j.get("_EXE")
    return isinstance(exe, str) and os.path.basename(exe) == "smbd"


class JournalQuelle:
    """`journalctl -f -o json` mit Cursor; nicht blockierend gelesen."""

    def __init__(self, facility, cursor=None):
        args = ["journalctl", "-f", "-o", "json", "--no-pager", f"SYSLOG_FACILITY={facility}", "_UID=0"]
        args += ["--after-cursor", cursor] if cursor else ["-n", "0"]
        self.proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        os.set_blocking(self.proc.stdout.fileno(), False)
        self.rest = b""

    def fileno(self):
        return self.proc.stdout.fileno()

    def zeilen(self):
        aus = []
        while True:
            try:
                stueck = os.read(self.fileno(), 1024 * 1024)
            except BlockingIOError:
                break
            if not stueck:
                if self.proc.poll() is not None:
                    raise RuntimeError("journalctl beendet")
                break
            teile = (self.rest + stueck).split(b"\n")
            self.rest = teile.pop()
            aus += [t.decode("utf-8", "replace") for t in teile if t]
        return aus

    def schliessen(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()


# ─── Konfig, Zustand, Hauptschleife ──────────────────────────────────


def konfig_lesen(pfad):
    cp = configparser.ConfigParser(interpolation=None)
    if not cp.read(pfad, encoding="utf-8"):
        raise SystemExit(f"zugriff-sammler: Konfig {pfad} fehlt")
    s = cp["sammler"]
    k = {
        "modus": s.get("modus", "").strip(),
        "api_url": s.get("api_url", "").strip(),
        "token_datei": s.get("token_datei", "/etc/zugriff-sammler/token").strip(),
        "zustand_dir": s.get("zustand_dir", "/var/lib/zugriff-sammler").strip(),
        "intervall": s.getint("intervall", 30),
        "fenster": s.getint("zusammenfassen_sekunden", 60),
        "puffer_max": s.getint("puffer_max_mb", 50) * 1024 * 1024,
        "facility": s.getint("journal_facility", 21),
        "prefix_felder": s.getint("prefix_felder", 4),
        "ausgeschlossen": [x.strip() for x in s.get("ausgeschlossen", "profiles").split(",") if x.strip()],
        "audit_log": s.get("audit_log", "/var/log/nextcloud/audit.log").strip(),
        "freigaben": dict(cp["freigaben"]) if cp.has_section("freigaben") else {},
    }
    if k["modus"] not in ("samba", "nextcloud"):
        raise SystemExit("zugriff-sammler: modus muss samba oder nextcloud sein")
    if not k["api_url"].startswith(("https://", "http://")):
        raise SystemExit("zugriff-sammler: api_url fehlt")
    return k


def zustand_lesen(pfad):
    try:
        with open(pfad, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def zustand_schreiben(pfad, daten):
    tmp = pfad + ".neu"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(daten, f, ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, pfad)


class Sammler:
    def __init__(self, k, uhr=time.monotonic):
        self.k = k
        self.uhr = uhr
        os.makedirs(k["zustand_dir"], exist_ok=True)
        self.zustand_pfad = os.path.join(k["zustand_dir"], "zustand.json")
        z = zustand_lesen(self.zustand_pfad)
        self.puffer = Puffer(os.path.join(k["zustand_dir"], "puffer.jsonl"), k["puffer_max"])
        self.puffer.pos = int(z.get("puffer_pos", 0))
        self.versand = Versand(k["api_url"], k["token_datei"], self.puffer, uhr=uhr)
        self.versand.verloren = int(z.get("verloren", 0))
        self.zusammen = Zusammenfasser(k["fenster"], uhr=uhr)
        self.zusammen.laden(z.get("gruppen"))
        self.ausgang = list(z.get("ausgang", []))
        self.verworfen = 0
        self.cursor = z.get("cursor")
        self.inode = z.get("inode")
        self.versatz = int(z.get("versatz", 0))
        if k["modus"] == "samba":
            self.leser = SambaLeser(k["prefix_felder"], k["ausgeschlossen"], k["freigaben"])
        else:
            self.leser = NextcloudLeser()
        self.laufen = True
        self.letzter_versand = uhr()
        self.letzte_meldung = uhr()

    def _ausgeben(self, eintraege):
        for e in eintraege:
            g, fehler = eintrag_pruefen(e)
            if fehler:
                self.verworfen += 1
                continue
            self.ausgang.append(g)

    def verarbeiten(self, zeilen):
        for z in zeilen:
            if self.k["modus"] == "samba":
                e, cursor = self.leser.journal_zeile(z)
                if cursor:
                    self.cursor = cursor
            else:
                e = self.leser.zeile(z)
            if e:
                self._ausgeben(self.zusammen.hinzu(e))

    def speichern(self):
        zustand_schreiben(self.zustand_pfad, {
            "cursor": self.cursor, "inode": self.inode, "versatz": self.versatz,
            "puffer_pos": self.puffer.pos, "verloren": self.versand.verloren,
            "gruppen": self.zusammen.zustand(), "ausgang": self.ausgang,
        })

    def takt(self, erzwingen=False):
        """Fällige Zusammenfassungen abschliessen und ggf. senden."""
        self._ausgeben(self.zusammen.faellige(alle=erzwingen))
        jetzt = self.uhr()
        if erzwingen or len(self.ausgang) >= MAX_EINTRAEGE or jetzt - self.letzter_versand >= self.k["intervall"]:
            self.letzter_versand = jetzt
            ausgang, self.ausgang = self.ausgang, []
            if ausgang or not self.puffer.leer():
                self.versand.senden(ausgang)
            self.speichern()
        if jetzt - self.letzte_meldung >= 3600:
            self.letzte_meldung = jetzt
            self.melden()

    def melden(self):
        z = dict(self.leser.zaehler)
        z.update({f"versand_{k}": v for k, v in self.versand.zaehler.items()})
        z["verworfen_pruefung"] = self.verworfen
        z["puffer_bytes"] = max(0, self.puffer.groesse() - self.puffer.pos)
        log("Zähler " + " ".join(f"{k}={v}" for k, v in sorted(z.items())))

    def laufen_lassen(self):
        signal.signal(signal.SIGTERM, lambda *_: setattr(self, "laufen", False))
        signal.signal(signal.SIGINT, lambda *_: setattr(self, "laufen", False))
        log(f"gestartet, modus={self.k['modus']}")
        if self.k["modus"] == "samba":
            quelle = JournalQuelle(self.k["facility"], self.cursor)
            sel = selectors.DefaultSelector()
            sel.register(quelle.fileno(), selectors.EVENT_READ)
        else:
            quelle = DateiFolger(self.k["audit_log"], self.inode, self.versatz)
            quelle.starten()
            sel = None
        start_cursor, gelesen = self.cursor, 0
        try:
            while self.laufen:
                if sel:
                    sel.select(timeout=1.0)
                else:
                    time.sleep(1.0)
                try:
                    zeilen = quelle.zeilen()
                except RuntimeError:
                    # journalctl beendet. Ohne eine einzige Zeile mit gemerktem
                    # Cursor: Cursor unbrauchbar, beim nächsten Start ohne ihn.
                    if start_cursor and not gelesen and self.cursor == start_cursor:
                        log("journalctl lehnt den gemerkten Cursor ab, nächster Start ohne Cursor")
                        self.cursor = None
                    raise
                gelesen += len(zeilen)
                self.verarbeiten(zeilen)
                if isinstance(quelle, DateiFolger):
                    self.inode, self.versatz = quelle.inode, quelle.versatz
                self.takt()
        finally:
            # Beim Beenden alles abschliessen, senden oder puffern, Stelle merken
            self.takt(erzwingen=True)
            if self.ausgang:
                self.versand._in_puffer(self.ausgang)
                self.ausgang = []
                self.speichern()
            quelle.schliessen()
            self.melden()
            log("beendet")


def main(argv=None):
    p = argparse.ArgumentParser(description="Datei-Zugriffe sammeln und an die API schicken")
    p.add_argument("-c", "--konfig", default=STANDARD_KONFIG)
    a = p.parse_args(argv)
    k = konfig_lesen(a.konfig)
    Sammler(k).laufen_lassen()


if __name__ == "__main__":
    main()
