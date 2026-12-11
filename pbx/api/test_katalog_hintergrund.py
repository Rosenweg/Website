"""Katalog-Merkmal "hintergrund" (Stefan 11.12.2026, WhatsApp der Gateway-Nummer auf 2101).

Eine App im Hintergrund laeuft auf dem geteilten Telefon immer (nie ausgeblendet, Daten bleiben);
Symbol und Benachrichtigungen gibt es nur fuer die Gruppen. Die Anlage speichert das Merkmal,
erzwingt "nicht persoenlich" und gibt es im Katalog an die Telefone weiter.

Laufen lassen: cd pbx/api && python3 -m unittest test_katalog_hintergrund -v
"""
import base64
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ["PBX_DB_PATH"] = os.path.join(_tmp, "pbx-hintergrund.sqlite")

import app as pbx  # noqa: E402
import db  # noqa: E402

GERAET = {"Authorization": "Basic " + base64.b64encode(b"2191:geheim-2191").decode()}


class HintergrundTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        conn = db.connect()
        try:
            conn.execute("INSERT OR REPLACE INTO sip_extensions (ext, name, secret, context) VALUES "
                         "('2191', 'Test', 'geheim-2191', 'geteilt')")
            conn.commit()
        finally:
            conn.close()

    def setUp(self):
        self.c = pbx.app.test_client()
        p = mock.patch.object(pbx, "require_admin", lambda: ({"email": "t@example.org", "groups": ["technik"]}, None))
        p.start()
        self.addCleanup(p.stop)
        conn = db.connect()
        try:
            conn.execute("DELETE FROM telefon_apps")
            conn.commit()
        finally:
            conn.close()

    def speichern(self, paket, **b):
        return self.c.put(f"/api/pbx/telefon-apps/{paket}", json={"name": "WhatsApp", **b})

    def test_speichern_und_katalog(self):
        r = self.speichern("com.whatsapp", gruppen="technik,praesident", hintergrund=True, persoenlich=True)
        self.assertEqual(r.status_code, 200, r.get_json())
        app = r.get_json()["app"]
        self.assertTrue(app["hintergrund"])
        self.assertFalse(app["persoenlich"], "Hintergrund-Apps behalten ihre Daten")
        k = self.c.get("/api/telefon/katalog", headers=GERAET).get_json()
        wa = [a for a in k["apps"] if a["paket"] == "com.whatsapp"][0]
        self.assertTrue(wa["hintergrund"])
        self.assertFalse(wa["persoenlich"])

    def test_vorgabe_aus(self):
        r = self.speichern("ch.rosenweg4303.salz", gruppen="")
        self.assertFalse(r.get_json()["app"]["hintergrund"])

    def test_ungueltige_kombinationen(self):
        self.assertEqual(self.speichern("com.whatsapp", hintergrund=True).status_code, 400)                  # ohne Gruppen
        self.assertEqual(self.speichern("com.whatsapp", gruppen="technik", hintergrund=True, immer=True).status_code, 400)
        self.assertEqual(self.speichern("web.portal", gruppen="technik", hintergrund=True,
                                        url="https://www.rosenweg4303.ch/").status_code, 400)


if __name__ == "__main__":
    unittest.main()
