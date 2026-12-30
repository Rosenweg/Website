#!/usr/bin/env python3
"""karten-ausweis — kurzlebige Zertifikate fuer die Karten-Anmeldung an Stationen.

Laeuft auf dc1 und dc2 (root, /opt/karten-ausweis). Die Haupt-API prueft Karte
und Station und fragt hier nach einem Zertifikat fuer die Person; die Station
holt damit ihr Kerberos-Ticket (PKINIT). Kein Passwort wird gelesen oder gesetzt.

Der CA-Schluessel liegt nur auf den DCs: wer dort root ist, ist es ohnehin in der
ganzen Domaene. In der API laege er, wo ihn niemand haben soll.

  POST /ausweis   {"email", "csr", "station", "zeit", "nonce"}
                  X-Signatur: HMAC-SHA256(Geheimnis, Rumpf) als Hex
  200 {"benutzer", "zertifikat", "bis"}   403 {"error", "grund"}
                  X-Signatur: HMAC-SHA256(Geheimnis, Nonce + "." + Rumpf) als Hex,
                  damit niemand unterwegs ein anderes Konto einsetzt

Das Geheimnis geht nie ueber die Leitung (HTTP im Servernetz); Zeitfenster und
Nonce verhindern Wiederholung. Ausgestellt wird nur fuer aktive Personenkonten in
der Gruppe PFLICHTGRUPPE, nie fuer die eingebauten Konten."""
import collections
import datetime
import hashlib
import hmac
import http.server
import json
import logging
import os
import re
import socket
import threading
import time

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from cryptography.x509.oid import NameOID, ObjectIdentifier

ORDNER = os.environ.get("KARTEN_CA", "/var/lib/samba/private/karten-ca")
PFLICHTGRUPPE = "rosenweg"
GUELTIG_S = 300
FENSTER_S = 60
JE_MINUTE = 30
# Nur die Haupt-API darf fragen (Adressen aus der Dienst-Umgebung, leer = niemand)
ERLAUBT = set(filter(None, re.split(r"[\s,]+", os.environ.get("ERLAUBT", "").lower())))
DOMAIN = "ad.rosenweg4303.ch"
OID_KLIENT = ObjectIdentifier("1.3.6.1.5.2.3.4")
OID_SMARTCARD = ObjectIdentifier("1.3.6.1.4.1.311.20.2.2")
OID_UPN = ObjectIdentifier("1.3.6.1.4.1.311.20.2.3")
KONTO = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
MAIL = re.compile(r"[a-z0-9._%+'-]{1,64}@[a-z0-9.-]{1,190}")
log = logging.getLogger("karten-ausweis")


class Nein(Exception):
    def __init__(self, grund, text="Fuer diese Person nicht moeglich"):
        super().__init__(grund)
        self.grund, self.text = grund, text


# --- Verzeichnis ------------------------------------------------------------
def samdb():
    from samba.auth import system_session
    from samba.param import LoadParm
    from samba.samdb import SamDB
    lp = LoadParm()
    lp.load_default()
    return SamDB(session_info=system_session(), lp=lp)


def konto_waehlen(treffer):
    """Aus den Verzeichniseintraegen zur Mail genau ein erlaubtes Personenkonto."""
    if len(treffer) != 1:
        raise Nein("kein-konto" if not treffer else "mehrdeutig")
    e = treffer[0]
    name = e["name"].lower()
    if not KONTO.fullmatch(name) or name.endswith("$"):
        raise Nein("name")
    uac = e["uac"]
    # 0x200 normales Konto; 0x2 deaktiviert; Rechner-, DC- und Vertrauenskonten nie
    if not uac & 0x200 or uac & (0x2 | 0x800 | 0x1000 | 0x2000):
        raise Nein("deaktiviert")
    # Eingebaute Konten (Administrator 500, Gast 501, krbtgt 502 ...) nie
    if e["rid"] < 1000 or e["dienst"]:
        raise Nein("eingebaut")
    if not e["in_gruppe"]:
        raise Nein("gruppe")
    # Abgleich mit dem UPN, unter dem der KDC das Zertifikat dem Konto zuordnet
    if e["upn"].lower() != f"{name}@{DOMAIN}":
        raise Nein("upn")
    return name


def konto_suchen(email):
    import ldb
    from samba.dcerpc import security
    from samba.ndr import ndr_unpack
    db = samdb()
    basis = str(db.domain_dn())
    g = db.search(basis, scope=ldb.SCOPE_SUBTREE, attrs=["dn"], expression=f"(&(objectClass=group)(sAMAccountName={PFLICHTGRUPPE}))")
    if len(g) != 1:
        raise RuntimeError("Pflichtgruppe nicht gefunden")
    gruppe = ldb.binary_encode(str(g[0].dn))
    wert = ldb.binary_encode(email)
    treffer = []
    for e in db.search(basis, scope=ldb.SCOPE_SUBTREE, expression=f"(&(objectClass=user)(!(objectClass=computer))(mail={wert}))",
                       attrs=["sAMAccountName", "userAccountControl", "objectSid", "userPrincipalName", "servicePrincipalName"]):
        drin = db.search(basis, scope=ldb.SCOPE_SUBTREE, attrs=["dn"],
                         expression=f"(&(distinguishedName={ldb.binary_encode(str(e.dn))})(memberOf:1.2.840.113556.1.4.1941:={gruppe}))")
        treffer.append({
            "name": str(e["sAMAccountName"][0]), "uac": int(str(e["userAccountControl"][0])),
            "rid": ndr_unpack(security.dom_sid, e["objectSid"][0]).split()[1],
            "upn": str(e["userPrincipalName"][0]) if "userPrincipalName" in e else "",
            "dienst": "servicePrincipalName" in e, "in_gruppe": len(drin) == 1,
        })
    return konto_waehlen(treffer)


# --- Zertifikat -------------------------------------------------------------
def der(tag, inhalt):
    n = len(inhalt)
    laenge = bytes([n]) if n < 128 else bytes([0x81, n]) if n < 256 else bytes([0x82, n >> 8, n & 255])
    return bytes([tag]) + laenge + inhalt


def csr_schluessel(pem):
    try:
        csr = x509.load_pem_x509_csr(pem.encode("ascii"))
    except (ValueError, UnicodeError):
        raise Nein("csr", "CSR nicht lesbar") from None
    k = csr.public_key()
    if not csr.is_signature_valid:
        raise Nein("csr", "CSR-Unterschrift falsch")
    if isinstance(k, rsa.RSAPublicKey) and 2048 <= k.key_size <= 4096:
        return k
    if isinstance(k, ec.EllipticCurvePublicKey) and k.curve.name == "secp256r1":
        return k
    raise Nein("csr", "Schluesselart nicht erlaubt")


def ausstellen(ca_cert, ca_key, schluessel, name, jetzt=None):
    """Alles ausser dem oeffentlichen Schluessel kommt von hier, nie aus dem CSR."""
    jetzt = jetzt or datetime.datetime.now(datetime.timezone.utc)
    bis = jetzt + datetime.timedelta(seconds=GUELTIG_S)
    upn = x509.OtherName(OID_UPN, der(0x0C, f"{name}@{DOMAIN}".encode()))
    z = (x509.CertificateBuilder()
         .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)]))
         .issuer_name(ca_cert.subject).public_key(schluessel)
         .serial_number(x509.random_serial_number())
         .not_valid_before(max(jetzt - datetime.timedelta(seconds=60), ca_cert.not_valid_before_utc)).not_valid_after(bis)
         .add_extension(x509.BasicConstraints(False, None), critical=True)
         .add_extension(x509.KeyUsage(True, False, True, False, False, False, False, False, False), critical=True)
         .add_extension(x509.ExtendedKeyUsage([OID_KLIENT, OID_SMARTCARD]), critical=False)
         .add_extension(x509.SubjectAlternativeName([upn]), critical=False)
         .sign(ca_key, hashes.SHA256()))
    return z, bis


# --- Anfrage ----------------------------------------------------------------
class Waechter:
    """Unterschrift, Zeitfenster, Wiederholung und Menge."""

    def __init__(self, geheimnis, uhr=time.time):
        if len(geheimnis) < 32:
            raise ValueError("Geheimnis zu kurz")
        self.g, self.uhr = geheimnis, uhr
        self.nonces, self.zuletzt = {}, collections.deque()
        self.schloss = threading.Lock()

    def pruefen(self, rumpf, signatur):
        soll = hmac.new(self.g, rumpf, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(soll.encode(), str(signatur or "").encode()):
            raise Nein("signatur", "Nicht erlaubt")
        try:
            a = json.loads(rumpf)
            zeit, nonce = float(a["zeit"]), a["nonce"]
            email, csr, station = a["email"].strip().lower(), a["csr"], a["station"]
        except (ValueError, KeyError, TypeError, AttributeError):
            raise Nein("anfrage", "Anfrage unvollstaendig") from None
        if not (isinstance(nonce, str) and 16 <= len(nonce) <= 64 and isinstance(csr, str) and len(csr) < 8000
                and isinstance(station, str) and re.fullmatch(r"[A-Za-z0-9._-]{1,80}", station) and MAIL.fullmatch(email)):
            raise Nein("anfrage", "Anfrage unvollstaendig")
        jetzt = self.uhr()
        if not abs(jetzt - zeit) <= FENSTER_S:
            raise Nein("zeit", "Uhrzeit weicht ab")
        with self.schloss:
            self.nonces = {n: t for n, t in self.nonces.items() if jetzt - t <= 2 * FENSTER_S}
            if nonce in self.nonces:
                raise Nein("wiederholt", "Schon benutzt")
            while self.zuletzt and jetzt - self.zuletzt[0] > 60:
                self.zuletzt.popleft()
            if len(self.zuletzt) >= JE_MINUTE:
                raise Nein("gebremst", "Zu viele Anfragen")
            self.nonces[nonce] = jetzt
            self.zuletzt.append(jetzt)
        return email, csr, station, nonce

    def unterschrift(self, nonce, rumpf):
        return hmac.new(self.g, nonce.encode() + b"." + rumpf, hashlib.sha256).hexdigest()


def absender(adresse):
    """IPv4 kommt am gemeinsamen Socket als ::ffff:a.b.c.d an."""
    return adresse.split("%")[0].lower().removeprefix("::ffff:")


class Dienst(http.server.BaseHTTPRequestHandler):
    timeout = 10
    waechter = ca_cert = ca_key = None
    suchen = staticmethod(konto_suchen)

    def log_message(self, *a):
        pass

    def antwort(self, code, daten, nonce=None):
        b = json.dumps(daten).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        if nonce:
            self.send_header("X-Signatur", self.waechter.unterschrift(nonce, b))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        self.antwort(200 if self.path == "/health" else 404, {"ok": self.path == "/health"})

    def do_POST(self):
        email = station = "-"
        nonce = None
        if absender(self.client_address[0]) not in ERLAUBT:
            log.warning("abgelehnt grund=adresse von=%s", self.client_address[0])
            return self.antwort(403, {"error": "Nicht erlaubt", "grund": "adresse"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if self.path != "/ausweis" or not 0 < n <= 16384:
                return self.antwort(404, {"error": "Unbekannt"})
            email, csr, station, nonce = self.waechter.pruefen(self.rfile.read(n), self.headers.get("X-Signatur"))
            schluessel = csr_schluessel(csr)
            name = self.suchen(email)
            z, bis = ausstellen(self.ca_cert, self.ca_key, schluessel, name)
        except Nein as e:
            log.warning("abgelehnt grund=%s station=%s person=%s von=%s", e.grund, station, email, self.client_address[0])
            return self.antwort(403, {"error": e.text, "grund": e.grund}, nonce)
        except Exception:
            log.exception("Fehler station=%s", station)
            return self.antwort(500, {"error": "Interner Fehler", "grund": "intern"})
        log.info("ausgestellt konto=%s station=%s seriennummer=%x bis=%s", name, station, z.serial_number, bis.isoformat(timespec="seconds"))
        return self.antwort(200, {"benutzer": name, "zertifikat": z.public_bytes(serialization.Encoding.PEM).decode(),
                                  "bis": bis.isoformat(timespec="seconds")}, nonce)


class Server(http.server.ThreadingHTTPServer):
    address_family = socket.AF_INET6
    daemon_threads = True

    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)   # IPv4 und IPv6
        super().server_bind()


def main():
    if not ERLAUBT:
        raise SystemExit("ERLAUBT fehlt: keine Adresse darf fragen")
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    with open(f"{ORDNER}/ca.pem", "rb") as f:
        Dienst.ca_cert = x509.load_pem_x509_certificate(f.read())
    with open(f"{ORDNER}/ca.key", "rb") as f:
        Dienst.ca_key = serialization.load_pem_private_key(f.read(), None)
    with open(f"{ORDNER}/geheimnis", "rb") as f:
        Dienst.waechter = Waechter(f.read().strip())
    Server(("::", int(os.environ.get("PORT", "8447"))), Dienst).serve_forever()


if __name__ == "__main__":
    main()
