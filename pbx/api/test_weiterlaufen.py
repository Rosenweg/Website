"""Katalog-Schalter "weiterlaufen" (App laeuft abgemeldet im Hintergrund weiter).

PUT /api/pbx/telefon-apps/<paket>, sichtbar im Katalog fuer das Geraet.

Laufen lassen: cd pbx/api && python3 -m unittest test_weiterlaufen -v
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ.setdefault("PBX_DB_PATH", os.path.join(_tmp, "pbx.sqlite"))

import app as pbx  # noqa: E402
import db  # noqa: E402

PAKET = "com.whatsapp.w4b"
TECHNIK = {"email": "t.wl@example.org", "groups": ["Technik"]}


class Weiterlaufen(unittest.TestCase):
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

    def speichern(self, **mehr):
        body = {"name": "WhatsApp Business", "gruppen": "technik", "persoenlich": False}
        body.update(mehr)
        return self.c.put(f"/api/pbx/telefon-apps/{PAKET}", json=body)

    def test_setzen_und_im_katalog(self):
        r = self.speichern(weiterlaufen=True)
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue(r.get_json()["app"]["weiterlaufen"])
        apps = self.c.get("/api/telefon/katalog").get_json()["apps"]
        self.assertEqual([a["weiterlaufen"] for a in apps if a["paket"] == PAKET], [True])

    def test_standard_aus(self):
        self.assertFalse(self.speichern().get_json()["app"]["weiterlaufen"])

    def test_fehlende_angabe_behaelt_wert(self):
        self.speichern(weiterlaufen=True)
        self.assertTrue(self.speichern(name="WA Business").get_json()["app"]["weiterlaufen"])
        self.assertFalse(self.speichern(weiterlaufen=False).get_json()["app"]["weiterlaufen"])

    def test_nicht_mit_immer(self):
        self.assertEqual(self.speichern(weiterlaufen=True, immer=True).status_code, 400)

    def test_nicht_fuer_web(self):
        r = self.c.put("/api/pbx/telefon-apps/web.test", json={"name": "Web", "url": "https://x.rosenweg4303.ch/",
                                                              "weiterlaufen": True})
        self.assertEqual(r.status_code, 400)


if __name__ == "__main__":
    unittest.main()
