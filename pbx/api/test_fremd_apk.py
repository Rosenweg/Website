"""Fremde Apps im Katalog (Stefan 11.12.2026, zuerst WhatsApp): POST /api/apps/fremd/<paket>.

Die Anlage nimmt die APK nur vom Workflow fremd-apk.yml auf main, nur fuer ein zugelassenes Paket,
das schon im Katalog steht, nur mit der Signatur des Herstellers und nur als neuere Fassung.
Seit 12.12.2026 ist apk.FREMDE_SIGNATUREN leer (WhatsApp wieder aus dem Katalog); der Test
traegt dafuer ein Beispielpaket ein.

Laufen lassen: cd pbx/api && python3 -m unittest test_fremd_apk -v
"""
import hashlib
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ["PBX_DB_PATH"] = os.path.join(_tmp, "pbx-fremd.sqlite")
os.environ["PBX_TELEFON_APPS_DIR"] = os.path.join(_tmp, "telefon-apps")
os.environ["PBX_APPS_DATEIEN_DIR"] = os.path.join(_tmp, "apps-dateien")

import apk  # noqa: E402
import app as pbx  # noqa: E402
import db  # noqa: E402

PAKET = "com.example.fremd"
SIGNATUR = "ab" * 32
CLAIMS = {"repository": "Rosenweg/Website", "repository_owner": "Rosenweg", "ref": "refs/heads/main",
          "job_workflow_ref": pbx.FREMD_WORKFLOW, "event_name": "schedule"}
DATEN = b"PK" + b"x" * 100
KOPF = {"Authorization": "Bearer t", "X-Sha256": hashlib.sha256(DATEN).hexdigest()}


class FremdApk(unittest.TestCase):
    def setUp(self):
        db.init_db()
        self.c = pbx.app.test_client()
        conn = db.connect()
        conn.execute("DELETE FROM telefon_apps")
        conn.execute("INSERT INTO telefon_apps (paket, name, art, gruppen, reihenfolge, aktiv, version_code) "
                     "VALUES (?, 'Fremd', 'apk', 'technik', 300, 1, 10)", (PAKET,))
        conn.commit()
        conn.close()
        # Laeuft der Test mit anderen in einem Prozess, ist app schon mit deren Pfaden geladen
        self.ordner = tempfile.mkdtemp()
        self.flicken = [
            mock.patch.object(pbx, "TELEFON_APPS_DIR", self.ordner),
            mock.patch.object(pbx, "_github_oidc", side_effect=lambda t: dict(self.claims) if t else None),
            mock.patch.object(pbx, "_apk_zertifikat_sha256", side_effect=lambda p: self.zertifikat),
            mock.patch.object(pbx, "_apk_manifest", side_effect=lambda p: self.manifest),
            mock.patch.object(pbx.adb_updater, "anstossen"),
            mock.patch.dict(apk.FREMDE_SIGNATUREN, {PAKET: SIGNATUR}),
        ]
        for f in self.flicken:
            f.start()
        self.addCleanup(lambda: [f.stop() for f in self.flicken])
        self.claims = dict(CLAIMS)
        self.zertifikat = apk.FREMDE_SIGNATUREN[PAKET]
        self.manifest = (PAKET, 11, "2.0")

    def zeile(self):
        conn = db.connect()
        try:
            return conn.execute("SELECT * FROM telefon_apps WHERE paket = ?", (PAKET,)).fetchone()
        finally:
            conn.close()

    def schicken(self, daten=DATEN, kopf=KOPF, paket=PAKET):
        return self.c.post(f"/api/apps/fremd/{paket}", data=daten, headers=kopf)

    def test_neue_fassung_kommt_in_den_katalog(self):
        r = self.schicken()
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        z = self.zeile()
        self.assertEqual((z["version_code"], z["version_name"], z["groesse"]), (11, "2.0", len(DATEN)))
        self.assertEqual(z["gruppen"], "technik")   # Freigabe bleibt, wie die Technik sie gesetzt hat
        self.assertTrue(os.path.exists(os.path.join(self.ordner, z["apk_datei"])))
        self.assertEqual(self.c.get(f"/api/apps/fremd/{PAKET}", headers=KOPF).get_json()["sha256"], KOPF["X-Sha256"])

    def test_gleiche_oder_aeltere_fassung_aendert_nichts(self):
        self.manifest = (PAKET, 10, "1.0")
        r = self.schicken()
        self.assertTrue(r.get_json().get("unveraendert"))
        self.assertIsNone(self.zeile()["apk_datei"])

    def test_falsche_signatur(self):
        self.zertifikat = apk.SIGNATUR_SHA256
        self.assertEqual(self.schicken().status_code, 400)
        self.assertIsNone(self.zeile()["apk_datei"])

    def test_falsches_paket_im_apk(self):
        self.manifest = ("com.anderes", 11, "2.0")
        self.assertEqual(self.schicken().status_code, 400)

    def test_pruefsumme_passt_nicht(self):
        self.assertEqual(self.schicken(kopf={**KOPF, "X-Sha256": "0" * 64}).status_code, 400)

    def test_nur_der_workflow_auf_main(self):
        for feld, wert in (("repository", "Rosenweg/anderes"), ("ref", "refs/heads/zweig"),
                           ("job_workflow_ref", "Rosenweg/Website/.github/workflows/ci.yml@refs/heads/main"),
                           ("event_name", "pull_request")):
            self.claims = {**CLAIMS, feld: wert}
            self.assertEqual(self.schicken().status_code, 403, feld)
        self.assertEqual(self.schicken(kopf={"X-Sha256": KOPF["X-Sha256"]}).status_code, 401)

    def test_nur_zugelassene_pakete_die_im_katalog_stehen(self):
        self.assertEqual(self.schicken(paket="com.beliebig").status_code, 404)
        conn = db.connect()
        conn.execute("DELETE FROM telefon_apps")
        conn.commit()
        conn.close()
        self.assertEqual(self.schicken().status_code, 404)   # die CI legt nie selbst eine App an

    def test_keine_resttempdateien(self):
        self.zertifikat = "falsch"
        self.schicken()
        self.assertEqual([f for f in os.listdir(self.ordner) if f.endswith(".tmp")], [])


if __name__ == "__main__":
    unittest.main()
