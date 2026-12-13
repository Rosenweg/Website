"""adb-Updater: "Jetzt" (sofort) gilt fuer einen Versuch, danach die Sperre nach einem Fehlversuch.

13.12.2026: Fuer 2102 blieb sofort=1 stehen, adb kam nie - der Updater weckte das Telefon
alle 15 Min. zweimal (Weckanruf 2098 an, Wartung aus).

Laufen lassen: cd pbx/api && python3 -m unittest test_updater_sofort -v
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ.setdefault("PBX_DB_PATH", os.path.join(_tmp, "pbx.sqlite"))

import adb_updater as up  # noqa: E402
import db  # noqa: E402

EXT = "2102"


class Sofort(unittest.TestCase):
    def setUp(self):
        db.init_db()
        self.conn = db.connect()
        self.conn.execute("DELETE FROM telefon_updater")
        self.conn.execute("INSERT INTO telefon_updater (ext, zugelassen, sofort, geprueft, versuch) VALUES (?,1,1,1000,0)",
                          (EXT,))
        self.conn.commit()
        self.addCleanup(self.conn.close)
        self.weckrufe = []
        for f in (mock.patch.object(up, "hindernis", lambda c, e: None),
                  mock.patch.object(up, "_wecken", lambda e: self.weckrufe.append(e)),
                  mock.patch.object(up, "_adb_ziel", lambda c, e, s: None),   # Telefon meldet adb nie
                  mock.patch.object(up.time, "sleep", lambda s: None)):
            f.start()
            self.addCleanup(f.stop)

    def u(self):
        return self.conn.execute("SELECT * FROM telefon_updater WHERE ext = ?", (EXT,)).fetchone()

    def test_ein_versuch_dann_pause(self):
        up.bearbeiten(self.conn, EXT)
        self.assertEqual(self.weckrufe, [EXT, EXT])   # Wartung an, Wartung wieder aus
        self.assertEqual(self.u()["sofort"], 0)
        self.assertIn("meldet adb nicht", self.u()["ergebnis"])
        # naechster Timer-Lauf (15 Min. spaeter): Fehlversuch < WIEDERHOLEN_S -> nicht wieder wecken
        self.assertFalse(up.faellig(self.conn, EXT, self.u()))
        up.bearbeiten(self.conn, EXT)
        self.assertEqual(self.weckrufe, [EXT, EXT])

    def test_jetzt_erneut_geht_sofort(self):
        up.bearbeiten(self.conn, EXT)
        self.conn.execute("UPDATE telefon_updater SET sofort = 1 WHERE ext = ?", (EXT,))
        self.conn.commit()
        self.assertTrue(up.faellig(self.conn, EXT, self.u()))


if __name__ == "__main__":
    unittest.main()
