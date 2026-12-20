"""python3 -m unittest fileserver-lxc/zugriff-sammler/test_zugriff_sammler.py -v

Tests für den zugriff-sammler ohne Samba, ohne Nextcloud und ohne echte API:
die API ist ein kleiner HTTP-Server auf 127.0.0.1 bzw. ::1, der antwortet,
was der jeweilige Test vorgibt.
"""
import http.server
import json
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import zugriff_sammler as zs  # noqa: E402

TS = 1766224800.0  # 20.12.2025 10:00 UTC, fest für die Tests

# Echte Form nach vfs_full_audit.c (Samba 4.17–4.22) mit prefix = %u|%I|%S|%P
DOK = "/srv/documents"


def fa(user, op, rest, share="dokumente", pfad=DOK, ip="2a02:16a:1400:9::1234", ergebnis="ok"):
    return f"{user}|{ip}|{share}|{pfad}|{op}|{ergebnis}|{rest}\n"



SMBD = {"_UID": "0", "_EXE": "/usr/sbin/smbd", "_COMM": "smbd"}

class Uhr:
    def __init__(self, t=1000.0):
        self.t = t

    def __call__(self):
        return self.t


# ─── Samba ─────────────────────────────────────────────────────────────
class SambaTest(unittest.TestCase):
    def setUp(self):
        self.l = zs.SambaLeser()

    def test_lesen_wird_verworfen(self):
        self.assertIsNone(self.l.zeile(fa("ROSENWEG\\anna", "openat", f"r|{DOK}/Protokolle/a.pdf"), TS))
        self.assertEqual(self.l.zaehler["samba_lesen"], 1)

    def test_schreiben_wird_geaendert(self):
        e = self.l.zeile(fa("ROSENWEG\\Anna", "openat", f"w|{DOK}/Protokolle/2026/a.docx"), TS)
        self.assertEqual(e["aktion"], "geaendert")
        self.assertEqual(e["konto"], "anna")
        self.assertEqual(e["freigabe"], "dokumente")
        self.assertEqual(e["pfad"], "Protokolle/2026/a.docx")
        self.assertEqual(e["ip"], "2a02:16a:1400:9::1234")
        self.assertEqual(e["quelle"], "samba")
        self.assertEqual(e["ergebnis"], "ok")
        self.assertEqual(e["zeit"], "2025-12-20T10:00:00.000Z")

    def test_umbenennen(self):
        e = self.l.zeile(fa("anna", "renameat", f"{DOK}/A/alt.txt|{DOK}/B/neu.txt"), TS)
        self.assertEqual((e["aktion"], e["pfad"], e["pfad_neu"]), ("umbenannt", "A/alt.txt", "B/neu.txt"))

    def test_umbenennen_mit_strich_im_namen(self):
        e = self.l.zeile(fa("anna", "renameat", f"{DOK}/a|b.txt|{DOK}/c|d.txt"), TS)
        self.assertEqual((e["pfad"], e["pfad_neu"]), ("a|b.txt", "c|d.txt"))

    def test_loeschen_datei(self):
        e = self.l.zeile(fa("anna", "unlinkat", f"{DOK}/A/x.txt"), TS)
        self.assertEqual((e["aktion"], e["pfad"]), ("geloescht", "A/x.txt"))

    def test_loeschen_ordner(self):
        # Explorer löscht erst den Inhalt, dann den Ordner. Der Ordner ist
        # bekannt, weil ein Pfad darin gesehen wurde (unlinkat nennt kein AT_REMOVEDIR).
        self.l.zeile(fa("anna", "unlinkat", f"{DOK}/Alt/x.txt"), TS)
        e = self.l.zeile(fa("anna", "unlinkat", f"{DOK}/Alt"), TS)
        self.assertEqual((e["aktion"], e["pfad"]), ("ordner_geloescht", "Alt"))

    def test_ordner_bekannt_aus_lesen(self):
        self.l.zeile(fa("anna", "openat", f"r|{DOK}/Fotos/2025/b.jpg"), TS)
        self.assertEqual(self.l.zeile(fa("anna", "unlinkat", f"{DOK}/Fotos/2025"), TS)["aktion"], "ordner_geloescht")

    def test_ordner_anlegen_und_wieder_loeschen(self):
        e = self.l.zeile(fa("anna", "mkdirat", f"{DOK}/Neu"), TS)
        self.assertEqual((e["aktion"], e["pfad"]), ("ordner_angelegt", "Neu"))
        self.assertEqual(self.l.zeile(fa("anna", "unlinkat", f"{DOK}/Neu"), TS)["aktion"], "ordner_geloescht")

    def test_maschinenkonto(self):
        self.assertIsNone(self.l.zeile(fa("ROSENWEG\\R9-PC1$", "openat", f"w|{DOK}/x"), TS))
        self.assertEqual(self.l.zaehler["samba_maschinenkonto"], 1)

    def test_profiles(self):
        self.assertIsNone(self.l.zeile(fa("anna", "openat", "w|/srv/profiles/anna.V6/NTUSER.DAT",
                                          share="profiles", pfad="/srv/profiles"), TS))
        self.assertEqual(self.l.zaehler["samba_ausgeschlossen"], 1)

    def test_home_mit_ipv4_gemappt(self):
        e = self.l.zeile(fa("anna", "openat", "w|/srv/home/anna/Notiz.txt", share="home",
                            pfad="/srv/home/anna", ip="::ffff:100.64.9.12"), TS)
        self.assertEqual((e["pfad"], e["ip"]), ("Notiz.txt", "100.64.9.12"))

    def test_datenstrom_verworfen(self):
        self.assertIsNone(self.l.zeile(fa("anna", "openat", f"w|{DOK}/a.pdf:Zone.Identifier:$DATA"), TS))

    def test_fehlschlag(self):
        e = self.l.zeile(fa("anna", "unlinkat", f"{DOK}/a", ergebnis="fail (Permission denied)"), TS)
        self.assertEqual(e["ergebnis"], "fehler")

    def test_drei_felder_prefix_mit_freigabenliste(self):
        l = zs.SambaLeser(prefix_felder=3, freigaben={"dokumente": "/srv/documents/"})
        e = l.zeile(f"anna|100.64.9.12|dokumente|openat|ok|w|{DOK}/a.txt\n", TS)
        self.assertEqual(e["pfad"], "a.txt")

    def test_andere_op_und_kaputt(self):
        self.assertIsNone(self.l.zeile(fa("anna", "pwrite", f"{DOK}/a"), TS))
        self.assertIsNone(self.l.zeile("Unsinn", TS))

    def test_journal_zeile(self):
        roh = json.dumps({"__CURSOR": "s=abc;i=1", "__REALTIME_TIMESTAMP": str(int(TS * 1e6)),
                          "SYSLOG_FACILITY": "21", "SYSLOG_IDENTIFIER": "smbd_audit", **SMBD,
                          "MESSAGE": fa("anna", "openat", f"w|{DOK}/a.txt")})
        e, cursor = self.l.journal_zeile(roh)
        self.assertEqual(cursor, "s=abc;i=1")
        self.assertEqual(e["pfad"], "a.txt")

    def test_journal_fremde_quelle_verworfen(self):
        msg = fa("anna", "unlinkat", f"{DOK}/Vertrag.pdf")
        for fremd in ({"_UID": "1000", "_EXE": "/usr/bin/logger"},
                      {"_UID": "0", "_EXE": "/usr/bin/logger"},
                      {"_UID": "1000", "_EXE": "/usr/sbin/smbd"},
                      {}):
            e, cursor = self.l.journal_zeile(json.dumps({"__CURSOR": "x", **fremd, "MESSAGE": msg}))
            self.assertIsNone(e, fremd)
            self.assertEqual(cursor, "x")
        self.assertEqual(self.l.zaehler["journal_fremd"], 4)

    def test_journal_zeile_bytefeld(self):
        msg = fa("anna", "mkdirat", f"{DOK}/Ä\udcff".encode("utf-8", "surrogateescape").decode("latin-1"))
        roh = json.dumps({"__CURSOR": "c", **SMBD, "MESSAGE": list(msg.encode("latin-1"))})
        e, _ = self.l.journal_zeile(roh)
        self.assertEqual(e["aktion"], "ordner_angelegt")


class JournalQuelleTest(unittest.TestCase):
    def test_cursor_und_zeilen(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        args = os.path.join(d, "args")
        fake = os.path.join(d, "journalctl")
        zeile = json.dumps({"__CURSOR": "c2", **SMBD, "MESSAGE": fa("anna", "mkdirat", f"{DOK}/X")})
        with open(fake, "w") as f:
            f.write(f"#!/bin/sh\necho \"$@\" > {args}\nprintf '%s\\n' '{zeile}'\nexec sleep 30\n")
        os.chmod(fake, 0o755)
        alt = os.environ["PATH"]
        os.environ["PATH"] = d + os.pathsep + alt
        self.addCleanup(os.environ.__setitem__, "PATH", alt)
        q = zs.JournalQuelle(21, "c1")
        self.addCleanup(q.schliessen)
        zeilen = []
        for _ in range(50):
            zeilen += q.zeilen()
            if zeilen:
                break
            time.sleep(0.1)
        self.assertEqual(zs.SambaLeser().journal_zeile(zeilen[0])[1], "c2")
        with open(args) as f:
            self.assertEqual(f.read().split(), ["-f", "-o", "json", "--no-pager", "SYSLOG_FACILITY=21", "_UID=0", "--after-cursor", "c1"])


# ─── Zusammenfassen ────────────────────────────────────────────────────
class ZusammenTest(unittest.TestCase):
    def e(self, t, pfad="a.docx", aktion="geaendert", konto="anna"):
        return {"zeit": zs.jetzt_iso(TS + t), "quelle": "samba", "konto": konto, "freigabe": "dokumente",
                "pfad": pfad, "aktion": aktion, "ergebnis": "ok"}

    def test_innerhalb_60s_ein_eintrag(self):
        uhr = Uhr()
        z = zs.Zusammenfasser(60, uhr=uhr)
        for t in (0, 5, 30, 59):
            self.assertEqual(z.hinzu(self.e(t)), [])
        uhr.t += 59
        self.assertEqual(z.faellige(), [])
        uhr.t += 1
        (fertig,) = z.faellige()
        self.assertEqual(fertig["anzahl"], 4)
        self.assertEqual(fertig["zeit"], zs.jetzt_iso(TS))

    def test_nach_60s_neuer_eintrag(self):
        z = zs.Zusammenfasser(60, uhr=Uhr())
        z.hinzu(self.e(0))
        z.hinzu(self.e(10))
        (alt,) = z.hinzu(self.e(61))
        self.assertEqual(alt["anzahl"], 2)
        (neu,) = z.faellige(alle=True)
        self.assertNotIn("anzahl", neu)  # einzelner Zugriff ohne anzahl

    def test_andere_person_oder_datei_getrennt(self):
        z = zs.Zusammenfasser(60, uhr=Uhr())
        z.hinzu(self.e(0))
        z.hinzu(self.e(1, konto="bert"))
        z.hinzu(self.e(2, pfad="b.docx"))
        self.assertEqual(len(z.faellige(alle=True)), 3)

    def test_loeschen_nicht_zusammengefasst(self):
        z = zs.Zusammenfasser(60, uhr=Uhr())
        self.assertEqual(len(z.hinzu(self.e(0, aktion="geloescht"))), 1)

    def test_angelegt_bleibt_angelegt(self):
        z = zs.Zusammenfasser(60, uhr=Uhr())
        z.hinzu(self.e(0, aktion="angelegt"))
        z.hinzu(self.e(1, aktion="geaendert"))
        (e,) = z.faellige(alle=True)
        self.assertEqual((e["aktion"], e["anzahl"]), ("angelegt", 2))

    def test_zustand_uebersteht_neustart(self):
        z = zs.Zusammenfasser(60, uhr=Uhr())
        z.hinzu(self.e(0))
        z.hinzu(self.e(1))
        z2 = zs.Zusammenfasser(60, uhr=Uhr())
        z2.laden(json.loads(json.dumps(z.zustand())))
        z2.hinzu(self.e(2))
        (e,) = z2.faellige(alle=True)
        self.assertEqual(e["anzahl"], 3)


# ─── Nextcloud ─────────────────────────────────────────────────────────
def nc(message, user="anna", ip="2a02:16a:1400:9::77"):
    return json.dumps({"reqId": "x", "level": 1, "time": "2026-12-20T11:00:00+01:00", "remoteAddr": ip,
                       "user": user, "app": "admin_audit", "method": "PUT",
                       "url": "/remote.php/dav/files/anna/x", "message": message,
                       "userAgent": "Mozilla", "version": "31.0.5.1"})


class NextcloudTest(unittest.TestCase):
    def setUp(self):
        self.l = zs.NextcloudLeser()

    def test_login_ok(self):
        e = self.l.zeile(nc('Login successful: "anna"', user="--"))
        self.assertEqual((e["aktion"], e["konto"], e["ergebnis"]), ("anmeldung", "anna", "ok"))
        self.assertEqual(e["zeit"], "2026-12-20T10:00:00.000Z")
        self.assertEqual(e["ip"], "2a02:16a:1400:9::77")

    def test_login_fehlgeschlagen(self):
        e = self.l.zeile(nc('Login failed: "bert"', user="--"))
        self.assertEqual((e["aktion"], e["konto"], e["ergebnis"]), ("anmeldung_fehlgeschlagen", "bert", "fehler"))

    def test_datei_geschrieben(self):
        e = self.l.zeile(nc('File with id "4711" written to: "/anna/files/Dokumente/a.odt"'))
        self.assertEqual((e["aktion"], e["pfad"], e["konto"]), ("geaendert", "/anna/files/Dokumente/a.odt", "anna"))

    def test_datei_umbenannt(self):
        e = self.l.zeile(nc('File renamed with id "4711" from "/anna/files/a.odt" to "/anna/files/b.odt"'))
        self.assertEqual((e["aktion"], e["pfad"], e["pfad_neu"]), ("umbenannt", "/anna/files/a.odt", "/anna/files/b.odt"))

    def test_datei_geloescht_und_wiederhergestellt(self):
        self.assertEqual(self.l.zeile(nc('File with id "1" deleted: "/anna/files/a.odt"'))["aktion"], "geloescht")
        self.assertEqual(self.l.zeile(nc('File "/anna/files_trashbin/files/a.odt.d1766224800" restored from trash bin.'))["aktion"],
                         "wiederhergestellt")

    def test_freigabe_link_ohne_token(self):
        e = self.l.zeile(nc('The file "/anna/files/a.pdf" with ID "4711" has been shared via link with permissions "1" (Share ID: 12)'))
        self.assertEqual((e["aktion"], e["pfad"], e["freigabe"]), ("freigabe_angelegt", "/anna/files/a.pdf", "Link #12"))

    def test_freigabe_an_benutzer(self):
        e = self.l.zeile(nc('The folder "/anna/files/Fotos" with ID "9" has been shared to the user "bert" with permissions "31"  (Share ID: 13)'))
        self.assertEqual(e["freigabe"], "user bert #13")

    def test_link_passwort_token_nie_uebernommen(self):
        token = "Xy7kQ2mN9pL4rT8w"
        e = self.l.zeile(nc(f'The password of the publicly shared file "{token}" with ID "4711" has been changed'))
        self.assertEqual(e["aktion"], "freigabe_geaendert")
        self.assertNotIn(token, json.dumps(e))

    def test_link_zugriff_mit_token_verworfen(self):
        token = "Xy7kQ2mN9pL4rT8w"
        self.assertIsNone(self.l.zeile(nc(f'The shared file with the token "{token}" by "anna" has been accessed.')))
        self.assertEqual(self.l.zaehler["nc_bewusst_weg"], 1)

    def test_konto_und_app(self):
        self.assertEqual(self.l.zeile(nc('User "bert" added to group "stweg3"'))["aktion"], "konto_geaendert")
        self.assertEqual(self.l.zeile(nc('App "calendar" disabled'))["aktion"], "app_geaendert")

    def test_unbekannt_nur_gezaehlt(self):
        self.assertIsNone(self.l.zeile(nc("Etwas ganz Neues ist passiert")))
        self.assertIsNone(self.l.zeile("kein json"))
        self.assertEqual(self.l.zaehler["nc_unbekannt"], 1)
        self.assertEqual(self.l.zaehler["nc_unlesbar"], 1)

    def test_lesen_verworfen(self):
        self.assertIsNone(self.l.zeile(nc('File with id "1" accessed: "/anna/files/a.odt"')))


# ─── Prüfen wie die API ───────────────────────────────────────────────
class PruefenTest(unittest.TestCase):
    def basis(self, **k):
        e = {"zeit": zs.jetzt_iso(), "quelle": "samba", "aktion": "geaendert", "pfad": "a"}
        e.update(k)
        return e

    def test_regeln(self):
        self.assertIsNotNone(zs.eintrag_pruefen(self.basis())[0])
        self.assertEqual(zs.eintrag_pruefen(self.basis(aktion="gelesen"))[1], "aktion ungültig")
        self.assertEqual(zs.eintrag_pruefen(self.basis(aktion="umbenannt"))[1], "pfad_neu fehlt")
        self.assertEqual(zs.eintrag_pruefen(self.basis(pfad_neu="b"))[1], "pfad_neu nur bei umbenannt")
        self.assertEqual(zs.eintrag_pruefen(self.basis(konto="k" * 129))[1], "konto zu lang")
        self.assertEqual(zs.eintrag_pruefen(self.basis(zeit=zs.jetzt_iso(time.time() + 7200)))[1], "zeit liegt in der Zukunft")
        lang, _ = zs.eintrag_pruefen(self.basis(pfad="x" * 2000 + "\x01ende"))
        self.assertEqual(len(lang["pfad"]), 1024)
        self.assertTrue(lang["pfad"].endswith("?ende"))


# ─── logrotate ─────────────────────────────────────────────────────────
class DateiFolgerTest(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.p = os.path.join(self.d, "audit.log")
        self.addCleanup(shutil.rmtree, self.d)

    def schreiben(self, text, pfad=None):
        with open(pfad or self.p, "a") as f:
            f.write(text)

    def test_teilzeile_und_create_rotation(self):
        self.schreiben("eins\nzw")
        f = zs.DateiFolger(self.p)
        self.addCleanup(f.schliessen)
        f.starten()
        self.assertEqual(f.zeilen(), ["eins"])
        self.schreiben("ei\ndrei\n")
        os.rename(self.p, self.p + ".1")         # logrotate create
        self.schreiben("vier\n")                  # neue Datei
        self.assertEqual(f.zeilen(), ["zwei", "drei", "vier"])
        self.schreiben("fuenf\n")
        self.assertEqual(f.zeilen(), ["fuenf"])

    def test_copytruncate(self):
        self.schreiben("eins\nzwei\n")
        f = zs.DateiFolger(self.p)
        self.addCleanup(f.schliessen)
        f.starten()
        self.assertEqual(f.zeilen(), ["eins", "zwei"])
        with open(self.p, "r+") as h:
            h.truncate(0)
        self.schreiben("drei\n")
        self.assertEqual(f.zeilen(), ["drei"])

    def test_neustart_mit_stelle_und_rotation_dazwischen(self):
        self.schreiben("eins\n")
        f = zs.DateiFolger(self.p)
        self.addCleanup(f.schliessen)
        f.starten()
        f.zeilen()
        inode, versatz = f.inode, f.versatz
        f.schliessen()
        self.schreiben("zwei\n")
        os.rename(self.p, self.p + ".1")
        self.schreiben("drei\n")
        g = zs.DateiFolger(self.p, inode, versatz)
        self.addCleanup(g.schliessen)
        g.starten()
        self.assertEqual(g.zeilen(), ["zwei", "drei"])


# ─── Versand mit Fake-API ─────────────────────────────────────────────
class FakeApi:
    """HTTP-Server, der Antworten aus einer Liste nimmt (status, body) oder eine Funktion."""

    def __init__(self, ipv6=False):
        test = self
        self.anfragen = []
        self.antworten = []

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(n))
                test.anfragen.append({"pfad": self.path, "auth": self.headers.get("Authorization"), "body": body})
                a = test.antworten.pop(0) if test.antworten else (200, None)
                status, antwort = a(body) if callable(a) else a
                if antwort is None:
                    antwort = {"ok": True, "eingetragen": len(body["eintraege"])}
                daten = json.dumps(antwort).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(daten)))
                self.end_headers()
                self.wfile.write(daten)

            def log_message(self, *a):
                pass

        class S(http.server.ThreadingHTTPServer):
            address_family = socket.AF_INET6 if ipv6 else socket.AF_INET

        self.server = S(("::1" if ipv6 else "127.0.0.1", 0), H)
        host = "[::1]" if ipv6 else "127.0.0.1"
        self.url = f"http://{host}:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


def eintraege(n, start=0):
    return [{"zeit": zs.jetzt_iso(TS), "quelle": "samba", "konto": "anna", "aktion": "geaendert",
             "freigabe": "dokumente", "pfad": f"d{i}.txt", "ergebnis": "ok"} for i in range(start, start + n)]


class VersandTest(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d)
        self.token = os.path.join(self.d, "token")
        with open(self.token, "w") as f:
            f.write("geheim-geheim-geheim\n")
        os.chmod(self.token, 0o600)
        self.api = FakeApi()
        self.addCleanup(self.api.stop)
        self.uhr = Uhr()
        self.puffer = zs.Puffer(os.path.join(self.d, "puffer.jsonl"))
        self.v = zs.Versand(self.api.url, self.token, self.puffer, uhr=self.uhr, timeout=5)

    def test_200_mit_abgewiesen(self):
        self.api.antworten = [(200, {"ok": True, "eingetragen": 2, "abgewiesen": [{"index": 1, "fehler": "ip ungültig"}]})]
        self.assertTrue(self.v.senden(eintraege(3)))
        a = self.api.anfragen[0]
        self.assertEqual(a["pfad"], "/api/intern/zugriffe")
        self.assertEqual(a["auth"], "Bearer geheim-geheim-geheim")
        self.assertEqual(len(a["body"]["eintraege"]), 3)
        self.assertNotIn("verloren", a["body"])
        self.assertEqual(self.v.zaehler["abgewiesen"], 1)
        self.assertTrue(self.puffer.leer())

    def test_503_puffert_und_sendet_nach(self):
        self.api.antworten = [(503, {"error": "x"})]
        self.assertFalse(self.v.senden(eintraege(3)))
        self.assertFalse(self.puffer.leer())
        # Während des Backoffs kommt nichts raus, neue Einträge gehen in den Puffer
        self.assertFalse(self.v.senden(eintraege(2, start=3)))
        self.assertEqual(len(self.api.anfragen), 1)
        self.uhr.t += zs.Versand.BACKOFF_MIN
        self.assertTrue(self.v.senden(eintraege(1, start=5)))
        gesendet = [e["pfad"] for a in self.api.anfragen[1:] for e in a["body"]["eintraege"]]
        self.assertEqual(gesendet, [f"d{i}.txt" for i in range(6)])  # Reihenfolge bleibt
        self.assertTrue(self.puffer.leer())
        self.assertEqual(self.puffer.groesse(), 0)

    def test_401_und_netzfehler_puffern(self):
        self.api.antworten = [(401, {"error": "Unauthorized"})]
        self.assertFalse(self.v.senden(eintraege(1)))
        self.api.stop()
        self.uhr.t += 1000
        self.assertFalse(self.v.senden(eintraege(1, start=1)))
        self.assertEqual(len(self.puffer.lesen(10)[0]), 2)
        self.assertEqual(self.v.backoff, 60)  # verdoppelt

    def test_413_halbiert(self):
        def nur_kleine(body):
            return (413, {"error": "Stapel zu gross"}) if len(body["eintraege"]) > 2 else (200, None)
        self.api.antworten = [nur_kleine] * 20
        self.assertTrue(self.v.senden(eintraege(8)))
        groessen = [len(a["body"]["eintraege"]) for a in self.api.anfragen]
        self.assertEqual(groessen, [8, 4, 2, 2, 4, 2, 2])
        self.assertEqual(self.v.zaehler["gesendet"], 8)

    def test_400_einzelner_eintrag_verworfen(self):
        def boese(body):
            return (400, {"error": "x"}) if any(e["pfad"] == "d1.txt" for e in body["eintraege"]) else (200, None)
        self.api.antworten = [boese] * 10
        self.assertTrue(self.v.senden(eintraege(2)))
        self.assertEqual(self.v.zaehler["verworfen_api"], 1)
        self.assertEqual(self.v.zaehler["gesendet"], 1)

    def test_pufferobergrenze_meldet_verloren(self):
        self.puffer.max_bytes = 2000
        self.api.antworten = [(503, None)]
        self.v.senden(eintraege(30))  # ~150 Byte je Eintrag → passt nicht ganz
        self.assertLessEqual(self.puffer.groesse(), 2000)
        self.assertGreater(self.v.verloren, 0)
        verloren = self.v.verloren
        im_puffer = len(self.puffer.lesen(100)[0])
        self.assertEqual(im_puffer + verloren, 30)
        self.uhr.t += 1000
        self.assertTrue(self.v.senden([]))
        self.assertEqual(self.api.anfragen[1]["body"]["verloren"], verloren)
        self.assertEqual(self.v.verloren, 0)
        # die ältesten sind weg, die neuesten angekommen
        self.assertEqual(self.api.anfragen[1]["body"]["eintraege"][-1]["pfad"], "d29.txt")

    def test_token_mit_falschen_rechten(self):
        os.chmod(self.token, 0o644)
        self.assertFalse(self.v.senden(eintraege(1)))
        self.assertEqual(self.api.anfragen, [])

    def test_ipv6(self):
        try:
            api6 = FakeApi(ipv6=True)
        except OSError:
            self.skipTest("kein IPv6 auf diesem Rechner")
        self.addCleanup(api6.stop)
        v = zs.Versand(api6.url, self.token, self.puffer, uhr=self.uhr, timeout=5)
        self.assertTrue(v.senden(eintraege(1)))
        self.assertEqual(len(api6.anfragen), 1)


# ─── Ganzer Sammler (ohne journalctl) ─────────────────────────────────
class SammlerTest(unittest.TestCase):
    def test_nextcloud_ende_zu_ende_mit_neustart(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        api = FakeApi()
        self.addCleanup(api.stop)
        token = os.path.join(d, "token")
        with open(token, "w") as f:
            f.write("geheim-geheim-geheim")
        os.chmod(token, 0o600)
        k = {"modus": "nextcloud", "api_url": api.url, "token_datei": token, "zustand_dir": os.path.join(d, "z"),
             "intervall": 30, "fenster": 60, "puffer_max": 1 << 20, "facility": 21, "prefix_felder": 4,
             "ausgeschlossen": ["profiles"], "audit_log": os.path.join(d, "audit.log"), "freigaben": {}}
        uhr = Uhr()
        s = zs.Sammler(k, uhr=uhr)
        s.verarbeiten([nc('File with id "1" created: "/anna/files/a.odt"'),
                       nc('File with id "1" written to: "/anna/files/a.odt"'),
                       nc('Login successful: "anna"')])
        s.takt(erzwingen=False)  # Login sofort im Ausgang, Datei noch offen
        self.assertEqual(len(s.ausgang), 1)
        s.speichern()
        # «Neustart»: offene Gruppe kommt aus dem Zustand zurück
        s2 = zs.Sammler(k, uhr=uhr)
        s2.verarbeiten([nc('File with id "1" written to: "/anna/files/a.odt"')])
        s2.takt(erzwingen=True)
        body = api.anfragen[-1]["body"]
        aktionen = sorted((e["aktion"], e.get("anzahl", 1)) for e in body["eintraege"])
        self.assertEqual(aktionen, [("angelegt", 3), ("anmeldung", 1)])


if __name__ == "__main__":
    unittest.main()
