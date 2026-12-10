# Push an die Rosenweg-Apps (FCM)

Stand: 09.12.2026. Entscheid Stefan: Push über **Firebase Cloud Messaging**, künftig
**ein gemeinsames Firebase-Projekt `rosenweg-4303` („Rosenweg“)** für alle Apps (bis 09.12.: je App ein
eigenes, z. B. `rosenweg-uhr`). Kann FCM nicht zustellen, nehmen die Apps selbst ihre
**eigene MQTT-Verbindung** (Abschnitt „Zustellung ohne FCM“). Die App-Daten selbst bleiben in unserer
Datenbank (`app_daten`); über FCM gehen nur Datennachrichten ohne persönliche Inhalte.

## Was gesendet wird

| Anlass | Ziel | Daten |
|---|---|---|
| Ein Gerät ändert App-Daten (`PUT /api/me/app-daten/<app>`) | alle anderen Geräte der Person für diese App | `{art: "app-daten", app, version}` |
| Neue Version im Katalog der Anlage (`/api/apps/index.json`, alle 2 min geprüft) | FCM-Thema `apps-katalog` in jedem Projekt | `{art: "katalog", stand, apps}` (`apps` = JSON Paket → version_code) |

Die App holt danach selbst (Abgleich bzw. Rosenweg Updater). Code: `api/lib/fcm.js`
(HTTP v1, ohne Firebase-SDK), `api/routes/push-geraete.js`, `api/lib/apps-katalog-melden.js`.

## Geräte anmelden

- `POST /api/me/push-geraete {app, token, geraet?}` — nach dem Anmelden und bei jedem neuen FCM-Token.
- `DELETE /api/me/push-geraete {app, token}` — beim Abmelden (geteiltes Telefon: Person abgemeldet).
- Beim `PUT` der App-Daten schickt die App ihr Token als `push_token` mit; sie wird dann ausgelassen.
- Eine Zeile je Token, Person und App: ein fremdes Token kann niemand übernehmen. Höchstens 20 je Person
  und App.
  Ungültige Tokens (FCM `UNREGISTERED`/404) löscht der Server beim Senden.

## Schlüssel: gemeinsam oder je App

| Datei (CT 128 `/opt/rosenweg-core/secrets/fcm/`, im Container `/run/secrets/fcm/`) | gilt für |
|---|---|
| `rosenweg-4303.json` (oder Pfad in `FCM_SCHLUESSEL`) | alle Apps (gemeinsames Projekt `rosenweg-4303`) |
| `<paket>.json`, z. B. `ch.rosenweg4303.clock.json` | nur diese App (bisheriges Projekt) |

Die API sendet zuerst mit dem gemeinsamen. Antwortet FCM `SENDER_ID_MISMATCH` (das Gerät hat
noch eine App-Version mit dem alten Projekt), nimmt sie den eigenen der App, falls vorhanden.
Das Thema `apps-katalog` geht je Projekt genau einmal hinaus.

### Umzug einer App ins gemeinsame Projekt

1. Projekt `rosenweg-4303` (erledigt 10.12.2026), je App eine Android-App mit dem Paketnamen
   eintragen (Uhr: `ch.rosenweg4303.clock` und `.debug` eingetragen).
2. Dienstkonto-Schlüssel als `rosenweg-4303.json` ablegen (erledigt, Rechte wie unten). Die API liest
   ihn ohne Neustart.
3. App mit der neuen `google-services.json` veröffentlichen
   (`firebase apps:sdkconfig ANDROID <appId> --project rosenweg-4303`). Neue Versionen melden ein neues Token an
   (`POST /api/me/push-geraete`); alte Versionen bekommen weiter Push über den alten Schlüssel.
4. Wenn keine alte Version mehr im Umlauf ist: `<paket>.json` löschen, altes Projekt abschalten.
   Tokens des alten Projekts verschwinden dann von selbst (FCM meldet sie als ungültig, bzw. die
   Apps melden ihr neues Token).

## Zustellung ohne FCM (eigene MQTT-Verbindung)

Entscheid 09.12.2026: Kann FCM nicht zustellen, schaltet die App von selbst auf eine eigene
Verbindung zum Rosenweg-Broker um und wieder zurück, sobald FCM geht. Regeln und App-Seite:
commons-rosenweg `zustellung/README.md` (Kotlin) bzw. rosenweg-basis `Zustellung` (Flutter).

| | |
|---|---|
| Thema | `zustellung/<user_id>/<paket>` |
| Inhalt | `{"art":"app-daten","app":"<paket>","version":<n>}`, QoS 1, retained |
| Wer schreibt | nur die API (Broker-Benutzer `collector`), nach jedem `PUT /api/me/app-daten/<app>`, der etwas geändert hat |
| Zugang der App | `POST /api/me/zustellung {app}` → `{url, username, password, themen, expires_in}`; Benutzer `rwzu-<zufällig>`, 12 h (Karte/Anlage 30 min); `DELETE /api/mqtt/token` widerruft mit |
| Rechte (`aclcheck`) | `rwzu-…` liest nur `zustellung/<eigene id>/<diese App>` und `sys/crisis` (dazu die für alle offenen `heartbeat`, `display/#`); schreiben nie |

Die App vergleicht die Version mit ihrer eigenen; eine Meldung über die eigene Änderung oder ein
alter retained Stand löst darum nichts aus. Code: `api/lib/zustellung.js`.

Einmal einzurichten: `collector` braucht Schreibrecht auf `zustellung/#` (dort, wo seine
Broker-Rechte stehen: `mqtt_service_users.topic_filter` bzw. die Datei-ACL des Brokers auf CT 105).
Ohne das verwirft der Broker die Meldungen still; FCM läuft unverändert weiter.

## Einrichten je App (bisheriges Verfahren)

1. Firebase-Konsole: Projekt anlegen (z. B. `rosenweg-uhr`), Android-App mit dem Paketnamen
   (z. B. `ch.rosenweg4303.clock`) eintragen, `google-services.json` in die App (`app/`).
2. Projekteinstellungen → Dienstkonten → neuen privaten Schlüssel erzeugen.
3. Auf CT 128 als `/opt/rosenweg-core/secrets/fcm/<paket>.json` ablegen (`chmod 600`, Eigentümer wie
   die übrigen Geheimnisse). Das Verzeichnis ist im API-Container nur lesend unter `/run/secrets/fcm`
   eingebunden (`compose.yml`, Dienst `api`). Neue oder getauschte Schlüssel liest die API ohne Neustart.
4. Ohne Schlüssel ist Push für die App aus, alles andere läuft weiter (Abgleich beim Öffnen/stündlich).

FCM braucht auf dem Gerät die Google-Play-Dienste.
