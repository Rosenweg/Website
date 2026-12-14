"""Katalogfeld "symbol" der Web-Apps (Zeichen im Rosenweg-Stil, ins Telefon eingebaut).

PUT /api/pbx/telefon-apps/web.<name>, sichtbar im Katalog fuer das Geraet.

Laufen lassen: cd pbx/api && python3 -m unittest test_web_symbol -v
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ.setdefault("PBX_DB_PATH", os.path.join(_tmp, "pbx.sqlite"))

import app as pbx  # noqa: E402
import db  # noqa: E402

TECHNIK = {"email": "t.sym@example.org", "groups": ["Technik"]}


class WebSymbol(unittest.TestCase):
    def setUp(self):
        db.init_db()
        self.c = pbx.app.test_client()
        conn = db.connect()
        conn.execute("DELETE FROM telefon_apps")
        conn.commit()
        conn.close()
        self.flicken = [mock.patch.object(pbx, "require_admin", lambda: (TECHNIK, None)),
                        mock.patch.object(pbx, "_geraet", lambda: ("2104", None))]
        for f in self.flicken:
            f.start()
        self.addCleanup(lambda: [f.stop() for f in self.flicken])

    def speichern(self, paket="web.mail", **mehr):
        body = {"name": "Mail", "url": "https://mail.rosenweg4303.ch/SOGo/"}
        body.update(mehr)
        return self.c.put(f"/api/pbx/telefon-apps/{paket}", json=body)

    def katalog(self, paket="web.mail"):
        return [a for a in self.c.get("/api/telefon/katalog").get_json()["apps"] if a["paket"] == paket]

    def test_standard_leer(self):
        r = self.speichern()
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertEqual(r.get_json()["app"]["symbol"], "")
        self.assertEqual([a["symbol"] for a in self.katalog()], [""])

    def test_setzen_und_im_katalog(self):
        self.assertEqual(self.speichern(symbol="dateien").get_json()["app"]["symbol"], "dateien")
        self.assertEqual([a["symbol"] for a in self.katalog()], ["dateien"])

    def test_unbekannt_400(self):
        self.assertEqual(self.speichern(symbol="<b>").status_code, 400)
        self.assertEqual(self.speichern(symbol="haus").status_code, 400)

    def test_fehlende_angabe_behaelt_wert(self):
        self.speichern(symbol="portal")
        self.assertEqual(self.speichern(name="Post").get_json()["app"]["symbol"], "portal")
        self.assertEqual(self.speichern(symbol="").get_json()["app"]["symbol"], "")

    def test_apk_ohne_symbol(self):
        r = self.c.put("/api/pbx/telefon-apps/ch.rosenweg4303.test", json={"name": "Test", "symbol": "mail"})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertNotIn("symbol", r.get_json()["app"])


if __name__ == "__main__":
    unittest.main()
