#!/usr/bin/env python3
"""Messung vom Rosenweg ins Internet mit iperf3 (CT 146), fuer die Web-Version von Rosenweg ISP.

Nur die Kern-API ruft diesen Dienst (Bearer-Token, api/routes/internet-messung.js):

  GET    /messung          Stand der laufenden bzw. letzten Messung
  POST   /messung          Messung starten; laeuft schon eine oder ist die letzte noch frisch,
                           kommt deren Stand zurueck (neu: false)
  DELETE /messung/<lauf>   abbrechen; <lauf> bekommt nur, wer gestartet hat

Ziele und Ports stehen fest in ORTE. Aus der Anfrage wird nie etwas an iperf3 weitergereicht.
Es laeuft immer hoechstens ein iperf3. Nur Standardbibliothek.
"""
import hmac
import json
import os
import random
import secrets
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import NamedTuple

SEKUNDEN = 5          # Messdauer je Richtung
ANLAUF = 1            # Sekunde davor, zaehlt nicht (TCP-Anlauf)
STROEME = 4           # Obergrenze paralleler Stroeme
VERBINDEN_MS = 3000   # Verbindungsaufbau je Versuch
LAUF_LIMIT = 20       # Sekunden je iperf3-Aufruf, danach wird er beendet
ORT_LIMIT = 60        # Sekunden je Ort, danach kein neuer Versuch
PORTS_JE_ZIEL = 10    # Versuche je Ziel und IP-Version
FRISCH = 10 * 60      # so lange gilt ein Ergebnis, bevor neu gemessen wird
PAUSE = 60            # Mindestabstand nach Abbruch oder ganz ohne Ergebnis


class Ziel(NamedTuple):
    host: str
    von: int
    bis: int


# Stefan, 27.12.2026: je Ort zuerst das erste Ziel, dann das zweite. Dieselbe Liste wie in der App.
ORTE = (
    ("frankfurt", "Frankfurt", (Ziel("fra.speedtest.clouvider.net", 5200, 5209), Ziel("speedtest.fra1.de.leaseweb.net", 5201, 5210))),
    ("amsterdam", "Amsterdam", (Ziel("ams.speedtest.clouvider.net", 5200, 5209), Ziel("speedtest.ams1.nl.leaseweb.net", 5201, 5210))),
    ("london", "London", (Ziel("lon.speedtest.clouvider.net", 5200, 5209), Ziel("speedtest.lon1.uk.leaseweb.net", 5202, 5210))),
    ("paris", "Paris", (Ziel("ping.online.net", 5200, 5209), Ziel("iperf3.moji.fr", 5200, 5240))),
    ("usa-ost", "USA Ostküste", (Ziel("nyc.speedtest.clouvider.net", 5200, 5209), Ziel("speedtest.wdc2.us.leaseweb.net", 5201, 5210))),
)

GEMESSEN, BESETZT, NICHT_ERREICHBAR, ABGEBROCHEN = "gemessen", "besetzt", "nicht_erreichbar", "abgebrochen"
PORT_ZU = "port_zu"   # nur dieser Port: der naechste kann gehen


def befehl(ziel, port, ip, hinunter, programm="iperf3"):
    """Aufruf von iperf3; alle Werte stammen aus den Konstanten oben."""
    b = [programm, "-c", ziel.host, "-p", str(port), f"-{ip}", "-J", "-t", str(SEKUNDEN), "-O", str(ANLAUF),
         "-P", str(STROEME), "--connect-timeout", str(VERBINDEN_MS)]
    return b + ["-R"] if hinunter else b


def auswerten(text):
    """JSON von iperf3 -> (stand, mbit, ping_ms). Ohne brauchbare Zahl nie ein Messwert, auch keine 0."""
    try:
        d = json.loads(text)
        fehler = str(d.get("error") or "").lower()
        if not fehler:
            ende = d["end"]
            bps = float(ende["sum_received"]["bits_per_second"])   # beim Empfaenger angekommen
            if not bps > 0:
                return PORT_ZU, None, None
            rtts = [s["sender"].get("min_rtt") or 0 for s in ende.get("streams", []) if "sender" in s]
            rtts = [r for r in rtts if r > 0]
            return GEMESSEN, round(bps / 1e6, 1), round(min(rtts) / 1000, 1) if rtts else None
    except (ValueError, KeyError, TypeError, AttributeError):
        return PORT_ZU, None, None
    if "busy" in fehler:
        return BESETZT, None, None
    # «unable to connect to server …: <Grund>». Abgelehnt = nur dieser Port. Alles andere (Zeit
    # abgelaufen, kein Weg, Name ohne Adresse – iperf3 nennt dafuer irrefuehrende Gruende) = ganzes Ziel.
    if "unable to connect" in fehler and "refused" not in fehler:
        return NICHT_ERREICHBAR, None, None
    return PORT_ZU, None, None


def beenden(p):
    """Prozessgruppe sicher beenden: erst TERM, nach 2 s KILL."""
    for sig, warten in ((signal.SIGTERM, 2), (signal.SIGKILL, 5)):
        try:
            os.killpg(p.pid, sig)
        except ProcessLookupError:
            pass
        try:
            p.communicate(timeout=warten)
            return
        except subprocess.TimeoutExpired:
            continue


def iperf_lauf(ziel, port, ip, hinunter, halt, programm="iperf3", limit=LAUF_LIMIT):
    """Ein iperf3-Aufruf mit Zeitlimit; [halt] (Event) bricht sofort ab."""
    p = subprocess.Popen(befehl(ziel, port, ip, hinunter, programm), stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True,
                         env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"})   # ohne das Token
    schluss = time.monotonic() + limit
    try:
        while True:
            try:
                aus, _ = p.communicate(timeout=0.2)
                return auswerten(aus)
            except subprocess.TimeoutExpired:
                if halt.is_set():
                    return ABGEBROCHEN, None, None
                if time.monotonic() > schluss:
                    return NICHT_ERREICHBAR, None, None
    finally:
        if p.poll() is None:
            beenden(p)


def richtung_messen(ziele, hinunter, halt, lauf, schluss, zuerst=None):
    """Sucht ein freies Ziel: IPv6 vor IPv4, Ziel 1 vor Ziel 2, je Ziel Port um Port.

    Gibt (ergebnis, ping_ms, treffer) zurueck; treffer = (ziel, port, ip) fuer die zweite Richtung.
    Ein besetztes Ziel wird ueber IPv4 nicht nochmals gefragt: es ist derselbe Server.
    """
    besetzt = set()
    folge = [(z, ip) for ip in (6, 4) for z in ziele]
    if zuerst:
        folge.sort(key=lambda f: f != (zuerst[0], zuerst[2]))
    for ziel, ip in folge:
        if ziel in besetzt:
            continue
        ports = list(range(ziel.von, ziel.bis + 1))
        start = random.randrange(len(ports))
        ports = ports[start:] + ports[:start]
        if zuerst and (ziel, ip) == (zuerst[0], zuerst[2]):
            ports.remove(zuerst[1])
            ports.insert(0, zuerst[1])
        for port in ports[:PORTS_JE_ZIEL]:
            if halt.is_set():
                return {"stand": ABGEBROCHEN}, None, None
            if time.monotonic() > schluss:
                return {"stand": BESETZT if besetzt else NICHT_ERREICHBAR}, None, None
            stand, mbit, ping = lauf(ziel, port, ip, hinunter, halt)
            if stand == GEMESSEN:
                return {"stand": stand, "mbit": mbit, "ip": ip, "ziel": ziel.host}, ping, (ziel, port, ip)
            if stand == ABGEBROCHEN:
                return {"stand": ABGEBROCHEN}, None, None
            if stand == BESETZT:
                besetzt.add(ziel)
            elif stand == NICHT_ERREICHBAR:
                break
    return {"stand": BESETZT if besetzt else NICHT_ERREICHBAR}, None, None


def iso(t):
    return None if t is None else datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


class Messung:
    """Haelt den Stand und sorgt dafuer, dass hoechstens eine Messung laeuft."""

    def __init__(self, lauf=iperf_lauf, orte=ORTE, uhr=time.time):
        self._lauf, self._orte, self._uhr = lauf, orte, uhr
        self._schloss = threading.Lock()
        self._halt = threading.Event()
        self._faden = None
        self._id = None
        self._neue_ab = 0
        self._d = {"stand": "bereit", "begonnen": None, "beendet": None, "orte": self._leer()}

    def _leer(self):
        return [{"id": i, "name": n, "ping_ms": None, "download": {"stand": "offen"}, "upload": {"stand": "offen"}} for i, n, _ in self._orte]

    def _sicht(self):
        d = self._d
        return {
            "stand": d["stand"], "begonnen": iso(d["begonnen"]), "beendet": iso(d["beendet"]),
            "neue_ab": iso(self._neue_ab) if d["stand"] != "laeuft" and self._neue_ab > self._uhr() else None,
            "orte": [{**o, "download": dict(o["download"]), "upload": dict(o["upload"])} for o in d["orte"]],
        }

    def stand(self):
        with self._schloss:
            return self._sicht()

    def starten(self):
        with self._schloss:
            if self._d["stand"] == "laeuft" or self._neue_ab > self._uhr():
                return {**self._sicht(), "neu": False}
            self._halt = threading.Event()
            self._id = secrets.token_urlsafe(16)
            self._d = {"stand": "laeuft", "begonnen": self._uhr(), "beendet": None, "orte": self._leer()}
            self._faden = threading.Thread(target=self._messen, args=(self._halt, self._d), daemon=True)
            self._faden.start()
            return {**self._sicht(), "neu": True, "lauf": self._id}

    def abbrechen(self, lauf):
        with self._schloss:
            if self._d["stand"] != "laeuft" or not self._id or not hmac.compare_digest(self._id.encode(), lauf.encode()):
                return False
            self._halt.set()
            return True

    def beenden(self):
        self._halt.set()
        if self._faden:
            self._faden.join(10)

    def _setzen(self, ort, **werte):
        with self._schloss:
            ort.update(werte)

    def _messen(self, halt, d):
        try:
            for ort, (_, _, ziele) in zip(d["orte"], self._orte):
                if halt.is_set():
                    break
                schluss = time.monotonic() + ORT_LIMIT
                self._setzen(ort, download={"stand": "laeuft"})
                runter, _, treffer = richtung_messen(ziele, True, halt, self._lauf, schluss)
                if treffer is None:   # nichts frei bzw. erreichbar: den Upload gar nicht erst suchen
                    self._setzen(ort, download=runter, upload=dict(runter))
                    continue
                self._setzen(ort, download=runter, upload={"stand": "laeuft"})
                rauf, ping, _ = richtung_messen(ziele, False, halt, self._lauf, schluss, treffer)
                self._setzen(ort, upload=rauf, ping_ms=ping)
        except Exception as e:   # noqa: BLE001 - der Stand darf nie auf «laeuft» stehen bleiben
            print(f"Messung: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
        finally:
            with self._schloss:
                for ort in d["orte"]:
                    for r in ("download", "upload"):
                        if ort[r]["stand"] in ("offen", "laeuft"):
                            ort[r] = {"stand": ABGEBROCHEN}
                d["beendet"] = self._uhr()
                d["stand"] = "abgebrochen" if halt.is_set() else "fertig"
                etwas = any(o["download"]["stand"] == GEMESSEN for o in d["orte"])
                self._neue_ab = d["beendet"] + (FRISCH if etwas and not halt.is_set() else PAUSE)


def behandler(messung, token):
    class H(BaseHTTPRequestHandler):
        timeout = 10
        server_version = "messdienst"
        sys_version = ""

        def _antwort(self, code, daten):
            k = json.dumps(daten, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(k)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(k)

        def _darf(self):
            if hmac.compare_digest((self.headers.get("Authorization") or "").encode(), f"Bearer {token}".encode()):
                return True
            self._antwort(401, {"error": "Nicht erlaubt"})
            return False

        def do_GET(self):
            if self._darf():
                self._antwort(*((200, messung.stand()) if self.path == "/messung" else (404, {"error": "Unbekannt"})))

        def do_POST(self):
            if self._darf():
                self._antwort(*((200, messung.starten()) if self.path == "/messung" else (404, {"error": "Unbekannt"})))

        def do_DELETE(self):
            if not self._darf():
                return
            vor, _, lauf = self.path.rpartition("/")
            if vor == "/messung" and messung.abbrechen(lauf):
                self._antwort(200, {"ok": True})
            else:
                self._antwort(404, {"error": "Diese Messung läuft nicht mehr"})

        def log_message(self, *_):   # kein Zugriffslog
            pass

    return H


def main():
    token = os.environ.get("MESSDIENST_TOKEN", "")
    if len(token) < 32:
        sys.exit("MESSDIENST_TOKEN fehlt oder ist kürzer als 32 Zeichen")
    messung = Messung()
    server = ThreadingHTTPServer((os.environ.get("MESSDIENST_ADRESSE", "127.0.0.1"), int(os.environ.get("MESSDIENST_PORT", "8098"))), behandler(messung, token))
    server.daemon_threads = True

    def schluss(*_):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, schluss)
    signal.signal(signal.SIGINT, schluss)
    server.serve_forever()
    messung.beenden()


if __name__ == "__main__":
    main()
