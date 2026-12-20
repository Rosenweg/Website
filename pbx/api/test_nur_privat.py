"""nur_privat (apps-register.json) und Nextcloud-Widerruf je Handy — Rosenweg Anmeldung, Welle 1
(Plan docs/plans/rosenweg-anmeldung-sso.md 2.5 und 2.3).

* Eine App mit nur_privat (Rosenweg Anmeldung) kommt nie in den Katalog der geteilten Telefone:
  nicht beim Release, nicht in /api/telefon/katalog und /api/telefon/apk, auf /apps ohne "telefone".
* App-Passwoerter privater Handys tragen den Praefix "g<Geraetekennung> "; /api/telefon/privat/nextcloud/widerrufen
  widerruft alle eines Handys beim Dienst nc-token.

Laufen lassen: cd pbx/api && python3 -m unittest test_nur_privat -v
"""
import base64
import hashlib
import io
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ["PBX_DB_PATH"] = os.path.join(_tmp, "pbx-nur-privat.sqlite")
os.environ["PBX_TELEFON_APPS_DIR"] = os.path.join(_tmp, "telefon-apps")
os.environ["PBX_APPS_DATEIEN_DIR"] = os.path.join(_tmp, "apps-dateien")

import app as pbx  # noqa: E402
import db  # noqa: E402

PAKET = "ch.rosenweg4303.anmeldung"
ANDERE = "ch.rosenweg4303.salz"
GERAET = {"Authorization": "Basic " + base64.b64encode(b"2102:geheim-2102").decode()}
KENNUNG = "ab" * 32


def _register(**anmeldung):
    return {
        "version": 1,
        "apps": {
            "anmeldung": {"name": "Rosenweg Anmeldung", "repo": "Rosenweg/rosenweg-anmeldung", "paket": PAKET,
                          "reihenfolge": 5, **anmeldung},
            "salz": {"name": "Rosenweg Salz", "repo": "Rosenweg/rosenweg-salz", "paket": ANDERE, "reihenfolge": 20},
        },
        "katalog": {"ch.rosenweg4303.gallery": {"repo": "Rosenweg/gallery-rosenweg"},
                    "ch.rosenweg4303.camera": {"repo": "Rosenweg/camera-rosenweg", "nur_privat": True}},
    }


class RegisterTest(unittest.TestCase):
    def setUp(self):
        for name in ("APPS_REGISTER", "APPS_KATALOG_REPOS", "APPS_KATALOG_INFO", "APPS_OEFFENTLICH_OHNE",
                     "APPS_AUFGEGEBEN", "APPS_NUR_PRIVAT"):
            p = mock.patch.object(pbx, name, getattr(pbx, name))
            p.start()
            self.addCleanup(p.stop)

    def test_nur_privat_aus_apps_und_katalog(self):
        self.assertTrue(pbx._apps_register_uebernehmen(_register(nur_privat=True), "test"))
        self.assertEqual(pbx.APPS_NUR_PRIVAT, {PAKET, "ch.rosenweg4303.camera"})

    def test_ohne_feld_oder_falsch_nicht_privat(self):
        self.assertTrue(pbx._apps_register_uebernehmen(_register(), "test"))
        self.assertEqual(pbx.APPS_NUR_PRIVAT, {"ch.rosenweg4303.camera"})
        self.assertTrue(pbx._apps_register_uebernehmen(_register(nur_privat="ja"), "test"))
        self.assertNotIn(PAKET, pbx.APPS_NUR_PRIVAT, "nur ein echtes true zaehlt")


class TelefonKatalogTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        conn = db.connect()
        try:
            conn.execute("INSERT OR IGNORE INTO sip_extensions (ext, name, secret, context, client) VALUES (?,?,?,?,?)",
                         ("2102", "Rosenweg Smartphone 2", "geheim-2102", "geteilt", "android-sip"))
            for paket, name in ((PAKET, "Rosenweg Anmeldung"), (ANDERE, "Rosenweg Salz")):
                conn.execute("INSERT OR REPLACE INTO telefon_apps (paket, name, art, gruppen, reihenfolge, aktiv, apk_datei, "
                             "sha256, groesse) VALUES (?, ?, 'apk', '', 10, 1, ?, 'x', 1)", (paket, name, f"{paket}.apk"))
            conn.commit()
        finally:
            conn.close()

    def setUp(self):
        os.makedirs(os.path.join(_tmp, "telefon-apps"), exist_ok=True)
        os.makedirs(os.path.join(_tmp, "apps-dateien"), exist_ok=True)
        for ziel, wert in ((pbx, {"APPS_NUR_PRIVAT": {PAKET}, "TELEFON_APPS_DIR": os.path.join(_tmp, "telefon-apps"),
                                  "APPS_DATEIEN_DIR": os.path.join(_tmp, "apps-dateien")}),):
            for k, v in wert.items():
                p = mock.patch.object(ziel, k, v)
                p.start()
                self.addCleanup(p.stop)
        p = mock.patch.object(pbx, "_apps_register_auffrischen", lambda erzwingen=False: None)
        p.start()
        self.addCleanup(p.stop)
        self.c = pbx.app.test_client()

    def test_katalog_der_telefone_ohne_nur_privat(self):
        d = self.c.get("/api/telefon/katalog", headers=GERAET).get_json()
        pakete = {a["paket"] for a in d["apps"]}
        self.assertIn(ANDERE, pakete)
        self.assertNotIn(PAKET, pakete)

    def test_apk_fuer_telefone_gibt_es_nicht(self):
        self.assertEqual(self.c.get(f"/api/telefon/apk/{PAKET}", headers=GERAET).status_code, 404)

    def test_apps_liste_fuehrt_sie_nicht_unter_telefone(self):
        conn = db.connect()
        try:
            # selbst im Katalog der Telefone (Altlast) und mit Android-Fassung: /apps zeigt sie nie unter "telefone"
            conn.execute("INSERT OR REPLACE INTO telefon_apps (paket, name, art, gruppen, reihenfolge, aktiv, apk_datei, "
                         "sha256, groesse, version_name) VALUES (?, 'Rosenweg Anmeldung', 'apk', '', 10, 1, 'a.apk', 'x', 1, '1.0.0')", (PAKET,))
            conn.execute("INSERT INTO apps_versionen (schluessel, plattform, version, version_code, datei, sha256, groesse, notiz, quelle) "
                         "VALUES ('anmeldung', 'android', '1.0.0', 7, 'a.apk', 'x', 1, '', 'test')")
            conn.commit()
        finally:
            conn.close()
        eintrag = {"name": "Rosenweg Anmeldung", "paket": PAKET, "repo": "Rosenweg/rosenweg-anmeldung", "reihenfolge": 5,
                   "text": "", "fuer": "", "logo": "", "nur_privat": True}
        with mock.patch.dict(pbx.APPS_REGISTER, {"anmeldung": eintrag}, clear=True):
            d = self.c.get("/api/apps/index.json").get_json()
        e = next((x for x in d["liste"] if x["paket"] == PAKET), None)
        self.assertIsNotNone(e, "steht auf /apps")
        self.assertTrue(e["nur_privat"])
        self.assertNotIn("telefone", e["gruppen"])
        self.assertFalse(e["geteilte_telefone"])
        self.assertIn("handy", e["gruppen"])

    def test_release_nimmt_die_app_nicht_in_den_katalog_auf(self):
        pak = b"PK\x03\x04" + b"\0" * 64
        claims = {"repository": "Rosenweg/rosenweg-anmeldung", "repository_owner": "Rosenweg", "ref": "refs/tags/v1.0.0",
                  "ref_type": "tag", "event_name": "workflow_dispatch"}
        conn = db.connect()
        try:
            conn.execute("DELETE FROM telefon_apps WHERE paket = ?", (PAKET,))
            conn.commit()
        finally:
            conn.close()
        with mock.patch.dict(pbx.APPS_REGISTER, {"anmeldung": {"name": "Rosenweg Anmeldung", "paket": PAKET,
                             "repo": "Rosenweg/rosenweg-anmeldung", "reihenfolge": 5, "text": "", "fuer": "", "logo": "",
                             "nur_privat": True}}, clear=True), \
                mock.patch.object(pbx, "_github_oidc", return_value=claims), \
                mock.patch.object(pbx, "_apk_zertifikat_sha256", return_value=pbx.APPS_SIGNATUR_SHA256), \
                mock.patch.object(pbx, "_apk_manifest", return_value=(PAKET, 7, "1.0.0")), \
                mock.patch.object(pbx.adb_updater, "anstossen") as anstossen:
            r = self.c.post("/api/apps/release", headers={"Authorization": "Bearer x"}, content_type="multipart/form-data",
                            data={"plattform": "android", "version": "1.0.0", "sha256": hashlib.sha256(pak).hexdigest(),
                                  "datei": (io.BytesIO(pak), "rosenweg-anmeldung.apk")})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertFalse(r.get_json()["katalog"])
        anstossen.assert_not_called()
        conn = db.connect()
        try:
            self.assertIsNone(conn.execute("SELECT 1 FROM telefon_apps WHERE paket = ?", (PAKET,)).fetchone())
            self.assertIsNotNone(conn.execute("SELECT 1 FROM apps_versionen WHERE schluessel = 'anmeldung'").fetchone())
        finally:
            conn.close()

    def test_release_ohne_nur_privat_kommt_in_den_katalog(self):
        """Gegenprobe: dieselbe Anfrage fuer eine gewoehnliche App nimmt sie in den Katalog auf."""
        pak = b"PK\x03\x04" + b"\1" * 64
        claims = {"repository": "Rosenweg/rosenweg-salz", "repository_owner": "Rosenweg", "ref": "refs/tags/v1.0.0",
                  "ref_type": "tag", "event_name": "workflow_dispatch"}
        conn = db.connect()
        try:
            conn.execute("DELETE FROM telefon_apps WHERE paket = ?", (ANDERE,))
            conn.commit()
        finally:
            conn.close()
        with mock.patch.dict(pbx.APPS_REGISTER, {"salz": {"name": "Rosenweg Salz", "paket": ANDERE,
                             "repo": "Rosenweg/rosenweg-salz", "reihenfolge": 20, "text": "", "fuer": "", "logo": ""}}, clear=True), \
                mock.patch.object(pbx, "_github_oidc", return_value=claims), \
                mock.patch.object(pbx, "_apk_zertifikat_sha256", return_value=pbx.APPS_SIGNATUR_SHA256), \
                mock.patch.object(pbx, "_apk_manifest", return_value=(ANDERE, 9, "1.0.0")), \
                mock.patch.object(pbx.adb_updater, "anstossen"):
            r = self.c.post("/api/apps/release", headers={"Authorization": "Bearer x"}, content_type="multipart/form-data",
                            data={"plattform": "android", "version": "1.0.0", "sha256": hashlib.sha256(pak).hexdigest(),
                                  "datei": (io.BytesIO(pak), "rosenweg-salz.apk")})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue(r.get_json()["katalog"])


class _Antwort:
    def __init__(self, status, daten):
        self.status_code, self._d = status, daten

    def json(self):
        return self._d


class NextcloudWiderrufTest(unittest.TestCase):
    def setUp(self):
        for k, v in {"NC_TOKEN_URL": "http://nc-token.test:8097", "NC_TOKEN_SECRET": "s" * 32}.items():
            p = mock.patch.object(pbx, k, v)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(pbx, "_rosenweg_konto", return_value={"email": "person@example.org", "name": "P", "groups": []})
        p.start()
        self.addCleanup(p.stop)
        pbx._NC_PRIVAT.clear()
        self.c = pbx.app.test_client()

    def test_praefix_nur_mit_gueltiger_kennung(self):
        self.assertEqual(pbx._nc_geraet_praefix(KENNUNG), "g" + KENNUNG[:10] + " ")
        self.assertEqual(pbx._nc_geraet_praefix(KENNUNG.upper()), "g" + KENNUNG[:10] + " ")
        self.assertEqual(pbx._nc_geraet_praefix("kurz"), "")
        self.assertEqual(pbx._nc_geraet_praefix(None), "")

    def test_passwort_name_traegt_den_praefix_und_bleibt_im_erlaubten_Zeichensatz(self):
        gesehen = {}

        def post(url, json=None, headers=None, timeout=None):
            gesehen.update(url=url, json=json)
            return _Antwort(200, {"benutzer": "person", "app_passwort": "pw"})

        with mock.patch.object(pbx.requests, "post", side_effect=post):
            r = self.c.post("/api/telefon/privat/nextcloud", json={"app": PAKET, "app_name": "Rosenweg Galerie",
                                                                    "geraet": "Pixel 9", "geraet_kennung": KENNUNG})
        self.assertEqual(r.status_code, 200)
        name = gesehen["json"]["name"]
        self.assertTrue(name.startswith("g" + KENNUNG[:10] + " Rosenweg Galerie auf Pixel 9 - "), name)
        import re
        self.assertRegex(name, r"^[A-Za-z0-9 ._äöüÄÖÜ-]{3,64}$")

    def test_ohne_kennung_wie_bisher(self):
        gesehen = {}
        with mock.patch.object(pbx.requests, "post", side_effect=lambda url, json=None, **k: gesehen.update(json=json) or _Antwort(200, {"benutzer": "p", "app_passwort": "x"})):
            self.c.post("/api/telefon/privat/nextcloud", json={"app": PAKET, "app_name": "Galerie", "geraet": "Pixel"})
        self.assertTrue(gesehen["json"]["name"].startswith("Galerie auf Pixel - "))

    def test_widerrufen_ruft_den_dienst_mit_dem_praefix_der_eigenen_person(self):
        gesehen = {}

        def post(url, json=None, headers=None, timeout=None):
            gesehen.update(url=url, json=json, geheimnis=headers.get("X-NC-Token-Secret"))
            return _Antwort(200, {"geloescht": 3})

        with mock.patch.object(pbx.requests, "post", side_effect=post):
            r = self.c.post("/api/telefon/privat/nextcloud/widerrufen", json={"geraet_kennung": KENNUNG})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json(), {"ok": True, "geloescht": 3})
        self.assertEqual(gesehen["url"], "http://nc-token.test:8097/widerrufen-praefix")
        self.assertEqual(gesehen["json"], {"email": "person@example.org", "praefix": "g" + KENNUNG[:10] + " "})
        self.assertEqual(gesehen["geheimnis"], "s" * 32)

    def test_widerrufen_ohne_kennung_ohne_anmeldung_und_bei_fehlern(self):
        with mock.patch.object(pbx.requests, "post") as post:
            self.assertEqual(self.c.post("/api/telefon/privat/nextcloud/widerrufen", json={}).status_code, 400)
            post.assert_not_called()
        with mock.patch.object(pbx, "_rosenweg_konto", return_value=None):
            self.assertEqual(self.c.post("/api/telefon/privat/nextcloud/widerrufen", json={"geraet_kennung": KENNUNG}).status_code, 401)
        with mock.patch.object(pbx.requests, "post", return_value=_Antwort(404, {})):
            r = self.c.post("/api/telefon/privat/nextcloud/widerrufen", json={"geraet_kennung": KENNUNG})
            self.assertEqual((r.status_code, r.get_json()["geloescht"]), (200, 0))
        with mock.patch.object(pbx.requests, "post", return_value=_Antwort(500, {})):
            self.assertEqual(self.c.post("/api/telefon/privat/nextcloud/widerrufen", json={"geraet_kennung": KENNUNG}).status_code, 502)


class KindTokenTest(unittest.TestCase):
    """Befund 2 (Pruefung PR 276): ein Kind-Token (auth_art 'abgeleitet') ist nie Admin und bekommt kein
    Nextcloud-App-Passwort, auch wenn die Person Technik ist."""

    KIND = {"email": "erika@example.org", "name": "E", "groups": ["Technik"], "auth_art": "abgeleitet"}

    def test_nie_admin(self):
        self.assertFalse(pbx.is_admin(self.KIND))
        self.assertTrue(pbx.is_admin({"email": "t@example.org", "groups": ["Technik"]}), "gewoehnliche Anmeldung bleibt Admin")

    def test_admin_app_mit_kind_admin(self):
        # Paket in APP_ADMIN: die Haupt-API meldet kind_admin, dann zaehlen die Gruppen der Person
        self.assertTrue(pbx.is_admin({**self.KIND, "kind_admin": True}))
        self.assertFalse(pbx.is_admin({**self.KIND, "kind_admin": True, "groups": []}), "nie mehr als die Person")

    def test_kein_nextcloud_passwort_und_kein_konto(self):
        with pbx.app.test_request_context("/", headers={"Authorization": "Bearer rw_app_" + "x" * 43}), \
                mock.patch.object(pbx, "current_user", return_value=self.KIND):
            self.assertIsNone(pbx._rosenweg_konto())
        with mock.patch.object(pbx, "current_user", return_value=self.KIND), \
                mock.patch.object(pbx.requests, "post") as post:
            r = pbx.app.test_client().post("/api/telefon/privat/nextcloud", headers={"Authorization": "Bearer rw_app_" + "x" * 43},
                                           json={"app": PAKET, "geraet_kennung": KENNUNG})
        self.assertEqual(r.status_code, 401)
        post.assert_not_called()

    def test_haupt_zugang_bekommt_es_weiter(self):
        normal = {"email": "erika@example.org", "name": "E", "groups": []}
        with pbx.app.test_request_context("/", headers={"Authorization": "Bearer rw_app_" + "x" * 43}), \
                mock.patch.object(pbx, "current_user", return_value=normal):
            self.assertEqual(pbx._rosenweg_konto()["email"], "erika@example.org")


if __name__ == "__main__":
    unittest.main()
