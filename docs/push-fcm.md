# Push an die Rosenweg-Apps (FCM)

Stand: 10.12.2026. Entscheid Stefan: Push über **Firebase Cloud Messaging**, künftig
**ein gemeinsames Firebase-Projekt `rosenweg-4303` („Rosenweg“)** für alle Apps (bis 09.12.: je App ein
eigenes, z. B. `rosenweg-uhr`). Kann FCM nicht zustellen, nehmen die Apps selbst ihre
**eigene MQTT-Verbindung** (Abschnitt „Zustellung ohne FCM“). Die App-Daten selbst bleiben in unserer
Datenbank (`app_daten`); über FCM gehen nur Datennachrichten ohne persönliche Inhalte.

## Was gesendet wird

| Anlass | Ziel | Daten |
|---|---|---|
| Ein Gerät ändert App-Daten (`PUT /api/me/app-daten/<app>`) | alle anderen Geräte der Person für diese App | `{art: "app-daten", app, version, vorher, person, eintraege}` (siehe «App-Daten: Einträge in der Meldung») |
| Neue Version im Katalog der Anlage (`/api/apps/index.json`, alle 2 min geprüft) | FCM-Thema `apps-katalog` in jedem Projekt | `{art: "katalog", stand, apps}` (`apps` = JSON Paket → version_code) |
| Neues in einem Fachbereich (Sende-Haken, Tabelle unten) | alle Geräte der betroffenen Personen für diese App, FCM **und** eigene Verbindung | `{art, app, version}` (`version` = Zeitstempel in ms) |

Die App holt danach selbst (Abgleich, HintergrundAbfrage bzw. Rosenweg Updater). Code: `api/lib/fcm.js`
(HTTP v1, ohne Firebase-SDK), `api/routes/push-geraete.js`, `api/lib/apps-katalog-melden.js`,
`api/lib/push-melden.js`.

## App-Daten: Einträge in der Meldung

Seit dem 21.12.2026 (Entscheid Stefan, «Ganze Wecker») trägt die Meldung `art: app-daten` die
geänderten Einträge selbst (`lib/app-daten-push.js`). Grund: ein schlafendes Gerät (Doze) kann nach
einem Push nicht selbst holen – der Push weckt nur die App, ihr Ausweis kommt aber von der
Begleit-App (Kind-Token, 5 Minuten), die dann kein Netz hat. Wecker, Schlummern und Ausschalten
kamen so nicht an. Die Sende-Haken der übrigen Apps bleiben ohne Inhalt (siehe unten).

| Feld | Bedeutung |
|---|---|
| `eintraege` | JSON-Liste als Text, Form wie `GET /api/me/app-daten/<app>`: alles mit Version > `vorher` |
| `vorher` | ab dieser Version ist die Liste vollständig. Kennt das Gerät mindestens diesen Stand, gilt danach `version`; sonst übernimmt es die Einträge und holt den Rest, sobald es Netz hat |
| `person` | `users.id`; ein geteiltes Telefon übernimmt nur, was der angemeldeten Person gehört |

- **FCM:** je Gerät ab seinem bestätigten Stand (`push_geraete.stand` = Version der Antwort auf sein
  letztes `PUT` mit `push_token`). Passt die Liste nicht in 3600 Bytes, geht die Meldung ohne
  Einträge (das Gerät holt wie früher).
- **Broker:** nur die Einträge dieser Änderung (`vorher` = Version davor), retained.
- **Nachfassen:** alle 10 Minuten bekommt jedes Gerät, dessen Stand hinter dem des Kontos liegt, die
  Meldung nochmals: dreimal im Abstand von 10 Minuten, danach stündlich, höchstens 12 mal je
  Änderung. Das Gerät bestätigt mit seinem nächsten Abgleich. Wiederholungen ändern nichts.

## Sende-Haken für alle Rosenweg-Apps

Entscheid 10.12.2026: jede Rosenweg-Flutter-App bekommt Push (rosenweg-basis 0.17.0, `RosenwegPush`,
dort `docs/push.md`). Jede Meldung für die eigene App stösst in der App sofort die
`HintergrundAbfrage` an; die App holt die Daten wie bisher selbst. Ein Helfer macht beides:

```js
const pushMelden = require('./lib/push-melden');
pushMelden.melden({ app: pushMelden.APPS.stweg, art: 'mitteilung', wer: (p) => … });   // ohne await
```

- Geht zugleich über FCM (`pushGeraete.benachrichtigen`) und die eigene Verbindung
  (`zustellung.melden`, retained). `version` ist ein streng steigender Zeitstempel, damit die
  eigene Verbindung alte retained Stände erkennt.
- Inhalt nur `{art, app, version}`: nie Titel, Namen, Beträge oder Texte. Ausnahme `zusatz` (höchstens 8 flache Felder) nur für Öffentliches ohne Personenbezug – heute die Unwetterwarnungen.
- Empfänger: `uids`, `emails` (über `users.email`), `wer(person)` (Rechte-Prüfung je Person,
  `person = {id, email, groups}`; mit `uids`/`emails` nur diese nachgeprüft, sonst alle aktiven
  Personen) oder `alle: true`. Inaktive Personen nie; ohne Angabe niemand.
- `melden()` lehnt nie ab und wird ohne `await` gerufen: Fehler beim Senden landen nur im Log, die
  Anfrage scheitert nie daran und wartet nicht darauf.
- Eingerichtet einmal in `server.js` (`pushMelden.einrichten({pool, fcm, benachrichtigen, zustellung})`);
  vorher (Tests, Skripte) tut `melden()` nichts.

**Auch die Erledigung stösst an** (Entscheid Stefan 27.12.2026: «Benachrichtigungen die nicht mehr
gelten sollten abgeräumt werden»). Endet ein Vorgang, geht dieselbe leere Meldung an alle, die er
bisher betraf; die App fragt ab und entfernt ihre Benachrichtigung still. Wer eine Route baut, die
einen gemeldeten Vorgang beendet (löschen, bezahlen, umhängen, stoppen), ruft den Helfer des Bereichs
auch dort. Sind die Empfänger danach nicht mehr bestimmbar, vorher `pushMelden.empfaenger({wer})`
fragen und mit `uids` melden (so beim Löschen einer Vollmacht).

| Erledigung | Meldung zusätzlich an |
|---|---|
| Löschvormerkung gestoppt, neu gestartet, entfernt, ausgeführt | wer die Vormerkung sieht |
| ZEV-Rechnung bezahlt; zugeordnet oder umgehängt | Kontakte der Wohnung; bisherige Wohnung bzw. bisher Zuordnende |
| Reparatur neu zugewiesen, archiviert | bisher zugewiesenes Technik-Mitglied |
| Projekt gelöscht, STWEG gewechselt | wer es bisher sah |
| STWEG-Mitteilung gelöscht, enger sichtbar | bisherige Leser |
| Vollmacht gelöscht | wer sie bis dahin sah |
| Energie-Warnung vorbei (`warnung-ende`) | wie `warnung` |
| Salz wieder genug (`vorrat-ok`), eingefüllt (`eingefuellt`) | wie `vorrat-knapp`, `einfuellen` |

Noch offen: gelöschte oder verschobene Unterlagen. Die App fragt nur «neu seit» ab und erkennt
Gelöschtes nicht.

| Bereich | App (`app`) | `art` | Wann | Empfänger (Rechte wie die Route) |
|---|---|---|---|---|
| STWEG-Mitteilungen | `ch.rosenweg4303.stweg` | `mitteilung` | `POST`/`PUT /api/stweg/:nr/mitteilungen` | Mitglieder der Gemeinschaft (Kooperation: jeder), die die Sichtbarkeit lesen dürfen (`lib/stweg-app.js` `mitteilungBetrifft`) |
| Termine | `ch.rosenweg4303.termine` | `termin` | `POST`/`PUT`/`DELETE /api/stweg/:stweg/events` | wer die Termine der STWEG sieht (`lib/termine.js` `termineStwegs`) |
| ZEV-Rechnungen | `ch.rosenweg4303.zev` | `rechnung` | neue Rechnung aus dem smart-me-Archiv (Poller), `POST /api/zev/rechnung/:id/zuordnen` | Kontakte der Wohnung, die sie sehen dürfen (`zevSichtbareRechnungen`) |
| | | `rechnung-zuordnen` | neue unzugeordnete Rechnung | Ausschuss/Verwaltung der STWEG, Technik/Präsident (wie `/api/zev/unzugeordnet`) |
| Reparatur | `ch.rosenweg4303.reparatur` | `meldung` | Status oder Zuweisung geändert (`updateReklamation`), Arbeitsschritt an die meldende Person | meldende Person (`personen.email`), zugewiesenes Technik-Mitglied |
| | | `meldung-neu` | neue Meldung (Web, Code, WhatsApp, PBX-Voicemail; nach der Auto-Zuweisung) | dazu alle, die sie bearbeiten sehen (`lib/stweg-sicht.js`) |
| Waschküche | `ch.rosenweg4303.waschkueche` | `reservation` | Reservation angelegt/abgesagt (einzeln, Serie), durch eine Sperrzeit entfallen | die Person der Reservation |
| Salz | `ch.rosenweg4303.salz` | `vorrat-knapp`, `einfuellen` | Meldelauf (knapp/Erinnerung), Einfüll-Erinnerung | Empfänger der Mail (Hauswart, `SALZ_MELDUNG_AN`) und Verwalter (Technik, Präsident) |
| Energie-Warnungen | `ch.rosenweg4303.energie` | `warnung` | neue Warnung in `/alerts` (alle 5 min verglichen, erster Lauf still) | wie `/api/energy/warnungen`: eigener Zähler; offline auch voller Zugriff |
| Vollmachten | `ch.rosenweg4303.vollmachten` | `vollmacht` | `POST /api/vollmachten`, `PUT /:id`, `/:id/sign-digital`, `/activate-paper`, `/upload-signed`, `/revoke` (Middleware, nur 2xx) | wer genau diese Vollmacht sieht (`vmZeilen` mit `id`) |
| Unterlagen | `ch.rosenweg4303.unterlagen` | `dokument` | Datei hochgeladen/ersetzt, verschoben, aus dem Papierkorb geholt | wer die Datei lesen darf (`docDarf`) |
| Projekte | `ch.rosenweg4303.projekte` | `projekt` | Projekt angelegt, bearbeitet (Status), Budget, Kommentar | wer das Projekt lesen darf (`projektLesen`) |
| Mailfreigabe | `ch.rosenweg4303.mailfreigabe` | `mail` | Mail eingestellt (`enqueueVerwaltungMail`), bearbeitet, freigegeben, abgelehnt (Middleware, nur 2xx) | wer sie in der Liste sieht (`mailQueueZugang`) |
| Internet | `ch.rosenweg4303.internet` | `stoerung` | Wartung/Störung (`isp_maintenance`) angelegt, geändert, gelöscht (`/api/isp/maintenance`), begonnen/beendet (Minuten-Lauf). Nur von Hand angelegte; automatische Geräte-Meldungen (UniFi) stehen in der Liste (`automatisch: true`), ohne Push | wem `GET /api/isp/stoerungen/meine` sie zeigt: alle bzw. Bewohner der betroffenen Häuser (`lib/isp-stoerung.js` `pushEmpfaenger`) |
| Sicherungen | `ch.rosenweg4303.sicherungen` | `sicherung` | Sicherung beendet (Erfolg, nicht in Ordnung, Fehler), Verbindung verloren, automatischer Start gescheitert, Ablauf «Sicherung starten» fertig (`routes/sicherungen.js` `ereignis`, `MELDE_ARTEN`); Liste: `GET /api/sicherungen/meldungen` | Technik, Präsident (`nurTechnik`) |
| Zutritt | `ch.rosenweg4303.zutritt` | `tuer-alarm` | Tür länger als 5 Minuten offen, Tür-Hub länger als 10 Minuten nicht erreichbar, und die Entwarnung (`lib/tuer-alarm.js`, minütlich `GET /doors` von UniFi Access; `TUER_ALARM_OFFEN_MINUTEN`, `TUER_ALARM_HUB_MINUTEN`); Liste: `GET /api/access/alarme` Stand 22.12.2026: die einzige Tür in Access („Schlüsselkasten R9 UG“) hat keinen Türkontakt (`door_position_status` leer) – „offen“ meldet erst mit Türkontakt, heute wirkt nur „Hub nicht erreichbar“. | Technik, Präsident |
| Wetter | `ch.rosenweg4303.wetter` | `unwetter`, `unwetter-ende` | amtliche Unwetterwarnung am Rosenweg neu oder Stufe höher, Entwarnung (`lib/unwetter.js`, nur mit `UNWETTER=1`; [unwetter.md](unwetter.md)). **Mit Zusatz** `warnung`, `stufe`, `gefahr`, `quelle` (öffentlich, Entscheid 22.12.2026). Liste: `GET /api/wetter/r9/warnungen` | Personen mit der App, je nach eigener Wahl (Stufe, Arten, Nachtruhe) |
| Personen | `ch.rosenweg4303.personen` | `loeschung` | Konto neu zur Löschung vorgemerkt (Kontakt aus der letzten Wohnung entfernt) oder neu „manuell zu prüfen“ (beim Vormerken oder im Löschlauf) | deren STWEG-Sicht die Vormerkung zeigt (`lib/stweg-sicht.js`); lesen darf sie nur, wer das Recht `loeschungen` hat |

Nicht angehängt: Energie-Rechnungen (gibt es nicht, Rechnungen laufen über ZEV). Was ohne die API
geschieht (Dateien über Samba/Nextcloud), findet weiter nur die regelmässige Abfrage der App.

Eine App, die sowohl App-Daten (`art: app-daten`, `version` = Zähler des Abgleichs) als auch
Sende-Haken (Zeitstempel) bekäme, teilte sich ein retained Thema: die kleinere App-Daten-Version
sähe dann alt aus. Heute nutzt nur die Uhr App-Daten, und sie hat keine Haken.

## Geräte anmelden

- `POST /api/me/push-geraete {app, token, geraet?}` — nach dem Anmelden und bei jedem neuen FCM-Token.
  Ist für die App kein FCM-Schlüssel da (`fcm.aktiv(app)` false), antwortet der Server **503
  `{error: "fcm not configured", code: "fcm_not_configured"}`** und meldet nichts an: die App nimmt
  dann ihre eigene Verbindung (rosenweg-basis `RosenwegPush`, Uhr `UhrPush`: jede Antwort ausser 200
  = kein FCM). Bis 10.12.2026 kam hier 200, und die App glaubte, FCM gehe.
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
| Inhalt | `{"art":"app-daten","app":"<paket>","version":<n>}` bzw. `{"art":"<bereich>",…}` der Sende-Haken, QoS 1, retained |
| Wer schreibt | nur die API (Broker-Benutzer `collector`), nach jedem `PUT /api/me/app-daten/<app>`, der etwas geändert hat, und aus den Sende-Haken (`lib/push-melden.js`) |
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
