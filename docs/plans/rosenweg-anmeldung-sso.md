# Plan: Zentrale Anmeldung („Rosenweg Anmeldung“) für alle Rosenweg-Apps

Stand 01.12.2026 · Grundlage: `Rosenweg/Website` origin/main (bd998ca), `commons-rosenweg` (Modul `cloud`), `android-sip-rosenweg` (Rosenweg Gerät), `rosenweg-basis`, `rosenweg-agent`, `os-stationen` · nur Plan, nichts geändert

Entschieden: Stefan hat am 01.12.2026 alle 14 Empfehlungen aus Abschnitt 6 übernommen. Die Wellen unten folgen dem, macOS kommt zuletzt.

Auftrag Stefan 01.12.2026: einmal anmelden, dann sind alle Rosenweg-Apps angemeldet; Abmelden und Sperren zentral. (A) Android, private Handys: Begleit-App „Rosenweg Anmeldung“ mit derselben Schnittstelle wie Rosenweg Gerät. (B) Desktop: Kerberos auf Domänen-PCs und Stationen, gemeinsamer Token-Speicher auf privaten Rechnern.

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

Ein kleines Programm je Benutzer hält die Haupt-Anmeldung (Browser einmal, oder „Mit dem Handy anmelden“), die Apps holen über **denselben** Server-Endpunkt wie auf Android (`/api/apps/sitzung/ableiten`) ein Kind-Token (5 min, je App, Widerruf je App, Kaskade beim Abmelden). Die Basis bekommt dafür `BrokerKonto implements Zugangsquelle` und einen einheitlichen IPC-Vertrag `zustand` / `zugang_token(app)` / `abmelden` / `ereignisse` (Abonnement).

| | Windows | Linux | macOS |
|---|---|---|---|
| Prozess | kleines Infobereich-Programm **je Benutzer**, Autostart `HKCU\…\Run`, kein Administrator, **kein** SYSTEM-Dienst (ein SYSTEM-Dienst bediente fremde Benutzer und bräuchte einen Zweitweg zum Benutzer) | `systemd --user`-Dienst `rosenweg-anmeldung.service` mit D-Bus-Namen `ch.rosenweg4303.Anmeldung` (Session-Bus), Tray optional | Menüleisten-Programm je Benutzer (LaunchAgent), kein Root |
| Token-Speicher | Refresh-Token mit **DPAPI** (`CryptProtectData`, Benutzer-gebunden) unter `%LOCALAPPDATA%\Rosenweg\anmeldung`, Rechte nur der Benutzer | **Secret Service** (libsecret), ein Eintrag `service=rosenweg-anmeldung`; wo keiner da ist, nur im Speicher (wie heute auf Stationen) | Schlüsselbund mit **gemeinsamer Access Group** (siehe 3.3) |
| IPC | **Named Pipe** `\\.\pipe\rosenweg-anmeldung-<SID>-<Sitzung>`, DACL nur dieser SID, `PIPE_REJECT_REMOTE_CLIENTS`, Aufrufer über `GetNamedPipeClientProcessId` | D-Bus-Methoden; Aufrufer über `GetConnectionCredentials` (UID, PID); Session-Bus ist ohnehin nur für den Benutzer erreichbar | XPC-Dienst des Programms; Aufrufer-Prüfung über die Code-Signatur (Team-ID) |
| Prüfung des Aufrufers | Pfad des Programms gegen die Installationsordner der Rosenweg-Apps; **Authenticode-Signatur nur, wenn `WINDOWS_ZERTIFIKAT_*` eingerichtet ist** (heute nicht) | `/proc/<pid>/exe` gegen `/opt/rosenweg-*`/Paketliste | Code-Signatur und Team-ID über `SecCode` (stark) |
| Kein Broker da | Apps nehmen die eigene Anmeldung | wie links | wie links |

Entscheid der Bauform (Frage 8): Windows in **Go** im Repo `rosenweg-agent` (dort liegen SSPI, Dienst-Gerüst) oder als Flutter-Programm in der Basis. Empfehlung: **eigenes kleines Programm** (Go für Windows und Linux, Swift oder Flutter für macOS), damit kein App-Start den Broker braucht; die Basis spricht nur das Protokoll.

### 3.3 macOS: Access Group und Team-ID

- Einträge in der **Data-Protection-Keychain** mit `kSecAttrAccessGroup = <TeamID>.ch.rosenweg4303.anmeldung`; jede App trägt das Entitlement `keychain-access-groups`. Nur Programme mit **derselben Team-ID** kommen daran; ein fremdes Programm des gleichen Benutzers nicht. Das ist der einzige Weg dieses Plans mit echtem Schutz gegen fremde Programme.
- Voraussetzung: **Developer-ID-Signatur mit Team-ID** (Apple Developer Program) und Provisioning Profile für das eingeschränkte Entitlement (zu bestätigen). Heute baut die Basis macOS **ad hoc** signiert und nutzt bewusst `usesDataProtectionKeychain: false` (siehe `schluesselbund.dart`). Die Secrets `MACOS_*` und `NOTAR_*` sind vorgesehen, aber der Plan `flutter-apps` nennt das Developer Program als offene Grenze. **Prüfung der Workflows (01.12.2026):** In den Xcode-Projekten (`rosenweg-salz/ios`, Vorlage und Beispiel der Basis, `wt-wetter`) steht `DEVELOPMENT_TEAM = D9UDWRZ242`, eingetragen von Stefan (Merge 26.11.2026). Der Release-Workflow `macos.yml` kennt `MACOS_ZERTIFIKAT_P12` („Developer ID Application“), `NOTAR_KEY_P8`, `NOTAR_KEY_ID`, `NOTAR_ISSUER`, aber nur **optional**; ob diese Secrets gesetzt sind und die Notarisierung je lief, ließ sich ohne `admin:org` nicht sehen. Die Team-ID ist also bekannt, **die Frage ist nicht als geklärt zu führen**, bis Stefan bestätigt, dass `D9UDWRZ242` ein bezahltes Apple Developer Program mit Developer-ID-Zertifikat ist. Ohne Team-ID kein gemeinsamer Speicher auf macOS: dann bleibt es bei der eigenen Anmeldung je App, und der Broker-Weg gilt nur für Windows und Linux.
- Mit Team-ID entfällt auf macOS der Broker-Prozess: alle Apps lesen dieselbe Access Group (Haupt-Token) und fragen den Server selbst nach einem Kind-Token. **Abwägung:** dann hält jede App das Haupt-Token; ein Broker (XPC) hielte es nur selbst. Empfehlung: Broker-Prozess auch auf macOS, Access Group nur für dessen Speicher und die Prüfung der Aufrufer.
- iOS: dieselbe Access Group wäre einfach, aber iOS ist nicht verteilt (kein Developer Program); nicht Teil dieses Plans.

### 3.4 Ehrlich: was nicht geht

- **Windows und Linux:** Jedes Programm desselben Benutzers kann DPAPI-Daten bzw. den Secret-Service-Eintrag lesen oder den Prozess des Brokers ptracen/abfragen und dessen Antworten nachahmen. Die Pfadprüfung des Aufrufers hält nur ehrliche Programme auf. **Schutz gegen fremde Benutzer:** ja (DACL, Session-Bus, Dateirechte). **Gegen fremde Programme desselben Benutzers:** nein (Schadsoftware mit Benutzerrechten bekommt das Token oder ein Kind-Token). Gegenmittel nur mildernd: kurze Kind-Tokens, Haupt-Token mit Schlüssel im TPM (Windows CNG Platform Provider; Linux TPM2 nur für Eingeweihte; macOS Secure Enclave): das hält den **Export** auf, nicht die **Nutzung** am Gerät.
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
| **6 Broker Windows und Linux** | Protokoll und `BrokerKonto` in der Basis; Windows-Programm (Pipe, DPAPI, Tray); Linux-Dienst (D-Bus, Secret Service); Pakete (`.deb`, Installer), Aufnahme in die Stationspakete nicht nötig (Kerberos) | `rosenweg-basis`, `rosenweg-agent` oder neues Repo | L | 1 |
| **7 macOS (zuletzt)** | erst klären, ob die Team-ID ein bezahltes Developer Program mit Developer-ID-Zertifikat ist; dann Signatur, Entitlement, Broker (XPC). Bis dahin bleibt macOS bei der Anmeldung je App | `rosenweg-basis`, Signatur-Secrets | M | Klärung Apple Developer Program |

### 5.1 Reihenfolge-Empfehlung

1 → 2 → 3 → 4 liefert den größten Nutzen (private Handys, die meisten Bewohner). 5 ist klein und gleichzeitig möglich. 6 und 7 danach; macOS hängt an der Team-ID.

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
- **Desktop:** Pipe/D-Bus-Zugriff als anderer Benutzer (muss scheitern), als gleicher Benutzer (geht, dokumentiert), Broker beendet (Rückfall), zwei Benutzer gleichzeitig, Ticket abgelaufen.

---

## 6. Entscheide (Stefan 01.12.2026)

Alle 14 Empfehlungen übernommen. Offen bleibt nur die Apple-Team-ID (Zeile 10).

| # | Frage | Entscheid |
|---|---|---|
| 1 | Provider (A) oder AccountManager (B) für Android? | **A**, wie Gerät (2.1) |
| 2 | Kind-Token: kurzes Token je App (Server stellt aus) oder Anfragen über die Begleit-App weiterleiten wie bei Gerät? | **Kind-Token**, 5 Minuten (Uploads gehen nicht durch Binder) |
| 3 | Fossify-Forks nur mit Nextcloud-Passwort, ohne API-Token? Geltungsbereich je Flutter-App (`app_pfade`)? | **ja** und **ja**, so kann eine kompromittierte App weniger |
| 4 | Gerät entfernt die Begleit-App still und sperrt sie (Sperrliste), Begleit-App legt sich zusätzlich selbst still; Deinstallationsrückfrage nur als Rückfall? | **ja**, so in 2.5 |
| 5 | Gleiche Berechtigung `ANLAGE` doppelt deklarieren oder neue Berechtigung `ANMELDUNG` (dann Update aller Apps)? | **erst `ANLAGE` testen**, sonst `ANMELDUNG` |
| 6 | Nextcloud: Widerruf aller App-Passwörter eines Handys per Namenspräfix oder Liste im Token-Dienst (CT 104) bauen? | **ja**, sonst bleibt das Abmelden unvollständig |
| 7 | Bildschirmsperre als Voraussetzung der Begleit-App? | **ja** (`isDeviceSecure`) |
| 8 | Desktop-Broker: eigenes kleines Programm (Go für Windows/Linux, nativ für macOS) oder Teil der Flutter-Basis? Wo liegt der Code (`rosenweg-agent` oder neues Repo)? | **eigenes Programm**, neues Repo `rosenweg-anmeldung-desktop` |
| 9 | Kerberos nur aus dem Hausnetz (`--hausnetz`)? | **ja**; unterwegs Broker oder Browser |
| 10 | Apple Developer Program und Team-ID für macOS? | **übernommen: macOS kommt zuletzt, bis geklärt.** Stand der Prüfung: siehe 3.3 (Team-ID `D9UDWRZ242` im iOS-Projekt, nicht bestätigt) |
| 11 | Windows-Zertifikat (`WINDOWS_ZERTIFIKAT_*`) beschaffen, damit der Broker den Aufrufer per Authenticode prüfen kann? | **ja**, sonst nur Pfadprüfung |
| 12 | SIP-Zugang privater Handys (`sip_person`, `Rosenweg Telefon`) in diese Anmeldung aufnehmen oder wie heute eigener Zugang je Handy lassen? | **vorerst lassen**, zweiter Schritt |
| 13 | Gerätedaten beim Abmelden in der Begleit-App löschen (Galerie-Cache)? | **nein** (privates Handy), nur Zugänge widerrufen |
| 14 | Name der App und Logo? | „Rosenweg Anmeldung“, Zeichen Schlüssel/Schloss, Gruppenfarbe Bewohner |
