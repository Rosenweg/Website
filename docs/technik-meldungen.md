# Technik-Meldungen: WhatsApp und Messenger

Jede Meldung an die Gruppe Technik geht auf zwei Wegen hinaus (Stefan, 27.12.2026: «Immer beide»):
in die WhatsApp-Gruppe «Rosenweg Technik» und in die Gruppe Technik im Rosenweg Messenger, dort
mit dem Absender «Rosenweg System». Beide Wege laufen unabhängig; hängt oder scheitert der eine,
geht der andere trotzdem.

Neue Meldungen immer über `api/lib/technik-melden.js`, nie direkt an WhatsApp:

```js
const { technikMelden, technikEntwarnen } = require('./lib/technik-melden');
await technikMelden({ text, sourceType: 'meter-watchdog', schluessel: `zaehler:${id}` });
await technikEntwarnen({ text: 'wieder da', sourceType: 'meter-watchdog', schluessel: `zaehler:${id}` });
```

`schluessel` nur setzen, wenn es zu genau diesem Vorgang eine verlässliche Entwarnung gibt. Eine neue
Meldung mit demselben Schlüssel, zum Beispiel die 2-Stunden-Erinnerung eines Zählers, ersetzt im
Messenger die vorige, sobald sie zugestellt ist.

## Weg zum Messenger

| Datei | Aufgabe |
| --- | --- |
| `api/lib/messenger-system.js` | Warteschlange `messenger_meldungen`, Versand, Zurücknehmen |
| `api/lib/kanalwacht.js` | meldet den Ausfall eines Wegs auf dem anderen |
| rosenweg-messenger `message-store/system.js` | nimmt `POST /intern/system` an, schreibt nur in die Gruppe Technik |

- Adresse: `MESSENGER_SYSTEM_URL` in `backend-lxc/core/compose.yml`. Leer = Weg aus.
- Unterschrift: Auftrag mit 60 Sekunden Gültigkeit, Schlüssel abgeleitet aus dem vorhandenen
  `MESSENGER_SERVICE_SECRET`. Kein neues Geheimnis. nginx auf CT 131 lässt nur die Kern-API durch.
- Ist der Messenger nicht erreichbar, wird alle 30 Sekunden erneut gesendet, höchstens 6 Stunden.
  Ab 10 Minuten steht «(verspätet, Meldung von HH:MM)» davor. Die Kennung bleibt dieselbe, eine
  Wiederholung ergibt deshalb keine zweite Nachricht. Nach der Zustellung wird der Text in der
  Warteschlange gelöscht.
- Scheitert nur eine einzelne Meldung (z. B. HTTP 500), gehen die übrigen trotzdem hinaus; sie selbst
  wird später erneut versucht. Bei 401, 403, 404, 408, 429, 502 bis 504 oder ohne Verbindung wartet der ganze Lauf.

### Voicemail

Die Telefonanlage (`pbx/api/voicemail.py`) gibt den Text an `POST /api/pbx/voicemail-meldung`
(`VOICEMAIL_MELDUNG_URL` in `/etc/default/pbx-api`). Antwortet die Kern-API nicht, sendet die Anlage ihn selbst
an WhatsApp. Die Aufnahme geht immer direkt von der Anlage an WhatsApp.

## Entwarnung

WhatsApp bekommt die Entwarnung als Nachricht. Im Messenger verschwinden stattdessen die alten
Meldungen des Vorgangs, ohne neue Nachricht.

| Vorgang | Schlüssel |
| --- | --- |
| Zähler nicht erreichbar | `zaehler:<id>` |
| Runner-Stau | `runner-stau` |
| WhatsApp-Ausfall | `whatsapp-ausfall` |
| Heizraum zu warm, Heizraum-Fühler nicht lesbar | `heizraum:temperatur`, `heizraum:sensor` |

Rauch, Gas und Wasser werden nie zurückgenommen; dort kommt die Entwarnung als eigene Nachricht.

## Ausfall eines Wegs

Die Kanalwacht prüft jede Minute und meldet einmal je Ausfall:

- **WhatsApp:** Bot seit 15 Minuten stumm oder nicht verbunden, Nachrichten an die Gruppe Technik warten
  seit 15 Minuten, oder die letzten drei an sie sind gescheitert. Fehler von vor der letzten Kopplung
  zählen nicht; nach einer neuen Kopplung (QR-Code gezeigt, danach verbunden) verschwindet der Hinweis von selbst.
  Ein Neustart des Bots setzt die Zählung nicht zurück: Der Hinweis bleibt, bis eine Meldung ankommt → Meldung im Messenger. Die Mails des Bot-Wächters bleiben.
- **Messenger:** seit 15 Minuten nicht erreichbar, oder Meldungen bleiben liegen → Meldung in
  WhatsApp; ist unsicher, ob sie dort ankommt, zusätzlich Mail.
- **Einzelne Meldung:** lehnt der Messenger sie bis zuletzt ab (HTTP 400, oder 6 Stunden lang z. B. 500),
  kommt einmal ein Hinweis auf demselben Weg.

## Broker

In `group/`, `dm/`, `control/`, `inbox/` und `keys/` schreibt nur der Messenger selbst. Auch
Technik-Konten sind am Broker keine Superuser mehr: Lesen dürfen sie weiterhin alles, schreiben alles
ausser in diese Themen. Namen mit `msg-` gelten nur mit einer Messenger-Sitzung; Dienst-Zugänge dürfen
nicht so heissen. `bcast/` bleibt für die Alarm-Sensoren offen.

## Nicht im zweiten Kanal

- Persönliche WhatsApp-Nachrichten (Opt-in), Bot-Antworten, Rauchalarm an Bewohner, andere Gruppen.
- Sprachaufnahmen: im Messenger steht nur der Text mit einem Hinweis.
- Aufnahmen der Voicemail: Die Telefonanlage (`pbx/api/voicemail.py`) schickt sie direkt an WhatsApp.
- Heizraum-Meldungen, solange die Kern-API nicht antwortet: Der Wächter im ioBroker sendet sie dann selbst
  an WhatsApp. Fällt die Entwarnung in diese Zeit, bleibt die alte Meldung im Messenger stehen.
