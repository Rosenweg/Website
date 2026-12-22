# Unwetterwarnungen für Rosenweg Wetter

Stand 22.12.2026. Entscheide Stefan vom 22.12.2026:
- Rosenweg Wetter bekommt Push für amtliche Warnungen am Rosenweg (4303 Kaiseraugst).
- Die Stufe wählt jede Person in der App, Vorgabe ist Stufe 3.
- Die Gefahrenarten lassen sich einzeln abschalten.
- Die Warnung geht in der Meldung mit.
- Nachtruhe ist wählbar für Stufe 1–3 (Vorgabe aus); ab Stufe 4 wird immer gemeldet.
- Hochwasser und Waldbrand vom BAFU kommen als weitere Arten dazu.

Code:
- `api/lib/unwetter.js` (Quellen, Auswertung, Speicher)
- `api/routes/unwetter.js` (Routen)
- Zusatz in `api/lib/push-melden.js`
- Tests: `api/test/unwetter.test.js`

## Schalter

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `UNWETTER` | aus | `1` = abrufen und Push senden. Ohne die Variable bleiben die Routen da, `GET /api/wetter/r9/warnungen` liefert `aktiv: false` und keine Warnungen. Die eigene Wahl lässt sich trotzdem speichern. |
| `UNWETTER_QUELLEN` | `meteoalarm,bafu-hochwasser,bafu-waldbrand` | Quellen, einzeln wählbar |
| `UNWETTER_INTERVALL_MIN` | 3 (höchstens 5) | Takt des Abrufs. MeteoAlarm verlangt für die Weiterverbreitung im Mittel unter 5 Minuten Verzug, nie über 10. |
| `UNWETTER_BAFU_MIN` | 10 | BAFU-Karten höchstens so oft holen (mit `If-Modified-Since`) |
| `UNWETTER_BREITE`, `UNWETTER_LAENGE` | 47.535 / 7.726 | Ort, wie `lib/sonne_mond.dart` der Wetter-App |
| `UNWETTER_HOCHWASSER_ABSCHNITTE` | `Rhein von Mündung Aare bis Mündung Ergolz\|Rhein von Mündung Ergolz bis Basel` | Flussabschnitte in der Hochwasserkarte. Beide Abschnitte, weil die Grenze die Ergolz-Mündung in Augst ist. |
| `UNWETTER_METEOALARM_URL`, `UNWETTER_HOCHWASSER_URL`, `UNWETTER_WALDBRAND_URL`, `UNWETTER_TIMEOUT_MS` | siehe Code | Adressen und Zeitlimit |

**Einschalten erst nach der Antwort von MeteoSchweiz.** Den Mail-Entwurf hat der Teamleiter Stefan am 22.12.2026 vorgelegt. Die Fragen darin: Wie stehen die Stufen 4 und 5 im Feed? Welche Warnregion gilt für Kaiseraugst? Ist die Weitergabe so in Ordnung?

## Quellen (geprüft 22.12.2026)

| Quelle | Inhalt | Gebiet | Fundstelle | Pflichten |
|---|---|---|---|---|
| `meteoalarm` | Wetterwarnungen von MeteoSchweiz (Sturm, Gewitter, Regen, Schnee/Glätte, Hitze, Kälte …) im Standard CAP 1.2, Texte de/fr/it/rm/en | Polygon der Warnregion; der Server prüft, ob der Ort darin liegt | https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-switzerland, je Meldung `…/api/v1/warnings/feeds-switzerland/<uuid>` | Bedingungen https://meteoalarm.org/en/live/page/terms-and-conditions: Quelle nennen (MeteoSchweiz), Ausgabezeit zeigen, Link auf www.meteoalarm.org, Hinweis auf mögliche Verzögerung, Inhalt unverändert |
| `bafu-hochwasser` | Hochwasserwarnkarte, Stufe 1–5 | Flussabschnitte (oben) und Region per Fläche (heute «östlicher Jura») | https://opendata.swiss/de/dataset/hochwasserwarnkarte → `data.geo.admin.ch/ch.bafu.hydroweb-warnkarte_national/…_de.json` | opendata.swiss «Freie Nutzung»; Quelle BAFU genannt |
| `bafu-waldbrand` | Waldbrandgefahr, Stufe 1–5 | Warnregion per Fläche (heute «Kanton Aargau») | https://opendata.swiss/de/dataset/waldbrandgefahrenwarnung → `data.geo.admin.ch/ch.bafu.gefahren-waldbrand_warnung/…_2056.geojson` | wie oben |

**Nicht vorhanden:**
- Warnungen in den Open Data von MeteoSchweiz (STAC, opendata.swiss).
- Eine offene Tabelle Gemeinde → Warnregion.

Die Schnittstelle der MeteoSchweiz-App ist nicht dokumentiert und nicht freigegeben. Sie wird darum bewusst nicht benutzt.

**Stufen bei MeteoAlarm:** Der Feed kennt nur vier Farben. Die Zahl vorne in `awareness_level` gilt als MeteoSchweiz-Stufe. Stufe 5 ist im Feed nicht von 4 zu unterscheiden und kommt als 4 an; das ist eine Annahme bis zur Antwort von MeteoSchweiz. Stufe 1 («keine oder geringe Gefahr») ist bei keiner Quelle eine Warnung.

## Ablauf

1. Alle `UNWETTER_INTERVALL_MIN` Minuten werden die Quellen geholt. Bei MeteoAlarm holt der Server nur dann die einzelne CAP-Meldung, wenn eine Fläche den Ort enthält. Jede Meldung wird je Kennung nur einmal geholt.
2. Gezählt werden nur echte Meldungen (CAP `status` = `Actual`); Test, Übung und Entwurf nie.
3. **Kette:** MeteoSchweiz schickt Änderungen als neue Meldung mit Verweis (`references`). Eine Warnung ist darum eine Kette (`unwetter_warnungen.kette`, alle Kennungen in `meldungen`). Bei den BAFU-Quellen ist die Kette der Abschnitt bzw. die Region.
4. **Was passiert wann:**
   - neu → Push.
   - Stufe höher → Push.
   - Stufe tiefer oder nur geänderter Text oder Zeitraum → kein Push, nur die Anzeige ändert sich.
   - Aufgehoben (`Cancel`) oder abgelaufen (`expires`) → sofort Entwarnung, leise, nur an Personen, die die Warnung bekommen hatten.
   - Nicht mehr im Feed → Entwarnung erst, wenn sie in **zwei frischen Abrufen** fehlt **und** seit dem ersten davon **mindestens 10 Minuten** vergangen sind. «Frisch» heisst: die Quelle hat in diesem Lauf geantwortet (200 oder 304 – 304 bestätigt den Stand zu einem späteren Zeitpunkt). Läufe, in denen BAFU aus dem Zwischenspeicher kommt (nur alle 10 Minuten geholt), und Ausfälle zählen nicht. Ein einzelner leerer, gültiger Abruf entwarnt so nie allein.
   - Kommt eine Warnung **innert 60 Minuten** nach der Entwarnung wieder: Wer das «Ende» schon bekommen hat, bekommt die Warnung **neu** (auch Stufe 4 – sonst glaubte die Person an eine Entwarnung). Wer noch kein «Ende» bekam (z. B. von keinem Weg angenommen), bekommt keinen zweiten Push (ausser die Stufe ist höher). Die spätere Entwarnung kommt wieder. Nach über 60 Minuten gilt sie für alle als neu.
   - Eine aus `UNWETTER_QUELLEN` genommene Quelle: ihre offenen Warnungen enden beim nächsten Lauf.
5. **Quelle nicht erreichbar oder Antwort unvollständig** (Feed ohne `</feed>`, CAP-Meldung ohne `</alert>`, Kennung oder Status, GeoJSON ohne `features`): Der letzte Stand bleibt stehen, es gibt weder eine neue Meldung noch eine Entwarnung. Das NOC zeigt es unter `GET /api/isp/noc/wetter` → `unwetter.quellen[]`: `rot` nach 30 Minuten Ausfall (`lange_weg`) oder **sofort**, wenn die Antwort da, aber unlesbar ist (`inhalt: true`: abgeschnitten, kaputter Eintrag, CAP unlesbar, JSON kaputt) oder eine Grenze überschritten ist (`grenze: true`) – dann bleibt die Quelle eingefroren, bis jemand nachsieht.
6. **Wer bekommt was:**
   - Empfänger sind alle aktiven Personen mit Rosenweg Wetter: mit einem angemeldeten Push-Gerät (`push_geraete`) oder einer gespeicherten Wahl (`wetter_warn_wahl`). Die App speichert ihre Wahl beim ersten Start, damit auch Geräte ohne FCM (eigene Verbindung) dazugehören.
   - Je Person gelten «ab Stufe», die Arten und die Nachtruhe.
   - Was in der Nachtruhe nicht gemeldet wurde, kommt nach deren Ende, falls es noch gilt.
   - `unwetter_zustellung` merkt sich die gemeldete Stufe je Person: es geht nichts doppelt hinaus, auch nicht nach einem Neustart. Der Server merkt sich die Zustellung erst nach dem Senden und nur, wenn FCM oder die eigene Verbindung die Meldung angenommen hat; sonst versucht es der nächste Lauf wieder. Lieber doppelt als gar nicht.
   - Bekannte Lücke: `zustellung.melden` (eigene Verbindung) meldet «angenommen», sobald die Verbindung zum Broker besteht. Scheitert dann nur FCM, gilt die Meldung als angenommen und wird nicht wiederholt; Geräte mit eigener Verbindung haben sie, reine FCM-Geräte nicht. Die App holt beim Öffnen und in der Hintergrund-Abfrage ohnehin die aktuelle Liste.
7. **Versand** über `push-melden` (FCM und eigene Verbindung):
   - Warnung: `{art: "unwetter", app: "ch.rosenweg4303.wetter", version, warnung, stufe, gefahr, quelle}`
   - Entwarnung: `{art: "unwetter-ende", …, warnung}`
   - Das ist die erlaubte Ausnahme vom «nur art/app/version»: öffentlich, ohne Personenbezug.
8. Entwarnte Warnungen werden nach 30 Tagen gelöscht.

## Grenzen (Durchsicht Website#472)

| Was | Grenze | Folge |
|---|---|---|
| Abruf | nur die eingestellten Adressen; CAP-Meldungen nur **https** und nur vom **Host des Feeds** (`feeds.meteoalarm.org`); **keine Weiterleitungen**; höchstens **5 MB** je Antwort, Zeitlimit 15 s | sonst Fehler der Quelle, letzter Stand bleibt; eine Meldung am Ort mit fremder Adresse wird nie abgerufen |
| Lesen | linear (indexOf, auch CDATA; kein Regex über das ganze Dokument), ein Feld wird vor dem Entschlüsseln auf 20'000 Zeichen gekürzt; ungültige Zeichen (`&#x110000;`) bleiben stehen | – |
| Feed | höchstens 3000 Einträge, ein Eintrag höchstens 200'000 Zeichen, Kennung höchstens 200 Zeichen, höchstens 50 Polygone je Eintrag; Eintrag ohne `</entry>` oder ohne `cap:identifier` | **werfen**: nichts wird still weggelassen (es könnte der Eintrag am Rosenweg sein = falsche Entwarnung). Letzter Stand bleibt, NOC sofort rot |
| BAFU | höchstens 5000 Features; ein unlesbares Feature wird nicht übersprungen | werfen (wie oben); unbrauchbare Werte (fehlende Geometrie, Stufe keine Zahl) zählen als «nicht am Rosenweg» |
| CAP-Meldung | höchstens 20 `<info>`, 50 `<parameter>` je info; `<info>` ohne Ende | werfen (wie oben) |
| CAP mit Status ≠ `Actual` | wird gemerkt und nicht bei jedem Lauf neu geholt | – |
| Treffer | höchstens 20 Warnungen am Ort je Quelle und Lauf | mehr: Fehler der Quelle, nichts übernommen, NOC sofort rot |
| Texte | Titel/Ereignis 300, Beschreibung/Empfehlung/Auswirkungen je 4000 Zeichen, Gebiet 200, höchstens 6 Sprachen, Kennung 200, `meldungen` die letzten 50 | länger: gekürzt mit «…» (das Original bleibt über den Link erreichbar) |
| Push | höchstens **6 Warn-Push je Person und Stunde unter Stufe 4** (Stufe 4/5 immer); höchste Stufe zuerst | Wartende kommen im nächsten Lauf dran; Anzahl im NOC (`unwetter.gedrosselt`) |

Die Texte sind roh (wie vom Herausgeber): die App zeigt sie nur als reinen Text und öffnet Adressen nur mit https.

## Geteilte Telefone, Stationen, Browser: nur Anzeige

Der Server meldet **Personen**, nicht Geräte (wie alle Sende-Haken). «Nur Anzeige» stellt die App sicher:

- **Geteiltes Telefon:** Die Basis meldet das FCM-Gerät je Person an (`RosenwegPush`). Eine Meldung weckt die App, die Abfrage zeigt dort aber **keine Benachrichtigung** (`warnAbfrage` bricht bei `geteiltesTelefon` ab). Die App speichert dort auch keine Wahl und zeigt statt der Einstellungen einen Hinweis. Das Warnband auf «Jetzt» zeigt die Warnungen.
- **Station (Linux, PXE):** kein FCM, keine eigene Verbindung, `DesktopMeldungen` sind an Stationen aus; die Abfrage bricht bei `RosenwegStation.erkannt` ab. Nur das Warnband, solange die App offen ist.
- **Browser:** kein Push (Basis `PushWeg.abfrage`); nur das Warnband.

Wer nur ein geteiltes Telefon nutzt und nie eine Wahl gespeichert hat, steht trotzdem in `push_geraete` und bekommt die (stille) Datennachricht; sichtbar wird nichts. Mehrere API-Instanzen gibt es heute nicht (ein Container auf CT 128); bei mehreren müsste ein `pg_try_advisory_lock` um den Lauf.

## Routen

| Route | Zugang | Antwort |
|---|---|---|
| `GET /api/wetter/r9/warnungen` | öffentlich (Cache 60 s) | `{aktiv, stand, warnungen: [{id, quelle, quelle_name, herausgeber, art, stufe, beginn, ende, ausgegeben, region, texte: {de: {ereignis, titel, beschreibung, empfehlung, auswirkungen}, …}, url, link}], quellen, hinweis}` |
| `GET /api/isp/noc/wetter` (Technik) bzw. `/api/isp/noc/public/wetter` (NOC-Token) | – | Feld `unwetter: {an, quellen: [{name, ok, um, fehler, seit, grenze, inhalt, lange_weg, rot}], gedrosselt}`; öffentlich **ohne** `fehler`. «Öffentlich» setzt nur die Token-Route selbst (`req.nocOeffentlich`), nicht die Adresse |
| `GET /api/me/wetter-warnungen` | angemeldet | `{wahl: {ab_stufe, arten (null = alle), ruhe, ruhe_von, ruhe_bis}, gespeichert, arten: [{key, name}], aktiv, test: [warnung]}` |
| `PUT /api/me/wetter-warnungen` | angemeldet | `{ab_stufe 1–5, arten?, ruhe?, ruhe_von?, ruhe_bis?}` |
| `POST /api/me/wetter-warnungen/test` | Technik, Präsident | `{stufe?, art?}` → Probewarnung «TEST» nur an sich selbst, 15 Minuten in `test` sichtbar |

Gefahrenarten (`arten`): `sturm`, `gewitter`, `regen`, `schnee`, `hitze`, `kaelte`, `hochwasser`, `waldbrand`, `andere`.

## Was die App zeigen muss

- Den Text unverändert.
- «Quelle: MeteoSchweiz» bzw. «BAFU», die Ausgabezeit und einen Link auf www.meteoalarm.org (bei BAFU den Link der Warnung).
- Den Hinweis aus `hinweis`. Er nennt mögliche Verzögerungen, verweist auf die Originale und sagt, dass Alertswiss nicht ersetzt wird.
