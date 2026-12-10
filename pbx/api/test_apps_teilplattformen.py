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
os.environ["PBX_APPS_REGISTER_KOPIE"] = os.path.join(_tmp, "apps-register.json")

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
             mock.patch.object(pbx, "_apps_register_auffrischen", lambda erzwingen=False: None),
             # Import-Reihenfolge egal: ein anderes Testmodul kann app vorher geladen haben
             mock.patch.object(pbx, "TELEFON_APPS_DIR", os.path.join(_tmp, "apps")),
             mock.patch.object(pbx, "APPS_DATEIEN_DIR", os.path.join(_tmp, "apps", "dateien")),
             mock.patch.object(pbx, "APPS_REGISTER_KOPIE", os.path.join(_tmp, "apps-register.json"))]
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


MSG = "ch.rosenweg4303.messages"


class KatalogKarteMitDesktopTest(unittest.TestCase):
    """Eine Karte "Rosenweg Messenger": Android aus dem Katalog (messages-rosenweg), Desktop aus
    rosenweg-messenger (weitere_repos). Desktop-Teil-Releases duerfen Android nicht verdraengen."""

    @classmethod
    def setUpClass(cls):
        db.init_db()
        conn = db.connect()
        try:
            conn.execute("INSERT OR REPLACE INTO telefon_apps (paket, name, art, gruppen, reihenfolge, aktiv, apk_datei, "
                         "sha256, groesse, version_code, version_name) VALUES (?, 'Rosenweg Messenger', 'apk', '', 5, 1, "
                         "'m.apk', ?, 100, 7, '2.3.0')", (MSG, "a" * 64))
            conn.commit()
        finally:
            conn.close()

    def setUp(self):
        weitere = {"Rosenweg/rosenweg-messenger": (MSG, ("linux-deb", "macos", "windows"))}
        p = [mock.patch.dict(pbx.APPS_REGISTER, REGISTER, clear=True),
             mock.patch.dict(pbx.APPS_KATALOG_REPOS, {"Rosenweg/messages-rosenweg": MSG}, clear=True),
             mock.patch.dict(pbx.APPS_KATALOG_WEITERE, weitere, clear=True),
             mock.patch.dict(pbx.APPS_KATALOG_INFO, {MSG: {"name": "Rosenweg Messenger", "text": "Chats"}}, clear=True),
             mock.patch.object(pbx, "_apps_register_auffrischen", lambda erzwingen=False: None),
             # Import-Reihenfolge egal: ein anderes Testmodul kann app vorher geladen haben
             mock.patch.object(pbx, "TELEFON_APPS_DIR", os.path.join(_tmp, "apps")),
             mock.patch.object(pbx, "APPS_DATEIEN_DIR", os.path.join(_tmp, "apps", "dateien")),
             mock.patch.object(pbx, "APPS_REGISTER_KOPIE", os.path.join(_tmp, "apps-register.json"))]
        for x in p:
            x.start()
            self.addCleanup(x.stop)
        self.c = pbx.app.test_client()

    def _release(self, repo, plattform, version, daten, name):
        claims = {"repository": repo, "repository_owner": "Rosenweg", "ref": f"refs/tags/v{version}",
                  "ref_type": "tag", "event_name": "workflow_dispatch"}
        with mock.patch.object(pbx, "_github_oidc", return_value=claims):
            return self.c.post("/api/apps/release", headers={"Authorization": "Bearer x"},
                               content_type="multipart/form-data",
                               data={"plattform": plattform, "version": version, "sha256": hashlib.sha256(daten).hexdigest(),
                                     "datei": (io.BytesIO(daten), name)})

    def test_desktop_release_kommt_auf_die_katalogkarte_und_android_bleibt(self):
        r = self._release("Rosenweg/rosenweg-messenger", "linux-deb", "0.1.0", DEB, "rosenweg-messenger_0.1.0_amd64.deb")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        d = self.c.get("/api/apps/index.json").get_json()
        karte = next(k for k in d["karten"] if k["paket"] == MSG)
        self.assertEqual({x["plattform"]: x["version"] for x in karte["downloads"]},
                         {"android": "2.3.0", "linux-deb": "0.1.0"})
        eintrag = next(e for e in d["liste"] if e["paket"] == MSG)
        self.assertEqual(sorted(x["plattform"] for x in eintrag["downloads"]), ["android", "linux-deb"])
        self.assertEqual(eintrag["version"], "2.3.0")
        self.assertIn("handy", eintrag["gruppen"])
        self.assertIn("computer", eintrag["gruppen"])
        self.assertEqual(len([e for e in d["liste"] if e["paket"] == MSG]), 1)
        # die Android-Zeile im Katalog ist unveraendert
        self.assertEqual(next(a for a in d["apps"] if a["paket"] == MSG)["version_name"], "2.3.0")
        dl = self.c.get(next(x for x in karte["downloads"] if x["plattform"] == "linux-deb")["url"])
        self.assertEqual(dl.status_code, 200)
        self.assertEqual(dl.get_data(), DEB)

    def test_desktop_repo_darf_kein_android(self):
        r = self._release("Rosenweg/rosenweg-messenger", "android", "0.1.1", b"PK\x03\x04" + b"\0" * 64, "x.apk")
        self.assertEqual(r.status_code, 403)

    def test_hauptrepo_bleibt_android_only(self):
        r = self._release("Rosenweg/messages-rosenweg", "linux-deb", "2.3.1", DEB, "x.deb")
        self.assertEqual(r.status_code, 400)

    def test_fremdes_repo_abgewiesen(self):
        r = self._release("Rosenweg/anderes", "linux-deb", "1.0.0", DEB, "x.deb")
        self.assertEqual(r.status_code, 403)

    def test_register_laden_mit_weitere_repos(self):
        d = {"version": 1, "apps": {}, "katalog": {MSG: {"repo": "Rosenweg/messages-rosenweg",
             "weitere_repos": {"Rosenweg/rosenweg-messenger": ["macos"]}}}}
        with mock.patch.multiple(pbx, APPS_REGISTER={}, APPS_KATALOG_REPOS={}, APPS_KATALOG_INFO={},
                                 APPS_OEFFENTLICH_OHNE=set(), APPS_AUFGEGEBEN=set(), APPS_NUR_PRIVAT=set(),
                                 APPS_KATALOG_WEITERE={}):
            self.assertTrue(pbx._apps_register_uebernehmen(d, "test"))
            self.assertEqual(pbx.APPS_KATALOG_WEITERE, {"Rosenweg/rosenweg-messenger": (MSG, ("macos",))})
            d["katalog"][MSG]["weitere_repos"]["Rosenweg/rosenweg-messenger"] = ["android"]
            self.assertFalse(pbx._apps_register_uebernehmen(d, "test"))

    def test_hauptrepo_mit_desktop_feld(self):
        """Flutter-Messenger (09.12.): ein Repo fuer Android und Desktop ("desktop" in der Katalogkarte)."""
        with mock.patch.dict(pbx.APPS_KATALOG_WEITERE, {"Rosenweg/messages-rosenweg": (MSG, ("windows",))}):
            r = self._release("Rosenweg/messages-rosenweg", "windows", "2.3.2", b"MZ" + b"\0" * 64, "x-Setup.exe")
            self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
            r = self._release("Rosenweg/messages-rosenweg", "linux-deb", "2.3.2", DEB, "x.deb")
            self.assertEqual(r.status_code, 400)
            # Android bleibt beim Hauptrepo erlaubt (Katalog-APK)
            r = self._release("Rosenweg/messages-rosenweg", "android", "2.3.2", b"PK\x03\x04" + b"\0" * 64, "x.apk")
            self.assertNotEqual(r.status_code, 403, r.get_data(as_text=True))

    def test_register_laden_mit_desktop(self):
        d = {"version": 1, "apps": {}, "katalog": {MSG: {"repo": "Rosenweg/messages-rosenweg", "desktop": ["windows", "macos"]}}}
        with mock.patch.multiple(pbx, APPS_REGISTER={}, APPS_KATALOG_REPOS={}, APPS_KATALOG_INFO={},
                                 APPS_OEFFENTLICH_OHNE=set(), APPS_AUFGEGEBEN=set(), APPS_NUR_PRIVAT=set(),
                                 APPS_KATALOG_WEITERE={}):
            self.assertTrue(pbx._apps_register_uebernehmen(d, "test"))
            self.assertEqual(pbx.APPS_KATALOG_WEITERE, {"Rosenweg/messages-rosenweg": (MSG, ("windows", "macos"))})
            d["katalog"][MSG]["desktop"] = ["android"]
            self.assertFalse(pbx._apps_register_uebernehmen(d, "test"))


if __name__ == "__main__":
    unittest.main()
