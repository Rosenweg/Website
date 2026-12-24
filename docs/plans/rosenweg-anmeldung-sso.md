# Plan: Zentrale Anmeldung („Rosenweg Anmeldung“) für alle Rosenweg-Apps

Stand 01.12.2026 · Grundlage: `Rosenweg/Website` origin/main (bd998ca), `commons-rosenweg` (Modul `cloud`), `android-sip-rosenweg` (Rosenweg Gerät), `rosenweg-basis`, `rosenweg-agent`, `os-stationen` · nur Plan, nichts geändert

Entschieden: Stefan hat am 01.12.2026 alle 14 Empfehlungen aus Abschnitt 6 übernommen. Die Wellen unten folgen dem. Präzisierung am selben Tag: private Windows-, macOS- und Debian-Rechner sind Pflichtziele, macOS braucht keine Team-ID.

Auftrag Stefan 01.12.2026: einmal anmelden, dann sind alle Rosenweg-Apps angemeldet; Abmelden und Sperren zentral. (A) Android, private Handys: Begleit-App „Rosenweg Anmeldung“ mit derselben Schnittstelle wie Rosenweg Gerät. (B) Desktop: Kerberos auf Domänen-PCs und Stationen, ein Broker je Benutzer mit gemeinsamem Token-Speicher auf privaten Windows-, macOS- und Debian-Rechnern.

Feste Vorgaben (hier nicht neu diskutiert): Die Begleit-App kommt **nie absichtlich** auf ein geteiltes Telefon (Abschnitt 2.5). Rosenweg Gerät bleibt der Weg dort. Die Rosenweg-Karte meldet weiterhin allein an (Entscheid 26.11.2026). IPv6 wird nirgends umgangen.

---

## 1. Ist-Zustand

| Wo | Wer meldet an | Wie | Was liegt wo |
|---|---|---|---|
| Geteiltes Telefon | Rosenweg Gerät (Device Owner) | Karte, QR oder Konto am Sperrbildschirm | Gerät hält alles. Apps fragen den Provider `content://ch.rosenweg4303.telefon.anlage`: `nextcloud_konto` (App-Passwort), `portal_anfrage` (Flutter: Anfrage an die Haupt-API, die App sieht nie ein Token), `sip_person`, `messenger_konto`. Schutz: Signatur-Berechtigung `ch.rosenweg4303.permission.ANLAGE`, zusätzlich Paket und UID-Signatur im Provider |
| Privates Android | **jede App selbst** | `commons-rosenweg` `RosenwegAnmeldeSchirm`: Karte (NFC), Rosenweg-Konto (Authentik `rosenweg-apps`, PKCE), QR vom Portal (`/smartphones`) | je App: Refresh-Token oder Karten-/QR-Sitzung (`rw_app_…`, EC-Schlüssel im Keystore **dieser App**, Zugang 15 min, 30 Tage, höchstens 20 Sitzungen je Person), je App eigenes Nextcloud-App-Passwort (`POST /api/telefon/privat/nextcloud`). Flutter-Apps nutzen dasselbe über das Plugin der Basis (Kotlin, `AndroidKontoKanal`) |
| Windows-PC der Domäne, Linux-Station | niemand, stille Anmeldung | Kerberos/SPNEGO an Authentik-Quelle `ad-kerberos`, danach PKCE (`stille_anmeldung.dart`, SSPI bzw. GSS-API) | Ticket des Benutzers; Refresh-Token je App nur im Speicher oder Secret Service |
| Privater Rechner (Win/Linux/macOS) | **jede App selbst** | Browser (Localhost-Rücksprung), oder „Mit dem Handy anmelden“ (QR) | je App ein Eintrag in `flutter_secure_storage` (libsecret, Credential Manager, Schlüsselbund ohne Data Protection) |
| Web (`/app/<name>/`) | einmal für die ganze Website | Website-Sitzung | schon zentral, hier nicht betroffen |

**Wo die doppelte Anmeldung entsteht:**
- Privates Handy: n Apps = n Anmeldungen (n× Karte hinhalten oder Browser), n Sitzungen und n Nextcloud-App-Passwörter. Abmelden geht je App; zentral nur über das Portal (`/api/apps/sitzungen`, `alle-abmelden`).
- Privater Rechner: dasselbe, je App ein Browser-Durchlauf alle 30 Tage.
- Nicht doppelt: Stationen und Domänen-PCs (Ticket), geteilte Telefone (Gerät).

---

## 2. Zielbild Android (privates Handy)

### 2.1 Rolle der Begleit-App: Optionen

| | A. Provider (wie Gerät) | B. AccountManager-Kontotyp |
|---|---|---|
| Idee | App `ch.rosenweg4303.anmeldung` mit ContentProvider, gleiche Methoden wie Gerät | Authenticator-Dienst, Apps rufen `getAuthToken()` |
| Änderung in den Apps | minimal: `Konto.vomGeraet()` kennt eine zweite Quelle (ein Ort: `commons-rosenweg`, Flutter über das Plugin der Basis) | Fossify-Forks: neuer Code je App; Flutter: neues Plugin |
| Signaturschutz | Signatur-Berechtigung plus Prüfung des Aufrufers im Provider, wie bei Gerät erprobt | automatisch bei gleicher Signatur, sonst Rückfrage an die Person; Konto in den Systemeinstellungen sichtbar |
| Gleiche Schnittstelle wie Gerät | **ja**, dieselben Methodennamen | nein, zweiter Mechanismus neben Gerät |
| Abmelden/Sperren | Broadcast und Provider-Antwort | System kennt „Konto entfernen“ (Vorteil), Apps erfahren es aber nicht von selbst |
| Risiko | Authority darf nicht gleich sein (siehe 2.2) | AccountManager-Sichtbarkeit und Rückfragen verwirren Bewohner |

**Empfehlung: A (Provider).** Es ist genau das erprobte Muster von Gerät, der Aufwand in den Apps liegt an einer Stelle, und beide Quellen bleiben für die Apps austauschbar.

### 2.2 Schnittstelle der Begleit-App

- **Authority** `ch.rosenweg4303.anmeldung.zugang` (nicht die von Gerät: zwei Apps mit gleicher Authority lassen sich nicht zusammen installieren, `INSTALL_FAILED_CONFLICTING_PROVIDER`). Paket `ch.rosenweg4303.anmeldung`, Gruppenfarbe Bewohner.
- **Berechtigung:** die Begleit-App deklariert **dieselbe** `ch.rosenweg4303.permission.ANLAGE` (Signatur). Zwei Apps mit gleichem Zertifikat dürfen eine Berechtigung beide deklarieren; die Apps brauchen so kein neues `uses-permission`. **Zu prüfen:** (a) Verhalten auf Android 8 bis 15, wenn Gerät fehlt und die Begleit-App später nachinstalliert wird (werden schon installierten Apps die Berechtigung nachträglich erteilt?), (b) Deinstallation einer der beiden Deklarierer. Fällt der Test schlecht aus, kommt eine zweite Berechtigung `…permission.ANMELDUNG` und ein App-Update ist Pflicht.
- **Methoden** (`call()`, wie bei Gerät mit `checkCallingPermission` und Signaturprüfung des Aufrufers; Paket vom Binder, nie aus den Extras):

| Methode | Antwort | Wer |
|---|---|---|
| `nextcloud_konto` | `{server, benutzer, app_passwort}`, ein App-Passwort **je Aufruferpaket** | alle Fossify-Forks, Flutter-Apps mit Nextcloud |
| `zugang_token` (neu) | `{token, bis, sitzung}`: kurzlebiger Zugang nur für das Aufruferpaket | Flutter-Apps (und Karten) |
| `zustand` (neu) | `{angemeldet, name, email, weg, sitzung}` | alle, Anmeldeschirm entscheidet damit |
| `anmeldung_anfordern` (neu) | Intent der Begleit-App („Jetzt anmelden“), Ergebnis per `startActivityForResult` | Apps ohne Anmeldung |

`portal_anfrage` (Anfrage-Weiterleitung wie bei Gerät) bieten wir **nicht** an: Flutter-Apps laden Dateien bis 500 MB (`/api/documents`) und Fotos hoch, das passt nicht durch Binder (~1 MB, Gerät begrenzt auf 512 KiB). Stattdessen bekommt die App ein eigenes kurzes Token (2.3). Auf geteilten Telefonen bleibt `portal_anfrage` bei Gerät, weil dort die Person kein Token halten darf.
- **Broadcast** `ch.rosenweg4303.anmeldung.ANGEMELDET` / `ABGEMELDET` (Empfänger-Berechtigung `ANLAGE`, wie `GeraetPerson.kt` bei Gerät); zusätzlich trägt jede Antwort eine Marke `sitzung`, die wechselt.
- **Anmelden in der Begleit-App:** der vorhandene Schirm aus `commons-rosenweg` (Karte, Rosenweg-Konto, QR), unverändert wiederverwendet. Keine neue Bildschirmlogik.

### 2.3 Token-Modell

```
Begleit-App  ──Haupt-Sitzung──▶  Server        (Karte/QR: rw_app_ mit Schlüssel im Keystore der Begleit-App,
     │                                            oder Authentik-Refresh-Token; Haupt-Token verlässt die Begleit-App nie)
     │ call("zugang_token")  (Aufrufer = Paket X, vom Binder)
     ▼
App X  ◀──rw_app_ Kind-Token, 5 min, Paket X──  POST /api/apps/sitzung/ableiten
```

- **Haupt-Token bleibt in der Begleit-App**: Keystore dieser App, nicht exportierbar, Erneuern wie heute (Herausforderung, Unterschrift). Bei Anmeldung per Konto: Refresh-Token verschlüsselt im Keystore wie `RosenwegAnmeldung`.
- **Je App ein eigenes Kind-Token (neu):** `POST /api/apps/sitzung/ableiten`, Bearer = Zugang der Begleit-App, Body `{app: <Paket>}`. Der Server legt eine Zeile in `app_karten_sitzungen` an (Spalten `eltern_id`, `art='abgeleitet'`, `app`), Zugang `rw_app_…` mit **5 Minuten**, behandelt von `authMiddleware` wie die Karten-Zugänge (gleiche Sperrliste `PAT_GESPERRT`, kein Passwort, keine Tokens, keine Passkeys). Die App erneuert nicht selbst, sie fragt den Provider neu (Cache der Begleit-App, 60 s Vorlauf).
- **Wo ausgestellt:** nur am Server. Er prüft: Aufrufer ist eine aktive Haupt-Sitzung der Begleit-App (`app = ch.rosenweg4303.anmeldung`), Zielpaket passt auf `ch.rosenweg4303.*` und steht in der Liste bekannter Apps (`/api/apps/register`), Ratenbegrenzung je Person.
- **Pfade je App (Empfehlung):** das Kind-Token trägt einen Geltungsbereich aus einer Config `app_pfade` (wie `portal_pfade` bei Gerät: `{paket: [...], "*": [...]}`). Fossify-Forks bekommen **gar kein** API-Token, nur das Nextcloud-App-Passwort. So kann eine kompromittierte Galerie die Haupt-API nicht ansprechen.
- **Nextcloud:** die Begleit-App holt je Aufruferpaket ein App-Passwort (`/api/telefon/privat/nextcloud`, Name `<App> auf <Gerät>`), legt es verschlüsselt ab und liefert es auf `nextcloud_konto`. Der Name trägt die Gerätekennung, damit der Token-Dienst (nc-token, CT 104) beim Abmelden **alle** Passwörter dieses Handys widerrufen kann. **Offen:** der Dienst widerruft heute nach exaktem Namen; ein Widerruf nach Präfix oder Liste ist neu (siehe Frage 6).
- **Widerruf je App:** Zeile mit `eltern_id` und `app` auf `revoked_at` setzen (Portal `/smartphones`, Technik; in der Begleit-App Liste „Apps auf diesem Handy“ mit Knopf „Zugang entziehen“). Wirkt nach höchstens 5 Minuten (Ablauf des Kind-Tokens); das Nextcloud-Passwort sofort.
- **Abmelden (alle Apps):** in der Begleit-App oder im Portal. Der Server widerruft die Haupt-Sitzung und **kaskadiert** auf alle Kinder, die Begleit-App widerruft die Nextcloud-Passwörter und sendet `ABGEMELDET`. Apps verwerfen ihr Token, das Anmelden beginnt neu (Rückfall 2.4). Gerät-Daten (Galerie-Cache, Dateien) bleiben auf dem Handy; die Begleit-App löscht sie nicht (nicht ihr Besitz, privates Handy).
- **Audit:** Kind-Sitzungen erscheinen in `/api/apps/sitzungen` unter der Eltern-Sitzung, mit App und Zeit.

### 2.4 Verhalten in den Fällen

| Fall | Verhalten |
|---|---|
| **Begleit-App fehlt** | wie heute: die App zeigt den eigenen Anmeldeschirm und hält eigene Sitzung und App-Passwort. Der Schirm bekommt einen Hinweis „Einmal anmelden für alle Rosenweg-Apps: Rosenweg Anmeldung installieren“ mit Link auf /apps. Kein Zwang. |
| **Begleit-App da, nicht angemeldet** | die App zeigt „Mit Rosenweg Anmeldung anmelden“ (öffnet die Begleit-App) und daneben „Nur in dieser App anmelden“. |
| **Begleit-App da und angemeldet** | die App nimmt die Quelle Begleit-App; kein eigener Schirm, kein eigener „Abmelden“-Knopf (wie bei Gerät, `vomGeraet`). Der Text lautet „Angemeldet über Rosenweg Anmeldung“. |
| **Eigene Sitzung bestand schon** | Migration, siehe 5.3. |
| **Begleit-App zu alt** (Methode unbekannt, leeres Bundle) | wie „fehlt“, mit Hinweis „Rosenweg Anmeldung ist zu alt“. |

Rangfolge in `Konto.laden()`: **Gerät > Begleit-App > eigene Anmeldung**. Ein einziger Ort in `commons-rosenweg` (`Konto.kt`, `RosenwegAnmeldung.kt`, `NextcloudZugang.kt`); Flutter erbt es über das Plugin der Basis, nur Texte und Zustand (`AndroidKonto`) kommen in der Basis dazu.

### 2.5 Gerät UND Begleit-App installiert (Vorgabe Stefan 01.12.2026)

Die Begleit-App gehört nie auf ein geteiltes Telefon. Passiert es trotzdem, darf kein Doppel entstehen: Gerät hat Vorrang, die Begleit-App bietet nichts an und verschwindet. Drei Schichten, von stark nach schwach:

1. **Gerät verhindert und entfernt (Empfehlung, Hauptschutz).** Gerät ist Device Owner und setzt `DISALLOW_INSTALL_APPS` (`Sperre.java`); installiert wird nur aus dem Katalog der Anlage (still, PackageInstaller). Die Begleit-App steht nicht im Katalog und wird auch nicht in `APPS_REGISTER` als „für Telefone“ geführt (neues Feld `nur_privat` im App-Register, `pbx/api/app.py`). Zusätzlich bekommt Gerät eine feste **Sperrliste** (`ch.rosenweg4303.anmeldung`): beim Start, bei jedem Katalog-Abgleich und bei `PACKAGE_ADDED` ruft Gerät `PackageInstaller.uninstall()` still (derselbe Mechanismus wie `Katalog.entfernteDeinstallieren` und `Ausblenden.deinstallieren`) und, solange das Paket noch da ist, `setApplicationHidden(true)`. Aufwand S in `android-sip-rosenweg`. **Zu prüfen:** ob `Ausblenden.java` heute schon jedes nicht verwaltete Nicht-System-Paket entfernt (dann reicht ein Test statt Code).
2. **Begleit-App legt sich selbst still.** Beim Start, bei `BOOT_COMPLETED`, bei `PACKAGE_ADDED` (Manifest-Empfang für Paket-Broadcasts ab Android 8 **zu prüfen**, sonst Prüfung zur Laufzeit, beim Start und täglich über WorkManager) prüft sie:
   - Provider `ch.rosenweg4303.telefon.anlage` vorhanden (`resolveContentProvider`, wie `geraetDa()`), oder Paket `ch.rosenweg4303.telefon` installiert (`<queries>`), oder `DevicePolicyManager.isDeviceManaged()` zusammen mit einem der beiden vorigen. `isDeviceManaged()` allein genügt nicht: ein Handy mit Firmen-MDM wäre ein Fehlalarm.
   - Treffer: Provider antwortet nur noch `{geraet_da: true}`, kein Anmeldeschirm, kein Nextcloud-Passwort, keine Kind-Tokens; eine Meldung „Dieses Telefon wird von Rosenweg Gerät verwaltet. Rosenweg Anmeldung wird nicht gebraucht und entfernt.“; vorhandene Haupt- und Kind-Sitzungen am Server abmelden; dann **eigene Komponenten abschalten** (`PackageManager.setComponentEnabledSetting(DISABLED, DONT_KILL_APP)` für Provider, Launcher-Activity und Empfänger; das darf eine App für sich ohne Sonderrecht). So findet keine andere App den Provider mehr, auch wenn das Paket noch eine Weile installiert ist.
3. **Deinstallation durch die Begleit-App selbst.** Ohne Device Owner kann sich eine App **nicht still** entfernen. Möglich ist nur die Rückfrage an die Person: `Intent(ACTION_DELETE, Uri.parse("package:ch.rosenweg4303.anmeldung"))` (braucht `REQUEST_DELETE_PACKAGES`, normal-Berechtigung), alternativ `PackageInstaller.uninstall()` mit `STATUS_PENDING_USER_ACTION`; beide zeigen den Systemdialog. Das ist nur die Notlösung für den Fall, dass Gerät zu alt ist, um Schicht 1 zu leisten, oder die Person sie von Hand installiert hat und Gerät sie nicht entfernt. Auf einem geteilten Telefon zeigt die Begleit-App den Dialog nur, wenn die Person angemeldet ist oder das Telefon entsperrt ist (kein Dialog auf dem Sperrbildschirm).

**Empfohlene Lösung:** Schicht 1 **und** 2, Schicht 3 nur als Rückfall. Gerät entfernt still und sperrt die Installation, die Begleit-App stilllegt sich sofort und bietet nichts an, bis Gerät sie entfernt hat. Dazu: Gerät nimmt `REQUEST_DELETE_PACKAGES` nicht in Anspruch (es ist Device Owner), und die Begleit-App braucht die Berechtigung nur für Schicht 3.

**Wichtig zur Gegenrichtung (privates Handy wird später zum geteilten Telefon):** Rosenweg Gerät wird als Device Owner auf einem **frisch zurückgesetzten** Telefon eingerichtet (Einrichtungsskript, zu bestätigen); dabei entfällt die Begleit-App ohnehin. Bleibt ein Rest, greift Schicht 1.

---

## 3. Zielbild Desktop

Gemeinsames Modell: **Kerberos zuerst, dann Broker, dann eigene Anmeldung** (neue Reihenfolge in `RosenwegKonto.stillAnmelden()` und `RosenwegSitzung`): Ticket vorhanden? → still anmelden. Sonst: läuft der Broker des Benutzers und ist angemeldet? → Kind-Token holen. Sonst eigener Browser-Weg wie heute.

### 3.1 Domänen-PCs und Stationen: Kerberos

Gibt es heute schon (`stille_anmeldung.dart`, `scripts/authentik-apps-sso.py`). Das Ticket **ist** der gemeinsame Speicher: eine Anmeldung am Rechner, jede App holt sich daraus still ihre eigene Authentik-Sitzung. Zusätzliche Arbeit kleiner als beim Handy.

In Authentik einzurichten oder zu bestätigen (nichts davon in diesem Auftrag geändert):

| Punkt | Soll | Stand |
|---|---|---|
| Quelle `ad-kerberos` | SPN `HTTP/authentik.rosenweg4303.ch@AD.ROSENWEG4303.CH`, Keytab, Benutzerzuordnung `username_link` (AD-Name = Authentik-Name) | laut Skript vorhanden, **Betrieb nicht geprüft** |
| Anwendung `rosenweg-apps` | **implizite** Zustimmung (`default-provider-authorization-implicit-consent`), sonst alle 4 Wochen Rückfall auf den Browser | Skript setzt es, Stand in Produktion nicht geprüft |
| Weiterleitung | Regex `^http://localhost:[0-9]+/anmeldung$` für alle Desktop-Apps | steht in `docs/authentik.md` |
| Hausnetz-Richtlinie `rosenweg-kerberos-nur-hausnetz` | Kerberos nur aus dem Hausnetz (`--hausnetz`) | optional, **Entscheid** (Frage 9) |
| Refresh-Token ≥ 30 Tage, `prompt=login`/`max_age=0` | für „Bestätigen“ bei heiklen Aktionen | in `docs/authentik.md` verlangt |
| Konto im AD deaktiviert | Authentik muss das Konto spiegeln (`users.active`), sonst läuft eine Sitzung bis zum Ablauf weiter | zu prüfen |

Zu ändern in der Basis: Abmelden an Stationen/Domäne ausblenden (die Windows- bzw. Sitzungsabmeldung löscht das Ticket, das ist das zentrale Abmelden); Notebooks der Domäne **außerhalb** des Hausnetzes haben kein Ticket und fallen auf Broker bzw. Browser zurück. Last: jede App macht einen eigenen Authentik-Ablauf pro Start; bei ~40 Apps unkritisch, aber Cache und Zeitpunkt „beim ersten Bedarf“ (nicht beim Start aller Apps) beachten.

### 3.2 Privater Rechner: Rosenweg-Anmeldedienst (Broker je Benutzer)

**Pflichtziele (Stefan 01.12.2026): private Windows-, macOS- und Debian-Rechner.** Domänen-PCs und Stationen brauchen den Broker nicht (3.1), dürfen ihn aber installieren (Notebook unterwegs).

Ein kleines Programm je Benutzer, „Rosenweg Anmeldung“ (wie die Begleit-App auf Android, gleicher Name), hält die Haupt-Anmeldung. Die Apps holen über **denselben** Server-Endpunkt wie auf Android (`/api/apps/sitzung/ableiten`) ein Kind-Token (5 min, je App, Widerruf je App, Kaskade beim Abmelden). Die Basis bekommt `BrokerKonto implements Zugangsquelle` und einen einheitlichen Vertrag über einen lokalen Socket (JSON je Zeile): `zustand`, `zugang_token(app)`, `abmelden`, `ereignisse` (Abonnement, damit Apps beim Abmelden sofort reagieren).

**Bauform (Empfehlung): ein Broker in Go für alle drei Systeme**, ein Repo `rosenweg-anmeldung-desktop`, statisch gebaut, rund 10 MB, ohne Flutter-Laufzeit. Gründe:
- **Aufruferprüfung** braucht Betriebssystemaufrufe, die Dart nicht anbietet: `SO_PEERCRED` (Linux), `LOCAL_PEERPID` (macOS), `GetNamedPipeClientProcessId` (Windows). In Go gibt es sie fertig (`x/sys`, `go-winio`); in Dart wäre ein Zusatzstück in C nötig (Dart gibt den Socket-Deskriptor nicht heraus).
- Läuft ohne Fenster als Dienst des Benutzers, startet in Millisekunden, kein Bildschirmaufbau.
- `rosenweg-agent` zeigt schon, dass Go für Windows/Linux bei Rosenweg läuft (SSPI, `svc`, `.deb`-Gerüst, `go 1.26`).
- Oberfläche ohne Toolkit: Anmelden öffnet den Browser (PKCE, Rücksprung `http://localhost:<port>/anmeldung`, die Authentik-Regel gibt es schon); „Mit dem Handy anmelden“ und der Status sind eine **lokale Seite** (`http://127.0.0.1:<port>/` mit Zufallswort), kein QR-Widget nötig. Ein Infobereich-/Menüleistensymbol (Anmelden, Status, Abmelden, Beenden) ist ein Zusatz (`systray`), unter Debian nur mit AppIndicator, sonst Benachrichtigung und Befehl `rosenweg-anmeldung abmelden`.
- Gegenvorschlag Flutter (Code der Basis wiederverwenden: PKCE, Kerberos, PC/SC, Updater, Logo, Release-Vorlage). Spricht dagegen: Aufruferprüfung, Hintergrundbetrieb. Den Kartenleser (PC/SC) lassen wir beim Broker weg: Browser und Handy-QR genügen auf privaten Rechnern, die Karte bleibt für das Handy.
- **Spike vor Welle 6 (S):** Dart-Apps sprechen mit dem Broker (Unix-Socket in `dart:io` auf Linux/macOS, Named Pipe unter Windows über `dart:ffi` oder AF_UNIX), Aufruferprüfung in Go.

#### Gemeinsame Vorgaben (alle drei Systeme)

| Punkt | Festlegung |
|---|---|
| Haupt-Token | Authentik-Refresh-Token (Browser) oder Karten-/QR-/Handy-Sitzung wie auf Android; verlässt den Broker nie, Kind-Tokens nur im Speicher der Apps |
| Apps finden den Broker | fester, nur dem Benutzer zugänglicher Pfad (siehe unten); Datei/Socket nicht da → Rückfall auf die eigene Anmeldung der App, mit Hinweis „Rosenweg Anmeldung installieren“ (Link /apps) |
| Abmelden | Broker (Menü, Befehl, lokale Seite) widerruft die Haupt-Sitzung am Server (Kaskade auf alle Kinder), löscht das Token, schickt `abgemeldet` an alle Abonnenten; Apps zeigen dann ihren Anmeldeschirm. Der „Abmelden“-Knopf der Apps wird zu „In Rosenweg Anmeldung abmelden“ (startet/öffnet den Broker). Abmeldung am Betriebssystem meldet **nicht** ab (privater Rechner, Wunsch der Person; Option „beim Abmelden vom Rechner auch abmelden“) |
| Updates | Der Broker prüft täglich `GET /api/apps/index.json` (Eintrag `rosenweg-anmeldung-desktop`, Dateien `windows`, `macos`, `linux-deb`) nach derselben Regel wie `aktualisierung.dart`: Größe und SHA-256 prüfen, Installieren **nur nach Klick**, aus auf verwalteten Installationen (GPO-Schalter); unter Windows mit UAC-Rückfrage (3.2a). Der Eintrag kommt wie die anderen Apps über `apps-release` ins Register |
| Mehrere Benutzer | je Benutzer und Sitzung ein Broker, nie ein gemeinsamer Zustand |

#### Windows (privat)

| | |
|---|---|
| Installation | **`%ProgramFiles%\Rosenweg\Anmeldung`** (Entscheid Stefan 01.12.2026, siehe 3.2a), Installer mit Administratorrechten (UAC). Im Code und im Installer immer `%ProgramFiles%` bzw. Inno `{autopf}`, nie den Anzeigenamen „C:\Programme“. SmartScreen fragt einmal, solange kein Zertifikat da ist |
| Autostart | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`; kein SYSTEM-Dienst (der bediente fremde Benutzer) |
| Token-Speicher | Refresh-Token mit **DPAPI** (`CryptProtectData`, Benutzer) in `%LOCALAPPDATA%\Rosenweg\anmeldung\token.bin`, Datei-Rechte nur der Benutzer; beim Deinstallieren gelöscht |
| Apps finden ihn | Named Pipe `\\.\pipe\rosenweg-anmeldung-<SID>` (Name aus der SID des Benutzers), DACL nur diese SID, `PIPE_REJECT_REMOTE_CLIENTS` |
| Aufruferprüfung | `GetNamedPipeClientProcessId` → endgültiger Pfad der .exe (aufgelöst, keine Verknüpfungen) muss unter `%ProgramFiles%\Rosenweg\` liegen (Ordner über `SHGetKnownFolderPath`, nicht aus der Umgebungsvariablen). **Belastbar**, weil normale Benutzer und ihre Programme dort nicht schreiben können; ein Austausch der .exe braucht Administratorrechte. Authenticode zusätzlich nur mit `WINDOWS_ZERTIFIKAT_*` |
| Updates | Updater der Apps und des Brokers wie unter 3.2a (UAC-Rückfrage, Empfehlung) |

#### macOS (privat), Standard ohne Team-ID

Der Weg ohne Keychain Access Group ist der **Standard**. Er läuft mit der heutigen Ad-hoc-Signatur der Basis; die Access Group bleibt eine spätere Option (3.3).

| | |
|---|---|
| Installation | `.pkg` bzw. App in `/Applications`; Gatekeeper fragt beim ersten Start wie bei den übrigen Apps (ad hoc, nicht notarisiert, solange kein Developer-ID-Zertifikat) |
| Autostart | LaunchAgent `~/Library/LaunchAgents/ch.rosenweg4303.anmeldung.plist` (`RunAtLoad`, `KeepAlive`), beim ersten Start angelegt und mit `launchctl bootstrap gui/<uid>` geladen; läuft nur in der Sitzung des Benutzers, kein Root |
| Token-Speicher | **eigener Eintrag des Brokers** im Schlüsselbund des Benutzers (Generic Password, `kSecClassGenericPassword`, klassischer Anmelde-Schlüsselbund, **kein** Data-Protection-Keychain und keine Access Group); nur der Broker liest ihn, die Apps sehen nur Kind-Tokens. **Zu prüfen (Spike):** bei einer ad hoc signierten App ändert sich mit jedem Update die Code-Identität, und der Schlüsselbund fragt dann einmal „Immer erlauben“. Das ist lästig, kein Sicherheitsproblem. Rückfall, wenn es stört: offener Zugriff für den eigenen Benutzer plus Dateischutz, gleiche Stufe wie unter Linux |
| Apps finden ihn | Unix-Socket `$TMPDIR/rosenweg-anmeldung.sock` (`$TMPDIR` ist je Benutzer, Modus 0700; Pfadlänge ≤ 104 Zeichen), Datei-Modus 0600 |
| Aufruferprüfung | `LOCAL_PEERPID` → Pfad der Datei (`proc_pidpath`): nur Programme in `/Applications/Rosenweg *.app` (dort kann ein normaler Benutzer nicht schreiben). Mit Team-ID später stärker: `SecCodeCheckValidity` gegen die Anforderung „Team-ID = …“ |

Zum Team: `DEVELOPMENT_TEAM = D9UDWRZ242` steht in den Xcode-Projekten (3.3). Das zeigt, dass es **schon ein Team gibt**, trägt den Standardweg aber nicht, weil er sie nicht braucht.

#### Debian (privat)

| | |
|---|---|
| Installation | `.deb` `rosenweg-anmeldung` (wie die Apps über /apps, `linux-deb`; auf Stationen bräuchte man es nicht, `os-stationen` bekommt es nur auf Wunsch ins Paketlist). Paket legt `/usr/bin/rosenweg-anmeldung` und die User-Unit `/usr/lib/systemd/user/rosenweg-anmeldung.service` an; `postinst` ruft `systemctl --global enable`. `Recommends: gnome-keyring | kwalletmanager`. Kein Root-Dienst |
| Autostart | systemd-**User**-Dienst (`default.target`), startet mit der Sitzung; ohne systemd-user: `/etc/xdg/autostart` als zweite Datei |
| Token-Speicher | **Secret Service** (D-Bus `org.freedesktop.secrets`): GNOME Keyring (Debian GNOME) und KWallet (ab Plasma 6 mit Secret-Service-Schnittstelle) werden gleich behandelt; Eintrag `service=rosenweg-anmeldung`. Vorab prüfen wie `Schluesselbund.linuxSecretServiceBereit` (keine Standard-Sammlung → nichts speichern statt eine Passwortabfrage auszulösen) |
| Rückfall ohne Schlüsselbund (XFCE, Fenstermanager) | Stufe 1: Token nur im Speicher, Neuanmeldung nach Neustart (wie heute auf Stationen). Stufe 2, nur auf Wunsch „Angemeldet bleiben“: Datei `~/.local/state/rosenweg-anmeldung/token.enc` (0600), AES-256-GCM, Schlüssel per HKDF aus `/etc/machine-id` und UID. **Ehrlich:** das schützt vor Kopien der Datei (Datensicherung, anderer Rechner), **nicht** vor Programmen des Benutzers und nicht vor Root, denn der Schlüssel ist ableitbar. Wer mehr will, nimmt einen Schlüsselbund |
| Apps finden ihn | Unix-Socket `$XDG_RUNTIME_DIR/rosenweg-anmeldung/sock` (Ordner 0700, Datei 0600) |
| Aufruferprüfung | `SO_PEERCRED` (UID muss die eigene sein), `/proc/<pid>/exe` gegen `/opt/rosenweg-*` und die Paketordner (root-eigen, über `dpkg`). Flatpak/Snap-Fassungen der Apps sind nicht vorgesehen |
| Updates | wie gemeinsame Vorgabe; Installieren der `.deb` über das, was die Basis heute unter Linux benutzt |

### 3.2a Windows privat: Installation nach `%ProgramFiles%` (Entscheid Stefan 01.12.2026)

**Entscheid:** Die Rosenweg-Apps liegen auf privaten Windows-Rechnern in `%ProgramFiles%\Rosenweg\<App>` (englisch `C:\Program Files`, deutsch angezeigt „C:\Programme“). Im Code, im Installer und in den Tests gilt **nur `%ProgramFiles%`** (Inno `{autopf}` bei 64-Bit; nie den Anzeigenamen).

**Heute (geprüft in `rosenweg-basis/vorlage/windows/installer/rosenweg-vorlage.iss`, `lib/src/aktualisierung.dart`, `lib/src/verwaltet.dart`):**
- Inno Setup, `PrivilegesRequired=lowest`, `PrivilegesRequiredOverridesAllowed=dialog`, `DefaultDirName={autopf}\Rosenweg <App>`: ohne Administrator landet die App in `%LOCALAPPDATA%\Programs\Rosenweg <App>`, mit `/ALLUSERS` in Program Files (das macht die GPO auf den Domänen-PCs).
- Der Updater startet den Installer ohne Erhöhung (`Process.start`, Kommentar „PrivilegesRequired=lowest“), ersetzt die App und beendet sie dafür.
- **Falle:** `RosenwegVerwaltet` hält **jede** Installation unter Program Files für „verwaltet“ (GPO) und schaltet dort den Updater aus. Private Rechner in Program Files wären sonst ohne Updates.

**Folgen:**
1. **Installer braucht Administratorrechte (UAC):** `PrivilegesRequired=admin`, kein `dialog` mehr, `DefaultDirName={autopf}\Rosenweg\<App>`. Auf einem Rechner ohne Administratorkonto fragt Windows nach dem Passwort eines Administrators.
2. **Verwaltet-Erkennung ändern:** nicht mehr „liegt unter Program Files“, sondern **nur** der GPO-Schalter `Verwaltet = 1` (`HKLM\Software\Policies\Rosenweg` oder `HKLM\Software\Rosenweg`). **Reihenfolge:** erst die GPO setzt den Schalter auf allen Domänen-PCs (`ad-dc/gpo-…`, heute setzt keine GPO ihn), dann kommt die Basis ohne die Pfadregel. Sonst schalten die Domänen-PCs ihren Updater ein und kollidieren mit der GPO.
3. **Pfadprüfung des Brokers belastbar** (siehe Tabelle Windows).
4. **Updates brauchen Administratorrechte.** Wege:

| Weg | Vorteil | Nachteil |
|---|---|---|
| **A. UAC-Rückfrage** (Updater startet den Installer erhöht, `ShellExecute` mit `runas`, danach `/VERYSILENT /SUPPRESSMSGBOXES /CLOSEAPPLICATIONS`) | kein neuer Dienst, wie bisher „nur nach Klick“, eine Person im Raum bestätigt jedes Update | Standardbenutzer brauchen ein Administratorpasswort; Update nicht im Hintergrund |
| **B. Updater-Dienst** (`LocalSystem`, einmal installiert, hört auf eine Pipe, holt und installiert nur Pakete aus `index.json` mit Prüfsumme) | Updates ohne Rückfrage, auch für Standardbenutzer | ein Dienst mit höchsten Rechten, der aus dem Netz nachlädt: ohne Code-Signatur (heute kein Zertifikat) kann ein manipulierter Index SYSTEM-Code bringen; mehr Angriffsfläche und eigenes Paket |

**Empfehlung: A jetzt, B erst mit Code-Signatur** (Zertifikat, Entscheid 11) und Prüfung der Signatur im Dienst. Begründung: private Rechner haben meist ein Administratorkonto, die Rückfrage ist ehrlich, und es entsteht keine neue SYSTEM-Angriffsfläche.
5. **Migration:** Alte Installationen unter `%LOCALAPPDATA%\Programs\Rosenweg <App>` bleiben nicht neben der neuen stehen: der neue Installer (gleiche `AppId`) erkennt per `[Code]` den Eintrag unter `HKCU\…\Uninstall\{AppId}_is1`, startet dessen Deinstaller still und räumt die Startmenü-Einträge ab; Token, Logs und Einstellungen liegen außerhalb des Programmordners (`%LOCALAPPDATA%\<Ordner>`) und bleiben. Der **erste Wechsel** läuft über den bisherigen Updater (ohne Erhöhung): er startet den neuen Installer, dieser fragt UAC. Danach gilt Weg A.
6. **Broker und Apps:** auch der Broker liegt in `%ProgramFiles%\Rosenweg\Anmeldung`; sein Autostart bleibt `HKCU\…\Run` (je Benutzer).

### 3.3 macOS: Access Group und Team-ID (Option für später)

- **Nicht mehr Voraussetzung** (Stefan 01.12.2026). Standard ist der Broker mit eigenem Schlüsselbund-Eintrag und Socket (3.2).
- **Option später:** Einträge in der **Data-Protection-Keychain** mit `kSecAttrAccessGroup = <TeamID>.ch.rosenweg4303.anmeldung`, Entitlement `keychain-access-groups` in jeder App; nur Programme mit **derselben Team-ID** kommen daran, ein fremdes Programm desselben Benutzers nicht. Das ist der einzige Weg dieses Plans mit echtem Schutz gegen fremde Programme desselben Benutzers (auch die Aufruferprüfung per Team-ID im Broker wird dann stark).
- **Team-ID:** In den Xcode-Projekten (`rosenweg-salz/ios`, Vorlage und Beispiel der Basis, `wt-wetter`) steht `DEVELOPMENT_TEAM = D9UDWRZ242`, eingetragen von Stefan (Merge 26.11.2026). Der Release-Workflow `macos.yml` kennt `MACOS_ZERTIFIKAT_P12` („Developer ID Application“), `NOTAR_KEY_P8`, `NOTAR_KEY_ID`, `NOTAR_ISSUER`, aber nur **optional**; ob diese Secrets gesetzt sind und je notarisiert wurde, ließ sich ohne `admin:org` nicht sehen. Es gibt also ein Team, ob es ein bezahltes Developer Program mit Developer-ID-Zertifikat ist, ist **nicht bestätigt**. Die Basis baut macOS heute ad hoc signiert mit `usesDataProtectionKeychain: false` (`schluesselbund.dart`).
- Voraussetzung der Option: Developer-ID-Signatur und Provisioning Profile für das eingeschränkte Entitlement (zu bestätigen).
- iOS: dieselbe Access Group wäre einfach, iOS ist aber nicht verteilt; nicht Teil dieses Plans.

### 3.4 Ehrlich: was nicht geht

- **Windows, Debian und macOS (Standardweg):** Jedes Programm desselben Benutzers kann DPAPI-Daten, den Secret-Service-Eintrag bzw. den Schlüsselbund-Eintrag lesen (macOS evtl. nach einer Rückfrage) oder den Prozess des Brokers ptracen/abfragen und dessen Antworten nachahmen. Die Aufruferprüfung hält nur ehrliche Programme auf. **Schutz gegen fremde Benutzer:** ja (DACL, Session-Bus, Dateirechte). **Gegen fremde Programme desselben Benutzers:** nein (Schadsoftware mit Benutzerrechten bekommt das Token oder ein Kind-Token). Gegenmittel nur mildernd: kurze Kind-Tokens, Haupt-Token mit Schlüssel im TPM (Windows CNG Platform Provider; Linux TPM2 nur für Eingeweihte; macOS Secure Enclave, braucht Signatur mit Team-ID): das hält den **Export** auf, nicht die **Nutzung** am Gerät.
- **Administrator/root** kommt an alles.
- **Unverschlüsselte Platte:** Token lesbar (BitLocker/FileVault/LUKS empfehlen, bei privaten Rechnern nicht erzwingbar).
- **Mehrere Benutzer, Remote Desktop:** je Benutzer und Sitzung ein Broker, kein gemeinsamer Zustand.
- **Kein Broker, kein Ticket:** Anmeldung je App wie heute.

---

## 4. Sicherheit

### 4.1 Bedrohungen und Schutz

| Bedrohung | Schutz |
|---|---|
| Fremde App fragt den Provider | Signatur-Berechtigung (Pflicht), Paket `ch.rosenweg4303.*`, `checkSignatures` der UID (wie `portalAufrufer`) |
| Rosenweg-App mit Fehler oder Schadcode | bekommt nur ihr eigenes Kind-Token (5 min) und Pfade aus `app_pfade`; Fossify-Forks gar kein API-Token; Haupt-Token nie |
| Apk mit anderem Schlüssel | Provider verweigert; /apps und der adb-Updater nehmen nur das Rosenweg-Zertifikat an |
| Debug-Bau | andere Signatur, bekommt nichts (gewollt; Test siehe 5.4) |
| Gestohlene Karten-UID | wie heute: Schlüsselbindung im Keystore, Mail bei neuem Gerät, Ratenbegrenzung; die Begleit-App verlangt zusätzlich eine **gesetzte Bildschirmsperre** (`KeyguardManager.isDeviceSecure()`), sonst keine Anmeldung |
| Gestohlenes Kind-Token | 5 Minuten, nur dieses Paket, kein Passwort/Token/Passkey änderbar |
| Gestohlenes Haupt-Token (Rechner) | siehe 3.4; Widerruf im Portal |

### 4.2 Gestohlenes Handy oder Notebook

- **Sofort sperren (Technik oder die Person im Portal):** `/smartphones` zeigt die Haupt-Sitzung mit allen Kindern; „Abmelden“ widerruft alles (Kaskade). Nextcloud-App-Passwörter sofort, API-Zugang nach höchstens 5 Minuten, SIP-Zugang des Handys (`/api/pbx/sip-privat`, Sperren) sofort. Karte entziehen kaskadiert über `karteEntzogen()` auf alle Sitzungen aus dieser Karte.
- **Konto sperren (Authentik):** Erneuern prüft das Konto live (`users.active`), das Kind-Token läuft in 5 Minuten aus; Authentik-Refresh-Token scheitert sofort.
- **Nicht möglich:** Daten vom Handy löschen (nur Gerät als Device Owner kann das, und nur auf geteilten Telefonen), bereits heruntergeladene Dateien und Caches der Apps, Dateien einer entsperrten Galerie. Darum: Bildschirmsperre als Voraussetzung, Verschlüsselung ist bei Android seit 10 Standard.
- **Notebook:** Domänen-Notebook: Konto im AD sperren, Ticket und Authentik-Sitzung enden; privates Notebook: wie Handy über das Portal, plus Verschlüsselung der Platte als Empfehlung.
- Die Mail „neues Gerät“ gilt für jede Haupt-Anmeldung, nicht für Kind-Tokens (sonst Mail-Flut).

### 4.3 Signaturschlüssel: Ergebnis der Prüfung

**Ergebnis: Alle Android-Apps, die über /apps oder den Katalog der Telefone laufen, tragen nachweislich dasselbe Zertifikat** (SHA-256 `7b3bac26…78c5a5ae`, Konstante `SIGNATUR_SHA256` in `pbx/api/apk.py`). Belege im Code:

1. `POST /api/apps/release` (`pbx/api/app.py`, Zeile ~2766) lehnt jede APK ab, deren Zertifikat nicht diese Konstante ist („APK ist nicht mit dem Rosenweg-Schlüssel signiert“); der adb-Updater für geteilte Telefone prüft dasselbe (`adb_updater.py`).
2. **Rosenweg Gerät** (`ch.rosenweg4303.telefon`): `apps.yml` ruft `apps-release.yml` auf; README: „Der Schlüssel muss derselbe sein wie bei den übrigen Rosenweg-Apps“; gebaut lokal mit `keystore.properties` (nicht im Repo).
3. **Fossify-Forks** (calendar, documents, file-manager, gallery, messages, notes, phone): je `apps.yml` → `apps-release.yml`; `release.yml` signiert mit den Org-Secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`; Gradle liest `SIGNING_STORE_FILE` bzw. `keystore.properties`.
4. **Flutter-Apps und Basis:** `android.yml`/`app.yml` mit denselben vier Org-Secrets (`SIGNING_*`), Salz, Profil, VM, Basis; Beispiele in `rosenweg-basis/README.md`.
5. **Dauertest CT 149:** `lauf.sh` prüft für jede installierte App mit `apksigner verify --print-certs` das `signatur_sha256` aus dem /apps-Index.
6. `commons-rosenweg` und `rosenweg-basis` bauen mit demselben Muster; PR-Builds sind Debug-signiert (nicht Rosenweg-Schlüssel, nur Prüfbau).

**Nicht sicher / offene Fragen:**
- Die Org-Secrets selbst konnte ich nicht lesen (403, kein `admin:org`); der Beleg ist die serverseitige Prüfung beim Hochladen. Vor Welle 2 einmal die **installierten** APKs aller Apps mit `apksigner` vergleichen.
- `rosenweg-karten` (Java), `rosenweg-tv-kiosk` und die übrigen Kotlin-Repos habe ich nicht Zeile für Zeile gelesen; Karten und TV-Kiosk kommen, soweit sie auf /apps stehen, unter dieselbe Prüfung.
- Apps, die **nicht** über /apps laufen (adb, Debug, Drittquelle), haben keine Gewähr.
- Schlüsselwechsel (Rotation): nur mit APK Signature Scheme v3 und dem Proof-of-Rotation; bis dahin gilt, dass der Schlüssel nie wechselt. Verlust des Schlüssels = alle Apps neu installieren, Provider-Vertrauen fällt weg.

---

## 5. Umsetzung in Wellen

Aufwand: S bis 1 Tag, M bis 1 Woche, L länger. Reihenfolge so, dass jede Welle allein ausgerollt werden kann.

| Welle | Inhalt | Repos | Aufwand | Abhängig von |
|---|---|---|---|---|
| **0 Klärung** | Entscheide aus Abschnitt 6; Fingerabdrücke der installierten APKs vergleichen; Test der doppelt deklarierten Berechtigung (Android 8 bis 15) und von `PACKAGE_ADDED` im Manifest; Authentik-Stand Kerberos prüfen | Website, Testgeräte | S | – |
| **1 Server** | `app_karten_sitzungen`: `eltern_id`, `art='abgeleitet'`; `POST /api/apps/sitzung/ableiten` mit Geltungsbereich `app_pfade`; Kaskade bei Widerruf/Konto/Karte; Portalliste (Eltern/Kinder, Widerruf je App); App-Register-Feld `nur_privat`; Nextcloud-Widerruf je Gerät (nc-token); Kind-Zugang in `authMiddleware`; Tests | Website (`api/routes/app-karte.js`, `lib/appkarte.js`, `pbx/api/app.py`), nc-token | M | 0 |
| **2 Gerät schützt sich** | Sperrliste mit stillem Entfernen und `setApplicationHidden` für `ch.rosenweg4303.anmeldung`; Test mit Attrappe | `android-sip-rosenweg` | S | 0 |
| **3 Begleit-App** | neues Repo `rosenweg-anmeldung` (Kotlin, baut auf `commons-rosenweg` anmeldeschirm, `KartenSitzung`, `RosenwegAnmeldung`): Provider, Methoden 2.2, Anmeldeschirm, Liste der Apps, Abmelden, Erkennung und Selbststilllegung 2.5, Release auf /apps (`nur_privat`) | neu, `commons-rosenweg` | M bis L | 1, 2 |
| **4 Apps nehmen die neue Quelle** | `commons-rosenweg` `cloud`: Quellenwahl Gerät > Begleit-App > eigene (`Konto.kt`, `RosenwegAnmeldung.kt`, `NextcloudZugang.kt`), Broadcasts, Texte, Migration 5.3; Version heben in den 7 Fossify-Forks (nur Abhängigkeit, je S) und in `rosenweg-basis` (Plugin, `AndroidKonto`, Texte, „Abmelden“ ausblenden); Flutter-Apps nur Basis-Version heben (Skript, wie in den bisherigen Wellen) | `commons-rosenweg`, 7 Forks, `rosenweg-basis`, ~40 Apps | M (Kern), dann S je App | 3 |
| **5 Kerberos aufräumen** | Authentik-Stand prüfen und nachziehen (`authentik-apps-sso.py`), „Abmelden“ an Stationen/Domäne ausblenden, Notebooks ohne Ticket → Rückfall | Website (Skript), `rosenweg-basis`, `os-stationen` | S | 0 |
| **6 Desktop-Broker (Windows, Debian, macOS gemeinsam)** | **6h** Windows-Umstellung nach `%ProgramFiles%` (3.2a), vor 6c und für alle Windows-Apps: GPO setzt `Verwaltet=1` (Website `ad-dc/gpo-…`), Basis: Verwaltet-Erkennung nur per Schalter, Vorlage `.iss` (`PrivilegesRequired=admin`, `{autopf}\Rosenweg\<App>`, Aufräumen alter Installation), Updater mit UAC-Rückfrage, CI-Rauchtest (sucht heute unter `%LOCALAPPDATA%\Programs`), Win11-Test, dann Basis-Bump in den Apps (Skript) M.  ein Go-Broker, drei Pakete. **6a** Spike (Dart↔Broker-Socket, Aufruferprüfung, Schlüsselbund-Rückfrage auf macOS) S. **6b** Kern: Protokoll, PKCE/Browser, lokale Seite mit Handy-QR, Kind-Tokens, Abmelden, Updater-Prüfung M. **6c** Windows (Named Pipe, DPAPI, Run-Key, Installer) M. **6d** Debian (`.deb`, User-Dienst, Secret Service GNOME/KWallet, Rückfall) M. **6e** macOS (LaunchAgent, Schlüsselbund, Unix-Socket, `.pkg`, ad hoc) M. **6f** Basis: `BrokerKonto`, Rangfolge Kerberos > Broker > eigene, Texte, Basis-Bump in den Apps (Skript) M. **6g** `/apps`-Eintrag, `apps-release`, Dauertest M | neues Repo `rosenweg-anmeldung-desktop`, `rosenweg-basis`, Website (Register) | L (zusammen) | 1; 6h vor 6c (und vor jedem Windows-Release des Brokers); 6c bis 6e unabhängig voneinander nach 6b |
| **7 macOS Access Group (Option, später)** | nur falls Team-ID und Developer-ID bestätigt sind: Entitlement `keychain-access-groups`, Aufruferprüfung per Team-ID; ersetzt den Standardweg nicht, macht ihn stärker | `rosenweg-basis`, Broker, Signatur-Secrets | M | Klärung Apple Developer Program |

### 5.0 Stand der Umsetzung (01.12.2026)

**Welle 1 (Server) umgesetzt** in `Rosenweg/website`, noch nicht ausgerollt:

- `POST /api/apps/sitzung/ableiten` (`api/routes/app-karte.js`, Prüfungen in `api/lib/appkarte.js`): Bearer = Haupt-Zugang der Begleit-App (Paket `ch.rosenweg4303.anmeldung`; auch deren Konto-Anmeldung über Authentik, dann ohne Eltern-Zeile und mit der Kennung `X-Rosenweg-App`). Body `{app, geraet_kennung?}`, Antwort `{ok, sitzung, app, zugang, zugang_bis, expires_in: 300}`. Je Haupt-Sitzung und App **eine** Zeile (`art='abgeleitet'`, `eltern_id`), die bei jedem Ableiten neu ausgestellt wird. Ratenbegrenzung 240 je Person und 10 Minuten (im Speicher je Instanz, `APP_ABLEITEN_MAX`), Laufzeit `APP_ABGELEITET_MIN` (5).
- Geltungsbereich `app_pfade` als Umgebungsvariable `APP_PFADE` (JSON, Format wie `portal_pfade`; `api/lib/apppfade.js`). Standard: Flutter-Apps `{"*": ["/api/"]}`, **Katalog-Apps (Fossify-Forks, Rosenweg Gerät) bekommen kein Kind-Token** (`403 kein-api-zugang`). Immer gesperrt: Sperrliste der PATs, weiter ableiten, QR/Handy-Codes, fremde Sitzungen ändern. `authMiddleware` prüft den Pfad bei jeder Anfrage mit einem Kind-Token.
- Kaskade: Kind-Token gilt nur, solange die Haupt-Sitzung gilt (`karteZugangPruefen` verbindet die Eltern-Zeile); Widerruf der Haupt-Sitzung, „alle abmelden“, Karte entzogen und der Bestätigungslink melden die Kinder zusätzlich ausdrücklich ab. Konto inaktiv wirkt sofort über die Konto-Prüfung.
- Widerruf je App: `POST /api/apps/sitzung/zugang-entziehen {app}` (Begleit-App) und `DELETE /api/apps/sitzungen/:id/apps/:app` (Portal, eigene bzw. Technik). Beides setzt eine **Sperre** je Haupt-Sitzung (ohne Eltern-Zeile: je Person) und App (`app_zugang_sperren`); `/ableiten` gibt dann `403 zugang-entzogen`, bis ausdrücklich wieder zugelassen wird (`POST /api/apps/sitzung/zugang-zulassen`, Portal `POST /api/apps/sitzungen/:id/apps/:app/zulassen`). Kind-Token sind nie Admin (Rolle, Gruppen), `/api/auth/me` nennt `auth_art: 'abgeleitet'` und `app_paket`; die Anlage gibt ihnen weder Admin noch Nextcloud-Passwort. `app_pfade` wird zentral in `karteZugangPruefen` geprüft (auch App-Tunnel). `GET /api/apps/sitzungen` liefert `eltern_id`, Kinder zählen nicht gegen die 20 Sitzungen je Person.
- App-Register-Feld `nur_privat` (`apps` und `katalog`): die Anlage nimmt die App beim Android-Release nicht in den Katalog der Telefone auf und liefert sie Rosenweg Gerät nicht aus. **Der Register-Eintrag `anmeldung` selbst fehlt noch** (kommt mit dem Repo der Begleit-App, Welle 3).
- Nextcloud: App-Passwörter privater Handys heißen jetzt `g<Gerätekennung, 10 Zeichen> <App> auf <Gerät> - <Zufall>` (Body-Feld `geraet_kennung`), `POST /api/telefon/privat/nextcloud/widerrufen {geraet_kennung}` widerruft alle eines Handys über den neuen Dienstaufruf `POST /widerrufen-praefix` von nc-token (CT 104, muss dort aktualisiert werden).

**Welle 4 (20.12.2026), Entscheid Stefan:** Admin-Apps bekommen über die Begleit-App Admin, aber nie mehr als die Person: Pakete aus `APP_ADMIN` (JSON-Liste, Standard Karten, Salz, Sicherungen, Zutritt, Mein Telefon, seit 24.12.2026 auch Rosenweg ISP für den Bereich «Technik»; `api/lib/apppfade.js`) behalten im Kind-Token die Gruppen Technik/Präsident, `/api/auth/me` meldet dann `kind_admin: true`, und `is_admin` der Anlage lässt es zu. Alle anderen Kind-Token bleiben ohne Admin (Befund 2).

**Welle 0** bleibt offen, soweit sie Geräte oder Authentik braucht (Fingerabdrücke der installierten APKs, doppelt deklarierte Berechtigung auf Android 8 bis 15, `PACKAGE_ADDED` im Manifest, Authentik-Stand Kerberos).

### 5.1 Reihenfolge-Empfehlung

1 → 2 → 3 → 4 liefert den größten Nutzen (private Handys, die meisten Bewohner). 5 ist klein und gleichzeitig möglich. **Danach Welle 6: der Desktop-Broker für private Windows-, Debian- und macOS-Rechner in einer gemeinsamen Welle** (ein Kern, drei Pakete, derselbe Server-Endpunkt wie Android). macOS hängt **nicht** mehr an der Team-ID; die Access Group (Welle 7) ist eine spätere Verstärkung.

### 5.2 Abhängigkeiten in Kürze

Server vor App, Gerät vor der Begleit-App im Umlauf (sonst kann sie auf einem geteilten Telefon landen), `commons-rosenweg`-Version vor den Forks und der Basis, Basis vor den Flutter-Apps. Ältere App-Versionen laufen weiter wie heute (Rückfall), der Server fügt nur hinzu, nichts um.

### 5.3 Migration bestehender Anmeldungen

- Begleit-App neu installiert und angemeldet: jede App bemerkt es beim nächsten Start (`zustand`).
- App übernimmt **automatisch**: erst die Quelle Begleit-App prüfen (Kind-Token und Nextcloud-Passwort holen), dann die eigene Sitzung am Server abmelden und den eigenen Eintrag löschen, das alte App-Passwort erst widerrufen, wenn die **Upload-Warteschlange leer** ist (`Hochladen`); sonst gehen Fotos verloren.
- Wechsel der Person: ist die Person in der Begleit-App eine andere als in der App, räumt die App ihre lokalen Daten wie bei Gerät auf (`personStand`).
- Rückweg: Begleit-App deinstalliert oder abgemeldet → Apps melden sich wieder selbst an (Anmeldeschirm). Kein Datenverlust.
- Desktop: Basis löscht den eigenen Eintrag erst, wenn ein Kind-Token vom Broker geholt wurde.

### 5.4 Tests

- **Server:** Kaskade (Haupt widerrufen, Kinder tot), Ablauf 5 min, `app_pfade`, Ratenbegrenzung, Konto inaktiv, Karte entzogen, Nextcloud-Widerruf je Gerät.
- **Android (Emulator, zwei Testpakete mit Test-Zertifikat):** richtige/falsche Signatur, mit und ohne Begleit-App, Begleit-App nicht angemeldet, Abmelden, Personenwechsel, **Gerät-Attrappe plus Begleit-App** (Stilllegung, Entfernen), Berechtigung doppelt deklariert, Update einer der beiden Apps.
- **Dauertest CT 149:** `apps.json` bekommt die Begleit-App; neuer Ablauf `anmelden-begleit.yaml` (einmal in der Begleit-App mit dem Konto `apptest` anmelden, dann prüfen, dass Salz/Profil/VM ohne eigenen Schirm angemeldet sind); Abmelden in der Begleit-App muss alle Apps zurück auf den Anmeldeschirm bringen. Der Emulator-Stand `dauer` hält die Anmeldung; die Richtlinie `apptest-nur-ct149` in Authentik gilt auch für die Begleit-App (nur dieselbe Anwendung `rosenweg-apps`). Gerätebindung der Karten-Sitzung lässt sich im Emulator nur mit Software-Keystore prüfen.
- **Windows 3.2a:** Neuinstallation und Update mit Administrator und mit Standardbenutzer (UAC), alte Installation im Benutzerordner wird entfernt, Domänen-PC (win11-1) bleibt verwaltet und ohne Updater, privater PC in Program Files bekommt Updates, Broker lehnt eine .exe aus `%LOCALAPPDATA%` ab.
- **Desktop (je Windows 11, Debian 13 mit GNOME und mit KDE, ein Debian ohne Schlüsselbund, macOS 14 und 15):** Socket/Pipe als anderer Benutzer (muss scheitern), als gleicher Benutzer (geht, dokumentiert), Aufruf aus einem Programm außerhalb der Rosenweg-Ordner (muss scheitern), Broker beendet (Rückfall), zwei Benutzer gleichzeitig, Abmelden (Apps wechseln auf den Anmeldeschirm), Update per Klick, Neustart mit und ohne Schlüsselbund, ad hoc Update auf macOS (Rückfrage des Schlüsselbunds), Ticket abgelaufen. Ein Dauertest wie CT 149 fehlt für den Desktop; die Basis hat Bildschirmfoto-Tests, der Broker bekommt Integrationstests in der CI auf den drei Systemen.

---

## 6. Entscheide (Stefan 01.12.2026)

Alle 14 Empfehlungen übernommen. Am 01.12.2026 präzisiert: Zeilen 8, 10, 15 und 16.

| # | Frage | Entscheid |
|---|---|---|
| 1 | Provider (A) oder AccountManager (B) für Android? | **A**, wie Gerät (2.1) |
| 2 | Kind-Token: kurzes Token je App (Server stellt aus) oder Anfragen über die Begleit-App weiterleiten wie bei Gerät? | **Kind-Token**, 5 Minuten (Uploads gehen nicht durch Binder) |
| 3 | Fossify-Forks nur mit Nextcloud-Passwort, ohne API-Token? Geltungsbereich je Flutter-App (`app_pfade`)? | **ja** und **ja**, so kann eine kompromittierte App weniger |
| 4 | Gerät entfernt die Begleit-App still und sperrt sie (Sperrliste), Begleit-App legt sich zusätzlich selbst still; Deinstallationsrückfrage nur als Rückfall? | **ja**, so in 2.5 |
| 5 | Gleiche Berechtigung `ANLAGE` doppelt deklarieren oder neue Berechtigung `ANMELDUNG` (dann Update aller Apps)? | **erst `ANLAGE` testen**, sonst `ANMELDUNG` |
| 6 | Nextcloud: Widerruf aller App-Passwörter eines Handys per Namenspräfix oder Liste im Token-Dienst (CT 104) bauen? | **ja**, sonst bleibt das Abmelden unvollständig |
| 7 | Bildschirmsperre als Voraussetzung der Begleit-App? | **ja** (`isDeviceSecure`) |
| 8 | Desktop-Broker: eigenes kleines Programm oder Teil der Flutter-Basis? Wo liegt der Code? | **eigenes Programm**, neues Repo `rosenweg-anmeldung-desktop`. Präzisiert 01.12.2026: **ein Broker in Go für Windows, Debian und macOS** (3.2) |
| 9 | Kerberos nur aus dem Hausnetz (`--hausnetz`)? | **ja**; unterwegs Broker oder Browser |
| 10 | Apple Developer Program und Team-ID für macOS? | **Präzisiert 01.12.2026:** macOS hängt nicht mehr daran. Standard ist der Broker mit eigenem Schlüsselbund-Eintrag und Unix-Socket; die Access Group bleibt Option für später (3.3, Team-ID `D9UDWRZ242` gefunden, Developer-ID nicht bestätigt) |
| 15 | Private Windows, macOS und Debian sind Pflichtziele des Desktops | **ja** (Stefan 01.12.2026), Abschnitt 3.2 je System |
| 16 | Installationsort der Rosenweg-Apps auf privaten Windows-Rechnern | **`%ProgramFiles%\Rosenweg\<App>`** (Stefan 01.12.2026), Installer mit UAC, Pfadprüfung des Brokers belastbar; Updates per UAC-Rückfrage, Updater-Dienst erst mit Code-Signatur (3.2a, Schritt 6h) |
| 11 | Windows-Zertifikat (`WINDOWS_ZERTIFIKAT_*`) beschaffen, damit der Broker den Aufrufer per Authenticode prüfen kann? | **ja**, sonst nur Pfadprüfung |
| 12 | SIP-Zugang privater Handys (`sip_person`, `Rosenweg Telefon`) in diese Anmeldung aufnehmen oder wie heute eigener Zugang je Handy lassen? | **vorerst lassen**, zweiter Schritt |
| 13 | Gerätedaten beim Abmelden in der Begleit-App löschen (Galerie-Cache)? | **nein** (privates Handy), nur Zugänge widerrufen |
| 14 | Name der App und Logo? | „Rosenweg Anmeldung“, Zeichen Schlüssel/Schloss, Gruppenfarbe Bewohner |
