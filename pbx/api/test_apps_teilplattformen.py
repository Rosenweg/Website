"""Teilplattform-Releases: die CI baut nur, was sich geaendert hat, ein Release kann also nur eine
Plattform enthalten. Die Plattformen stehen dann auf verschiedenen Versionen; /apps, Katalog und
Updater muessen damit umgehen (je Plattform die neueste Datei, Karte zeigt die hoechste Version).

Laufen lassen: cd pbx/api && python3 -m unittest test_apps_teilplattformen -v
"""
import hashlib
import io
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ["PBX_DB_PATH"] = os.path.join(_tmp, "pbx.sqlite")
os.environ["PBX_TELEFON_APPS_DIR"] = os.path.join(_tmp, "apps")

import app as pbx  # noqa: E402
import db  # noqa: E402

REGISTER = {"tv": {"paket": "ch.rosenweg4303.tv", "repo": "Rosenweg/rosenweg-tv", "reihenfolge": 1,
                   "name": "Rosenweg TV", "text": "", "fuer": "", "logo": ""}}
DEB = b"!<arch>\ndebian-binary" + b"\0" * 64


def _zeile(conn, plattform, version, nummer, zeit):
    conn.execute("INSERT INTO apps_versionen (schluessel, plattform, version, version_code, datei, sha256, groesse, "
                 "notiz, quelle, zeit) VALUES ('tv', ?, ?, NULL, ?, ?, 10, ?, 'test', ?)",
                 (plattform, version, f"tv-{plattform}-{nummer}", hashlib.sha256(str(nummer).encode()).hexdigest(),
                  f"Notiz {version}", zeit))


class TeilplattformenTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        conn = db.connect()
        try:
            # v1.0.2 komplett, v1.0.3 nur Linux (Android hat sich nicht geaendert), spaeter hochgeladen
            _zeile(conn, "linux-deb", "1.0.2", 1, "2026-12-01 10:00:00")
            _zeile(conn, "windows", "1.0.2", 2, "2026-12-01 10:05:00")
            _zeile(conn, "linux-deb", "1.0.3", 3, "2026-12-01 12:00:00")
            conn.commit()
        finally:
            conn.close()

    def setUp(self):
        p = [mock.patch.dict(pbx.APPS_REGISTER, REGISTER, clear=True),
             mock.patch.object(pbx, "_apps_register_auffrischen", lambda erzwingen=False: None)]
        for x in p:
            x.start()
            self.addCleanup(x.stop)
        self.c = pbx.app.test_client()

    def test_je_plattform_die_neueste_datei(self):
        d = self.c.get("/api/apps/index.json").get_json()
        karte = next(k for k in d["karten"] if k["app"] == "tv")
        nach = {x["plattform"]: x["version"] for x in karte["downloads"]}
        self.assertEqual(nach, {"linux-deb": "1.0.3", "windows": "1.0.2"})

    def test_karte_zeigt_hoechste_version_auch_wenn_aeltere_juenger_ist(self):
        # Windows 1.0.2 wird nachtraeglich (spaeter) nachgereicht: 1.0.3 bleibt die Version der Karte
        conn = db.connect()
        try:
            _zeile(conn, "windows", "1.0.2", 4, "2026-12-02 09:00:00")
            conn.commit()
        finally:
            conn.close()
        d = self.c.get("/api/apps/index.json").get_json()
        eintrag = next(e for e in d["liste"] if e["paket"] == "ch.rosenweg4303.tv")
        self.assertEqual(eintrag["version"], "1.0.3")
        self.assertEqual({x["plattform"] for x in eintrag["downloads"]}, {"linux-deb", "windows"})

    def test_release_nur_einer_plattform_laesst_die_anderen_stehen(self):
        claims = {"repository": "Rosenweg/rosenweg-tv", "repository_owner": "Rosenweg", "ref": "refs/tags/v1.0.4",
                  "ref_type": "tag", "event_name": "workflow_dispatch"}
        with mock.patch.object(pbx, "_github_oidc", return_value=claims):
            r = self.c.post("/api/apps/release", headers={"Authorization": "Bearer x"}, content_type="multipart/form-data",
                            data={"plattform": "linux-deb", "version": "1.0.4", "sha256": hashlib.sha256(DEB).hexdigest(),
                                  "datei": (io.BytesIO(DEB), "rosenweg-tv_1.0.4-1_amd64.deb")})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        d = self.c.get("/api/apps/index.json").get_json()
        karte = next(k for k in d["karten"] if k["app"] == "tv")
        self.assertEqual({x["plattform"]: x["version"] for x in karte["downloads"]},
                         {"linux-deb": "1.0.4", "windows": "1.0.2"})


if __name__ == "__main__":
    unittest.main()
