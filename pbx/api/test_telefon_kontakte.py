"""/api/telefon/kontakte: auch fuer eigene Handys (privater SIP-Zugang) und Personen-Token,
mit ETag/If-None-Match bzw. ?version= -> 304 (Plan docs/plans/telefon-app-ueberarbeitung.md, Abschnitt 3).

Laufen lassen: cd pbx/api && python3 -m unittest test_telefon_kontakte -v
"""
import base64
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ["PBX_DB_PATH"] = os.path.join(_tmp, "pbx-kontakte.sqlite")
os.environ["PBX_TELEFON_APPS_DIR"] = os.path.join(_tmp, "telefon-apps")
os.environ["PBX_APPS_DATEIEN_DIR"] = os.path.join(_tmp, "apps-dateien")

import app as pbx  # noqa: E402
import db  # noqa: E402


def _basic(u, p):
    return {"Authorization": "Basic " + base64.b64encode(f"{u}:{p}".encode()).decode()}


GERAET = _basic("2102", "geheim-2102")
VCARDS = "\r\n".join([
    "BEGIN:VCARD", "VERSION:3.0", "FN:Erika Muster", "CATEGORIES:Bewohner",
    "TEL;TYPE=CELL:+41791234567", "TEL:309031", "EMAIL:erika@example.ch", "END:VCARD",
    "BEGIN:VCARD", "VERSION:3.0", "FN:Immosense", "ORG:Immosense AG",
    "TEL;TYPE=WORK:+41621234567", "END:VCARD", ""])


class _Antwort:
    status_code = 200
    encoding = "utf-8"
    text = VCARDS

    def raise_for_status(self):
        pass


class KontakteTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        conn = db.connect()
        try:
            conn.execute("INSERT OR IGNORE INTO sip_extensions (ext, name, secret, context, client) VALUES (?,?,?,?,?)",
                         ("2102", "Rosenweg Smartphone 2", "geheim-2102", "geteilt", "android-sip"))
            conn.execute("INSERT OR IGNORE INTO personen_nummern (nummer, email, name) VALUES (?,?,?)",
                         ("309031", "erika@example.ch", "Erika Muster"))
            cur = conn.execute("INSERT INTO telefon_sip_privat (nummer, email, geraet, passwort) VALUES (?,?,?,?)",
                               ("309031", "erika@example.ch", "Pixel", "pw-privat-1234567890"))
            cls.privat = _basic(f"309031-p{cur.lastrowid}", "pw-privat-1234567890")
            conn.commit()
        finally:
            conn.close()

    def setUp(self):
        for name, wert in (("PROV_CARDDAV_URL", "https://nc.example/kontakte"),
                           ("_KONTAKTE_CACHE", {"zeit": 0.0, "daten": None})):
            p = mock.patch.object(pbx, name, wert)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(pbx.requests, "get", return_value=_Antwort())
        p.start()
        self.addCleanup(p.stop)
        self.c = pbx.app.test_client()

    def _konto(self, ergebnis):
        p = mock.patch.object(pbx, "_rosenweg_konto", return_value=ergebnis)
        p.start()
        self.addCleanup(p.stop)

    def test_geraet_wie_bisher(self):
        r = self.c.get("/api/telefon/kontakte", headers=GERAET)
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertTrue(d["version"])
        self.assertEqual(r.headers["ETag"], f'"{d["version"]}"')
        erika = next(k for k in d["kontakte"] if k["name"] == "Erika Muster")
        self.assertEqual([n["nummer"] for n in erika["nummern"]], ["309031"], "Bewohner nur 3HHWWP")
        # ?version= fuer Geraete unveraendert: 200 mit unveraendert
        r2 = self.c.get(f"/api/telefon/kontakte?version={d['version']}", headers=GERAET)
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.get_json(), {"version": d["version"], "unveraendert": True})
        r3 = self.c.get("/api/telefon/kontakte", headers={**GERAET, "If-None-Match": r.headers["ETag"]})
        self.assertEqual(r3.status_code, 304)

    def test_geraet_falsches_passwort(self):
        self.assertEqual(self.c.get("/api/telefon/kontakte", headers=_basic("2102", "falsch")).status_code, 401)

    def test_privater_sip_zugang(self):
        r = self.c.get("/api/telefon/kontakte", headers=self.privat)
        self.assertEqual(r.status_code, 200)
        geraet = self.c.get("/api/telefon/kontakte", headers=GERAET).get_json()
        self.assertEqual(r.get_json(), geraet, "gleiche Nummernsicht wie Geraete")
        v = r.get_json()["version"]
        self.assertEqual(self.c.get(f"/api/telefon/kontakte?version={v}", headers=self.privat).status_code, 304)
        self.assertEqual(self.c.get("/api/telefon/kontakte?version=alt", headers=self.privat).status_code, 200)
        r2 = self.c.get("/api/telefon/kontakte", headers={**self.privat, "If-None-Match": f'W/"x", "{v}"'})
        self.assertEqual(r2.status_code, 304)
        self.assertEqual(r2.data, b"")

    def test_privat_falsches_passwort(self):
        user = self.privat["Authorization"]
        kennung = base64.b64decode(user.split()[1]).decode().split(":")[0]
        self.assertEqual(self.c.get("/api/telefon/kontakte", headers=_basic(kennung, "falsch")).status_code, 401)

    def test_personen_token(self):
        self._konto({"email": "erika@example.ch", "name": "Erika Muster", "groups": []})
        r = self.c.get("/api/telefon/kontakte", headers={"Authorization": "Bearer rw_app_abc"})
        self.assertEqual(r.status_code, 200)
        v = r.get_json()["version"]
        r2 = self.c.get("/api/telefon/kontakte", headers={"Authorization": "Bearer rw_app_abc", "If-None-Match": f'"{v}"'})
        self.assertEqual(r2.status_code, 304)
        self.assertEqual(r2.headers["ETag"], f'"{v}"')

    def test_personen_token_ungueltig(self):
        self._konto(None)
        r = self.c.get("/api/telefon/kontakte", headers={"Authorization": "Bearer kaputt"})
        self.assertEqual(r.status_code, 401)

    def test_ohne_anmeldung(self):
        self.assertEqual(self.c.get("/api/telefon/kontakte").status_code, 401)


if __name__ == "__main__":
    unittest.main()
