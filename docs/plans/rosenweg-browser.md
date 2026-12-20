# Plan: Rosenweg Browser (GeckoView) und Lesezeichen je Person

Stand 20.12.2026 · Entscheide Stefan 20.12.2026 in Abschnitt 7 · Grundlage: `Rosenweg/Website` origin/main (1d7e378), `android-sip-rosenweg` origin/main (v1.4-rosenweg.102), `commons-rosenweg` origin/main (cloud 0.18.1), `rosenweg-basis`, `os-stationen` · nur Plan, nichts geändert

Auftrag Stefan 20.12.2026: Auf den geteilten Telefonen nerven bei Chrome die Ersteinrichtung und die Google-Anmeldung nach jedem Personenwechsel, weil Rosenweg Gerät beim Abmelden die Browserdaten löscht. Lesezeichen sollen je Person im Rosenweg-System synchron sein.

Feste Vorgaben (entschieden 20.12.2026, hier nicht neu diskutiert):
- Eigener Browser, Open Source, Engine **GeckoView** (Mozilla), Kotlin-App, Repo `Rosenweg/rosenweg-browser`, GPL-3.0, Logo aus dem Baukasten von `rosenweg-basis`.
- **Geteilte Telefone:** ersetzt Chrome als Standardbrowser (Gerät legt ihn fest), Anmeldung nur über Rosenweg Gerät, keine Ersteinrichtung, keine fremden Konten. Beim Abmelden nur Sitzungsdaten leeren; Lesezeichen liegen im Konto.
- **Desktop und Stationen:** Lesezeichen über eine Erweiterung für Firefox und Chromium.
- **Private Handys vorerst nicht.**
- Der Entscheid vom 24.11.2026 „Browser nicht synchronisierbar“ (Kommentar an `BROWSER_DATEN`, `Katalog.java:438`; `pbx/GETEILTE-TELEFONE.md:67`) gilt für diesen Browser nicht mehr. Für Chrome und andere fremde Browser bleibt er.

---

## 1. Ist-Zustand

| Punkt | Heute | Ort |
|---|---|---|
| Standardbrowser | `BROWSER_PAKET = "com.android.chrome"`, `addPersistentPreferredActivity` für VIEW http/https, bei jedem Start und jeder Abmeldung (`grundregeln`) | `Sperre.java:321-341`, `:280` |
| Browserdaten | `Katalog.sperren()` leert ab Android 9 per `clearApplicationUserData` Chrome, Samsung, Firefox, Edge, Brave, Opera und den aktuellen Standardbrowser | `Katalog.java:439-459`, `:598-623` |
| Folge | nach jeder Anmeldung: Chrome-Willkommen, „Mit Google anmelden?“, Suchmaschinen-Wahl, Benachrichtigungs-Frage. Lesezeichen gibt es praktisch nicht | – |
| Konten | `DISALLOW_MODIFY_ACCOUNTS` in der Sitzung (außer Technik); Chrome fragt trotzdem nach Google | `Sperre.java:525-534` |
| Daten je Person für Apps | `app_daten` in der Haupt-API (Uhr nutzt es): Einträge je Person und App, Version und ETag, letzte Änderung gewinnt, Push an die anderen Geräte | `api/routes/app-daten.js`, `api/lib/app-daten.js` |
| Weg vom geteilten Telefon | `portal_anfrage` an Gerät → PBX `/api/telefon/portal` → Haupt-API mit Einmal-Token (60 s) für die angemeldete Person. Die App sieht nie ein Token | `AnlageProvider.java:145-290`, `pbx/api/app.py:4832` |
| Stationen | nur Chromium mit Richtlinien (`TranslateEnabled`, Kerberos-Negotiate), kein Firefox, keine Erweiterungen | `os-stationen/roles/desktop/parts/65-browser.sh` |
| Windows-PCs | Chrome per GPO, kein Google-Sync | `ad-dc/gpo-rosenweg-look-windows/README.md:75-90` |
| Nextcloud Bookmarks | nicht installiert, nirgends erwähnt | – |

---

## 2. Speicher der Lesezeichen

### 2.1 Optionen

| | A. Haupt-API, `app_daten` | B. Haupt-API, eigene Tabelle `lesezeichen` | C. Nextcloud Bookmarks |
|---|---|---|---|
| Neuer Server-Code | keiner (nur Grenzen je App, siehe 2.3) | Tabelle, Routen, Abgleich, Push: alles neu, aber nach Vorlage | App installieren, nichts Eigenes |
| Geteiltes Telefon | `portal_anfrage`, ein Aufruf je Abgleich, kein Token im Browser | gleich | braucht das Nextcloud-App-Passwort der Sitzung (`nextcloud_konto`); nach Neustart erst neu holen. Genau das hat der Entscheid 27.11.2026 für App-Daten verworfen |
| Abgleich | fertig: `?seit=`, ETag/304, Grabsteine 400 Tage, Konflikt je Eintrag | wie A, nachgebaut | REST-API ohne „seit Version“; Ordner-Baum mit eigener Logik, Konflikte schlecht |
| Push an andere Geräte | fertig (FCM und MQTT, `zustellung/<user_id>/<app>`) | nachbauen | keiner |
| Desktop-Erweiterung | Authentik-Token `rosenweg-apps` (PKCE), auf Stationen still über Kerberos | gleich | Nextcloud-Login oder App-Passwort in der Erweiterung; fremde Erweiterung „floccus“ möglich, aber nicht unsere |
| Löschen mit dem Konto | CASCADE an `users` | CASCADE | über Nextcloud-Löschung |
| Web-Ansicht | später möglich (`/app/browser/`) | gleich | Nextcloud-Oberfläche gratis |

### 2.2 Empfehlung und Entscheid

Empfohlen war A (`app_daten`). **Entschieden (Stefan 20.12.2026): C, Nextcloud Bookmarks.** Die Lesezeichen liegen damit dort, wo die übrigen persönlichen Daten der Person liegen, und sind in der Nextcloud-Oberfläche sichtbar und bearbeitbar. Die Nachteile werden so aufgefangen:

| Nachteil | Lösung |
|---|---|
| App-Passwort auf dem geteilten Telefon | Gerät liefert es schon heute je Sitzung über `nextcloud_konto` (alle Fossify-Apps nutzen das); nach Neustart holt Gerät es neu, der Browser fragt einfach wieder. Beim Abmelden widerruft Gerät es (nc-token) |
| kein „seit Version“ | Abgleich mit Hash: `GET /apps/bookmarks/public/rest/v2/folder/-1/hash` zeigt, ob sich etwas geändert hat; nur dann den Baum holen (`/folder?root=-1&layers=-1`) und Lesezeichen je Ordner |
| Konflikte | Telefon: hält den zuletzt geholten Stand plus eine **Liste offener Änderungen** (anlegen, ändern, verschieben, löschen) und spielt sie beim Abgleich der Reihe nach ein; was anderswo gelöscht wurde, fällt weg, danach gilt der Server-Stand. Erweiterung: dreiseitig (lokal / Server / letzter Stand), wie floccus, weil der Browser die Änderungen nicht einzeln meldet. Während eines Abgleichs Sperre über `POST /public/rest/v2/lock` (gilt 30 min oder bis `DELETE`) |
| kein Push | Telefon: beim Öffnen und alle 5 min im Vordergrund; Erweiterung: alle 5 min. Lesezeichen ändern sich selten, das reicht |
| Server holt Seiteninfos | Bookmarks lädt beim Anlegen Titel/Beschreibung/Vorschaubilder der Seite (Scraping, teils externe Dienste). **Aus**: Admin-Einstellungen `privacy.enableScraping=false`, keine Vorschau-Dienste (Screenly, Webshot, Pageres leer) |
| App fehlt | Welle 1: `occ app:install bookmarks` auf Nextcloud 33; vorher Verträglichkeit der aktuellen Bookmarks-Fassung mit NC 33 prüfen |

### 2.3 Datenmodell in Nextcloud Bookmarks

- Ordner und Lesezeichen wie in Bookmarks; Reihenfolge über `PATCH /folder/<id>/childorder`.
- Ein Lesezeichen kann in Bookmarks in mehreren Ordnern liegen; Browser und Erweiterung legen es immer nur in **einen** und zeigen Mehrfache als eigene Einträge.
- Wurzel: Ordner `-1` der Person. Darin feste Unterordner wie bei Firefox: `Lesezeichenleiste`, `Lesezeichen-Menü`, `Mobil` (die Erweiterung ordnet die Wurzeln des Browsers zu, das Telefon zeigt `Lesezeichenleiste` als Kacheln auf der Startseite und legt Neues in `Mobil` ab).
- Tags und Notizen von Bookmarks bleiben erhalten (werden mitgeführt, nicht angezeigt).
- Einstellungen des Browsers (Suchmaschine) liegen über Rosenweg Gerät auf der Anlage (`einstellungen_holen`/`einstellungen_senden`, je App und Person, wie bei den anderen Rosenweg-Apps); keine Datei in Nextcloud.
- Kein Eintrag in `portal_pfade`/`APP_PFADE` nötig: der Browser spricht die Haupt-API gar nicht an.

---

## 3. Der Browser auf dem geteilten Telefon

### 3.1 Bauform

| Punkt | Festlegung |
|---|---|
| Paket | `ch.rosenweg4303.browser`, Name „Rosenweg Browser“, Gruppenfarbe **Bewohner (Rot `#D62828`)**: für alle Personen, wie die anderen Alltags-Apps (`docs/gruppenfarbe.md`) |
| Sprache, Bau | Kotlin 2.5, Jetpack Compose für die Leisten, `GeckoView` für den Inhalt; JVM 25, AGP 9.5, compileSdk 37.2 (Vorgaben Java-25-Umstellung) |
| minSdk | **26**, vorgegeben von GeckoView 162 (`uses-sdk minSdkVersion=26` im AAR). Telefone mit Android 7 behalten Chrome (3.6) |
| Engine | `org.mozilla.geckoview:geckoview` aus `maven.mozilla.org`, Release-Kanal (heute 162.0.20261214154921). MPL-2.0 ist mit GPL-3.0 verträglich (MPL §3.3) |
| Größe | GeckoView je ABI ~90 MB gepackt (arm64), 200 MB entpackt. Darum **APK je ABI** (arm64-v8a, armeabi-v7a), siehe 3.7 |
| Abhängigkeiten | `ch.rosenweg4303:cloud` (Design `RosenwegStil`, `RosenwegGruppenFarbe`, Updater-Hinweis). Keine Fossify-Commons, keine Mozilla-„Android Components“ (zu groß, Fenix-gebunden) |
| Play-tauglich | AAB, keine Sonderrechte, Datenschutzangaben, kein `QUERY_ALL_PACKAGES`. Auf Play nur, wenn private Handys später dazukommen |

### 3.2 Funktionen (erste Fassung)

- Adressleiste mit Suche (Standard DuckDuckGo, je Person änderbar), Tabs (Liste, schließen, neu), Zurück/Vor/Neu laden, Teilen, „Seite suchen“, Desktop-Ansicht.
- Lesezeichen: Stern in der Adressleiste, Ordner, Liste/Verwalten, Startseite mit den Lesezeichen aus `leiste` als Kacheln.
- Downloads ins öffentliche `Download/` (MediaStore); APKs lassen sich wegen `DISALLOW_INSTALL_APPS` ohnehin nicht installieren.
- Tracking-Schutz: GeckoView `ContentBlocking` streng (ETP strict, Cookie-Banner automatisch ablehnen). **Keine** Erweiterungen im Browser (kein uBlock), weniger Pflege, weniger Angriffsfläche.
- Website-Rechte (Kamera, Mikrofon, Standort, Benachrichtigungen) fragt der Browser je Website; Antworten gelten bis zum Abmelden. Benachrichtigungen von Websites: **aus** (Push-Kanäle überleben die Person nicht sinnvoll).
- **Nicht** in der ersten Fassung: Passwörter speichern (Personenwechsel; kommt später über einen Autofill-Dienst von Rosenweg Passwort), Formulardaten, Sync von Tabs oder Verlauf, Lesemodus, Übersetzen.
- Links aus anderen Apps (Telefon, Messenger, Mail) öffnen im Browser; `CustomTabs` beantwortet der Browser nicht, Android fällt dann auf den Standardbrowser zurück, also wieder auf uns.

### 3.3 Anmeldung und Token-Weg

```
Browser ──call("nextcloud_konto")──▶ Rosenweg Gerät ──▶ {server, benutzer, app_passwort} der angemeldeten Person
Browser ──Basic-Auth (App-Passwort)──▶ Nextcloud /apps/bookmarks/public/rest/v2/…
```

- Kein Konto, kein Anmeldeschirm im Browser. Ist niemand angemeldet, liefert Gerät kein Passwort; der Browser zeigt die Startseite ohne Lesezeichen.
- Das App-Passwort bleibt nur im Speicher des Prozesses (nicht auf Platte), wie bei `Konto.vomGeraet()` in commons. Ein 401 → einmal neu fragen, sonst „nicht angemeldet“.
- Person erkennen: Wechselt `benutzer` oder kommt `ABGEMELDET`, verwirft der Browser seinen lokalen Stand (Schutz, falls ein Broadcast verloren ging).
- Broadcasts `ch.rosenweg4303.ANGEMELDET`/`ABGEMELDET` (Berechtigung `ANLAGE`) empfängt der Browser selbst (`Sitzung.kt`, rund 60 Zeilen). Kein Umweg über `commons-rosenweg`: so braucht das öffentliche Repo kein Token für GitHub Packages und holt keine Kamera- oder Anmeldeschirm-Teile mit (Welle 2 entfällt).
- Manifest: `uses-permission ch.rosenweg4303.permission.ANLAGE`, `<queries><provider android:authorities="ch.rosenweg4303.telefon.anlage"/></queries>`.
- Code für Bookmarks (REST-Client, Hash, Abgleich mit Änderungsliste) als reines Kotlin-Modul `kern` im Browser-Repo mit JVM-Tests gegen eine Bookmarks-Attrappe; die Erweiterung bekommt den REST-Teil in TypeScript.
- Lokal: eine JSON-Datei (Stand, Prüfsumme, offene Änderungen), ausschließlich Kopie, beim Abmelden gelöscht.

### 3.4 Verhalten beim Abmelden

Gerät behandelt den Browser wie den Messenger: Katalog-Eintrag `immer: true`, `persoenlich: true`, und Eintrag in `LOESCHT_SELBST` (Authority `ch.rosenweg4303.browser.rosenweg.loeschen`).

1. Gerät sendet `ABGEMELDET`, der Browser:
   - schließt alle Tabs, beendet die `GeckoSession`s,
   - `GeckoRuntime.storageController.clearData(ClearFlags.ALL)`: Cookies, Verlauf, Cache, Website-Speicher, Website-Rechte, Anmeldungen,
   - lädt offene Änderungen hoch (höchstens 5 s; Gerät gibt das App-Passwort im Nachlauf noch heraus), löscht dann die lokale Lesezeichen-Kopie,
   - löscht die Dateien, die er in dieser Sitzung nach `Download/` gespeichert hat (MediaStore-Einträge der App), und seinen Cache,
   - vergisst die Einstellungen (sie liegen auf der Anlage).
2. Gerät fragt bis 10 s `call("gewischt")` → `{ok:true, zeit}`. Ohne Antwort löscht Gerät wie heute komplett (`clearApplicationUserData`); der Browser startet dann frisch, ohne Ersteinrichtung (es gibt keine).
3. Was bleibt: die App selbst, GeckoView-Profil-Grundeinstellungen (Schrift, Erscheinungsbild des Telefons), nichts Personenbezogenes.

Warum nicht einfach `clearApplicationUserData` wie bei Chrome: es beendet den Prozess, GeckoView braucht danach 1–2 s Kaltstart mit Profil-Neuaufbau, und bei immer-Apps gibt Gerät die Daten sowieso nicht frei. Der Rückfall bleibt als Sicherheitsnetz.

### 3.5 Anpassungen an Rosenweg Gerät (`android-sip-rosenweg`)

| Änderung | Wie | Größe |
|---|---|---|
| Standardbrowser wählbar | `browserFestlegen`: Rangfolge `ch.rosenweg4303.browser` (wenn installiert und auflösbar) > `com.android.chrome`. Vorher `clearPackagePersistentPreferredActivities` für den jeweils anderen | S |
| Festlegung nach Update | `nachInstallation` ruft `browserFestlegen` nach, wie für Launcher und Telefon (Android verwirft die Festlegung beim Ersetzen des Pakets) | S |
| Selbst löschen | `LOESCHT_SELBST` um `ch.rosenweg4303.browser` erweitern | S |
| Chrome ausblenden | **nur serverseitig**: `com.android.chrome` in `telefon_ausblenden` (Liste der Anlage). `Ausblenden.anwenden()` blendet Systempakete aus und schützt Chrome automatisch, solange es der WebView-Anbieter ist (Android 7–9). **Achtung:** ist Chrome kein Systempaket, wird es deinstalliert; ist Rosenweg Browser nicht installiert (Android 7), gar nicht auf die Liste. Darum pro Telefon bedingt: Config `telefon_ausblenden_wenn` = `{"ch.rosenweg4303.browser": ["com.android.chrome"]}`, die Anlage schickt Chrome nur in `ausblenden`, wenn `apps-ist` den Browser meldet (gebaut in Welle 1, gesetzt erst in Welle 5) | S (PBX) |
| Browserdaten fremder Browser | bleibt (`BROWSER_DATEN`), Kommentar anpassen: Entscheid 24.11. gilt für fremde Browser | XS |
| Gefährliche Rechte | `berechtigungenErteilen` erteilt Katalog-Apps alles. Für den Browser **nicht** Standort/Kamera/Mikrofon vorab erteilen, sondern bei Bedarf über den Systemdialog (Katalog-Feld `rechte_fragen`, gebaut in Welle 1, Schalter auf /smartphones) | S |
| README | Abschnitt Browserdaten (`README.md:70`) nachziehen | XS |

Die Anmeldung in Gerät selbst (WebAppActivity, System-WebView) bleibt unberührt; Rosenweg Browser ist **keine** WebView-Implementierung.

### 3.6 Telefone mit Android 7 (SDK 24/25)

GeckoView läuft dort nicht. Die Anlage liest `minSdkVersion` beim Release aus dem Manifest (`min_sdk`) und lässt die App im Katalog von Telefonen mit älterem Android (Header `X-Rosenweg-Android`) weg (Welle 1); das Telefon behält Chrome samt Datenlöschung, `telefon_ausblenden_wenn` greift dort nicht. Wie viele Telefone das betrifft, zeigt `apps-ist`/die Geräteliste; zu prüfen vor Welle 3.

### 3.7 Katalog, App-Register, Release

- **Register** (`apps-register.json`): Eintrag unter `katalog` (`ch.rosenweg4303.browser`: `repo`, `name`, `text`, `fuer`), weil er nur auf den geteilten Telefonen läuft. Vorher auf /smartphones anlegen (sonst 409 beim Release), Gruppen: alle.
- **Katalog** (PBX `telefon_apps`): `immer: true`, `persoenlich: true`, `rechte_fragen: true`; `min_sdk` kommt aus der APK.
- **Zwei APKs je Fassung (entschieden, gebaut in Welle 1):** die CI schickt beide Teil-APKs wie bisher an `/api/apps/release`; die Anlage erkennt den Typ an den nativen Bibliotheken (genau ein `lib/<abi>/`) und legt sie in `telefon_apps_abi` ab. Das Telefon nennt seinen Typ im Header `X-Rosenweg-Abi` und bekommt im Katalog `download` …`?abi=<typ>` mit passender Prüfsumme. Ohne Header (ältere Gerät-Fassung) gilt die arm64-Datei. Gerät braucht dafür nur den Header (Welle 4). Spart je Telefon ~90 MB.
- **Release:** `.github/workflows/apps.yml` ruft `Website/.github/workflows/apps-release.yml` (OIDC), Rosenweg-Signatur, Tag = Version.

### 3.8 Updates von GeckoView

- Mozilla veröffentlicht alle 4 Wochen eine Hauptversion und dazwischen Sicherheits-Punktversionen. Ein Browser mit alter Engine ist das größte Risiko des ganzen Vorhabens.
- **Automatisch:** Dependabot prüft täglich (Registry `maven.mozilla.org`, Gruppe `geckoview`) und öffnet einen PR; die CI baut und testet. Das Versionsschema `162.0.<Build-Zeit>` vergleicht Dependabot richtig (Punktversion = Patch). Instrumententests im Emulator (Seite laden, Lesezeichen, Abmelden) kommen später dazu.
- **Mergen:** Punktversion derselben Hauptversion und grüne Tests → automatisch mergen (`geckoview-automerge.yml`, braucht „Allow auto-merge“ und Branch-Schutz), Release, Gerät verteilt innerhalb 15 min. Neue Hauptversion → automatisch PR, Merge von Hand (API-Änderungen, `@DeprecationSchedule`-Warnungen sind Fehler im Bau).
- Kein ESR-Kanal für GeckoView verfügbar (`geckoview-esr` gibt es nicht); wir folgen Release.

---

## 4. Desktop und Stationen: Erweiterung „Rosenweg Lesezeichen“

Entschieden (Stefan 20.12.2026): **eigene Erweiterung** (nicht floccus), gleicht **alle Lesezeichen** des Browserprofils ab, auch auf **privaten Rechnern** (mit Anleitung).

### 4.1 Bauform

- Ordner `erweiterung/` in `rosenweg-browser`, WebExtension Manifest V3, TypeScript, **eine** Quelle für Firefox (ab 128 ESR) und Chromium/Chrome/Edge. Rosenweg-Logo, Gruppenfarbe Bewohner.
- Gleicht das ganze Profil über `browser.bookmarks` mit Nextcloud Bookmarks ab: Lesezeichenleiste ↔ `Lesezeichenleiste`, „Andere Lesezeichen“/Menü ↔ `Lesezeichen-Menü`, Firefox „Mobil“ ↔ `Mobil`. Zuordnung lokale id ↔ Bookmarks-id in `storage.local`.
- **Erster Abgleich** (wichtig, weil alle Lesezeichen): zusammenführen, nichts löschen. Gleiche URL im gleichen Ordner wird ein Eintrag; Rest wird ergänzt. Vorher Rückfrage mit Zahlen („32 lokal, 18 im Konto, 9 gleich“). Danach dreiseitig wie auf dem Telefon.
- Abgleich: beim Start, alle 5 min (`alarms`), nach lokalen Änderungen (gebündelt 10 s). Sperre über `lock` wie auf dem Telefon.
- Schutz gegen Massenlöschung: verschwindet beim Abgleich mehr als die Hälfte bzw. mehr als 50 Einträge auf einer Seite, hält die Erweiterung an und fragt.

### 4.2 Anmeldung

- Die Erweiterung braucht ein Nextcloud-App-Passwort. Weg: Authentik `rosenweg-apps` per PKCE (`identity.launchWebAuthFlow`, Rücksprung `https://<id>.chromiumapp.org/` bzw. `https://<uuid>.extensions.allizom.org/`, zwei neue Weiterleitungen über `scripts/authentik-apps-ruecksprung.py`), dann holt sie mit diesem Token ein App-Passwort `Lesezeichen auf <Rechner/Browser>` über `POST /api/telefon/privat/nextcloud` der PBX (nimmt Authentik-Tokens `rosenweg-apps` an, geprüft in Welle 1; Body `{app, app_name, geraet, geraet_kennung}`, `geraet_kennung` = Zufallswert je Installation). Abmelden: `POST /api/telefon/privat/nextcloud/widerrufen {geraet_kennung}`. CORS stört nicht: Erweiterungen mit `host_permissions` für `pbx.rosenweg4303.ch` und `nextcloud.rosenweg4303.ch` sind davon ausgenommen. Kein neuer Server-Code. Das Authentik-Token wird danach verworfen; gespeichert wird nur das App-Passwort (`storage.local`).
- Stationen und Domänen-PCs: Authentik meldet über Kerberos still an → **kein Klick**. Privat: einmal „Mit Rosenweg anmelden“ im Browser.
- Abmelden in der Erweiterung: App-Passwort widerrufen (Haupt-API → nc-token), lokale Lesezeichen bleiben im Browser. Im Portal sieht die Person die Passwörter unter ihren Nextcloud-Geräten und kann einzelne entziehen.
- Stationen sind mehrbenutzerfähig: jedes Linux-Konto hat sein Browserprofil, die Erweiterung hält nur Daten dieses Kontos.

### 4.3 Verteilung

| Ziel | Weg |
|---|---|
| Stationen (Chromium) | `os-stationen` 65-browser.sh: Richtlinie `ExtensionInstallForcelist` (aus dem Chrome Web Store, oder eigene `update_url` mit CRX auf `www.rosenweg4303.ch/erweiterung/`) |
| Windows-Domäne (Chrome) | GPO `ExtensionInstallForcelist`, gleiche ID |
| Firefox | Mozilla verlangt eine Signatur von AMO. Empfehlung: **öffentlicher AMO-Eintrag** (private Rechner installieren mit einem Klick); auf Stationen falls Firefox dazukommt `policies.json` `ExtensionSettings` |
| Private Rechner Chrome/Edge | ohne Domäne nur aus dem Chrome Web Store → **Eintrag im Chrome Web Store** (Entwicklerkonto, einmalig 5 USD) und Edge Add-ons. Anleitung auf /apps |
| Updates | über die Stores bzw. `update_url`; Version = Tag im Repo, eigener Release-Workflow `erweiterung.yml` (baut XPI und ZIP, lädt per API zu AMO und Web Store hoch; Schlüssel als Repo-Geheimnisse, von Stefan angelegt) |

---

## 5. Datenschutz

- Neue Datenart in `datenschutz.html` („Welche Daten wir bearbeiten“): **Lesezeichen** (Titel, Adresse, Ordner) je Person, gespeichert in der Nextcloud der Person (App Bookmarks), nur für die Person selbst sichtbar; gelöscht mit dem Nextcloud-Konto. Die Nextcloud ruft die gespeicherten Seiten **nicht** ab (Scraping und Vorschau-Dienste aus).
- Erweiterung: Datenschutzangaben für AMO und Chrome Web Store („Lesezeichen werden nur mit der eigenen Rosenweg-Nextcloud abgeglichen, keine Weitergabe“).
- **Nicht** gespeichert: Verlauf, Cookies, Passwörter, Tabs, Suchanfragen. Auf dem Telefon nur bis zum Abmelden.
- Suchanfragen gehen an die gewählte Suchmaschine (Standard DuckDuckGo), sonst kein Kontakt zu Dritten. GeckoView-Telemetrie aus (`GeckoRuntimeSettings`: `telemetryDelegate` nicht gesetzt, Crash-Reporter nicht an Mozilla), Safe Browsing von Google: **an** (Schutz vor Phishing; GeckoView fragt nur gekürzte Hash-Präfixe ab) — als eigener Satz in der Datenschutzerklärung.
- Gerät-Protokoll (`apps-ist`) meldet nur die Version, keinen Browserinhalt.

---

## 6. Wellen

| Welle | Inhalt | Repos | Prüfung |
|---|---|---|---|
| **1. Server** ✔ 20.12. | Bookmarks 16.2.8 auf Nextcloud 33.0.5 installiert, Scraping aus (`nextcloud/bookmarks.md`); Register-Eintrag `katalog` (nicht öffentlich); Datenschutz-Text; PBX: Teil-APKs je Typ, `min_sdk`, `rechte_fragen`, `telefon_ausblenden_wenn`, adb-Updater (`test_teil_apk.py`). App-Passwort der Erweiterung: vorhandener Endpunkt reicht. **Offen nach Deploy:** /smartphones-Eintrag | website | 161 PBX-Tests, `appregister.test.js` |
| ~~2. commons~~ | entfällt: der Browser liest Broadcasts und Provider selbst (3.3) | – | – |
| **3. Browser** (lokal fertig 20.12.) | Repo (GPL-3.0, Logo `browser` aus dem Baukasten, CI), Modul `kern` mit 18 JVM-Tests, Grundbrowser (Tabs, Startseite mit Kacheln, Dialoge, Rechte, Downloads, Seite durchsuchen, Desktop-Ansicht), Abmelden/`gewischt`, ABI-Splits, GeckoView täglich per Dependabot | rosenweg-browser | JVM-Tests, Lint, detekt lokal. Kein Emulator auf claude-th1 (kein KVM): erste Prüfung auf dem Test-Telefon |
| **4. Gerät** (lokal vorbereitet, 1.4-rosenweg.103) | Standardbrowser-Rangfolge (`Sperre.BROWSER_RANG`), `nachInstallation`, `LOESCHT_SELBST`, Header `X-Rosenweg-Abi`, `rechte_fragen`, README | android-sip-rosenweg | Unit-Tests (`BrowserRangTest`), dann **ein Test-Telefon** (Stefan) |
| **5. Ausrollen** | Browser im Katalog freigeben, Chrome in `ausblenden` (bedingt), Beobachtung 1 Woche | PBX-Config | Stefan auf 2–3 Telefonen |
| **6. Erweiterung** | `erweiterung/` (Firefox + Chromium), Abgleich gegen dieselben Fixtures, Store-Einträge AMO/Chrome/Edge, Authentik-Weiterleitungen, `os-stationen` und GPO, Anleitung auf /apps | rosenweg-browser, website, os-stationen | Station im Test, Firefox und Chromium lokal (Playwright) |

Reihenfolge so, dass nichts kaputt geht: Gerät legt den Browser erst fest, wenn er installiert ist; Chrome verschwindet erst in Welle 5.

---

## 7. Entscheide (Stefan 20.12.2026)

1. Speicher: **Nextcloud Bookmarks** (Empfehlung war `app_daten`).
2. **APK je ABI** (arm64-v8a, armeabi-v7a), Gerät wählt die passende.
3. Suchmaschine Standard: **DuckDuckGo**, je Person änderbar.
4. Erweiterung gleicht **alle Lesezeichen** ab.
5. **Eigene Erweiterung** statt floccus.
6. **Private Rechner** bekommen die Erweiterung, mit Anleitung (Stores).

Vom Plan festgelegt, ohne Rückfrage: Gruppenfarbe Bewohner (Rot), minSdk 26 (GeckoView), Telefone mit Android 7 behalten Chrome, keine Passwörter und keine Erweiterungen im Browser, Tracking-Schutz streng, Website-Benachrichtigungen aus, Safe Browsing an, GeckoView-Punktversionen automatisch.
