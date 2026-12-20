"""Teil-APKs je Prozessor-Typ, kleinste Android-Version, Rechte erfragen und bedingtes Ausblenden
(Rosenweg Browser, Plan docs/plans/rosenweg-browser.md 3.5-3.7).

* Ein Release mit nativen Bibliotheken fuer genau einen Typ ist eine Teil-APK (telefon_apps_abi);
  arm64-v8a ist zugleich die allgemeine Fassung (aeltere Geraete-App, /apps).
* Das Telefon nennt seinen Typ im Header X-Rosenweg-Abi und bekommt im Katalog die passende Datei.
* Apps mit minSdk ueber der Android-Version des Telefons stehen nicht in dessen Katalog.
* telefon_ausblenden_wenn blendet Chrome nur dort aus, wo Rosenweg Browser installiert ist.

Laufen lassen: cd pbx/api && python3 -m unittest test_teil_apk -v
"""
import base64
import hashlib
import io
import json
import os
import tempfile
import unittest
import zipfile
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ["PBX_DB_PATH"] = os.path.join(_tmp, "pbx-teil-apk.sqlite")
os.environ["PBX_TELEFON_APPS_DIR"] = os.path.join(_tmp, "telefon-apps")
os.environ["PBX_APPS_DATEIEN_DIR"] = os.path.join(_tmp, "apps-dateien")

import adb_updater  # noqa: E402
import apk  # noqa: E402
import app as pbx  # noqa: E402
import db  # noqa: E402

BROWSER = "ch.rosenweg4303.browser"
CHROME = "com.android.chrome"
REPO = "Rosenweg/rosenweg-browser"


def _kopf(ext):
    return {"Authorization": "Basic " + base64.b64encode(f"{ext}:geheim-{ext}".encode()).decode()}


def _sql(befehl, *werte):
    conn = db.connect()
    try:
        r = conn.execute(befehl, werte).fetchall()
        conn.commit()
        return r
    finally:
        conn.close()


class TeilApkTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        for ext in ("2111", "2112", "2113"):
            _sql("INSERT OR IGNORE INTO sip_extensions (ext, name, secret, context, client) VALUES (?,?,?,?,?)",
                 ext, f"Rosenweg Smartphone {ext}", f"geheim-{ext}", "geteilt", "android-sip")

    def setUp(self):
        for ordner in ("telefon-apps", "apps-dateien"):
            os.makedirs(os.path.join(_tmp, ordner), exist_ok=True)
        for k, v in {"TELEFON_APPS_DIR": os.path.join(_tmp, "telefon-apps"),
                     "APPS_DATEIEN_DIR": os.path.join(_tmp, "apps-dateien"),
                     "APPS_KATALOG_REPOS": {REPO: BROWSER}, "APPS_NUR_PRIVAT": set()}.items():
            p = mock.patch.object(pbx, k, v)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(pbx, "_apps_register_auffrischen", lambda erzwingen=False: None)
        p.start()
        self.addCleanup(p.stop)
        p = mock.patch.dict(pbx.APPS_REGISTER, {}, clear=True)
        p.start()
        self.addCleanup(p.stop)
        for tab in ("telefon_apps", "telefon_apps_abi", "apps_versionen", "telefon_apps_ist", "telefon_boot"):
            _sql(f"DELETE FROM {tab}")
        _sql("DELETE FROM config WHERE key = 'telefon_ausblenden_wenn'")
        _sql("INSERT INTO telefon_apps (paket, name, art, gruppen, reihenfolge, aktiv, immer) "
             "VALUES (?, 'Rosenweg Browser', 'apk', '', 10, 1, 1)", BROWSER)
        self.c = pbx.app.test_client()

    def _release(self, abis, version="1.0.0", code=7, inhalt=b"\1", min_sdk=26):
        pak = b"PK\x03\x04" + inhalt * 64
        claims = {"repository": REPO, "repository_owner": "Rosenweg", "ref": f"refs/tags/v{version}",
                  "ref_type": "tag", "event_name": "workflow_dispatch"}
        with mock.patch.object(pbx, "_github_oidc", return_value=claims), \
                mock.patch.object(pbx, "_apk_zertifikat_sha256", return_value=pbx.APPS_SIGNATUR_SHA256), \
                mock.patch.object(pbx, "_apk_manifest", return_value=(BROWSER, code, version)), \
                mock.patch.object(pbx, "_apk_abis", return_value=set(abis)), \
                mock.patch.object(pbx, "_apk_min_sdk", return_value=min_sdk), \
                mock.patch.object(pbx.adb_updater, "anstossen"):
            r = self.c.post("/api/apps/release", headers={"Authorization": "Bearer x"},
                            content_type="multipart/form-data",
                            data={"plattform": "android", "version": version,
                                  "sha256": hashlib.sha256(pak).hexdigest(),
                                  "datei": (io.BytesIO(pak), "rosenweg-browser.apk")})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        return r.get_json(), hashlib.sha256(pak).hexdigest()

    def _katalog(self, ext, **kopf):
        h = dict(_kopf(ext))
        h.update(kopf)
        r = self.c.get("/api/telefon/katalog", headers=h)
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        return r.get_json()

    def _boot(self, ext, sdk=None, abi=None):
        _sql("INSERT OR REPLACE INTO telefon_boot (ext, boot, sdk, abi) VALUES (?, 'b1', ?, ?)", ext, sdk, abi)

    # ── Release ──────────────────────────────────────────────────────────────

    def test_zwei_teil_apks(self):
        arm64, sha64 = self._release({"arm64-v8a"}, inhalt=b"\1")
        arm32, sha32 = self._release({"armeabi-v7a"}, inhalt=b"\2")
        self.assertEqual((arm64["abi"], arm32["abi"]), ("arm64-v8a", "armeabi-v7a"))
        haupt = _sql("SELECT sha256, min_sdk FROM telefon_apps WHERE paket = ?", BROWSER)[0]
        self.assertEqual((haupt["sha256"], haupt["min_sdk"]), (sha64, 26), "allgemeine Fassung = arm64")
        teile = {z["abi"]: z["sha256"] for z in _sql("SELECT abi, sha256 FROM telefon_apps_abi WHERE paket = ?", BROWSER)}
        self.assertEqual(teile, {"arm64-v8a": sha64, "armeabi-v7a": sha32})
        versionen = _sql("SELECT sha256 FROM apps_versionen WHERE schluessel = ?", BROWSER)
        self.assertEqual([v["sha256"] for v in versionen], [sha64], "/apps kennt nur die arm64-Datei")
        self.assertEqual(len([f for f in os.listdir(os.path.join(_tmp, "apps-dateien")) if "armeabi" in f]), 0)

    def test_ganze_apk_ersetzt_teil_apks(self):
        self._release({"arm64-v8a"}, inhalt=b"\1")
        self._release({"armeabi-v7a"}, inhalt=b"\2")
        _, sha = self._release({"arm64-v8a", "armeabi-v7a"}, version="1.0.1", code=8, inhalt=b"\3")
        self.assertEqual(_sql("SELECT COUNT(*) AS n FROM telefon_apps_abi")[0]["n"], 0)
        self.assertEqual(_sql("SELECT sha256 FROM telefon_apps WHERE paket = ?", BROWSER)[0]["sha256"], sha)
        uebrig = [f for f in os.listdir(os.path.join(_tmp, "telefon-apps")) if f.startswith(BROWSER)]
        self.assertEqual(len(uebrig), 1, f"alte Teil-APKs weg: {uebrig}")

    # ── Katalog und Download ─────────────────────────────────────────────────

    def test_katalog_waehlt_nach_typ(self):
        _, sha64 = self._release({"arm64-v8a"}, inhalt=b"\1")
        _, sha32 = self._release({"armeabi-v7a"}, inhalt=b"\2")
        self._boot("2111", sdk=33, abi="armeabi-v7a")
        b = next(a for a in self._katalog("2111")["apps"] if a["paket"] == BROWSER)
        self.assertEqual((b["sha256"], b["download"]), (sha32, f"/api/telefon/apk/{BROWSER}?abi=armeabi-v7a"))
        self.assertEqual(b["min_sdk"], 26)
        self._boot("2112", sdk=33)   # aeltere Geraete-App: kein Typ bekannt
        b = next(a for a in self._katalog("2112")["apps"] if a["paket"] == BROWSER)
        self.assertEqual((b["sha256"], b["download"]), (sha64, f"/api/telefon/apk/{BROWSER}"))

    def test_download_nur_passende_teil_apk(self):
        self._release({"arm64-v8a"}, inhalt=b"\1")
        self._release({"armeabi-v7a"}, inhalt=b"\2")
        r = self.c.get(f"/api/telefon/apk/{BROWSER}?abi=armeabi-v7a", headers=_kopf("2111"))
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.data, b"PK\x03\x04" + b"\2" * 64)
        r.close()
        r = self.c.get(f"/api/telefon/apk/{BROWSER}?abi=x86_64", headers=_kopf("2111"))
        self.assertEqual(r.status_code, 404, "nie eine Datei fuer einen anderen Typ")
        r = self.c.get(f"/api/telefon/apk/{BROWSER}", headers=_kopf("2111"))
        self.assertEqual(r.data, b"PK\x03\x04" + b"\1" * 64)
        r.close()

    def test_zu_altes_android_bekommt_die_app_nicht(self):
        self._release({"arm64-v8a"})
        self._boot("2111", sdk=25, abi="arm64-v8a")
        self.assertNotIn(BROWSER, {a["paket"] for a in self._katalog("2111")["apps"]})
        self._boot("2112", sdk=26, abi="arm64-v8a")
        self.assertIn(BROWSER, {a["paket"] for a in self._katalog("2112")["apps"]})
        _sql("DELETE FROM telefon_boot WHERE ext = '2113'")
        self.assertIn(BROWSER, {a["paket"] for a in self._katalog("2113")["apps"]}, "Version unbekannt: anbieten")

    def test_header_merkt_typ(self):
        _sql("INSERT OR REPLACE INTO telefon_boot (ext, boot) VALUES ('2111', 'b7')")
        self._katalog("2111", **{"X-Rosenweg-Boot": "b7", "X-Rosenweg-Android": "34", "X-Rosenweg-Abi": "armeabi-v7a"})
        z = _sql("SELECT sdk, abi FROM telefon_boot WHERE ext = '2111'")[0]
        self.assertEqual((z["sdk"], z["abi"]), (34, "armeabi-v7a"))
        self._katalog("2111", **{"X-Rosenweg-Boot": "b7", "X-Rosenweg-Abi": "mips"})
        self.assertEqual(_sql("SELECT abi FROM telefon_boot WHERE ext = '2111'")[0]["abi"], "armeabi-v7a",
                         "unbekannter Typ aendert nichts")

    def test_rechte_fragen_im_katalog(self):
        self._release({"arm64-v8a"})
        b = next(a for a in self._katalog("2111")["apps"] if a["paket"] == BROWSER)
        self.assertFalse(b["rechte_fragen"])
        _sql("UPDATE telefon_apps SET rechte_fragen = 1 WHERE paket = ?", BROWSER)
        b = next(a for a in self._katalog("2111")["apps"] if a["paket"] == BROWSER)
        self.assertTrue(b["rechte_fragen"])

    # ── Chrome nur dort ausblenden, wo der Browser laeuft ────────────────────

    def test_ausblenden_wenn(self):
        _sql("INSERT OR REPLACE INTO config (key, value) VALUES ('telefon_ausblenden_wenn', ?)",
             json.dumps({BROWSER: [CHROME]}))
        _sql("INSERT INTO telefon_apps_ist (ext, paket, version_code, geprueft) VALUES ('2111', ?, 7, 0)", BROWSER)
        self.assertIn(CHROME, self._katalog("2111")["ausblenden"])
        self.assertNotIn(CHROME, self._katalog("2112")["ausblenden"], "ohne Browser bleibt Chrome")

    def test_ausblenden_wenn_format(self):
        self.assertEqual(pbx._ausblenden_wenn(json.dumps({BROWSER: [CHROME]})), {BROWSER: [CHROME]})
        for falsch in ("[]", "{", json.dumps({BROWSER: CHROME}), json.dumps({"kein paket": [CHROME]}),
                       json.dumps({BROWSER: ["a b"]})):
            self.assertIsNone(pbx._ausblenden_wenn(falsch), falsch)

    # ── adb-Updater ──────────────────────────────────────────────────────────

    def test_adb_updater_nimmt_teil_apk(self):
        self._release({"arm64-v8a"}, inhalt=b"\1", code=8)
        _, sha32 = self._release({"armeabi-v7a"}, inhalt=b"\2", code=8)
        self._boot("2111", sdk=33, abi="armeabi-v7a")
        _sql("INSERT INTO telefon_apps_ist (ext, paket, version_code, geprueft) VALUES ('2111', ?, 7, 0)", BROWSER)
        conn = db.connect()
        try:
            offen = adb_updater.ausstehend(conn, "2111")
        finally:
            conn.close()
        self.assertEqual([(a["paket"], a["sha256"], a["soll"]) for a in offen], [(BROWSER, sha32, 8)])


class ApkLesenTest(unittest.TestCase):
    def test_abis(self):
        pfad = os.path.join(_tmp, "probe.apk")
        with zipfile.ZipFile(pfad, "w") as z:
            z.writestr("lib/arm64-v8a/libxul.so", b"x")
            z.writestr("lib/arm64-v8a/sub/", b"")
            z.writestr("assets/lib/armeabi-v7a/x.so", b"x")
        self.assertEqual(apk.abis(pfad), {"arm64-v8a"})
        with zipfile.ZipFile(pfad, "a") as z:
            z.writestr("lib/armeabi-v7a/libxul.so", b"x")
        self.assertEqual(apk.abis(pfad), {"arm64-v8a", "armeabi-v7a"})
        self.assertEqual(apk.abis(os.path.join(_tmp, "fehlt.apk")), set())
        self.assertIsNone(apk.min_sdk(pfad), "ohne Manifest: keine Grenze")


if __name__ == "__main__":
    unittest.main()
