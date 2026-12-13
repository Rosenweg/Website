"""Neustart aus der Ferne (13.12.2026): Auftrag aus /smartphones, Status ans Geraet, erledigt beim neuen Boot.

Laufen lassen: cd pbx/api && python3 -m unittest test_neustart -v
"""
import os
import tempfile
import time
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ.setdefault("PBX_DB_PATH", os.path.join(_tmp, "pbx.sqlite"))

import app as pbx  # noqa: E402
import db  # noqa: E402

EXT = "2104"
TECHNIK = {"email": "t.ns@example.org", "groups": ["Technik"]}


class Neustart(unittest.TestCase):
    def setUp(self):
        db.init_db()
        self.c = pbx.app.test_client()
        conn = db.connect()
        for t in ("telefon_wartung", "telefon_boot", "telefon_log", "sip_extensions"):
            conn.execute(f"DELETE FROM {t}")
        conn.execute("INSERT INTO sip_extensions (ext, name, secret, context) VALUES (?, 'Haupt', 's', 'geteilt')", (EXT,))
        conn.execute("INSERT INTO sip_extensions (ext, name, secret) VALUES ('11', 'Intern', 's')")
        conn.commit()
        conn.close()
        self.weck = mock.MagicMock()
        self.flicken = [mock.patch.object(pbx, "require_admin", lambda: (TECHNIK, None)),
                        mock.patch.object(pbx, "_geraet", lambda: (EXT, None)),
                        mock.patch.object(pbx.ami, "originate", self.weck)]
        for f in self.flicken:
            f.start()
        self.addCleanup(lambda: [f.stop() for f in self.flicken])

    def boot(self, zahl, sdk="28"):
        with pbx.app.test_request_context(headers={"X-Rosenweg-Boot": zahl, "X-Rosenweg-Android": sdk}):
            pbx._geraet_boot(EXT)

    def status(self):
        return self.c.get("/api/telefon/status").get_json()

    def test_auftrag_im_status_und_erledigt_beim_neuen_boot(self):
        self.boot("3")
        r = self.c.post(f"/api/telefon/{EXT}/neustart")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        auftrag = r.get_json()["auftrag"]
        self.assertTrue(r.get_json()["geweckt"])
        self.assertEqual(self.weck.call_args[0][0], f"PJSIP/{EXT}")
        self.assertEqual(self.status().get("neustart"), auftrag)
        self.boot("3")                       # gleicher Boot: Auftrag bleibt
        self.assertEqual(self.status().get("neustart"), auftrag)
        self.boot("4")                       # neu gestartet
        self.assertNotIn("neustart", self.status())
        conn = db.connect()
        log = [r[0] for r in conn.execute("SELECT ereignis FROM telefon_log WHERE ext = ? ORDER BY id", (EXT,))]
        conn.close()
        self.assertIn("neustart angefordert", log)
        self.assertIn("neu gestartet (Auftrag erledigt)", log)

    def test_auftrag_verfaellt(self):
        self.c.post(f"/api/telefon/{EXT}/neustart")
        conn = db.connect()
        conn.execute("UPDATE telefon_wartung SET neustart_auftrag = ?", (int(time.time()) - pbx.NEUSTART_GUELTIG - 5,))
        conn.commit()
        conn.close()
        self.assertNotIn("neustart", self.status())

    def test_zuruecknehmen(self):
        self.c.post(f"/api/telefon/{EXT}/neustart")
        self.assertEqual(self.c.delete(f"/api/telefon/{EXT}/neustart").status_code, 200)
        self.assertNotIn("neustart", self.status())

    def test_nur_geteilte_telefone(self):
        self.assertEqual(self.c.post("/api/telefon/11/neustart").status_code, 404)
        self.assertEqual(self.c.post("/api/telefon/x1/neustart").status_code, 400)

    def test_wartung_bleibt_unberuehrt(self):
        conn = db.connect()
        db.wartung_setzen(conn, EXT, 60, "t")
        conn.commit()
        conn.close()
        self.c.post(f"/api/telefon/{EXT}/neustart")
        self.assertGreater(self.status()["wlan_debug_bis"], time.time())

    def test_uebersicht_android_9_nur_usb(self):
        self.boot("3", sdk="28")
        with mock.patch.object(pbx.ami, "registered_aors", lambda: set()):
            t = [x for x in self.c.get("/api/pbx/smartphones").get_json()["telefone"] if x["ext"] == EXT][0]
        self.assertEqual(t["android_sdk"], 28)
        self.assertTrue(t["adb_nur_usb"])
        self.assertIsNone(t["neustart"])
        self.boot("3", sdk="34")             # Android-Version wird auch ohne neuen Boot nachgefuehrt
        with mock.patch.object(pbx.ami, "registered_aors", lambda: set()):
            self.c.post(f"/api/telefon/{EXT}/neustart")
            t = [x for x in self.c.get("/api/pbx/smartphones").get_json()["telefone"] if x["ext"] == EXT][0]
        self.assertFalse(t["adb_nur_usb"])
        self.assertEqual(t["neustart"]["durch"], pbx.actor(TECHNIK))


if __name__ == "__main__":
    unittest.main()
