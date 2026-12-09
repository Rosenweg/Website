"""VPN der geteilten Telefone ausser Haus (wg-control), ohne Telefon und ohne wg-control.

Ablauf: Telefon meldet seinen Schluessel -> Zugang im Netz RK-Clients -> Anmelden stellt ins
Haus der Person um -> Abmelden zurueck -> Technik sperrt -> Telefon bekommt keinen Zugang mehr
-> freigeben -> neuer Zugang.

Laufen lassen: cd pbx/api && python3 -m unittest test_vpn -v
"""
import base64
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ["PBX_DB_PATH"] = os.path.join(_tmp, "pbx-vpn.sqlite")
os.environ["PBX_WG_CONTROL_URL"] = "http://wg.test:3001"
os.environ["PBX_WG_CONTROL_TOKEN"] = "w" * 40
os.environ["PBX_SHARED_SECRET"] = "agi-geheimnis"

import app as pbx  # noqa: E402
import db  # noqa: E402

TECHNIK = {"email": "technik@example.org", "name": "Technik Person", "groups": ["Technik"]}
GERAET = {"Authorization": "Basic " + base64.b64encode(b"2003:geheim-2003").decode()}
PUB = base64.b64encode(bytes(range(32))).decode()
KONFIG = "\n".join(["[Interface]", "PrivateKey = %PRIVATKEY%", "Address = 192.168.2.17/32", "DNS = 100.64.2.1", "",
                    "[Peer]", "PublicKey = " + base64.b64encode(b"S" * 32).decode(),
                    "PresharedKey = " + base64.b64encode(b"P" * 32).decode(),
                    "AllowedIPs = 100.64.0.0/16, 192.168.2.0/24", "Endpoint = vpn.example:51830",
                    "PersistentKeepalive = 25", ""])


class VpnTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        conn = db.connect()
        try:
            conn.execute("INSERT OR IGNORE INTO sip_extensions (ext, name, secret, context, client) VALUES (?,?,?,?,?)",
                         ("2003", "Rosenweg Test-Telefon", "geheim-2003", "geteilt", "android-sip"))
            for netz, vlan in (("RK-Clients", 9), ("RW9-Clients", 99)):
                conn.execute("INSERT OR IGNORE INTO telefon_wlan (netz, vlan, passwort) VALUES (?,?,?)",
                             (netz, vlan, "x" * 12))
            conn.commit()
        finally:
            conn.close()

    def setUp(self):
        self.c = pbx.app.test_client()
        self.aufrufe = []
        self.peers = {}
        self.nr = 0
        pbx._VPN_MERK["peers"] = (0.0, None)
        conn = db.connect()
        try:
            conn.execute("DELETE FROM telefon_vpn")
            conn.execute("DELETE FROM telefon_sitzungen")
            conn.commit()
        finally:
            conn.close()

        def wg(methode, pfad, daten=None, timeout=5):
            self.aufrufe.append((methode, pfad, daten))
            if methode == "POST" and pfad == "/peers":
                if any(p["public_key"] == daten["public_key"] for p in self.peers.values()):
                    return 409, {"error": "public_key schon vergeben"}
                self.nr += 1
                pid = f"peer-{self.nr}"
                self.peers[pid] = {"id": pid, "name": daten["name"], "vlan": daten["vlan"],
                                   "public_key": daten["public_key"], "latest_handshake": None}
                return 200, {**self.peers[pid], "assigned_ip": "192.168.2.17", "config": KONFIG}
            if methode == "GET" and pfad == "/peers":
                return 200, {"peers": list(self.peers.values())}
            pid = pfad.rsplit("/", 1)[-1]
            if pid not in self.peers:
                return 404, {"error": "not found"}
            if methode == "PATCH":
                self.peers[pid]["vlan"] = daten["vlan"]
                return 200, self.peers[pid]
            if methode == "DELETE":
                del self.peers[pid]
                return 200, {"ok": True}
            return 404, {}

        # app ist in der CI schon von einem anderen Test geladen (ohne PBX_WG_CONTROL_URL)
        for p in (mock.patch.object(pbx, "WG_CONTROL_URL", "http://wg.test:3001"),
                  mock.patch.object(pbx, "_wg", wg),
                  mock.patch.object(pbx, "require_admin", lambda: (TECHNIK, None)),
                  mock.patch.object(pbx, "_nummer_der_person", lambda conn, email, name: "309093"),
                  mock.patch.object(pbx.ami, "registered_aors", lambda: set())):
            p.start()
            self.addCleanup(p.stop)

    def status(self):
        return self.c.get("/api/telefon/status", headers=GERAET).get_json()

    def sitzung(self, an):
        conn = db.connect()
        try:
            if an:
                conn.execute("INSERT INTO telefon_sitzungen (ext, user_id, email, name, gruppen) VALUES (?,?,?,?,?)",
                             ("2003", "u1", "person@example.org", "Person", "[]"))
            else:
                pbx._telefon_abmelden(conn, "2003", "test")
            conn.commit()
        finally:
            conn.close()

    def test_ablauf(self):
        self.assertEqual(self.status()["vpn"], {"stand": "neu"})
        r = self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": PUB})
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertEqual((d["stand"], d["adresse"], d["ziele"], d["endpoint"], d["vlan"]),
                         ("bereit", "192.168.2.17/32", "100.64.0.0/16, 192.168.2.0/24", "vpn.example:51830", 9))
        self.assertTrue(d["psk"] and d["peer_public"])
        self.assertEqual(r.headers["Cache-Control"], "no-store")
        self.assertEqual(self.aufrufe[-1][2]["allowed_ips"], "100.64.0.0/16")
        self.assertEqual(self.status()["vpn"], {"stand": "bereit", "pubkey": PUB, "vlan": 9})
        # der Preshared Key steht nicht in der Datenbank
        conn = db.connect()
        try:
            zeile = dict(conn.execute("SELECT * FROM telefon_vpn WHERE ext = '2003'").fetchone())
        finally:
            conn.close()
        self.assertNotIn(d["psk"], [str(x) for x in zeile.values()])

        # Anmelden: ins Haus der Person (309093 -> RW9-Clients, VLAN 99); der Status gleicht ab
        self.sitzung(True)
        self.assertEqual(self.status()["vpn"]["vlan"], 99)
        self.assertEqual(self.peers["peer-1"]["vlan"], 99)
        # Abmelden: sofort zurueck, ohne dass das Telefon nachfragt
        self.sitzung(False)
        self.assertEqual(self.peers["peer-1"]["vlan"], 9)

        # zu schnell nochmals: abgelehnt, Zugang bleibt
        self.assertEqual(self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": PUB}).status_code, 429)
        self.assertIn("peer-1", self.peers)

    def test_sperren_und_freigeben(self):
        self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": PUB})
        r = self.c.post("/api/telefon/2003/vpn", json={"aktion": "sperren"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.peers, {})
        self.assertEqual(self.status()["vpn"], {"stand": "gesperrt"})
        self.assertEqual(self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": PUB}).status_code, 403)
        u = self.c.get("/api/pbx/smartphones").get_json()
        self.assertEqual([t["vpn"]["stand"] for t in u["telefone"] if t["ext"] == "2003"], ["gesperrt"])
        self.c.post("/api/telefon/2003/vpn", json={"aktion": "freigeben"})
        self.assertEqual(self.status()["vpn"], {"stand": "neu"})
        self.assertEqual(self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": PUB}).status_code, 200)
        u = self.c.get("/api/pbx/smartphones").get_json()
        v = [t["vpn"] for t in u["telefone"] if t["ext"] == "2003"][0]
        self.assertEqual((v["stand"], v["netz"], v["vlan"], v["verbunden"]), ("bereit", "RK-Clients", 9, False))

    def test_alter_zugang_mit_demselben_schluessel(self):
        # wg-control hat noch einen Zugang dieses Telefons, die Anlage kennt ihn nicht mehr
        self.peers["alt"] = {"id": "alt", "name": "Telefon 2003", "vlan": 9, "public_key": PUB}
        r = self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": PUB})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(list(self.peers), ["peer-1"])

    def test_wg_control_weg(self):
        self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": PUB})
        self.peers.clear()
        self.sitzung(True)   # PATCH -> 404: Telefon soll neu melden
        self.assertEqual(self.status()["vpn"], {"stand": "neu"})

    def test_nur_ausgewaehlte_nebenstellen(self):
        """PBX_VPN_NUR: beim Einfuehren nennt der Status das VPN nur diesen Telefonen."""
        conn = db.connect()
        try:
            with mock.patch.object(pbx, "VPN_NUR", {"2103"}):
                self.assertIsNone(pbx._vpn_status(conn, "2003"))
            with mock.patch.object(pbx, "VPN_NUR", {"2003"}):
                self.assertIsNotNone(pbx._vpn_status(conn, "2003"))
        finally:
            conn.close()

    def test_nur_ausgewaehlte_bekommen_zugang(self):
        """PBX_VPN_NUR gilt auch beim Holen des Zugangs, nicht nur in der Statusanzeige."""
        with mock.patch.object(pbx, "VPN_NUR", {"2103"}):
            r = self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": PUB})
            self.assertEqual(r.status_code, 404)
            self.assertEqual(self.peers, {})
        with mock.patch.object(pbx, "VPN_NUR", {"2003"}):
            self.assertEqual(self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": PUB}).status_code, 200)

    def test_schluessel_ungueltig(self):
        self.assertEqual(self.c.post("/api/telefon/vpn", headers=GERAET, json={"pubkey": "kurz"}).status_code, 400)
        self.assertEqual(self.c.post("/api/telefon/vpn", json={"pubkey": PUB}).status_code, 401)


if __name__ == "__main__":
    unittest.main()
