# Plan: «Problem melden» in den Rosenweg-Apps (Log-Versand)

Stand 20.12.2026 · nur Plan, nichts geändert · Grundlage: `rosenweg-basis` (`lib/src/protokoll.dart`, Anmeldeschirm), `commons-rosenweg` (Modul `cloud`), API `api/lib/whatsapp.js` (`resolveTechnikWhatsappGroupId`, `queueWhatsappMessage`), `rateLimitGuard` (wie `api/routes/app-tunnel.js`), NOC (`api/routes/android-dauertest.js` als Muster für eine NOC-Liste)

Anlass: Rolf Müller konnte sich am 19.12.2026 (09:25–09:36) in der Rosenweg-Telefon-App (`ch.rosenweg4303.phone`, Fossify-Fork `phone-rosenweg`, Android 10, Chrome 159) nicht anmelden, mit und ohne WG-Tunnel. Bekannt wurde es nur über eine WhatsApp-Nachricht an Stefan. Die Fehlersuche ging über Traefik-, Authentik- und Cloudflare-Daten: Die Anmeldeseite wurde 6-mal ausgeliefert, die Abfrage `/api/v3/flows/executor/…` danach kam nie an. Die App selbst hat davon nichts gemerkt und nichts gemeldet.

Auftrag Stefan 20.12.2026: Log-Sammler in den Apps, als Plan.

---

## 1. Ist-Zustand

| Wo | Log | Weg zur Technik |
|---|---|---|
| Flutter-Apps (`rosenweg-basis`) | `Protokoll` schreibt `app.log` (1 MB, dann `app.log.1`); Telefone: temporärer Ordner der App | keiner |
| Fossify-Forks, Rosenweg Gerät (`commons-rosenweg`, `android-sip-rosenweg`) | nur Logcat | keiner (Gerät: Teile über Syslog/Anlage) |
| Stationen | Journal → `journal-remote` (CT 128) | vorhanden |

## 2. Ziel

1. **Knopf «Problem melden»**: im Anmeldeschirm (auch **ohne** Anmeldung) und auf der Einstellungsseite (Abschnitt Rosenweg, siehe Einheitlichkeit Über/Einstellungen). Die Person schreibt optional einen Satz, sieht, **was** mitgeht, und schickt ab.
2. **Hinweis bei hängender Anmeldung**: Die App merkt sich den Start einer Browser-Anmeldung (`RosenwegKonto.anmelden`, PKCE-Zustand liegt schon im Speicher). Kommt nach **2 Minuten** kein Rücksprung, zeigt der Anmeldeschirm beim Zurückkehren: «Die Anmeldung ist nicht zurückgekommen. Problem melden?» (ein Tipp). Nie automatisch senden.
3. **Ankunft bei der Technik**: kurze WhatsApp-Meldung an die Technikgruppe (App, Version, Gerät, Person oder «nicht angemeldet», erste Zeile der Beschreibung, Link) und vollständiger Bericht im NOC (Liste «Problemmeldungen», ISP-Admin, Abschnitt Apps).

## 3. Inhalt eines Berichts

- App (Paket, Name, Version, Plattform, Android-/OS-Version, Gerätemodell), Zeit, Zeitzone, Sprache.
- Netz: im Haus ja/nein (Haus-Erkennung der Basis), Tunnel aktiv ja/nein, IPv4/IPv6 vorhanden. **Keine** WLAN-Namen, keine Standorte.
- Anmeldung: Weg (Konto/Karte/QR/Gerät/Begleit-App), letzter Schritt und Zeit des Starts, ob ein Rücksprung kam, Fehlertext.
- Die letzten **200 KB** aus `app.log`/`app.log.1`.
- Beschreibung der Person (höchstens 2000 Zeichen).

Bleibt draussen: Tokens, Codes, Passwörter, Inhalte (bisherige Regel von `Protokoll`). Neu dazu: vor dem Senden ein **Filter** in der Basis, der Muster wie `Bearer …`, `code=`, `refresh_token`, `rw_app_…`, E-Mail-Adressen fremder Personen entfernt (Tests in `rosenweg-basis`).

## 4. Server (Haupt-API)

- `POST /api/apps/problem` (JSON, höchstens 512 KB).
  - **Angemeldet** (Bearer der App): Person aus dem Token.
  - **Nicht angemeldet**: erlaubt, sonst taugt es gerade beim Anmeldefehler nicht. Schutz: `rateLimitGuard` je IP (5/Stunde) und gesamt (100/Stunde), Grössengrenze, Paket muss in `APPS_REGISTER` stehen, Felder streng geprüft. CrowdSec-Szenario für Fluten wie bei den Einmal-Codes.
- Tabelle `app_problemmeldungen` (id, user_id null, paket, version, plattform, geraet, angemeldet, beschreibung, kopf_json, log_text, ip, created_at, erledigt_at, erledigt_von). **Aufbewahrung 90 Tage**, danach löschen (Datenschutzerklärung ergänzen).
- WhatsApp an die Technikgruppe über `queueWhatsappMessage` mit `resolveTechnikWhatsappGroupId()`; je Gerät höchstens eine Meldung in 10 Minuten (die Berichte selbst werden trotzdem gespeichert).
- NOC: Liste mit Filter (App, offen/erledigt), Bericht ansehen, «erledigt». Nur Technik.
- Antwort an die App: Kennnummer, die die App anzeigt («Meldung #123 ist bei der Technik»).

## 5. Apps

| Welle | Inhalt | Repo | Aufwand |
|---|---|---|---|
| 1 | Server: Endpunkt, Tabelle, Aufbewahrung, WhatsApp, NOC-Liste | `Rosenweg/website` | M |
| 2 | Basis: `Problembericht` (sammeln, filtern, senden), Knopf im Anmeldeschirm und in den Einstellungen, Hinweis bei hängender Anmeldung; neue Basis-Version | `rosenweg-basis` | M |
| 3 | Flutter-Apps: nur Basis-Version heben (Skript wie in früheren Wellen) | ~22 Apps | S je App |
| 4 | Kotlin: kleine Logdatei im Modul `cloud` (nur eigene Zeilen, kein ganzes Logcat), gleicher Knopf im `RosenwegAnmeldeSchirm`; Fossify-Forks und Rosenweg Gerät heben | `commons-rosenweg`, Forks, `android-sip-rosenweg` | M, dann S je App |

Die Rosenweg-Telefon-App (`ch.rosenweg4303.phone`, Repo `phone-rosenweg`) ist ein Fossify-Fork, also Kotlin: Rolfs Fall wäre erst mit Welle 4 abgedeckt. Empfehlung darum: Welle 4 direkt nach Welle 2, zuerst nur `commons-rosenweg` und `phone-rosenweg` heben, die übrigen Forks danach.

## 6. Grenzen

- Fehler **im Browserfenster** (Cloudflare, Authentik-Seite) sieht die App nicht. Sie meldet nur «Anmeldung gestartet, nichts zurück», mit Zeit und Netz; daraus findet die Technik die passenden Zeilen in Traefik.
- Läuft die App gar nicht an (Absturz beim Start), hilft nur ein Bericht beim nächsten Start: die Basis merkt sich einen Absturz (`Protokoll` hat den Fehlerfang) und bietet dann «Problem melden» an.

## 7. Offene Fragen (Empfehlung zuerst)

1. **Senden ohne Anmeldung** erlauben? Empfehlung: ja, mit Mengengrenze (sonst nutzlos beim Anmeldefehler).
2. **Wohin melden?** Empfehlung: WhatsApp-Technikgruppe kurz + NOC vollständig.
3. **Aufbewahrung**: Empfehlung 90 Tage.
4. **Rückmeldung an die Person** (z. B. Push «erledigt»)? Empfehlung: später, zuerst nur Kennnummer.
