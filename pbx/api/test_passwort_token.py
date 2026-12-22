"""Rosenweg Passwort auf geteilten Telefonen (Etappe 3e): Token der Anlage fuer den
Passwortmanager (POST /api/telefon/passwort-token, Rosenweg Geraet "passwort_token").

Laufen lassen: cd pbx/api && python3 -m unittest test_passwort_token -v
"""
import base64
import hashlib
import hmac
import json
import os
import tempfile
import time
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ["PBX_DB_PATH"] = os.path.join(_tmp, "pbx.sqlite")

import app as pbx  # noqa: E402
import db  # noqa: E402


def _b64json(teil):
    return json.loads(base64.urlsafe_b64decode(teil + "=" * (-len(teil) % 4)))


def _basic(ext, secret):
    return {"Authorization": "Basic " + base64.b64encode(f"{ext}:{secret}".encode()).decode()}


class PasswortTokenTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        conn = db.connect()
        try:
            conn.execute("INSERT OR REPLACE INTO sip_extensions (ext, name, secret, context) VALUES ('2099', 'Test', 'geheim', 'geteilt')")
            conn.execute("INSERT OR REPLACE INTO sip_extensions (ext, name, secret, context) VALUES ('2091', 'Leer', 'geheim2', 'geteilt')")
            conn.execute("INSERT OR REPLACE INTO telefon_sitzungen (ext, user_id, email, name) VALUES "
                         "('2099', '7', 'anna@example.org', 'Anna Beispiel')")
            conn.commit()
        finally:
            conn.close()

    def setUp(self):
        self.client = pbx.app.test_client()

    def _holen(self, ext="2099", secret="geheim", paket="ch.rosenweg4303.passwort", geheimnis="pw-geheimnis"):
        with mock.patch.object(pbx, "PASSWORT_ANLAGE_SECRET", geheimnis):
            return self.client.post("/api/telefon/passwort-token", json={"paket": paket}, headers=_basic(ext, secret))

    def test_token_fuer_die_angemeldete_person(self):
        vorher = int(time.time())
        r = self._holen()
        self.assertEqual(r.status_code, 200, r.get_json())
        j = r.get_json()
        kopf, inhalt, sig = j["token"].split(".")
        soll = base64.urlsafe_b64encode(hmac.new(b"pw-geheimnis", f"{kopf}.{inhalt}".encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
        self.assertEqual(sig, soll)
        self.assertEqual(_b64json(kopf)["alg"], "HS256")
        d = _b64json(inhalt)
        self.assertEqual((d["iss"], d["aud"], d["paket"]), ("rosenweg-anlage", "rosenweg-passwort", "ch.rosenweg4303.passwort"))
        self.assertEqual((d["email"], d["name"], d["ext"]), ("anna@example.org", "Anna Beispiel", "2099"))
        self.assertEqual(d["exp"] - d["iat"], pbx.PASSWORT_TOKEN_S)
        self.assertLessEqual(pbx.PASSWORT_TOKEN_S, 600)  # der Passwortmanager nimmt hoechstens 600 s
        self.assertGreaterEqual(d["iat"], vorher)
        self.assertEqual(j["bis"], d["exp"] * 1000)
        self.assertEqual(j["sitzung"], d["sitzung"])
        self.assertEqual(len(d["jti"]), 32)
        # nicht das Portal-Token der Haupt-API
        self.assertNotIn("methode", d)

    def test_nur_fuer_rosenweg_passwort(self):
        r = self._holen(paket="ch.rosenweg4303.salz")
        self.assertEqual(r.status_code, 403)

    def test_niemand_angemeldet_409(self):
        r = self._holen(ext="2091", secret="geheim2")
        self.assertEqual(r.status_code, 409)
        self.assertTrue(r.get_json()["nicht_angemeldet"])

    def test_falscher_geraetezugang_401(self):
        r = self._holen(secret="falsch")
        self.assertEqual(r.status_code, 401)

    def test_ohne_geheimnis_503(self):
        r = self._holen(geheimnis="")
        self.assertEqual(r.status_code, 503)

    def test_eigener_schluessel_nicht_der_des_portals(self):
        with mock.patch.object(pbx, "PORTAL_ANLAGE_SECRET", "portal-geheimnis"):
            r = self._holen(geheimnis="pw-geheimnis")
        kopf, inhalt, sig = r.get_json()["token"].split(".")
        portal = base64.urlsafe_b64encode(hmac.new(b"portal-geheimnis", f"{kopf}.{inhalt}".encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
        self.assertNotEqual(sig, portal)


if __name__ == "__main__":
    unittest.main()
