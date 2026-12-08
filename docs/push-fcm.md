# Push an die Rosenweg-Apps (FCM)

Stand: 08.12.2026. Entscheid Stefan: Push **nur über Firebase Cloud Messaging**,
**je App ein eigenes Firebase-Projekt**. Die App-Daten selbst bleiben in unserer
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

## Einrichten je App

1. Firebase-Konsole: Projekt anlegen (z. B. `rosenweg-uhr`), Android-App mit dem Paketnamen
   (z. B. `ch.rosenweg4303.clock`) eintragen, `google-services.json` in die App (`app/`).
2. Projekteinstellungen → Dienstkonten → neuen privaten Schlüssel erzeugen.
3. Auf CT 128 als `/opt/rosenweg-core/secrets/fcm/<paket>.json` ablegen (`chmod 600`, Eigentümer wie
   die übrigen Geheimnisse). Das Verzeichnis ist im API-Container nur lesend unter `/run/secrets/fcm`
   eingebunden (`compose.yml`, Dienst `api`). Neue oder getauschte Schlüssel liest die API ohne Neustart.
4. Ohne Schlüssel ist Push für die App aus, alles andere läuft weiter (Abgleich beim Öffnen/stündlich).

FCM braucht auf dem Gerät die Google-Play-Dienste.
