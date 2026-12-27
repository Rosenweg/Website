"""Voicemail an die Gruppe Technik: ueber die Haupt-API, sonst direkt. Nichts geht wirklich hinaus."""
import unittest
from unittest import mock

import requests

import voicemail

API = "http://api.test/api/pbx/voicemail-meldung"
GW = "http://gw.test/gateway/send"
ANALYSE = {**voicemail.EMPTY_ANALYSIS, "summary": "Licht defekt"}


def antwort(status=200, daten=None):
    r = mock.Mock(status_code=status, ok=status < 400, text="")
    r.json.return_value = daten
    return r


class Meldung(unittest.TestCase):
    def senden(self, api, url=API, ziel="Rosenweg Technik"):
        rufe = []

        def post(u, headers=None, json=None, timeout=None):
            rufe.append((u, headers, json))
            if u != API:
                return antwort()
            if isinstance(api, Exception):
                raise api
            return api

        with mock.patch.object(voicemail.requests, "post", post), \
             mock.patch.multiple(voicemail, MELDUNG_URL=url, WA_TARGET=ziel, FORWARD_SECRET="geheim",
                                 GATEWAY_SEND_URL=GW, GATEWAY_API_KEY="mg_x"):
            ergebnis = voicemail.deliver_whatsapp("+41791234567", "1.2", "Hallo", ANALYSE, "QUJD")
        return ergebnis, rufe

    def test_text_ueber_api_aufnahme_direkt(self):
        ergebnis, rufe = self.senden(antwort(daten={"ok": True, "whatsapp": True}))
        self.assertEqual(ergebnis, (True, None))
        self.assertEqual([r[0] for r in rufe], [API, GW])
        self.assertEqual(rufe[0][1]["X-PBX-Secret"], "geheim")
        self.assertTrue(rufe[0][2]["text"].startswith("*📞 Voicemail von +41791234567*\n\n"))
        self.assertIn("Licht defekt", rufe[0][2]["text"])
        self.assertEqual(len(rufe[1][2]["attachments"]), 1)

    def test_rueckfall_direkt(self):
        for api in (requests.ConnectionError("weg"), antwort(503, {}), antwort(200, {"whatsapp": False}), antwort(200, [])):
            ergebnis, rufe = self.senden(api)
            self.assertEqual(ergebnis, (True, None))
            self.assertEqual([r[0] for r in rufe], [API, GW, GW])
            self.assertEqual(rufe[1][2]["title"], "📞 Voicemail von +41791234567")
            self.assertIn("Licht defekt", rufe[1][2]["body"])

    def test_ohne_adresse_oder_mit_testgruppe_nie_ueber_api(self):
        for kw in ({"url": ""}, {"ziel": "Testgruppe"}):
            _, rufe = self.senden(AssertionError("API darf nicht gefragt werden"), **kw)
            self.assertEqual([r[0] for r in rufe], [GW, GW])
            self.assertEqual({r[2]["to"] for r in rufe}, {kw.get("ziel", "Rosenweg Technik")})


if __name__ == "__main__":
    unittest.main()
