# Android-Dauertest der Rosenweg-Apps

Läuft im CT 149 `android-dauertest` (pve2, 100.64.2.69, Debian 13, unprivilegiert, `/dev/kvm`
per `dev0`) auf dem **geteilten Test-Telefon**: einem Android-Emulator mit Rosenweg Gerät als
Geräteverwalter, Nebenstelle 2103 und den Apps aus dem Katalog der Anlage. Dasselbe Telefon
bedienen Menschen im Browser (`https://testtelefon.rosenweg4303.ch/`, siehe
[telefon/README.md](telefon/README.md)). Der Dauertest benutzt es mit, wenn es frei ist.

Ein Lauf (`lauf.sh`, einmal pro Nacht um 03:00):

1. Nur wenn am Telefon niemand angemeldet ist (Sperrbildschirm). Sonst wartet der Lauf bis zu
   3 Stunden und entfällt dann für diese Nacht.
2. Am Sperrbildschirm mit dem Konto `apptest` anmelden (`flows/telefon-anmelden.yaml`).
3. Je App aus `apps.json`: Datei von /apps holen, Prüfsumme und Signaturzertifikat prüfen. Auf
   dem Telefon muss genau diese Datei installiert sein (das erledigt der Katalog von Rosenweg
   Gerät, `lauf.sh` installiert Katalog-Apps nicht selbst) und für `apptest` sichtbar. Dann
   Maestro-Ablauf, Schirmbild, Absturz-Puffer.
4. Abmelden. Rosenweg Gerät löscht dabei die Daten der Apps, das Telefon steht wieder auf dem
   Sperrbildschirm.

Ergebnisse gehen nach jedem Lauf per POST an die Haupt-API
(`/api/isp/noc/android-dauertest`, `api/routes/android-dauertest.js`). Das NOC (Wandbild und
ISP-Admin) zeigt sie im Abschnitt „Apps · Android-Dauertest“; ein Stand älter als 26 Stunden
ist grau. **Meldungen per WhatsApp oder Mail gibt es nicht mehr** (Entscheid Stefan 5.12.2026).

| Datei | Zweck |
|---|---|
| `ct-anlegen.sh` | CT auf dem Knoten anlegen (root auf pve2) |
| `einrichten.sh` | im CT als root: Pakete, Benutzer `android`, SDK, Maestro, AVD `telefon`, Dienste, Firewall |
| `telefon/` | das Test-Telefon selbst: Startskript, Dienste für Schirm/VNC/noVNC, Firewall |
| `lauf.sh` | ein Lauf über alle aktiven Apps aus `apps.json`; `lauf.sh <kennung>` nur eine |
| `apps.json` | welche Apps, Quelle, erwartete Signatur, Ablauf |
| `flows/telefon-anmelden.yaml`, `telefon-abmelden.yaml` | Anmelden am Sperrbildschirm; Abmelden über die Benachrichtigung (Rückfall) |
| `flows/<app>.yaml` | Maestro-Abläufe (Flutter-Semantik: ganze Texte als Regex, darum `.*`); `anmelden.yaml` meldet in einer App an, falls sie ihren Anmeldeschirm zeigt |
| `systemd/` | Timer einmal pro Nacht |

## Von Hand

```sh
pct enter 149
su - android
OHNE_MELDEN=1 ~/dauertest/lauf.sh            # alle aktiven Apps, nichts ans NOC
OHNE_MELDEN=1 ~/dauertest/lauf.sh bausteine  # nur eine
```

Ergebnis je App: `~/ergebnis/<kennung>.json` (`ok`, `grund`, `version`, `dauer_s`) und
`<kennung>.png`; Gesamtstand `~/ergebnis/stand.json`; Protokolle `~/ergebnis/*.log`.
Ohne `OHNE_MELDEN` steht das Ergebnis danach im NOC.

## Konto `apptest`

Authentik-Konto ohne Person, Gruppe `apptest`. Es darf sich nur von CT 149 aus anmelden
(Richtlinie `apptest-nur-ct149` mit 100.64.2.69 und der SLAAC-Adresse
2a02:16a:1400:9:be24:11ff:fea2:11ae – bei neuer MAC anpassen!), an den Anwendungen
`rosenweg-apps` und `rosenweg-website` (Anmeldeseite von Rosenweg Gerät). Damit die Anmeldung
am Telefon geht:

- Anlage, Einstellung `telefon_gruppen`: enthält `apptest`.
- Katalog (`telefon_apps`): Bei Apps mit Gruppenbeschränkung, die getestet werden, steht
  `apptest` in den Gruppen (Stand 5.12.2026: Salz, Virtuelle Computer).
- **adb während der Sitzung:** Rosenweg Gerät sperrt Debugging für Sitzungen ohne Technik –
  ausser der Fernwartungs-Tunnel des Telefons ist bestätigt (ab Gerät .87; für 2103 ist er es,
  /smartphones). Ohne bestätigten Tunnel verliert Maestro nach der Anmeldung das Gerät.

### Nextcloud-Konto `apptest` (12.12.2026, Entscheid Stefan)

Damit Dateien, Galerie, Notizen, Kalender und Kontakte die Rosenweg-Nextcloud erreichen, hat
`apptest` ein **lokales** Nextcloud-Konto auf CT 104 (Backend `Database`, nicht `user_oidc`):

- Benutzer `apptest`, Anzeigename „apptest (Android-Dauertest)“, E-Mail = E-Mail des
  Authentik-Kontos (darüber findet `nc-token` das Konto), Nextcloud-Gruppe nur `apptest`.
- Leer: keine Freigaben, keine Einbindung (alle `files_external`-Einbindungen hängen an Gruppen,
  `apptest` ist in keiner; `skeletondirectory` ist leer). Kein AD-Konto, also kein Ordner
  „Persönlich“ (der ist nur für bewohner/eigentuemer/ausschuss/verwaltung eingebunden).
- Warum lokal: Die Authentik-Anwendung `nextcloud` sperrt die Gruppe `apptest` ausdrücklich
  (einzige Bindung: Gruppe `apptest`, verneint). Ohne OIDC-Anmeldung legt `user_oidc` kein Konto
  an. Die Sperre bleibt; `apptest` meldet sich nie per OIDC an der Nextcloud an.
- Login-Passwort: zufällig erzeugt und nicht aufbewahrt. Die Apps brauchen es nicht; die Anlage
  stellt beim Anmelden an 2103 über `nc-token` das App-Passwort „Rosenweg Geraet 2103“ aus und
  widerruft es beim Abmelden. Falls doch nötig: `occ user:resetpassword apptest`.
- Geprüft 12.12.2026 von CT 220 aus: `nc-token /ausstellen` → 200, WebDAV-PROPFIND auf
  `/remote.php/dav/files/apptest/` → 207 mit 0 Einträgen, Prüf-Passwort danach widerrufen.

Rückweg (CT 104, `cd /var/www/nextcloud`):

```bash
sudo -u www-data php occ user:delete apptest
sudo -u www-data php occ group:delete apptest
```

Die Anlage meldet danach „Kein Nextcloud-Konto mit dieser E-Mail“ (404), die Apps zeigen
wieder den Anmeldeknopf.

Die Apps kennen das Konto vom Telefon; `flows/anmelden.yaml` greift nur, wenn eine App trotzdem
ihren Anmeldeschirm zeigt.

Maestro schreibt unter `~/.maestro/tests` Protokolle **mit** den `-e`-Werten (Passwort) –
`lauf.sh` löscht den Ordner nach jedem Ablauf. Beim Ausprobieren von Hand ebenso.

## Was die Abläufe erwarten

- **Bausteine** kommt nicht auf /apps (nur Technik): `quelle: github` nimmt das neueste Release
  `beispiel-v*` aus rosenweg-basis (APK + `.sha256`), `lauf.sh` installiert es für den Lauf und
  entfernt es danach wieder.
- **Virtuelle Computer:** Auf geteilten Telefonen gibt es die virtuellen Computer mit Absicht
  nicht. Der Ablauf prüft, dass die App startet, das Konto kennt und genau diesen Hinweis zeigt.
- **Salz:** `apptest` darf nicht buchen; die App muss das Konto erkennen und den Hinweis zeigen.
- **Profil:** Name und Gruppe `apptest` aus `/api/auth/me`, die drei Reiter.

## Signatur

Bei `quelle: index` muss die Datei die Prüfsumme aus `index.json` haben und mit dem Zertifikat
`signatur_sha256` aus dem Index signiert sein (geprüft mit `apksigner verify --print-certs`).

## Geheimnisse

`/etc/android-dauertest.env` im CT (640 root:android): `APPTEST_BENUTZER`/`APPTEST_PASSWORT`
und `MELDE_URL`/`MELDE_TOKEN` (= `ANDROID_DAUERTEST_TOKEN` in `/opt/rosenweg-core/.env` auf
CT 128). Nie ausgeben.

## Timer

```sh
cp ~android/dauertest/systemd/* /etc/systemd/system/ && systemctl daemon-reload
systemctl enable --now android-dauertest.timer
```

Den früheren Timer `android-dauertest-neu` (alle 5 Minuten nach neuen Releases schauen) gibt
es nicht mehr; `lauf.sh --nur-neu` geht weiterhin von Hand.

## Rückweg

```sh
pct stop 149 && pct destroy 149
```

Dazu: Edge-Route `testtelefon-*` in `edge-traefik/extra-routes.yml`, Authentik-Anwendung
`testtelefon`, DNS-Eintrag `testtelefon.rosenweg4303.ch`, Nebenstelle 2103 in pbx-admin.
