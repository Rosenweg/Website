# Plan: Rosenweg Telefon überarbeiten (Menüs, Kontakte, Favoriten, Anmeldung)

Stand 20.12.2026 · nur Plan, nichts gebaut · Entscheide Stefan 20.12.2026 in Abschnitt 7 · Grundlage: `phone-rosenweg` origin/main (80866e1b, Version 1.13.3 (68)), `commons-rosenweg` origin/main (cloud 0.18.2), `Rosenweg/website` origin/main (ec37c1e) mit `pbx/api/app.py`, Plan [problem-melden.md](https://github.com/Rosenweg/Website/pull/435) (PR #435)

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

- Das Telefon benutzt aus `cloud` nur Anmeldung und Anmeldeschirm, **nicht** `SpeicherKontakteAbgleich` (cloud 0.16.0, commons#39). Privat setzt es damit Rosenweg Kontakte voraus. Das bleibt so (Entscheid Stefan 20.12.2026, bewusste Ausnahme von Grundregel 5 «Keine App setzt eine andere voraus»).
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
- Entscheid Stefan 20.12.2026: Die eigenen Kontakte kommen **aus der App Rosenweg Kontakte** (Provider mit Rosenweg-Signatur, wie heute). Das Telefon gleicht nicht selbst ab.
- Fehlt Rosenweg Kontakte, **fordert das Telefon zur Installation auf**: Karte oben im Kontakte-Tab «Für deine Kontakte brauchst du Rosenweg Kontakte» mit Knopf «Installieren» (über den Rosenweg Updater bzw. die Apps-Seite; Play-Fassung: Play-Eintrag). Dasselbe bei «Neuer Kontakt» und beim Stern auf einem Nextcloud-Kontakt. Nach der Installation lädt der Tab von selbst neu.
- Der Abschnitt «Rosenweg» (Verzeichnis aus der Anlage) geht auch ohne Rosenweg Kontakte.
- Bearbeiten: immer in Rosenweg Kontakte («In Rosenweg Kontakte öffnen»).
- Geteilt: unverändert (Rosenweg Kontakte schreibt ins Adressbuch, beim Abmelden weg).

---

## 4. Ziel 3: Favoriten je Person, auf allen Telefonen

Ein Favorit ist ein Eintrag mit Reihenfolge: Rosenweg-Nummer **oder** Nextcloud-Kontakt (UID + Nummer). Kurzwahl gehört dazu (gleiche Person, gleiche Liste).

### 4.1 Speicherort: Nextcloud (Entscheid Stefan 20.12.2026)

Abgewogen wurden Haupt-API/Anlage (eigene Tabelle, Push) und Nextcloud. Entschieden: **Nextcloud**, nach Grundregel 7 («Die Einstellungen der App gehören der Person und liegen in ihrer Nextcloud»).

- **Nextcloud-Kontakte** als Favorit: der vorhandene vCard-Stern `X-ROSENWEG-FAVORIT:1`. Rosenweg Kontakte zeigt damit denselben Stern ohne Zusatzarbeit.
- **Rosenweg-Nummern** als Favorit und **Kurzwahl**: eigene Datei `Persönlich/.rosenweg/ch.rosenweg4303.phone.favoriten.json` (`{geaendert, favoriten:[{nummer, name}], kurzwahl}`, `FavoritenAbgleich.kt` im Telefon). Gebaut als eigene Datei statt in `ch.rosenweg4303.phone.json`, weil auf geteilten Telefonen die übrigen Einstellungen weiter über die Anlage reisen; die Anlage gleicht `speed_dial` nicht mehr ab. Die Reihenfolge eigener Kontakte bleibt auf dem Gerät (Kontakt-IDs sind je Gerät verschieden).
- Abgleich beim Start, nach dem Anmelden und beim Zurückkehren in die App; Änderungen nach 3 s hochladen. Es gilt die zuletzt geänderte Fassung der Datei – für Favoriten reicht das (selten auf zwei Telefonen gleichzeitig).
- **Geteilte Telefone**: Nextcloud-Zugang der angemeldeten Person über Rosenweg Gerät (`nextcloud_konto`, App-Passwort aus `nc-token`, nur im Speicher). Die heutige Synchronisierung der Kurzwahl über die Anlage (`AnlageEinstellungen`) fällt für diese Schlüssel weg, damit es nur einen Ort gibt.
- **Private Handys**: Der Stern eines Nextcloud-Kontakts wird über den Provider von Rosenweg Kontakte gesetzt (der Provider braucht dafür einen Schreibaufruf `favorit_setzen`, nur für Rosenweg-signierte Apps). Für die JSON-Datei (Rosenweg-Nummern, Reihenfolge, Kurzwahl) braucht das Telefon einen eigenen Nextcloud-Zugang (`/api/telefon/privat/nextcloud` bzw. Begleit-App).
- Ohne Nextcloud-Zugang: Favoriten nur lokal, Hinweis im Favoriten-Tab.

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

Reihenfolge war: H1 und H2 zuerst, dann H4, dann H3. Ergebnis siehe 5.2a.

### 5.2a Befund Welle 0 (20.12.2026, nur gelesen)

Traefik `access.log.4.gz` (CT 245), 19.12. 08:24–08:36 UTC (09:24–09:36 Schweizer Zeit), Host `authentik.rosenweg4303.ch`:

| Versuch | Weg | Was bei Traefik ankam |
|---|---|---|
| 4× | direkt, thailändische IPv4, Cloudflare-Standorte 172.68.x | nur `authorize` (302) und die Seite `/if/flow/…` (200). **Keine** `/static/…`-Abfrage (Browser nahm alles aus dem eigenen Speicher), **keine** `/api/v3/…` |
| 1× | über den Tunnel (Ausgang IPv6 bei DigitalOcean) | Seite, CSS, `FlowInterface-2026.5.3.js` und rund 60 JS-Teile (304). Die Teile lädt das Skript selbst nach – **das JavaScript lief also**. Trotzdem **keine** `/api/v3/…`-Abfrage |

Damit:
- **H2 unwahrscheinlich:** Unser Ursprung bekommt die Nachprüfungen (304) – Cloudflare hält `/static/dist` nicht selbst vor.
- **H4 ausgeschlossen für CrowdSec:** keine Entscheidung und kein Alarm zu Rolfs Adressen oder Cloudflare-Netzen. UDM-Protokoll noch offen.
- **Der Weg geht für andere:** Am selben Tag kamen Executor-Abfragen anderer Leute über Cloudflare an.
- **H1 bleibt vorne, enger gefasst:** Das Skript läuft, aber seine erste API-Abfrage verlässt Rolfs Browser nicht oder wird vor uns abgewiesen. Gleich mit und ohne Tunnel → es liegt am Zustand von Rolfs Browser, nicht an Netz oder IP. Verdacht: gespeicherte Website-Daten von `rosenweg4303.ch` (z. B. zu grosse oder kaputte Cookies auf `.rosenweg4303.ch`; Cloudflare weist zu grosse Anfragen selbst mit 400 ab, ohne dass sie zu uns kommen), Inhaltsblocker oder ein Browser-Zusatz.
- Cloudflare-Sicherheitsereignisse konnten nicht gelesen werden: Der vorhandene API-Token hat kein «Zone Analytics: Read». Stefan kann im Dashboard unter Sicherheit → Ereignisse nachsehen (sofern der Zeitraum noch vorgehalten wird).

Nächster Schritt (ohne Bau, mit Rolf, je mit Uhrzeit): (1) Anmeldung in Chrome **Inkognito** über `rosenweg4303.ch` → Anmelden; (2) in Chrome Website-Daten von `rosenweg4303.ch` löschen und App-Anmeldung wiederholen; (3) Standardbrowser nennen. Danach prüfen wir die Traefik-Zeilen erneut. Geht (1), liegt es am gespeicherten Zustand – dann ermitteln wir, welche Cookies wir auf `.rosenweg4303.ch` setzen und wie gross sie werden (`js/authentik-auth.js`, `nav.js`), und richten das bei uns.

### 5.3 Nachstellen bei uns

1. **Mobilfunk ohne WLAN** (CH-SIM, IPv6 mit 464XLAT): privates Test-Handy, Rosenweg Telefon in Rolfs Version, Anmeldung mit Chrome, Samsung Internet, Firefox; je einmal mit Datensparmodus und privatem DNS (z. B. AdGuard).
2. **Weg über Asien** (vorerst nicht, Entscheid 20.12.): eigener WireGuard-Ausgang auf einem kleinen Server in Singapur oder Bangkok (Open Source, keine Ausnahme bei Cloudflare). So landet die Anfrage am selben Cloudflare-Standort wie bei Rolf. Damit H2/H3 gezielt.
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
| 3 | Kontakte: `/api/telefon/kontakte` mit Personen-Token, Rosenweg-Abschnitt, Aufforderung zu Rosenweg Kontakte | `website` (pbx-api), `phone-rosenweg` | M |
| 4 | Favoriten und Kurzwahl in der Nextcloud: vCard-Stern setzen, JSON über `cloud/Einstellungen.kt`, Nextcloud-Zugang auf geteilten Telefonen über Rosenweg Gerät | `phone-rosenweg`, `contacts-rosenweg` (Provider: `favorit_setzen`), ggf. `commons-rosenweg` | M |

Wellen 1–4 kommen in der App zusammen als **eine** Version 1.14.0 (jede App nur einmal anfassen); der Server-Teil von Welle 1 darf vorher live gehen. Lokal bauen und testen, Commits sammeln, ein schwerer Bau gleichzeitig.

---

## 7. Entscheide Stefan 20.12.2026

1. Favoriten und Kurzwahl liegen in der **Nextcloud** (vCard-Stern + JSON der App), nicht in der Haupt-API.
2. Einstellungen: Rosenweg-Abschnitt oben, Seltenes unter **«Weitere Einstellungen» eingeklappt**, nichts fällt weg.
3. Private Handys: Die eigenen Kontakte kommen aus **Rosenweg Kontakte**; fehlt die App, fordert das Telefon zur Installation auf (zuerst «selbst abgleichen» gewählt, am selben Tag geändert).
4. Anmeldefehler: **Welle 0 sofort**, nur lesen (Protokolle, Köpfe). Kein Messpunkt in Asien vorerst; Problem melden nicht als eigene Vorab-Version, sondern mit 1.14.0.
