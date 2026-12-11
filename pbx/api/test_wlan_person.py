"""Eigene WLANs der Person fuer geteilte Telefone ausser Haus (Entscheid 11.12.2026).

GET/POST/DELETE /api/telefon/wlan/person (Geraetezugang, Person der Sitzung).

Laufen lassen: cd pbx/api && python3 -m unittest test_wlan_person -v
"""
import base64
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ.setdefault("PBX_DB_PATH", os.path.join(_tmp, "pbx.sqlite"))

from cryptography.fernet import Fernet  # noqa: E402

import app as pbx  # noqa: E402
import db  # noqa: E402

ANNA = "anna.wl@example.org"
BERT = "bert.wl@example.org"
URL = "/api/telefon/wlan/person"


def _basic(ext, secret=None):
    return {"Authorization": "Basic " + base64.b64encode(f"{ext}:{secret or 'geheim' + ext}".encode()).decode()}


class WlanPersonTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        conn = db.connect()
        try:
            for ext, ctx in (("2301", "geteilt"), ("2302", "geteilt"), ("2303", "geteilt"), ("2399", "internal")):
                conn.execute("INSERT OR REPLACE INTO sip_extensions (ext, name, secret, context) VALUES (?,?,?,?)",
                             (ext, "Telefon " + ext, "geheim" + ext, ctx))
            conn.commit()
        finally:
            conn.close()

    def setUp(self):
        self.c = pbx.app.test_client()
        p = mock.patch.dict(os.environ, {"PBX_PIN_KEY": Fernet.generate_key().decode()})
        p.start()
        self.addCleanup(p.stop)
        conn = db.connect()
        try:
            conn.execute("DELETE FROM telefon_sitzungen WHERE ext IN ('2301','2302','2303','2399')")
            conn.execute("DELETE FROM telefon_wlan_person")
            conn.execute("INSERT INTO telefon_sitzungen (ext, email, name, gruppen) VALUES ('2301', ?, 'Anna', '[]')",
                         (ANNA,))
            conn.execute("INSERT INTO telefon_sitzungen (ext, email, name, gruppen) VALUES ('2302', ?, 'Bert', '[]')",
                         (BERT,))
            conn.commit()
        finally:
            conn.close()

    def post(self, ext, **d):
        return self.c.post(URL, json=d, headers=_basic(ext))

    def liste(self, ext):
        return self.c.get(URL, headers=_basic(ext))

    def test_speichern_holen_folgt_der_person(self):
        r = self.post("2301", ssid="Zuhause Anna", passwort="geheim123", sicherheit="wpa")
        self.assertEqual(r.status_code, 200, r.get_json())
        self.assertEqual(self.liste("2301").get_json()["wlans"],
                         [{"ssid": "Zuhause Anna", "passwort": "geheim123", "sicherheit": "wpa"}])
        self.assertEqual(self.liste("2302").get_json()["wlans"], [])
        # Anna meldet sich an einem anderen Telefon an: ihr WLAN kommt mit
        conn = db.connect()
        try:
            conn.execute("DELETE FROM telefon_sitzungen WHERE ext = '2301'")
            conn.execute("INSERT INTO telefon_sitzungen (ext, email, name, gruppen) VALUES ('2303', ?, 'Anna', '[]')",
                         (ANNA.upper(),))
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(self.liste("2303").get_json()["wlans"][0]["ssid"], "Zuhause Anna")
        self.assertEqual(self.liste("2301").status_code, 409)

    def test_passwort_verschluesselt(self):
        self.post("2301", ssid="Netz", passwort="klartext-pw")
        conn = db.connect()
        try:
            r = conn.execute("SELECT pw_enc, sicherheit FROM telefon_wlan_person").fetchone()
        finally:
            conn.close()
        self.assertNotIn("klartext-pw", r["pw_enc"])
        self.assertEqual(r["sicherheit"], "wpa")

    def test_offen_und_ersetzen(self):
        self.assertEqual(self.post("2301", ssid="Cafe", sicherheit="offen").status_code, 200)
        self.assertEqual(self.post("2301", ssid="Cafe", passwort="jetztmitpw").status_code, 200)
        w = self.liste("2301").get_json()["wlans"]
        self.assertEqual(w, [{"ssid": "Cafe", "passwort": "jetztmitpw", "sicherheit": "wpa"}])

    def test_pruefungen(self):
        for d in ({"ssid": "", "passwort": "12345678"}, {"ssid": "x" * 33, "passwort": "12345678"},
                  {"ssid": "a", "passwort": "kurz"}, {"ssid": "a", "passwort": "x" * 64},
                  {"ssid": "a", "passwort": "12345678", "sicherheit": "offen"},
                  {"ssid": "a", "sicherheit": "wep"}, {"ssid": "Rosenweg", "passwort": "12345678"}):
            self.assertEqual(self.post("2301", **d).status_code, 400, d)

    def test_hoechstens_zehn(self):
        for i in range(pbx.WLAN_PERSON_MAX):
            self.assertEqual(self.post("2301", ssid=f"N{i}", passwort="12345678").status_code, 200)
        self.assertEqual(self.post("2301", ssid="zuviel", passwort="12345678").status_code, 400)
        self.assertEqual(self.post("2301", ssid="N3", passwort="87654321").status_code, 200)

    def test_loeschen(self):
        self.post("2301", ssid="Weg", passwort="12345678")
        self.post("2301", ssid="Bleibt", passwort="12345678")
        r = self.c.delete(URL + "?ssid=Weg", headers=_basic("2301"))
        self.assertEqual(r.status_code, 200)
        self.assertEqual([w["ssid"] for w in self.liste("2301").get_json()["wlans"]], ["Bleibt"])

    def test_zugang(self):
        self.assertEqual(self.liste("2303").status_code, 409)                       # niemand angemeldet
        self.assertEqual(self.c.get(URL, headers=_basic("2301", "falsch")).status_code, 401)
        self.assertEqual(self.c.get(URL, headers=_basic("2399")).status_code, 401)   # keine geteilte Nebenstelle
        self.assertEqual(self.c.get(URL).status_code, 401)
        with mock.patch.dict(os.environ, {"PBX_PIN_KEY": ""}):
            self.assertEqual(self.liste("2301").status_code, 503)

    def test_person_loeschen_nimmt_wlans_mit(self):
        self.post("2301", ssid="Netz", passwort="12345678")
        conn = db.connect()
        try:
            d = pbx._loeschen_daten(conn, ANNA, {})
        finally:
            conn.close()
        self.assertEqual(d["telefon_wlan_person"], 1)


if __name__ == "__main__":
    unittest.main()
