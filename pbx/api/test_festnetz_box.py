"""Zugang fuer eine FRITZ!Box: haeufiger pruefen, damit der UDP-Weg offen bleibt; Handys unveraendert.

Laufen lassen: cd pbx/api && python3 -m unittest test_festnetz_box -v
"""
import os
import sqlite3
import tempfile
import unittest

_tmp = tempfile.mkdtemp()
os.environ.setdefault("PBX_DB_PATH", os.path.join(_tmp, "pbx-festnetz.sqlite"))

import app as pbx  # noqa: E402


class FestnetzBox(unittest.TestCase):
    def setUp(self):
        c = self.conn = sqlite3.connect(":memory:")
        self.addCleanup(c.close)
        c.row_factory = sqlite3.Row
        c.execute("CREATE TABLE personen_nummern (nummer, name, email, aktiv)")
        c.execute("CREATE TABLE telefon_sip_privat (id INTEGER PRIMARY KEY, nummer, email, passwort, geraet)")
        c.execute("INSERT INTO personen_nummern VALUES ('309999', 'Test Person', 'test@example.org', 1)")

    def _abschnitt(self, geraet):
        self.conn.execute("DELETE FROM telefon_sip_privat")
        self.conn.execute("INSERT INTO telefon_sip_privat VALUES (1, '309999', 'test@example.org', ?, ?)",
                          ("Aa1" * 7, geraet))
        zeilen = pbx._sip_privat_abschnitte(self.conn)
        self.assertIn("[309999-p1]", zeilen)
        return zeilen

    def test_box(self):
        z = self._abschnitt("FRITZ!Box Festnetz (9.EG.3)")
        self.assertIn("qualify_frequency=25", z)
        self.assertIn("maximum_expiration=300", z)
        self.assertNotIn("qualify_frequency=60", z)
        self.assertIn("context=person-festnetz", z)

    def test_handy(self):
        for geraet in ("HMD Nokia G20", "", None):
            z = self._abschnitt(geraet)
            self.assertIn("qualify_frequency=60", z)
            self.assertIn("context=person", z)
            self.assertNotIn("qualify_frequency=25", z)
            self.assertFalse([x for x in z if x.startswith("maximum_expiration")])


if __name__ == "__main__":
    unittest.main()
