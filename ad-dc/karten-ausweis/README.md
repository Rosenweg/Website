# Karten-Anmeldung an den Stationen: Ausgabestelle auf den DCs

Karte auflegen, angemeldet (Entscheid Stefan 30.12.2026: vorhandene
Rosenweg-Karten, ohne PIN, auch Technik und Präsident mit allen Rechten).

1. Die Station liest die Karten-UID, erzeugt ein Schlüsselpaar und schickt UID
   und CSR mit ihrem Stationstoken an `POST /api/stations/:id/karte`.
2. Die API prüft Station, Karte (live in UniFi Access) und Konto und fragt hier
   nach einem Zertifikat (`lib/stationskarte.js`).
3. `karten-ausweis.py` stellt ein Zertifikat für fünf Minuten aus.
4. Die Station holt damit ein Kerberos-Ticket (PKINIT) bei dc1 oder dc2.

Kein Passwort wird gelesen, gesetzt oder geändert.

## Was hier liegt

| Datei | Zweck |
|---|---|
| `karten-ausweis.py` | Dienst auf Port 8447, IPv4 und IPv6, nur für die Haupt-API |
| `karten-ausweis.service` | Unit; `ERLAUBT` nennt die Adressen der Haupt-API |
| `einrichten.sh` | CA, KDC-Zertifikat, PKINIT, Dienst, Rückweg |
| `karten_ausweis_test.py` | `python3 karten_ausweis_test.py` |

Auf den DCs: `/var/lib/samba/private/karten-ca` (root, 0700) mit `ca.key`,
`ca.pem`, `kdc.key`, `kdc.pem`, `geheimnis`. Das Geheimnis steht zusätzlich als
`KARTEN_AUSWEIS_SECRET` in der `.env` der Haupt-API. **Wer den CA-Schlüssel hat,
kann sich als jede Person anmelden**: nie kopieren ausser zwischen den DCs. Wer
das Geheimnis und die Adresse der Haupt-API hat, ebenso: CT 128 ist damit so
schützenswert wie ein DC.

Das CA-Zertifikat (öffentlich) liegt fest auf den Stationen
(`os-stationen roles/desktop/files/karten-ca.pem`). Neue CA: dort ersetzen.

## Grenzen

Ausgestellt wird nur für aktive Personenkonten der Gruppe `rosenweg`, nie für
eingebaute Konten, Dienst- oder Rechnerkonten, höchstens 30-mal je Minute und
nur mit gültiger HMAC-Unterschrift (Zeitfenster 60 s, jede Nonce einmal).

Die Karten-UID lässt sich mit passendem Gerät kopieren. Das ist beim Entscheid
bekannt gewesen; eine verlorene Karte deshalb sofort entziehen.

## Einrichten

Zuerst dc2 (dc1 trägt die FSMO-Rollen), dazwischen eine Anmeldung prüfen. Der
CA-Schlüssel geht nur durch die Pipe, nie auf eine Platte dazwischen:

    dc1# ./einrichten.sh ca
    ssh … dc1 ./einrichten.sh ausgeben | ssh … dc2 ./einrichten.sh annehmen
    dc2# ./einrichten.sh kdc && ./einrichten.sh dienst
    dc1# ./einrichten.sh kdc && ./einrichten.sh dienst

PKINIT muss auf **beiden** DCs an sein: die Station nimmt den, den sie findet.
Rückweg: `./einrichten.sh zurueck`. Schneller Notausschalter ohne DC:
`KARTEN_AUSWEIS_SECRET` in der `.env` der API leeren und die API neu starten
(laufende Karten-Sitzungen lassen sich weiterhin entziehen).

CA und KDC-Zertifikate gelten bis Ende 2036.
