"""python3 -m unittest nextcloud/nc-token/test_nc_token.py — /konto-loeschen (Konto-Loeschung).
occ ist eine Attrappe; es wird nichts auf einer echten Nextcloud geloescht."""
import json
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import nc_token  # noqa: E402

KONTEN = {
    "anna": {"email": "Anna@Example.org", "enabled": True},
    "anna-alt": {"email": "anna@example.org", "enabled": False},
    "bert": {"email": "bert@example.org", "enabled": True},
    "chef": {"email": "chef@example.org", "enabled": True},
}


class KontoLoeschenTest(unittest.TestCase):
    def setUp(self):
        self.aufrufe = []

        def occ(*args):
            self.aufrufe.append(args)
            if args[0] == "user:list":
                return json.dumps(KONTEN)
            if args[0] == "user:info":
                return json.dumps({"groups": ["admin"] if args[1] == "chef" else ["stweg3"]})
            if args[0] == "user:delete":
                return "User deleted."
            raise AssertionError(args)

        p = mock.patch.object(nc_token, "occ", side_effect=occ)
        p.start()
        self.addCleanup(p.stop)

    def geloescht(self):
        return [a[1] for a in self.aufrufe if a[0] == "user:delete"]

    def test_alle_konten_der_adresse_auch_deaktivierte(self):
        status, d = nc_token.konto_loeschen(" ANNA@example.org ")
        self.assertEqual(status, 200)
        self.assertEqual(d["geloescht"], ["anna", "anna-alt"])
        self.assertEqual(self.geloescht(), ["anna", "anna-alt"])

    def test_kein_konto(self):
        self.assertEqual(nc_token.konto_loeschen("niemand@example.org")[0], 404)
        self.assertEqual(self.geloescht(), [])

    def test_nie_ein_admin(self):
        status, _ = nc_token.konto_loeschen("chef@example.org")
        self.assertEqual(status, 409)
        self.assertEqual(self.geloescht(), [])


class WiderrufPraefixTest(unittest.TestCase):
    TOKENS = [
        {"id": 1, "name": "g0123456789 Rosenweg Galerie auf Pixel - a1b2c3"},
        {"id": 2, "name": "g0123456789 Rosenweg Dateien auf Pixel - d4e5f6"},
        {"id": 3, "name": "g9999999999 Rosenweg Galerie auf Tablet - 112233"},   # anderes Handy
        {"id": 4, "name": "Rosenweg Geraet 2002"},                                # geteiltes Telefon
        {"id": 5, "name": None},
    ]

    def setUp(self):
        self.aufrufe = []

        def occ(*args):
            self.aufrufe.append(args)
            if args[0] == "user:auth-tokens:list":
                return json.dumps(self.TOKENS)
            if args[0] == "user:auth-tokens:delete":
                return ""
            raise AssertionError(args)

        p = mock.patch.object(nc_token, "occ", side_effect=occ)
        p.start()
        self.addCleanup(p.stop)

    def geloescht(self):
        return [a[2] for a in self.aufrufe if a[0] == "user:auth-tokens:delete"]

    def test_nur_dieses_handy(self):
        self.assertEqual(nc_token.widerrufen_praefix("anna", "g0123456789 "), 2)
        self.assertEqual(self.geloescht(), ["1", "2"])

    def test_nichts_gefunden(self):
        self.assertEqual(nc_token.widerrufen_praefix("anna", "gffffffffff "), 0)
        self.assertEqual(self.geloescht(), [])

    def test_name_hat_den_praefix_mitten_drin_nicht(self):
        self.assertEqual(nc_token.widerrufen_praefix("anna", "Rosenweg Galerie"), 0)


class HandlerPraefixTest(unittest.TestCase):
    """POST /widerrufen-praefix ueber den Handler: Geheimnis, Absender, Praefix-Pruefung."""

    def post(self, koerper, geheimnis="geheim", ip="100.64.2.55"):
        import io
        daten = json.dumps(koerper).encode()
        h = nc_token.Handler.__new__(nc_token.Handler)
        h.client_address = (ip, 1)
        h.path = "/widerrufen-praefix"
        h.headers = {"X-NC-Token-Secret": geheimnis, "Content-Length": str(len(daten))}
        h.rfile = io.BytesIO(daten)
        antworten = []
        h._antwort = lambda code, d: antworten.append((code, d))
        with mock.patch.object(nc_token, "SECRET", "geheim"), \
                mock.patch.object(nc_token, "benutzer_zu", return_value="anna"), \
                mock.patch.object(nc_token, "widerrufen_praefix", return_value=2) as w:
            h.do_POST()
        return antworten[0], w

    def test_ok(self):
        (code, d), w = self.post({"email": "anna@example.org", "praefix": "g0123456789 "})
        self.assertEqual((code, d), (200, {"geloescht": 2}))
        w.assert_called_once_with("anna", "g0123456789 ")

    def test_zu_kurzer_praefix_wird_abgelehnt(self):
        (code, _), w = self.post({"email": "anna@example.org", "praefix": "Ro"})
        self.assertEqual(code, 400)
        w.assert_not_called()

    def test_falsches_geheimnis_und_fremde_adresse(self):
        self.assertEqual(self.post({"email": "anna@example.org", "praefix": "g0123456789 "}, geheimnis="falsch")[0][0], 401)
        self.assertEqual(self.post({"email": "anna@example.org", "praefix": "g0123456789 "}, ip="203.0.113.9")[0][0], 403)


if __name__ == "__main__":
    unittest.main()
