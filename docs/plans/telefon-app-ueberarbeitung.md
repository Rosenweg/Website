# Plan: Rosenweg Telefon überarbeiten (Menüs, Kontakte, Favoriten, Anmeldung)

Stand 20.12.2026 · nur Plan, nichts geändert · Grundlage: `phone-rosenweg` origin/main (80866e1b, Version 1.13.3 (68)), `commons-rosenweg` origin/main (cloud 0.18.2), `Rosenweg/website` origin/main (ec37c1e) mit `pbx/api/app.py`, Plan [problem-melden.md](https://github.com/Rosenweg/Website/pull/435) (PR #435)

Auftrag Stefan 20.12.2026: (1) Menüs und Einstellungen aufräumen, Rosenweg-Design und -Texte, Einstellungsseite wie in den anderen Rosenweg-Apps; (2) Kontakte-Tab mit Rosenweg-Nummern/Bewohnern und den eigenen Nextcloud-Kontakten; (3) Favoriten je Person im Konto, auf allen Telefonen gleich; (4) Anmeldefehler von Rolf Müller finden und «Problem melden» einbauen.

Feste Vorgaben (hier nicht neu diskutiert): Geteilte Telefone voll ins Android-Telefon integriert, private Handys ohne Android-Telefon/Adressbuch (Entscheid 12.12.2026, `Betriebsart.kt`). Rosenweg-Abschnitt oben, keine wichtige Einstellung fällt weg (`commons-rosenweg/docs/ueber-und-einstellungen.md`, 09.12.2026). minSdk 26 bleibt. IPv6 wird nirgends umgangen. Keine Cloudflare-Ausnahme.

Bildschirmfotos: nicht gemacht. Auf claude-th1 gibt es kein KVM (Emulator zu langsam), und das Test-Telefon (CT 148) wurde nicht angefasst. Der Ist-Zustand unten stammt aus dem Code.

---

## 1. Ist-Zustand

### 1.1 Menüs und Einstellungen

| Wo | Heute | Rosenweg-Anteil |
|---|---|---|
| Überlaufmenü (`res/menu/menu.xml`, `MainActivity.kt:223-312`) | Sortieren, Filter, Neuer Kontakt, Anrufliste löschen, Ansicht, Spaltenzahl, Einstellungen, Über, «Mehr Apps» (Play) | «Anmelden/Abmelden (Rosenweg …)», «SIP-Konto von Hand (Technik)», Sipdroid-Info – nur ohne Rosenweg Gerät |
| Tabs | Kontakte, Favoriten, Anrufliste; ein-/ausblendbar, ändern beendet die App (`System.exit`) | – |
| Über | Fossify-Über-Seite mit Fossify-FAQ | keiner |
| Einstellungen (`SettingsActivity.kt:92-188`) | Farben · Allgemein (Englisch, Sprache, Gesperrte Nummern, Datum, Schriftgrösse, Nachname zuerst, Nummern formatieren) · Hauptansicht (Tabs, Standard-Tab, Klick auf Kontakt, Wählfeld beim Start) · Anrufe (Gruppieren, Bestätigen, Näherungssensor, Wischen, Vollbild) · Wählfeld (Kurzwahl, Ziffern verbergen, Vibration, Töne) · Migration (Export/Import) | nur «Nach Updates suchen» unter Farben |

Befunde:
- Der **gemeinsame Rosenweg-Abschnitt** (`RosenwegEinstellungen.einbinden`, Kalender, Uhr, Kamera … haben ihn) fehlt im Telefon noch. Anmeldung und Konto liegen nur im Überlaufmenü.
- **Fehler:** Auf privaten Handys leitet «Gesperrte Nummern» auf die eigene Sperrliste um, `privatAusblenden()` versteckt aber genau diese Zeile. Die private Sperrliste ist nur über die Anrufliste erreichbar.
- PR phone#27 (Sperrliste gehört der Person, Wartebildschirm) ist offen und hat Konflikte.
- Rosenweg-Texte stehen teils fest im Kotlin-Code; 81 Fossify-Sprachordner, Rosenweg nur Deutsch.

### 1.2 Kontakte

| Betriebsart | Quelle heute | Rosenweg-Verzeichnis (Bewohner 3HHWWP, Dienste, Verwaltung) |
|---|---|---|
| Geteilt | Android-Adressbuch (`ContactsHelper`, READ_CONTACTS); Rosenweg Gerät schreibt das Verzeichnis aus `GET /api/telefon/kontakte` als Konto «Rosenweg» hinein | ja, als normale Kontakte gemischt |
| Privat | nur der Provider von Rosenweg Kontakte (`ch.rosenweg4303.commons.contactsprovider`, Signatur-Berechtigung); fehlt die App, nur ein Hinweis | **nein** – `/api/telefon/kontakte` ist nur für Geräte (`_geraet()`) |

- Das Telefon benutzt aus `cloud` nur Anmeldung und Anmeldeschirm, **nicht** `SpeicherKontakteAbgleich` (cloud 0.16.0, commons#39). Privat setzt es damit Rosenweg Kontakte voraus – gegen Grundregel 5 «Keine App setzt eine andere voraus» (`pbx/GETEILTE-TELEFONE.md`).
- Namen bei Anrufen kommen nur aus Kontakten; die Anlage kennt Namen zusätzlich (`/api/pbx/cnam`).

### 1.3 Favoriten und Kurzwahl

- Favoriten = Kontakte mit Stern. Geteilt: Android `STARRED` + Fossify-eigene; privat: Stern aus Rosenweg Kontakte. Die Telefon-App kann selbst **keinen** Stern setzen.
- Für Nextcloud-Kontakte gibt es den Stern schon im Konto: vCard-Feld `X-ROSENWEG-FAVORIT:1` (`cloud/dav/VCard.kt:58`), Rosenweg Kontakte gleicht ihn ab.
- Rosenweg-Nummern (Bewohner, Dienst 2000, Verwaltung) können nirgends Favorit sein, ausser als Android-Kontakt auf genau einem Gerät.
- Reihenfolge und Kurzwahl liegen nur in den Prefs. Auf geteilten Telefonen reisen die Prefs über die Anlage mit (`/api/telefon/einstellungen`, `AnlageEinstellungen.kt`), privat nicht.

### 1.4 Anmeldung

- Privat: `RosenwegAnmeldeSchirm` (cloud). Konto-Anmeldung öffnet Authentik mit einem **einfachen `ACTION_VIEW`** – also im Standardbrowser, egal welcher (kein Custom Tab). Rücksprung `ch.rosenweg4303.phone:/anmeldung`.
- Kommt der Browser nicht zurück, zeigt der Schirm wieder den Grundzustand, ohne Meldung. Kein Protokoll, nur Logcat.
- Seit cloud 0.18 (19.12.) kann die Begleit-App «Rosenweg Anmeldung» die Anmeldung übernehmen.

---

## 2. Ziel 1: Menüs und Einstellungen

### 2.1 Einstellungen

```
Rosenweg
┌─────────────────────────────────────────┐
│ [Logo] Rosenweg Telefon · Version 1.14  │  Kopf in der Gruppenfarbe
├─────────────────────────────────────────┤
│ Konto und Telefonanlage                 │  Nummer 309093 · angemeldet als …
│                                         │  (geteilt: «über Rosenweg Gerät»)
│ Nach Updates suchen                     │
│ Problem melden                          │  neu (Abschnitt 5)
│ Über diese App                          │  Rosenweg-Über-Seite
└─────────────────────────────────────────┘
Anrufe        Gesperrte Nummern · Anruf bestätigen · Näherungssensor ·
              Wischen zum Annehmen · Vollbild bei Anrufen
Wählfeld      Kurzwahl · Töne · Vibration
Anzeige       Schriftgrösse · Nachname zuerst · Farben anpassen
▸ Weitere Einstellungen (eingeklappt)
              Sprache/Englisch · Datumsformat · Tabs · Standard-Tab ·
              Klick auf Kontakt · Wählfeld beim Start · Folgeanrufe gruppieren ·
              Ziffern verbergen · Nummern formatieren · Anrufliste exportieren/importieren
```

- Nichts fällt weg, Seltenes wandert unter «Weitere Einstellungen» (Empfehlung, siehe Frage F2).
- Rosenweg-Texte nach `values/rosenweg.xml`, nicht im Code.
- Private Sperrliste wieder erreichbar (Fehler oben).
- phone#27 neu auf main aufsetzen und hier mitnehmen (Sperrliste reist mit der Person).

### 2.2 Menüs

| Eintrag | Neu |
|---|---|
| Anmelden/Abmelden | aus dem Menü in «Konto und Telefonanlage» |
| SIP-Konto von Hand, Sipdroid-Info | nur für Technik sichtbar (Gruppe aus dem Token), sonst weg |
| Über | in die Einstellungen (Rosenweg-Abschnitt) |
| Ansicht, Spaltenzahl, Filter, «Mehr Apps» | weg (Filter nur noch geteilt für Technik) |
| Neuer Kontakt | privat in die App selbst (Abschnitt 3) bzw. Rosenweg Kontakte |
| Sortieren, Anrufliste löschen, Einstellungen | bleiben |

Tabs ändern ohne `System.exit(0)` (Neuaufbau der Seiten).

---

## 3. Ziel 2: Kontakte aus dem Rosenweg-System

```
Kontakte                                [Suchen]
 Rosenweg ─────────────────────────────────────
   Technik (Dienst)                   2000
   Erika Muster · Haus 9, Whg 03     309031
   Immosense (Verwaltung)             4000
 Meine Kontakte (Nextcloud) ───────────────────
   Anna Beispiel                 079 …
```

**Rosenweg-Verzeichnis**
- Server: `GET /api/telefon/kontakte` auch mit Personen-Token (Bearer der App) erlauben, nicht nur für Geräte. Gleiche Nummernsicht wie heute (`api/lib/nummernsicht.js`: Bewohner nur 3HHWWP). Antwort mit `version`, die App lädt nur bei neuer Version.
- App: eigene kleine Tabelle (Room), Abschnitt «Rosenweg» oben, durchsuchbar, Namen auch für die Anrufliste und eingehende Anrufe.
- Geteilt: bleibt im Android-Adressbuch (Rosenweg Gerät), die App zeigt die Kontakte des Kontos «Rosenweg» nur als eigenen Abschnitt.

**Eigene Kontakte aus der Nextcloud (privat)**
- Empfehlung: Das Telefon gleicht selbst mit `SpeicherKontakteAbgleich` (cloud ≥ 0.16) ab – nur lesen, in die eigene DB, nie ins Android-Adressbuch. Rosenweg Kontakte ist dann nicht mehr Pflicht (Grundregel 5). Bearbeiten: Knopf «In Rosenweg Kontakte öffnen», falls installiert; sonst einfacher Bearbeiten-Dialog später (Frage F3).
- Nextcloud-Zugang: privat über die vorhandene Anmeldung (`/api/telefon/privat/nextcloud`, bzw. Begleit-App).
- Geteilt: unverändert (Rosenweg Kontakte schreibt ins Adressbuch, beim Abmelden weg).

---

## 4. Ziel 3: Favoriten je Person, auf allen Telefonen

Ein Favorit ist ein Eintrag mit Reihenfolge: Rosenweg-Nummer **oder** Nextcloud-Kontakt (UID + Nummer). Kurzwahl gehört dazu (gleiche Person, gleiche Liste).

### 4.1 Speicherort

| | A: Haupt-API / Anlage (Empfehlung) | B: Nextcloud |
|---|---|---|
| Wo | neue Tabelle `telefon_favoriten` (email, pos, art, nummer, kontakt_uid, name, geaendert), `GET/PUT /api/telefon/favoriten` | `Persönlich/.rosenweg/ch.rosenweg4303.phone.json` (Grundregel 7, `cloud/Einstellungen.kt`) + vCard-Stern |
| Geteilte Telefone | Gerät spricht schon mit der Anlage (Provider, wie `einstellungen_holen`) | braucht das Nextcloud-App-Passwort der Person (gibt es, `nc-token`) |
| Private Handys | Bearer der App, wie `/privat/anmelden` | eigener Nextcloud-Zugang |
| Rosenweg-Nummern als Favorit | ja | ja (nur in der JSON-Datei) |
| Gleichzeitige Änderung auf 2 Telefonen | pro Eintrag zusammenführen | ganze Datei, zuletzt geänderte gewinnt |
| Sofort auf anderen Telefonen | Push über FCM möglich («Favoriten geändert») | erst beim nächsten Start/Abgleich |
| Ohne Nextcloud-Konto | geht | geht nicht |
| Aufwand | Server M + App M | Server – + App M |

Empfehlung **A**, weil die Telefon-App ohnehin an der Anlage hängt (Anrufliste, Voicemail, Sperrliste in phone#27), Rosenweg-Nummern sauber gehen und geteilte Telefone keinen Nextcloud-Umweg brauchen.

Damit Rosenweg Kontakte denselben Stern zeigt: Beim ersten Abgleich werden vorhandene `X-ROSENWEG-FAVORIT`-Sterne übernommen. Danach setzt das Telefon den Stern im vCard mit, wenn ein Nextcloud-Kontakt Favorit wird oder nicht mehr; ein Stern, der in Rosenweg Kontakte gesetzt wird, kommt beim nächsten Abgleich ins Telefon. Die Reihenfolge führt die Anlage.

### 4.2 Verhalten

- Stern direkt in der App (Kontakt lange drücken, im Anruf, in der Anrufliste).
- Geteilt: nach dem Anmelden laden, beim Abmelden lokal löschen (wie Sperrliste). Niemand angemeldet: Tab zeigt «Wichtige Nummern» (Technik 2000, Notruf) statt Favoriten.
- Offline: lokale Kopie, Änderungen in einer Warteschlange, beim nächsten Netz senden.

---

## 5. Ziel 4: Anmeldung und «Problem melden»

### 5.1 Was wir wissen

- Rolf Müller (`rolf.mueller`, Thailand), seit 19.12. keine Anmeldung von aussen, mit und ohne Juro-WG-Tunnel. Letzte erfolgreiche App-Anmeldung von aussen: 09.12.
- Die Authentik-Seite (`default-authentication-flow`, Client `rosenweg-apps`) kommt vollständig über Cloudflare an; die Abfrage `/api/v3/flows/executor/…` erreicht Traefik (CT 245) **nie**.
- Gleiche Browserkennung über Cloudflare aus der Schweiz: geht.
- Die App öffnet den **Standardbrowser** (`ACTION_VIEW`), nicht sicher Chrome. Die Kennung «Android 10» sagt wenig: Chrome meldet seit der UA-Kürzung immer «Android 10; K».

Die Executor-Abfrage ist JavaScript der Anmeldeseite. Kommt sie nie an, hat sie entweder der Browser nicht geschickt, oder sie ist zwischen Cloudflare und Traefik verloren gegangen.

### 5.2 Hypothesen (bei uns zu suchen)

| # | Hypothese | Passt dazu | Prüfen (bei uns) |
|---|---|---|---|
| H1 | **Browser führt das Authentik-JavaScript nicht aus** (anderer Standardbrowser, Datensparmodus, Inhaltsblocker, privates DNS) | «mit und ohne Tunnel» – liegt am Gerät, nicht an der IP | Traefik: kamen von Rolfs IP am 19.12. 09:25–09:36 die Abfragen `/static/dist/…` an? Rolf: geht die Anmeldung auf `rosenweg4303.ch` im Browser (gleicher Flow)? Welcher Standardbrowser? |
| H2 | **Veraltete Authentik-Dateien im Cloudflare-Zwischenspeicher eines asiatischen Standorts**, weil unsere Antwortköpfe sie zu lange cachebar machen | CH geht, Thailand nicht | `cf-cache-status`/`Age`/`Cache-Control` für `/static/dist/*` und `/if/flow/*`; Cache-Regeln unserer Zone; Abhilfe bei uns: richtige `Cache-Control`-Köpfe in Traefik, einmal leeren |
| H3 | **IPv6-/MTU-Loch zwischen bestimmten Cloudflare-Standorten und unserem Ursprung** (grössere Anfragen mit Cookies und langer URL gehen verloren); in der Zeit 10.–18.12. wurden IPv6-Routen an der UDM geändert (#400, #407–#409) | kleine Seite geht, grosse Abfrage nicht; nur von weit weg | AAAA unseres Ursprungs; von aussen `ping -6 -M do -s 1452` und grosse Anfrage direkt an den Ursprung; ICMPv6 «Packet Too Big» an der UDM erlaubt? `tcpdump` auf CT 245 nach Verbindungen aus Cloudflare-Asien-Netzen. Abhilfe: PMTU/MSS richten, IPv6 nicht abschalten |
| H4 | **Sperre vor dem Traefik-Protokoll**: UDM-Bedrohungsschutz/Länderfilter oder eine CrowdSec-Entscheidung gegen eine Cloudflare-Adresse | trifft nur bestimmte Wege | `cscli decisions list` (Cloudflare-Netze, Rolfs IP); UDM-Bedrohungsprotokoll 19.12.; Cloudflare-Netze nie sperren (wie die eigenen Netze) |
| H5 | **App/Rücksprung**: ältere App-Fassung bei Rolf, Begleit-App-Weg seit cloud 0.18 | eher nicht (Executor kommt gar nicht an) | App-Version bei Rolf erfragen bzw. aus `/privat/stand` |

Reihenfolge: H1 und H2 zuerst (nur Protokolle lesen und Köpfe abfragen, Minuten), dann H4, dann H3 (braucht einen Messpunkt aussen).

### 5.3 Nachstellen bei uns

1. **Mobilfunk ohne WLAN** (CH-SIM, IPv6 mit 464XLAT): privates Test-Handy, Rosenweg Telefon in Rolfs Version, Anmeldung mit Chrome, Samsung Internet, Firefox; je einmal mit Datensparmodus und privatem DNS (z. B. AdGuard).
2. **Weg über Asien**: eigener WireGuard-Ausgang auf einem kleinen Server in Singapur oder Bangkok (Open Source, keine Ausnahme bei Cloudflare). So landet die Anfrage am selben Cloudflare-Standort wie bei Rolf. Damit H2/H3 gezielt.
3. **Mit Rolf**, sobald «Problem melden» drin ist: Bericht mit Standardbrowser (Paket, Version), Zeitpunkt, Netz – damit sind die Traefik-Zeilen sofort gefunden.
4. Danach den nächtlichen Android-Dauertest um einen Durchlauf «Anmeldung über Mobilfunk» erweitern, falls das Test-Telefon eine SIM hat.

Überbrückung für Rolf: Anmeldung mit der Rosenweg-Karte (NFC) im Anmeldeschirm, falls er sie dabei hat.

### 5.4 Änderungen in der App

- **Problem melden** nach PR #435 (Server-Welle 1, dann `commons-rosenweg` + `phone-rosenweg` zuerst): Knopf im Anmeldeschirm und im Rosenweg-Abschnitt; Hinweis, wenn die Anmeldung nach 2 min nicht zurückkommt; Senden auch ohne Anmeldung mit Mengengrenze; nur ins NOC; 90 Tage. Zusätzlich im Bericht: **Standardbrowser** (Paket, Version) und welcher Weg (Begleit-App, Browser, Karte).
- Je nach Befund H1: Anmeldung in einem **Custom Tab mit Chrome bevorzugt** (androidx.browser), Rückfall Standardbrowser. Erst nach dem Befund entscheiden.

---

## 6. Wellen

| Welle | Inhalt | Repo | Aufwand |
|---|---|---|---|
| 0 | Anmeldefehler: H1, H2, H4 aus Protokollen und Köpfen; Nachstellen über Mobilfunk; danach Messpunkt Asien (H3). Ergebnis und Abhilfe ins JOURNAL | `website` (nur Doku/Edge-Konfig) | S–M |
| 1 | Problem melden: Server (PR #435 Welle 1) und Kotlin-Teil in `cloud`; Telefon 1.13.4 nur damit | `website`, `commons-rosenweg`, `phone-rosenweg` | M |
| 2 | Menüs und Einstellungen (Abschnitt 2), Fehler private Sperrliste, phone#27 neu aufsetzen | `phone-rosenweg` | M |
| 3 | Kontakte: `/api/telefon/kontakte` mit Personen-Token, Rosenweg-Abschnitt, eigener Nextcloud-Abgleich | `website` (pbx-api), `phone-rosenweg` | M–L |
| 4 | Favoriten und Kurzwahl synchron: Tabelle, Endpunkt, Provider-Aufruf in Rosenweg Gerät, App | `website` (pbx-api), `android-sip-rosenweg`, `phone-rosenweg` | M |

Wellen 2–4 kommen zusammen als **eine** Version 1.14.0 (jede App nur einmal anfassen); Welle 1 vorab, weil Rolf wartet. Lokal bauen und testen, Commits sammeln, ein schwerer Bau gleichzeitig.

---

## 7. Offene Fragen an Stefan

- F1 Speicherort der Favoriten: Haupt-API/Anlage (Empfehlung) oder Nextcloud?
- F2 Einstellungen kürzen: Seltenes unter «Weitere Einstellungen» einklappen (Empfehlung), wirklich entfernen, oder nur den Rosenweg-Abschnitt dazu?
- F3 Nextcloud-Kontakte privat: Telefon gleicht selbst ab (Empfehlung) oder weiter nur über Rosenweg Kontakte?
- F4 Versionen: Problem melden vorab als 1.13.4, Rest gebündelt (Empfehlung), oder alles in einer Version?
- F5 Messpunkt Asien für die Fehlersuche: eigener kleiner Server (Empfehlung) oder nur Mobilfunk CH und Rolf?
- F6 Welle 0 (nur lesen: Traefik-/CrowdSec-Protokolle, Köpfe) schon jetzt starten?
