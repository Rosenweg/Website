#!/usr/bin/env python3
"""python3 karten_ausweis_test.py — Pruefungen der Ausgabestelle, ohne DC."""
import datetime, hashlib, hmac, importlib.util, json, os, unittest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
_s = importlib.util.spec_from_file_location("ka", os.path.join(os.path.dirname(os.path.abspath(__file__)), "karten-ausweis.py"))
ka = importlib.util.module_from_spec(_s); _s.loader.exec_module(ka)
G = b"g" * 40
OK = {"name": "anna.muster", "uac": 0x200, "rid": 1200, "upn": "anna.muster@ad.rosenweg4303.ch", "dienst": False, "in_gruppe": True}


def schluessel(): return rsa.generate_private_key(public_exponent=65537, key_size=2048)
def csr(k, cn="egal"):
    return x509.CertificateSigningRequestBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])).sign(
        k, hashes.SHA256()).public_bytes(serialization.Encoding.PEM).decode()
def rumpf(**k):
    return json.dumps({"email": "anna@example.ch", "csr": "x", "station": "desktop-test", "zeit": 1000, "nonce": "n" * 20, **k}).encode()
def sig(r, g=G): return hmac.new(g, r, hashlib.sha256).hexdigest()


class T(unittest.TestCase):
    def nein(self, grund, f, *a):
        with self.assertRaises(ka.Nein) as e: f(*a)
        self.assertEqual(e.exception.grund, grund)

    def test_konto(self):
        self.assertEqual(ka.konto_waehlen([OK]), "anna.muster")
        self.nein("kein-konto", ka.konto_waehlen, [])
        self.nein("mehrdeutig", ka.konto_waehlen, [OK, OK])
        for aend, grund in (({"uac": 0x202}, "deaktiviert"), ({"uac": 0x1000}, "deaktiviert"), ({"rid": 500}, "eingebaut"),
                            ({"dienst": True}, "eingebaut"), ({"in_gruppe": False}, "gruppe"), ({"upn": "x@ad.rosenweg4303.ch"}, "upn"),
                            ({"name": "dc1$"}, "name"), ({"name": "a b"}, "name")):
            with self.subTest(aend): self.nein(grund, ka.konto_waehlen, [{**OK, **aend}])

    def test_waechter(self):
        w = ka.Waechter(G, lambda: 1000)
        r = rumpf()
        self.assertEqual(w.pruefen(r, sig(r))[0], "anna@example.ch")
        self.assertEqual(w.unterschrift("n1", b"{}"), hmac.new(G, b"n1.{}", hashlib.sha256).hexdigest())
        self.nein("wiederholt", w.pruefen, r, sig(r))
        self.nein("signatur", w.pruefen, r, sig(r, b"f" * 40))
        self.nein("signatur", w.pruefen, r, None)
        for k, g in (({"zeit": 900}, "zeit"), ({"zeit": "nan"}, "zeit"), ({"nonce": "kurz"}, "anfrage"), ({"email": "a)(mail=*"}, "anfrage"),
                     ({"station": "a\nb"}, "anfrage"), ({"csr": 5}, "anfrage"), ({"email": None}, "anfrage")):
            r = rumpf(**{"nonce": "m" * 20, **k})
            with self.subTest(k): self.nein(g, w.pruefen, r, sig(r))
        for i in range(ka.JE_MINUTE - 1): r = rumpf(nonce=f"{i:020}"); w.pruefen(r, sig(r))
        r = rumpf(nonce="z" * 20); self.nein("gebremst", w.pruefen, r, sig(r))

    def test_absender(self):
        for a, b in (("::ffff:100.64.2.52", "100.64.2.52"), ("2A02:16A::1", "2a02:16a::1"), ("fe80::1%eth0", "fe80::1")):
            self.assertEqual(ka.absender(a), b)

    def test_zertifikat(self):
        k, ck = schluessel(), schluessel(); jetzt = datetime.datetime.now(datetime.timezone.utc)
        n = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "CA")])
        ca = x509.CertificateBuilder().subject_name(n).issuer_name(n).public_key(ck.public_key()).serial_number(1).not_valid_before(
            jetzt - datetime.timedelta(days=1)).not_valid_after(jetzt + datetime.timedelta(days=1)).sign(ck, hashes.SHA256())
        z, bis = ka.ausstellen(ca, ck, ka.csr_schluessel(csr(k, "administrator")), "anna.muster")
        z.verify_directly_issued_by(ca)
        self.assertEqual(z.subject.rfc4514_string(), "CN=anna.muster")
        o = z.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.OtherName)
        self.assertEqual([x.value for x in o], [b"\x0c\x1eanna.muster@ad.rosenweg4303.ch"])
        self.assertFalse(z.extensions.get_extension_for_class(x509.BasicConstraints).value.ca)
        self.assertLessEqual((bis - jetzt).total_seconds(), 301)
        self.nein("csr", ka.csr_schluessel, "quatsch")


if __name__ == "__main__": unittest.main()
