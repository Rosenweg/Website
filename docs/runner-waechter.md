# Runner-Wächter

Stand: 28.11.2026. `scripts/rw-runner-waechter.sh` (+ `.service`/`.timer`) schaltet
die Linux-Runner der Organisation Rosenweg (Gruppe `rosenweg-privat`, Label
`rosenweg`) nach Bedarf zu und ab, damit die teils stark belasteten Knoten nur so
viele Runner tragen, wie Arbeit da ist.

## Wo und wie

- Läuft auf **pve2** als root, jede Minute (`rw-runner-waechter.timer`),
  Programm `/usr/local/bin/rw-runner-waechter`, Konfiguration
  `/etc/rosenweg-runner-waechter.conf`, Zustand `/var/lib/rw-runner-waechter/state.json`.
- Runner in Kaskaden-Reihenfolge: **1** (pve2, CT 140) – **2** (pve3, CT 145) –
  **3** (pve2, CT 140) – **4** (pve3, CT 145). Geschaltet werden nur die
  systemd-Dienste `actions.runner.Rosenweg.<name>.service`, nie der Container
  (Container-Start kostet Minuten und bringt gegenüber dem leeren Dienst kaum
  Entlastung). CT 145 auf pve3 wird per `ssh root@100.64.2.22 pct exec …` bedient.
- Die Windows-VM `win-runner` (VM 142) wird **nicht** geschaltet, aber im Leerlauf aufgeräumt (siehe unten).
- GitHub-Zugang: GitHub-App „Rosenweg Automatik“ (App ID 5960072), Schlüssel
  `/etc/rosenweg-github-app.pem` (0600). Nötig: Organisation → *Self-hosted
  runners: Read*, Repository → *Actions: Read*.

## Regeln

| Regel | Wert |
|---|---|
| Runner 1 | immer an |
| Zuschalten | Runner N+1 nur, wenn alle Vorgänger laufen **und busy** sind, mindestens ein Job mit Label `rosenweg` wartet und die Last des Zielknotens < `LAST_MAX` (12) ist; höchstens einer pro Lauf |
| Abschalten | nur der höchste laufende Runner > 1, nicht busy, `IDLE_MIN` (15) Minuten ohne Job, nichts wartet; höchstens einer pro Lauf |
| Nie abbrechen | busy wird unmittelbar vor dem Stoppen erneut abgefragt |
| Protokoll | Journal (`journalctl -u rw-runner-waechter`), jeder Schaltvorgang eine Zeile |
| Fehler | Exit 1 → Unit `failed` → fällt der Dienstwacht auf (WhatsApp-Gruppe Technik) |

| Tot-Erkennung (01.12.2026) | Dienst aktiv, aber bei GitHub länger als `TOT_MIN` (5) Minuten offline → Neustart (höchstens alle `TOT_MIN`), zählt in der Kaskade wie busy (die nächsten werden zugeschaltet), Exit 1 |
| Aufräumen (01.12.2026) | je Runner-CT, wenn die Platte ≥ `AUFRAEUMEN_AB` (70) % ist oder das letzte Aufräumen `AUFRAEUMEN_TAGE` (7) her ist, nur ohne wartende Jobs und ohne busy Runner im CT: laufende Runner-Dienste des CT kurz stoppen (busy direkt vorher nochmals geprüft), `_work` aller Runner des CT und `~/.cache/rosenweg-*`, `go-build`, `~/.gradle-rosenweg-runner-*` löschen, Dienste wieder starten, `pct fstrim` |
| Notaufräumen | Platte ≥ `NOT_AB` (88) % und Jobs laufen: nur `_work` der gestoppten Runner des CT, Exit 1 |
| IO-Druck (01.12.2026) | Zuschalten nur, wenn `/proc/pressure/io` (some, avg60) des Zielknotens < `IO_MAX` (15) % ist. Anlass: pve3 lag bei Load 169 lahm, weil CT 145 am Speicherlimit (16 GB) die Datei-Puffer ständig neu las (6 TB gelesen); CT 145 hat seither 24 GB |
| fstrim (01.12.2026) | je Runner-CT alle `FSTRIM_MIN` (60) Minuten `pct fstrim`, im Betrieb, löscht nichts |
| Waisen-Daemons (02.12.2026) | je Lauf und Runner-CT: java-Prozesse von Gradle/Kotlin (Zuordnung über `rosenweg-runner-N` im Pfad bzw. `GRADLE_USER_HOME`) beenden (SIGTERM, nach 15 s SIGKILL), wenn der Runner keinen `Runner.Worker` hat; außerdem Daemons älter als `DAEMON_MAX_MIN` (60) im Leerlauf (≤ 6 CPU-Ticks in 3 s), solange kein Job dieses Runners so lange läuft. Anlass: Daemons mit 4–6 GB liefen 90 Min, CT 140 am Limit, Load 189 |
| Speicherwache (02.12.2026) | je Runner-CT `(memory.current − inactive_file) / memory.max` ≥ `MEM_MAX` (90) % nach der Waisen-Bereinigung → Störung, Exit 1 |
| fstrim-Sperre (02.12.2026) | `lock: fstrim` in `pct config`, kein fstrim-Prozess für den CT, seit `FSTRIM_SPERRE_MIN` (5) Min gesehen → `pct unlock`. Eigenes fstrim mit `timeout` (`FSTRIM_TIMEOUT_S`, 600), nach Abbruch Sperre lösen |
| win-runner aufräumen (03.12.2026) | alle `WIN_AUFR_MIN` (5) Minuten, nur ohne laufenden Job (API und `Runner.Worker` in der VM): beendet per `qm guest exec` Reste abgebrochener Jobs, und zwar nur Prozesse von `gh-runner` mit Programm unter `C:\actions-runner\_work`, älter als 10 Minuten. Desktop-Sitzung, `C:\msys64` und Git bleiben unberührt, gelöscht wird nichts. Jede Aktion steht im Journal |
| Gradle-Grenzen (02.12.2026) | `~/.gradle-<runner>/gradle.properties`: `org.gradle.jvmargs` (`GRADLE_JVMARGS`, Standard `-Xmx4g -XX:MaxMetaspaceSize=768m -XX:+UseParallelGC`), `kotlin.daemon.jvmargs` (`KOTLIN_JVMARGS`, `-Xmx1536m`), `org.gradle.workers.max` (`GRADLE_WORKERS`, 4); stündlich (`GRADLE_PRUEF_MIN`) und nach jedem Aufräumen für alle Runner der Tabelle sichergestellt, fremde Zeilen bleiben; Lesen und Schreiben als Benutzer `runner` (runuser), Symlinks werden abgelehnt und gemeldet, Datei atomar per mktemp + mv. Neue Runner bekommen sie so ohne Handarbeit |
| Thin-Pool | `lvs pve/data` je Knoten ≥ `POOL_MAX` (85) % → Exit 1 |
| Ausgleich (10.12.2026) | erst mit `AUSGLEICH=1`. Ein Lauf eines öffentlichen Repos mit Runner-Wahl (Job `wahl`, `runner-wahl.yml` in rosenweg-basis), in dem **kein Job läuft** und ein Job länger als `AUSGLEICH_WARTE_S` (120) s wartet, wird abgebrochen und nach dem Abbruch (nächster Lauf) komplett neu gestartet, damit die Wahl neu entscheidet: wartet er auf GitHub (`ubuntu-*`/`windows-*`), während ein eigener Linux-Runner bzw. der win-runner frei ist und eigene keine Jobs warten; oder wartet er auf eigene, während GitHub Platz hat (laufende+wartende Jobs auf GitHub-Runnern < `GITHUB_MAX`, 20, macOS zählt mit). Nur Läufe aus `pull_request` (auch mit fertigen Teilen, voller Neustart) und `push` auf den Standard-Branch, solange dessen Commit noch HEAD ist (11.12.2026: ein neu gestarteter alter Deploy-Lauf von main baute ältere `:latest`-Images); nie Tags, `workflow_dispatch`, Zeitplan oder Läufe, deren Release-Job (`release`, `veroeffentlich…`, `play`, `stationen`, `nachtrag`, `publish`) schon angefangen hat (läuft, fertig; übersprungen zählt nicht). Ein Release, das noch auf einen Runner wartet, darf wechseln (Stefan 13.12.2026); der Wahl-Job `release / wahl / wahl` zählt dabei nicht als Release-Job. Je Durchgang zu GitHub so viele Läufe, wie dort Plätze frei sind (mindestens `AUSGLEICH_PRO_LAUF`), zu den eigenen höchstens `AUSGLEICH_PRO_LAUF` (13.12.2026: vorher 1 je Durchgang, bei 39 wartenden und freiem GitHub), jeder Lauf nur einmal in 24 h, Forks und private Repos nie; vor dem Abbruch werden die Jobs nochmals gelesen. Neustart nach 10 Min ohne Abbruch aufgegeben. Journal: `Ausgleich: …` |

Schwellen in der Konfiguration: `ABGLEICH_MIN`, `AUSGLEICH`, `AUSGLEICH_WARTE_S`, `AUSGLEICH_PRO_LAUF`, `GITHUB_MAX`, `IDLE_MIN`, `LAST_MAX`, `LABEL`, `TROCKEN=1`, `TOT_MIN`,
`AUFRAEUMEN_AB`, `AUFRAEUMEN_TAGE`, `NOT_AB`, `POOL_MAX`, `DAEMON_MAX_MIN`, `MEM_MAX`,
`FSTRIM_SPERRE_MIN`, `FSTRIM_TIMEOUT_S`, `GRADLE_JVMARGS`, `KOTLIN_JVMARGS`, `GRADLE_WORKERS`, `GRADLE_PRUEF_MIN`.

Anlass: Am 30.11.2026 lief der Thin-Pool auf pve2 voll (überbucht), CT 140 und CT 149 wurden
read-only, der Listener von Runner 1 stürzte bei jedem Start ab, der Dienst blieb aber „active“.
Der Wächter zählte ihn als idle und schaltete 1,5 Tage lang nichts zu.

## Einrichten

```bash
scp scripts/rw-runner-waechter.{sh,service,timer} root@100.64.2.21:/tmp/
ssh root@100.64.2.21 'install -m755 /tmp/rw-runner-waechter.sh /usr/local/bin/rw-runner-waechter
  install -m644 /tmp/rw-runner-waechter.service /tmp/rw-runner-waechter.timer /etc/systemd/system/
  printf "TROCKEN=1\nIDLE_MIN=15\nLAST_MAX=12\n" > /etc/rosenweg-runner-waechter.conf
  rw-runner-waechter --trocken            # Trockenlauf: nur Ausgabe
  systemctl daemon-reload'
# scharf: TROCKEN=1 aus der Konfiguration entfernen, dann
ssh root@100.64.2.21 'systemctl enable --now rw-runner-waechter.timer'
```

Voraussetzung: pve2 erreicht pve3 per SSH ohne Passwort.

## Webhook workflow_job: Live-Stand, Freimeldung, weniger Abfragen (10.12.2026)

Die GitHub-App „Rosenweg Automatik“ (ID 5960072) schickt jedes Ereignis `workflow_job`
(`queued`, `in_progress` mit Runner, `completed`) an die API. Das ist jetzt die Hauptquelle:

- **NOC**: Start, Job, Runner und Ende erscheinen sofort (`lib/actionslive.js` überlagert den letzten
  Wächter-Bericht: Runner-Karten, Warteschlange, letzte Jobs). Öffentlich wie bisher Namen, keine Links.
- **Runner-Wahl** (`runner-wahl.yml` in rosenweg-basis) liest `GET /api/github/actions-stand` (nur Zahlen
  je Seite) statt selbst alle Repos abzufragen; Rückfall auf die eigene Abfrage, wenn der Stand veraltet
  oder nicht erreichbar ist.
- **Freimeldung**: Ist ein Job fertig und wartet auf seiner Seite nichts, meldet die API die ältesten
  wartenden Läufe öffentlicher Repos der anderen Seite. `rw-runner-freimeldung` (pve2, Dienst) holt sie
  per Long-Poll ab (`GET /api/isp/noc/runner/freimeldung`, X-Runner-Token + Absender-IP, nur ausgehend)
  und startet sofort `rw-runner-waechter --ausgleich`. Entschieden und ausgeführt wird nur im Wächter
  (`ausgleich()`, eine Stelle, alle Schutzregeln); die API sammelt nur Fakten und hat keinen App-Schlüssel.
- **Abgleich**: Der Wächter fragt alle Repos alle `ABGLEICH_MIN` Minuten ab (Vorgabe 10, auf pve2 seit 13.12.2026 `1`: der Ausgleich sieht seine Kandidaten nur bei dieser Abfrage) (oder sofort,
  wenn der Stand der API veraltet/nicht lesbar ist) und schickt dabei die offenen Jobs mit (`jobs`); die
  API übernimmt sie, neuere Webhook-Meldungen bleiben. Ohne Abgleich in 20 Minuten gilt der Stand als
  veraltet (z. B. nach einem API-Neustart). Dazwischen: Runner-Liste + Stand, ein Bericht je Minute
  (`teil`: Läufe/letzte Jobs der API bleiben).

GitHub-Aufrufe grob: vorher je Minute ~110 Lauflisten (meist 304) + Jobs je offenem Lauf, drei Messungen;
nachher je Minute 1 (Runner-Liste), alle 10 Minuten der volle Abgleich. Runner-Wahl: vorher bis
2 Aufrufe je aktivem Repo + 1 je offenem Lauf, nachher 1 (Runner-Liste) + 1 Abruf bei der API.

### Einrichten (einmalig, Stefan)

1. Geheimnis erzeugen: `openssl rand -hex 32`.
2. CT 128 `/opt/rosenweg-core/.env`: `GITHUB_ACTIONS_WEBHOOK_SECRET=<Geheimnis>`, API neu starten.
3. GitHub → Organisation Rosenweg → Settings → Developer settings → GitHub Apps → „Rosenweg Automatik“ →
   General → Webhook: **Active**, URL `https://www.rosenweg4303.ch/api/github/actions-webhook`,
   Secret = Geheimnis, SSL-Prüfung an. Permissions & events → Subscribe to events: **Workflow job**
   (Repository-Berechtigung Actions: Read ist schon da). Unter Advanced → Recent Deliveries prüfen (200).
4. pve2: `install -m755 scripts/rw-runner-freimeldung.sh /usr/local/bin/rw-runner-freimeldung`,
   `install -m644 scripts/rw-runner-freimeldung.service /etc/systemd/system/`,
   `systemctl daemon-reload && systemctl enable --now rw-runner-freimeldung`.

Gültig ist der Stand erst, wenn seit dem API-Start ein Webhook ankam und der letzte Abgleich jünger als 20 Minuten ist. Solange der Webhook nicht eingerichtet ist, läuft also alles wie vorher (volle Abfrage jede Minute).

## NOC-Kachel „Runner · GitHub Actions“

Der Wächter schickt pro Lauf dreimal (alle ~20 s, `MESSUNGEN`/`MESS_S`) einen
Bericht per `POST /api/isp/noc/runner` (Kopf `X-Runner-Token`, nur von pve2). Die
API (`routes/nocrunner.js`, `lib/nocrunner.js`) hält den letzten Bericht im
Speicher; das Cockpit (`js/noc-cockpit.js`, `noc-fullscreen.html` und
`isp-admin.html`) holt ihn alle 20 s über `/api/isp/noc/public/runner`.

Je Runner (runner-1 bis -4, win-runner): online/offline, Job/frei/aus, aktueller
Job mit Repo, Workflow, Job, Branch/PR und Link, Fortschritt in Prozent (aus der
Median-Dauer der letzten fünf erfolgreichen Läufe desselben Jobs; ohne Verlauf
Schritte fertig/gesamt), Rest und aktueller Schritt, Auslastung (Dienst-cgroup
im CT: CPU und RAM des Runner-Dienstes; CT: Last und RAM; win-runner: `qm
status 142 --verbose`). Fusszeile: Zustand des Wächters, letzter Schaltvorgang,
CT-Last, Warteschlange mit Wartezeit. Nur Namen und Status, keine Log-Inhalte.
Ohne Token (NOC_PUBLIC_OPEN) fehlen Repo-/Branchnamen und Links.

Unter den Karten (10.12.2026): **Warteschlange eigene Runner** (alle wartenden Jobs mit Label
`self-hosted`, Linux und Windows, die ältesten 15, mit Wartezeit) und **Letzte Jobs** (die letzten 15
fertigen Jobs auf eigenen Runnern: Runner, Repo · Workflow · Job, Branch/PR, Ergebnis, Dauer, Ende).
Die letzten Jobs führt der Wächter im Zustand (`_letzte_jobs`): fertige Jobs in noch offenen Läufen
liest er ohne Zusatzaufruf; ein Job, der im vorigen Lauf lief und jetzt fehlt (ganzer Lauf fertig),
kostet einen Aufruf `/actions/jobs/<id>` (höchstens 10 je Lauf). Ohne Token zeigt das NOC Namen,
aber keine Links (wie die Actions-Unterseite seit 09.12.).

Fehler bis 10.12.2026: GitHub meldet einen Lauf als `queued`, solange darin irgendein Job wartet,
auch wenn ein anderer Job schon auf unserem Runner läuft (typisch: Build-Matrix mit mehr Jobs als
freien Runnern). Die zweite und dritte Messung lasen nur Jobs von `in_progress`-Läufen und
überschrieben den ersten Bericht: alle Runner „Job“, aber nie ein Job zu sehen. Seither lesen die
Folgemessungen auch alle Läufe mit offenen Jobs auf eigenen Runnern, und ein busy Runner ohne
gefundenen Job behält den Job der vorigen Messung.

Warnungen (Kachel rot): ein Runner, der laufen soll, ist offline; win-runner
offline; Wächter meldet sich 5 Minuten nicht oder meldet einen Fehler.

GitHub-API-Last: Lauflisten je Repo und Jobs je Lauf mit ETag (ein 304 zählt
nicht gegen das Limit, 6500/h je Installation); in den Folgemessungen eines
Laufs nur die Jobs laufender Läufe. Die Zahl der Aufrufe steht im Journal.

Einrichtung: `BERICHT_BASE` und `BERICHT_TOKEN` in
`/etc/rosenweg-runner-waechter.conf` (pve2); dasselbe Token als
`RUNNER_WAECHTER_TOKEN` in der Umgebung der API (CT 128), optional
`RUNNER_WAECHTER_IPS` (Standard `100.64.2.21`).

## NOC-Unterseite „Actions-Läufe“ (09.12.2026)

Unter den Runner-Karten im Cockpit steht die Kachel **Actions · offene Läufe** (Zahl, laufend/wartend,
die acht ältesten Läufe). Ein Klick (oder „alle Läufe →“) öffnet `noc-actions.html` (+ `js/noc-actions.js`):

- **Läuft** und **Wartet** getrennt, je die ältesten zuerst: Repo · Workflow (Link zu GitHub), Branch/Tag
  bzw. PR, Ereignis (Push, PR, von Hand/Wächter, Zeitplan …), Status (`in_progress`, `queued`,
  `waiting` = Freigabe, `pending` = Concurrency, `requested`), Jobs (fertig/gesamt, wo sie laufen),
  Runner-Art je Lauf aus den Job-Labels (eigen = `self-hosted`, macOS, GitHub), Dauer seit Start bzw.
  Wartezeit seit Anlage (zählt im Browser weiter). Filterfeld, Handy: Karten statt Tabelle.
- **Release-Warteschlange**: läuft (seit, Link), wartend in Reihenfolge (Merge-Zeit, „fällig seit“),
  zuletzt, übersprungen mit Grund.
- Aktualisiert alle 30 s (nicht in einem verborgenen Tab).

Daten: `GET /api/isp/noc/public/actions` (X-Noc-Token) bzw. `/api/isp/noc/actions` (angemeldet,
Technik/Präsident), Schutz wie bei den übrigen NOC-Endpunkten. Die API fragt **nicht** selbst bei
GitHub: sie gibt den letzten Wächter-Bericht (Feld `offen`, bis 200 Läufe) weiter, ETag/304 durch
Express. Der Wächter liest dafür zusätzlich zu `queued`/`in_progress` (alle Repos) die Stati
`waiting`, `pending`, `requested`, aber nur in Repos mit Push in den letzten `AKTIV_TAGE` (7) Tagen
oder mit offenem Lauf, alles mit ETag. Folgemessungen holen nur noch Jobs von `in_progress`-Läufen.
Ohne Token (NOC_PUBLIC_OPEN) fehlen Repo-, Workflow-, Branchnamen und Links.

## Release-Warteschlange (Flutter-Apps)

Ziel: Nie mehr 14 Releases gleichzeitig. Ein Merge auf `main` startet in einer Flutter-App
**kein** Release mehr, der Wächter führt die Reihe.

- **app.yml** (`rosenweg-basis`): Mit der Org-Variable `RELEASE_WARTESCHLANGE=true` meldet der Job
  `version` bei einem Push nur „Release fällig“ (Hinweis im Lauf, es bauen weiter Linux/Android als
  Prüfung). Ohne die Variable bleibt alles wie bisher.
- **Aufrufer** (`.github/workflows/app.yml` jeder App): `workflow_dispatch` hat die Eingabe
  `veroeffentlichen`; mit ihr (nur am Zweig `main`) gehen Version, Release-Schlüssel und
  `veroeffentlichen` durch. Umbau je Repo mit `scripts/rw-aufrufer-warteschlange.py`, gestaffelt mit
  `rw-massen-pr.sh`.
- **Wächter** (`RELEASE_QUEUE=1` in `/etc/rosenweg-runner-waechter.conf`): Alle `RELEASE_PRUEF_S`
  (300) Sekunden vergleicht er je App-Repo die Version in `pubspec.yaml` auf `main` mit den Tags (liegt die App in einem Unterordner, `with: ordner: app` im Aufruf von `app.yml`, dann `app/pubspec.yaml`, z. B. rosenweg-passwort). Fehlt
  `v<version>`, ist das Release fällig; sortiert wird nach der Zeit des Commits, der die Version
  gesetzt hat (Merge-Zeit). Er startet es per `workflow_dispatch` (`veroeffentlichen=true`, Zweig `main`)
  und wartet, bis der Lauf zu Ende ist. höchstens **2** Releases gleichzeitig (`RELEASE_PARALLEL_MAX`), weil GitHub Free nur 5 gleichzeitige
  macOS-Jobs je Organisation erlaubt und ein Release macOS + iOS belegt: ein zweites startet nur bei
  mindestens 2 freien macOS-Plätzen. Linux, Android und Windows haben keine eigene Grenze.
- **Fehler:** Fehlt nach dem Lauf der Tag, startet er das Release **einmal** neu; scheitert auch das,
  wird es übersprungen (steht im NOC rot, Warnung) und die Reihe geht weiter.
- **Start abgelehnt (07.12.2026):** Antwortet GitHub beim Start mit 404/422 (kein `workflow_dispatch`
  mit `veroeffentlichen`), wird nur diese App übersprungen und die Reihe geht weiter. Vorher hielt
  ein solcher Start alle an: `rosenweg-basis` stand fälschlich in der Reihe (ihre `app.yml` nennt den
  Aufruf im Kommentar), Start 422, vom 06.12. bis 07.12. kam kein App-Release durch. Als App gilt
  seither nur ein Repo mit einer echten `uses: Rosenweg/rosenweg-basis/.github/workflows/app.yml@…`-Zeile,
  `rosenweg-basis` nie.
- **Keine Änderung seit dem letzten Release:** `app.yml` baut bei einem Wächter-Release nur die Plattformen,
  die sich seit dem letzten `v*`-Tag geändert haben. Hat sich keine geändert (z. B. nur die Version
  angehoben), endet der Lauf grün ohne Tag und ohne Release. Der Wächter erkennt das (Lauf `success`,
  Tag fehlt), startet nicht neu, reiht die Version nicht wieder ein (`leer`, Schlüssel Repo + Tag) und
  zeigt „ohne Änderung (kein Release)“. Eine neue Version in `pubspec.yaml` reiht wieder ein.
- **Berechtigung:** Der Start braucht für die GitHub-App „Rosenweg Automatik“ die Repository-
  Berechtigung **Actions: Read and write** (bisher nur Read). Ohne sie meldet der Wächter „Start nicht
  möglich“ und startet nichts.
- **Kotlin-Apps** (`release.yml`, ausgelöst durch erfolgreiche CI über `workflow_run`): bisher nicht in
  der Reihe. Sie lösen nach jedem Merge mit neuer `VERSION_NAME` ein einzelnes, kurzes Release auf
  einem Runner aus (kein macOS, kein Windows) und stauen deshalb kaum. Soll es später auch dort
  eine Reihe geben, müsste `release.yml` statt `workflow_run` ein `workflow_dispatch` bekommen und
  der Wächter die Tags `v<VERSION_NAME>` gegen `gradle.properties` vergleichen.
- **NOC:** Zeile „Release-Warteschlange“ in der Kachel Runner: läuft / wartend / letzte / übersprungen; ausführlich auf der Unterseite `noc-actions.html`.
- **Einschalten** erst, wenn alle Aufrufer umgestellt sind: Reihenfolge (1) Basis-PR mergen, (2) Aufrufer
  per `rw-massen-pr.sh` umstellen und mergen, (3) `RELEASE_QUEUE=1` auf pve2, (4) Org-Variable
  `RELEASE_WARTESCHLANGE=true` setzen. Aus: Variable löschen, dann starten Pushes wieder selbst.

## Massenänderungen gestaffelt

`scripts/rw-massen-pr.sh` legt CI-Änderungen in vielen Repos gestaffelt an. Regel: **höchstens 6
Repos gleichzeitig in der Prüfung** und Neues nur, wenn **weniger als 15 Jobs warten** und **weniger als 2
Release-Läufe laufen** (`MAX_PARALLEL`, `MAX_WARTEND`, `MAX_RELEASES`; Releases bremsen nur, weil sie
macOS-Plätze belegen); sonst wartet das Skript (60 s). Die Lage liest es aus dem NOC
(`NOC_URL`, `NOC_TOKEN`), sonst zählt es selbst.

```bash
scripts/rw-massen-pr.sh neu --zweig ci/x --titel "..." --skript ./aendern.sh repo1 repo2 ...
scripts/rw-massen-pr.sh anstossen --zweig ci/runner-wahl --mergen repo1 repo2 ...   # --trocken zeigt nur
```

`anstossen` startet fehlgeschlagene oder abgebrochene Läufe bestehender PRs neu und führt grüne
PRs mit `--mergen` zusammen; rote bleiben offen und werden gemeldet. Die Regel für Agenten steht in
`docs/entwickeln.md`.

## Stau-Alarm

Warten **mehr als 25 Jobs länger als 20 Minuten** oder wartet **ein einzelner Job länger als 45 Minuten**
(Label `rosenweg`), wird die NOC-Kachel rot und die
API (`routes/nocrunner.js`) meldet an die Technik-WhatsApp-Gruppe (Ersatz: Mail an technik@), wie
beim Android-Dauertest. **Höchstens eine Meldung pro Stunde**; ist der Stau abgebaut, folgt einmal
eine Entwarnung. Der Wächter zählt die langen Jobs (`STAU_S`, 1200) und liefert sie im Bericht mit;
im Trockenlauf wird nichts gemeldet.
## Runner-Wahl in den Workflows (alle Org-Repos)

Der wiederverwendbare Workflow `Rosenweg/rosenweg-basis/.github/workflows/runner-wahl.yml`
entscheidet in einem Sekunden-Job auf `ubuntu-latest`, ob die folgenden Linux- und
Windows-Jobs auf unseren Runnern oder auf GitHub laufen. Ausgaben `linux` und
`windows` (JSON für `fromJSON`).

| Fall | Linux | Windows |
|---|---|---|
| Fork-PR (Head-Repo ≠ Repo), egal ob öffentlich oder privat | `ubuntu-latest` | `windows-latest` |
| privates Repo | `[self-hosted, Linux, rosenweg]` | `[self-hosted, Windows, rosenweg-windows]` |
| öffentliches Repo | eigene, wenn ein Runner online und nicht busy ist **oder** ein Runner aus ist (der Wächter kann ihn zuschalten); sonst `ubuntu-latest` | eigene, wenn win-runner online und nicht busy; sonst `windows-latest` |
| kein Zugang zur Runner-Liste (kein Secret, API-Fehler) | `ubuntu-latest` | `windows-latest` |

macOS und iOS bleiben immer bei GitHub (`macos-latest`).

Die Runner-Liste liest der Job mit der GitHub-App (`PAKETE_APP_ID`/`PAKETE_APP_KEY`,
Org-Secrets für alle Repos; dieselbe App wie „Rosenweg Automatik“, Berechtigung
Organisation → Self-hosted runners: Read). Aufrufer reichen die beiden Secrets
ausdrücklich weiter (`secrets:`), auch bei Pull Requests; Fork-PRs und Dependabot
bekommen sie nie, brauchen sie aber auch nicht.

Einbau in einem Workflow: Job `wahl` mit `uses:` auf den Workflow, bei jedem Job
`needs: wahl` und `runs-on: ${{ fromJSON(needs.wahl.outputs.linux) }}` (bzw.
`.windows`). Ausdrücklich `self-hosted` festgelegte Jobs (Deploy, Stationen) bleiben,
wie sie sind. Die Flutter-Apps nutzen die Wahl über `rosenweg-basis/app.yml`; ihr
Aufrufer reicht dazu `PAKETE_APP_ID`/`PAKETE_APP_KEY` immer weiter. Die Kotlin-Apps
rufen `Website/android-release.yml` mit `secrets: inherit`.

Grenzen: Ist der Wächter durch die Lastgrenze gebremst, kann ein Job auf
„zuschaltbar“ warten, obwohl GitHub frei wäre. Alle Jobs eines Laufs entscheiden
nur einmal; viele gleichzeitige Läufe sehen alle denselben freien Runner und
stauen sich dann auf den eigenen, bis der Wächter zugeschaltet hat.

## Kapazität und Grenzen (Stand 28.11.2026)

GitHub-gehostet stehen bis zu 20 gleichzeitige Jobs zur Verfügung (davon nur 5 macOS), dazu unsere 5
Runner (4 Linux, win-runner). Die Grenzen sind darauf abgestimmt: Massen-PR 6 Repos / 15 wartende
Jobs / 2 Releases, Release-Reihe 2 gleichzeitig, Stau ab 25 Jobs über 20 Minuten oder einem Job über
45 Minuten. Zu streng gewordene Werte per Umgebung ändern, nicht im Code.

## Android-SDK auf den Runnern

Stand 01.12.2026. In CT 140 (pve2) und CT 145 (pve3) liegt das Android-SDK unter `/opt/android-sdk`
(Besitzer `runner`, rund 473 MB je Container). Installiert sind die cmdline-tools (13114758),
`platforms;android-36`, `build-tools;36.0.0` und `platform-tools`; die Lizenzen sind angenommen.
In der `.env` aller vier Runner-Verzeichnisse stehen `ANDROID_HOME=/opt/android-sdk` und
`ANDROID_SDK_ROOT=/opt/android-sdk`. Die `.env` wird nur beim Dienststart gelesen, ein Runner
sieht das SDK also erst nach einem Neustart seines Dienstes. Java bringt weiterhin
`actions/setup-java` (Temurin 17) mit, im Container selbst ist keines installiert. Weitere
Plattformen oder Build-Tools nachinstallieren: als `runner` mit `JAVA_HOME` auf ein JDK
`/opt/android-sdk/cmdline-tools/latest/bin/sdkmanager --sdk_root=/opt/android-sdk <Paket>`.

## Gradle je Runner (01.12.2026)

Zwei Runner im selben CT teilten sich `~/.gradle`. Der Abschlussschritt von `gradle/actions`
stoppt alle Daemons dieses Verzeichnisses und beendete damit den Build des anderen Runners
(„Gradle build daemon has been stopped: stop command received“, Pakete v7.1.3-rosenweg.12).
Darum steht in der `.env` jedes Runners `GRADLE_USER_HOME=/home/runner/.gradle-<runner>`.
Der Wächter räumt diese Ordner beim Aufräumen mit ab.
