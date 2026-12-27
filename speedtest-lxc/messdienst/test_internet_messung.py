"""python3 -m unittest speedtest-lxc/messdienst/test_internet_messung.py -v (ohne Netz, ohne iperf3)"""
import json
import os
import socket
import stat
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import internet_messung as im  # noqa: E402

A, B = im.Ziel("a.example.org", 5200, 5202), im.Ziel("b.example.org", 5201, 5202)
TOKEN = "t" * 40
KEIN_ANSCHLUSS = "unable to connect to server - server may have stopped running or use a different port, firewall issue, etc.: "


def gut(mbit=100.0, ping=8.0):
    return im.GEMESSEN, mbit, ping


def warten(bedingung, sek=5):
    ende = time.monotonic() + sek
    while not bedingung():
        if time.monotonic() > ende:
            raise AssertionError("Zeit abgelaufen")
        time.sleep(0.01)


class Auswerten(unittest.TestCase):
    def test_messwert_beim_empfaenger_und_kleinste_rtt(self):
        t = json.dumps({"end": {"streams": [{"sender": {"min_rtt": 9100}}, {"sender": {"min_rtt": 8800}}],
                                "sum_sent": {"bits_per_second": 9e8}, "sum_received": {"bits_per_second": 812_340_000.5}}})
        self.assertEqual(im.auswerten(t), (im.GEMESSEN, 812.3, 8.8))

    def test_nie_eine_falsche_null(self):
        for t in ("", "kein json", "[]", "null", '{"end":{}}', '{"end":{"sum_received":{"bits_per_second":0}}}'):
            self.assertEqual(im.auswerten(t), (im.PORT_ZU, None, None), t)

    def test_fehler(self):
        for text, stand in (("the server is busy running a test. try again later", im.BESETZT),
                            (KEIN_ANSCHLUSS + "Connection refused", im.PORT_ZU),
                            (KEIN_ANSCHLUSS + "Connection timed out", im.NICHT_ERREICHBAR),
                            (KEIN_ANSCHLUSS + "No such file or directory", im.NICHT_ERREICHBAR),
                            ("control socket has closed unexpectedly", im.PORT_ZU)):
            self.assertEqual(im.auswerten(json.dumps({"error": text, "end": {}}))[0], stand, text)


class Suche(unittest.TestCase):
    def suchen(self, antwort, hinunter=True, zuerst=None):
        rufe = []

        def lauf(ziel, port, ip, runter, halt, limit):
            rufe.append((ziel.host[0], port, ip))
            return antwort(ziel, port, ip)
        e, ping, t = im.richtung_messen((A, B), hinunter, threading.Event(), lauf, time.monotonic() + 60, zuerst)
        return e, t, rufe

    def test_ipv6_zuerst(self):
        e, t, rufe = self.suchen(lambda *_: gut())
        self.assertEqual(e, {"stand": "gemessen", "mbit": 100.0, "ip": 6, "ziel": "a.example.org"})
        self.assertEqual(len(rufe), 1)

    def test_besetzt_naechster_port_dann_ziel_2(self):
        e, _, rufe = self.suchen(lambda z, p, ip: gut() if z is B else (im.BESETZT, None, None))
        self.assertEqual(e["ziel"], "b.example.org")
        self.assertEqual(sorted(rufe[:3]), [("a", p, 6) for p in (5200, 5201, 5202)])

    def test_alles_besetzt_ohne_zahl_und_ohne_ipv4_wiederholung(self):
        e, t, rufe = self.suchen(lambda *_: (im.BESETZT, None, None))
        self.assertEqual((e, t), ({"stand": "besetzt"}, None))
        self.assertTrue(all(r[2] == 6 for r in rufe))

    def test_ohne_ipv6_je_ziel_nur_ein_versuch_dann_ipv4(self):
        e, _, rufe = self.suchen(lambda z, p, ip: gut() if ip == 4 else (im.NICHT_ERREICHBAR, None, None))
        self.assertEqual((e["ip"], e["ziel"], len(rufe)), (4, "a.example.org", 3))

    def test_ziel_1_ohne_ipv6_nimmt_ziel_2_mit_ipv6(self):   # New York am 27.12.2026
        e, _, _ = self.suchen(lambda z, p, ip: (im.NICHT_ERREICHBAR, None, None) if (z, ip) == (A, 6) else gut())
        self.assertEqual((e["ip"], e["ziel"]), (6, "b.example.org"))

    def test_zweite_richtung_beim_selben_ziel_und_port(self):
        _, _, rufe = self.suchen(lambda *_: gut(), zuerst=(B, 5202, 4))
        self.assertEqual(rufe, [("b", 5202, 4)])

    def test_zeitlimit_je_ort(self):
        e, _, _ = im.richtung_messen((A,), True, threading.Event(), lambda *_: self.fail("kein Lauf mehr"), time.monotonic() - 1)
        self.assertEqual(e, {"stand": "nicht_erreichbar"})


class Rest(unittest.TestCase):
    def test_rest_der_ortszeit_begrenzt_den_versuch(self):
        limits = []

        def lauf(*_, limit):
            limits.append(limit)
            return gut()
        for rest in (60, 3):
            im.richtung_messen((A,), True, threading.Event(), lauf, time.monotonic() + rest)
        self.assertEqual(limits[0], im.LAUF_LIMIT)
        self.assertTrue(2 < limits[1] <= 3, limits)


class Prozess(unittest.TestCase):
    """iperf_lauf gegen ein Ersatzprogramm, das TERM ignoriert und ein Kind startet."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)

    def programm(self, inhalt):
        p = os.path.join(self.dir.name, "iperf3")
        with open(p, "w") as f:
            f.write("#!/bin/sh\n" + inhalt)
        os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR)
        return p

    def tot(self, pid):
        try:
            with open(f"/proc/{pid}/stat") as f:
                return f.read().rsplit(")", 1)[1].split()[0] == "Z"
        except (FileNotFoundError, ProcessLookupError):
            return True

    def test_zeitlimit_und_abbruch_beenden_auch_kinder(self):
        merk = os.path.join(self.dir.name, "pid")
        prog = self.programm(f"trap '' TERM\nsleep 60 & echo $! > {merk}\nwait\nsleep 60\n")
        for halt_gesetzt, erwartet in ((False, im.NICHT_ERREICHBAR), (True, im.ABGEBROCHEN)):
            halt = threading.Event()
            if halt_gesetzt:
                threading.Timer(0.5, halt.set).start()
            self.assertEqual(im.iperf_lauf(A, 5200, 4, True, halt, prog, limit=30 if halt_gesetzt else 0.5)[0], erwartet)
            with open(merk) as f:
                kind = int(f.read())
            warten(lambda: self.tot(kind))

    def test_aufruf_und_umgebung(self):
        merk = os.path.join(self.dir.name, "ruf")
        os.environ["MESSDIENST_TOKEN"] = "geheim"
        self.addCleanup(os.environ.pop, "MESSDIENST_TOKEN")
        im.iperf_lauf(A, 5201, 6, True, threading.Event(), self.programm(f'echo "$@" > {merk}; env >> {merk}\n'))
        with open(merk) as f:
            t = f.read()
        self.assertTrue(t.startswith("-c a.example.org -p 5201 -6 -J -t 5 -O 1 -P 4 --connect-timeout 3000 -R\n"), t)
        self.assertNotIn("geheim", t)


ORTE = (("x", "X", (A,)), ("y", "Y", (B,)))


class Ablauf(unittest.TestCase):
    def test_ganz_durch_dann_wiederverwenden(self):
        zeit = [1000.0]
        laeufe = []

        def lauf(z, p, ip, runter, halt, limit):
            laeufe.append(runter)
            return gut(900.0 if runter else 400.0, None if runter else 7.5)
        m = im.Messung(lauf, ORTE, lambda: zeit[0])
        erste = m.starten()
        self.assertTrue(erste["neu"] and erste["lauf"])
        warten(lambda: m.stand()["stand"] == "fertig")
        s = m.stand()
        self.assertNotIn("lauf", s)
        self.assertEqual(s["orte"][1]["download"]["mbit"], 900.0)
        self.assertEqual((s["orte"][1]["upload"]["mbit"], s["orte"][1]["ping_ms"]), (400.0, 7.5))
        self.assertEqual(laeufe, [True, False, True, False])
        zweite = m.starten()
        self.assertEqual((zweite["neu"], zweite["stand"], "lauf" in zweite), (False, "fertig", False))
        zeit[0] += im.FRISCH + 1
        self.assertTrue(m.starten()["neu"])

    def test_nur_eine_gleichzeitig_und_abbrechen_nur_mit_kennung(self):
        gleichzeitig, hoechst = [0], [0]

        def lauf(z, p, ip, runter, halt, limit):
            gleichzeitig[0] += 1
            hoechst[0] = max(hoechst[0], gleichzeitig[0])
            halt.wait(5)
            gleichzeitig[0] -= 1
            return im.ABGEBROCHEN, None, None
        m = im.Messung(lauf, ORTE)
        antworten = []
        faeden = [threading.Thread(target=lambda: antworten.append(m.starten())) for _ in range(8)]
        [f.start() for f in faeden]
        [f.join() for f in faeden]
        self.assertEqual(sum(a["neu"] for a in antworten), 1)
        self.assertEqual(sum("lauf" in a for a in antworten), 1)
        self.assertFalse(m.abbrechen("falsch"))
        self.assertFalse(m.abbrechen("ä"))
        self.assertTrue(m.abbrechen(next(a["lauf"] for a in antworten if a["neu"])))
        warten(lambda: m.stand()["stand"] == "abgebrochen")
        self.assertEqual(hoechst[0], 1)
        self.assertTrue(all(o[r] == {"stand": "abgebrochen"} for o in m.stand()["orte"] for r in ("download", "upload")))
        self.assertFalse(m.starten()["neu"])   # Mindestabstand

    def test_abbruch_mit_messwerten_gibt_die_ganze_pause(self):
        zeit = [1000.0]

        def lauf(z, p, ip, runter, halt, limit):
            if runter:
                return gut()
            halt.wait(5)
            return im.ABGEBROCHEN, None, None
        m = im.Messung(lauf, ORTE, lambda: zeit[0])
        kennung = m.starten()["lauf"]
        warten(lambda: m.stand()["orte"][0]["download"]["stand"] == "gemessen")
        m.abbrechen(kennung)
        warten(lambda: m.stand()["stand"] == "abgebrochen")
        zeit[0] += im.PAUSE + 1
        self.assertFalse(m.starten()["neu"])
        zeit[0] += im.FRISCH
        self.assertTrue(m.starten()["neu"])
        m.beenden()

    def test_tagesgrenze_und_neustart(self):
        zeit = [1000.0]
        with tempfile.TemporaryDirectory() as ordner:
            datei = os.path.join(ordner, "stand.json")

            def neu():
                return im.Messung(lambda *_, **__: gut(), ORTE, lambda: zeit[0], datei)
            m = neu()
            for i in range(im.JE_TAG):
                self.assertTrue(m.starten()["neu"], i)
                warten(lambda: m.stand()["stand"] == "fertig")
                if i == 0:   # Neustart in der Pause: Pause und Ergebnis bleiben
                    m = neu()
                    s = m.starten()
                    self.assertEqual((s["neu"], s["tagesgrenze"], s["orte"][0]["download"]["mbit"]), (False, False, 100.0))
                zeit[0] += im.FRISCH + 1
            for m in (m, neu()):
                s = m.starten()
                self.assertEqual((s["neu"], s["tagesgrenze"], s["stand"]), (False, True, "fertig"))
                self.assertEqual(s["neue_ab"], im.iso(1000.0 + im.TAG))
            zeit[0] = 1000.0 + im.TAG + 1   # die aelteste zaehlt nicht mehr
            self.assertTrue(m.starten()["neu"])
            warten(lambda: m.stand()["stand"] == "fertig")

    def test_neustart_mitten_in_der_messung_und_kaputte_datei(self):
        with tempfile.TemporaryDirectory() as ordner:
            datei = os.path.join(ordner, "stand.json")

            def lauf(z, p, ip, runter, halt, limit):
                halt.wait(5)
                return im.ABGEBROCHEN, None, None
            m = im.Messung(lauf, ORTE, datei=datei)
            m.starten()
            s = im.Messung(lauf, ORTE, datei=datei).starten()   # abgestuerzt, neu gestartet
            self.assertEqual((s["neu"], s["stand"]), (False, "bereit"))
            m.beenden()
            for inhalt in ("", "[]", '{"pause_bis": "x"}', '{"pause_bis": 9e99, "starts": [], "ergebnis": 3}'):
                with open(datei, "w") as f:
                    f.write(inhalt)
                self.assertEqual(im.Messung(lauf, ORTE, datei=datei).stand()["stand"], "bereit")
            with open(datei, "w") as f:   # Uhr war verstellt: nicht ewig gesperrt
                json.dump({"pause_bis": 9e11, "starts": [9e11] * 50, "ergebnis": None}, f)
            m = im.Messung(lauf, ORTE, uhr=lambda: 5000.0, datei=datei)
            self.assertEqual((m.stand()["neue_ab"], m.stand()["tagesgrenze"]), (im.iso(5000.0 + im.FRISCH), False))

    def test_fehler_im_lauf_laesst_nichts_haengen(self):
        def lauf(*_, **__):
            raise OSError("iperf3 fehlt")
        m = im.Messung(lauf, ORTE)
        m.starten()
        warten(lambda: m.stand()["stand"] == "fertig")
        self.assertEqual(m.stand()["orte"][0]["download"], {"stand": "abgebrochen"})


class Http(unittest.TestCase):
    def test_token_und_wege(self):
        m = im.Messung(lambda *_, **__: gut(), ORTE)
        s = im.Server(("127.0.0.1", 0), im.behandler(m, TOKEN), "127.0.0.1")
        threading.Thread(target=s.serve_forever, daemon=True).start()
        self.addCleanup(s.server_close)
        self.addCleanup(s.shutdown)

        def ruf(methode, weg, token=TOKEN):
            q = urllib.request.Request(f"http://127.0.0.1:{s.server_port}{weg}", method=methode, headers={"Authorization": f"Bearer {token}"})
            try:
                with urllib.request.urlopen(q, timeout=5) as r:
                    return r.status, json.load(r)
            except urllib.error.HTTPError as e:
                with e:
                    return e.code, json.load(e)
        for methode, weg in (("GET", "/messung"), ("POST", "/messung"), ("DELETE", "/messung/x")):
            self.assertEqual(ruf(methode, weg, "falsch")[0], 401)
        self.assertEqual(m.stand()["stand"], "bereit")
        self.assertEqual(ruf("GET", "/messung")[1]["stand"], "bereit")
        self.assertTrue(ruf("POST", "/messung")[1]["neu"])
        self.assertEqual(ruf("DELETE", "/messung/x")[0], 404)
        self.assertEqual(ruf("POST", "/messung?ziel=boese.example.org")[0], 404)


class Verbindungen(unittest.TestCase):
    def server(self, nur_von):
        s = im.Server(("127.0.0.1", 0), im.behandler(im.Messung(lambda *_, **__: gut(), ORTE), TOKEN), nur_von)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        self.addCleanup(s.server_close)
        self.addCleanup(s.shutdown)
        return s

    def antwort(self, s):
        """Leer, wenn der Dienst ohne Antwort trennt."""
        with socket.create_connection(("127.0.0.1", s.server_port), timeout=5) as c:
            try:
                c.sendall(f"GET /messung HTTP/1.0\r\nAuthorization: Bearer {TOKEN}\r\n\r\n".encode())
                return c.recv(100)
            except (ConnectionResetError, BrokenPipeError):
                return b""

    def test_nur_die_kern_api(self):
        self.assertEqual(im.NUR_VON, "100.64.2.52")
        self.assertEqual(self.antwort(self.server(im.NUR_VON)), b"")
        self.assertIn(b"200", self.antwort(self.server("127.0.0.1")))

    def test_schweigende_verbindungen_sind_begrenzt_und_laufen_ab(self):
        limit = im.ANFRAGE_LIMIT
        im.ANFRAGE_LIMIT = 1
        self.addCleanup(setattr, im, "ANFRAGE_LIMIT", limit)
        s = self.server("127.0.0.1")
        offen = [socket.create_connection(("127.0.0.1", s.server_port)) for _ in range(im.VERBINDUNGEN)]
        try:
            warten(lambda: s._plaetze._value == 0)
            self.assertEqual(self.antwort(s), b"")
            warten(lambda: s._plaetze._value == im.VERBINDUNGEN)
            self.assertIn(b"200", self.antwort(s))
        finally:
            for c in offen:
                c.close()


class Liste(unittest.TestCase):
    def test_fuenf_orte_mit_je_zwei_zielen(self):
        self.assertEqual([o[1] for o in im.ORTE], ["Frankfurt", "Amsterdam", "London", "Paris", "USA Ostküste"])
        self.assertTrue(all(len(o[2]) == 2 for o in im.ORTE))


if __name__ == "__main__":
    unittest.main()
