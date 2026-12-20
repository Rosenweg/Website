# zugriff-sammler

Sammelt, wer auf dem Fileserver (Samba) und in Nextcloud Dateien angelegt,
geändert, umbenannt oder gelöscht hat, und schickt es an die Haupt-API
(`POST /api/intern/zugriffe`, Welle 1, `api/routes/zugriffe.js`). Plan:
[`docs/plans/zugriffsprotokolle.md`](../../docs/plans/zugriffsprotokolle.md),
hier umgesetzt ist **Welle 2** (Code, Tests, Doku). Eingeschaltet wird erst in
Welle 3, auf den Servern ist noch nichts installiert.

| Datei | Ziel |
|---|---|
| `zugriff_sammler.py` | `/opt/zugriff-sammler/` auf CT 104, 106, 206 (Python 3, nur Standardbibliothek) |
| `zugriff-sammler.service` | `/etc/systemd/system/` (eigener Benutzer `zugriff-sammler`, gehärtet) |
| `sammler.conf.beispiel` | Vorlage für `/etc/zugriff-sammler/sammler.conf` |
| `samba-audit.conf` | `/etc/samba/samba-audit.conf` auf CT 106 **und** CT 206 |
| `nextcloud-audit.logrotate` | `/etc/logrotate.d/nextcloud-audit` auf CT 104 |
| `install.sh` | richtet alles ein, schaltet nichts ein (idempotent) |
| `test_zugriff_sammler.py` | Tests, laufen in der CI (`python3 -m unittest fileserver-lxc/zugriff-sammler/test_zugriff_sammler.py -v`) |

## Ablauf

```
smbd (full_audit) ──syslog LOCAL5──► journald ──journalctl -f -o json──┐
                                                                       ├─► prüfen ─► zusammenfassen ─► Stapel (30 s / 1000)
Nextcloud admin_audit ──► /var/log/nextcloud/audit.log ──folgen───────┘                          │
                                                                                                 ▼
                                             POST <api_url>/api/intern/zugriffe (Bearer-Token je Server)
                                                    │ 2xx: fertig, «abgewiesen» nur zählen
                                                    │ 400/413: Stapel halbieren, Einzelnes verwerfen
                                                    └ 401/503/Netz: Plattenpuffer ≤ 50 MB, Backoff 30 s … 15 min
```

- **Nur Änderungen.** Samba meldet bei `openat`, ob zum Lesen (`r`) oder
  Schreiben (`w`) geöffnet wurde; nur `w` wird ein Eintrag `geaendert`.
- **Zusammenfassen:** Schreibzugriffe von Person + Datei innerhalb von
  60 Sekunden (ab dem ersten) werden ein Eintrag mit `anzahl`. Word & Co.
  öffnen beim Speichern mehrmals. Gilt auch für Nextcloud (Hochladen =
  `created` + `written` → ein Eintrag `angelegt`).
- **Prüfen vor dem Senden** mit denselben Regeln wie die API (Felder,
  Aktionen, Längen, IP, Zeit). Zu lange Pfade werden vorn gekürzt (`…`),
  sonst Ungültiges verworfen und gezählt.
- **Nichts verlieren:** Lesestelle (Journal-Cursor bzw. Inode + Versatz),
  offene Zusammenfassungen und noch nicht gesendete Einträge liegen in
  `/var/lib/zugriff-sammler/zustand.json` (atomar geschrieben). Nach einem
  Neustart geht es dort weiter. Nach einem harten Absturz kann höchstens der
  letzte Stapel doppelt ankommen.
- **Puffer voll:** Die ältesten Einträge fallen heraus, ihre Zahl geht als
  `verloren` im nächsten Stapel an die API (die loggt sie).
- **Logs nur Zähler**: einmal je Stunde und beim Beenden eine Zeile
  `Zähler …`, dazu Meldungen zum Versand. Nie Pfade, Konten oder Token.
- Der **Servername** kommt aus dem Token (API-.env `ZUGRIFF_SAMMLER_TOKENS`),
  nicht aus der Konfig.

## Samba: Zeilenformat (nachgeprüft)

Quelle: `source3/modules/vfs_full_audit.c` in Samba 4.17.12 und 4.22.0,
Funktion `do_log()`, identisch:

```c
syslog(priority, "%s|%s|%s|%s\n", audit_pre, audit_opname(op), success ? "ok" : "fail (<strerror>)", op_msg);
```

Mit `full_audit:prefix = %u|%I|%S|%P` ergibt das:

| Operation | Zeile |
|---|---|
| openat | `anna\|2a02:…::1234\|dokumente\|/srv/documents\|openat\|ok\|w\|/srv/documents/Protokolle/a.docx` |
| renameat | `…\|renameat\|ok\|/srv/documents/A/alt.txt\|/srv/documents/B/neu.txt` |
| unlinkat | `…\|unlinkat\|ok\|/srv/documents/A/x.txt` |
| mkdirat | `…\|mkdirat\|ok\|/srv/documents/Neu` |

- Pfade sind **absolut** (`smb_fname_str_do_log()` setzt das Freigabe-
  verzeichnis davor). Deshalb steht im Prefix zusätzlich `%P` (Wurzel der
  Freigabe, `conn->connectpath`); der Sammler macht die Pfade damit relativ.
  Mit dem Plan-Prefix `%u|%I|%S` geht es auch (`prefix_felder = 3` und
  Abschnitt `[freigaben]` in der Konfig).
- `openat`: `w` bei `O_WRONLY` oder `O_RDWR`, sonst `r`. Ob eine Datei **neu**
  angelegt wurde (`O_CREAT`), steht nicht in der Zeile: bei Samba wird es
  deshalb immer `geaendert`.
- `unlinkat`: das Flag `AT_REMOVEDIR` steht **nicht** in der Zeile. Der
  Sammler merkt sich bekannte Ordner (jeder gesehene Pfad macht seine
  Elternordner bekannt, auch aus `r`-Zeilen, dazu `mkdirat`). Ein bekannter
  Ordner wird `ordner_geloescht`, alles andere `geloescht`. Ein leerer Ordner,
  der seit dem Start des Sammlers nie berührt wurde, erscheint deshalb als
  `geloescht`.
- `renameat`: Dateinamen dürfen `|` enthalten; getrennt wird an dem `|`, nach
  dem wieder das Freigabeverzeichnis beginnt.
- Datenströme (`datei:Zone.Identifier:$DATA`) werden verworfen.
- Konto: `DOMAIN\user`, `DOMAIN+user`, `user@realm` → `user` (klein).
  Maschinenkonten (`…$`) und die Freigabe `profiles` werden verworfen.
- `%I` als `::ffff:a.b.c.d` wird zu `a.b.c.d`.

## Nextcloud: übernommene Nachrichten

Quelle: `apps/admin_audit` (Nextcloud 31, `lib/Actions/*.php`, `lib/Listener/*.php`).
Format der Logzeile: JSON mit `time`, `remoteAddr`, `user`, `app`, `message` (u. a.).

| Nachricht | Aktion |
|---|---|
| `Login successful: "<uid>"` | `anmeldung` |
| `Login failed: "<name>"` | `anmeldung_fehlgeschlagen` (Ergebnis `fehler`) |
| `File with id "…" created: "<pfad>"`, `File id copied from … to "<neu>"` | `angelegt` |
| `File with id "…" written to: "<pfad>"` | `geaendert` |
| `File renamed with id "…" from "<alt>" to "<neu>"` | `umbenannt` |
| `File with id "…" deleted: "<pfad>"`, `File "<pfad>" deleted from trash bin.` | `geloescht` |
| `File "<pfad>" restored from trash bin.`, `Version "…" of "<pfad>" was restored.` | `wiederhergestellt` |
| `The file/folder "<pfad>" … has been shared via link / to the user/group/… (Share ID: n)` | `freigabe_angelegt` (`freigabe` = Ziel + Share-ID) |
| `… has been unshared …` | `freigabe_entfernt` |
| Rechte, Link-Passwort, Ablaufdatum einer Freigabe geändert | `freigabe_geaendert` |
| `User created/deleted/enabled/disabled`, Gruppen, Passwort, E-Mail, UserID | `konto_geaendert` (Nachricht in `pfad`) |
| `App "…" enabled/disabled/updated` | `app_geaendert` |

Bewusst **nicht** übernommen (gezählt als `nc_bewusst_weg`): `Login attempt`,
`Logout occurred`, `File … accessed`, `Preview accessed` (Lesen) und
`The shared … with the token "…" has been accessed` (enthält das
Link-Geheimnis). In `The password of the publicly shared file "<…>"` ist der
Platzhalter das **Token**: die Nachricht wird übernommen, der Platzhalter
nie. Das Feld `url` der Logzeile (kann bei Links das Token enthalten) wird nie
gelesen. Alles andere: verworfen, gezählt als `nc_unbekannt`.

Nextcloud-Pfade bleiben, wie admin_audit sie schreibt (`/<konto>/files/…`),
damit sichtbar ist, wessen Ablage betroffen ist.

## Einbau in Welle 3

Reihenfolge laut Plan: **erst CT 206 (BACKUP), einen Tag beobachten, dann
CT 106, dann CT 104.** Vorher auf CT 128 drei Tokens erzeugen und in
`ZUGRIFF_SAMMLER_TOKENS` eintragen (`fs-206:…,fs-106:…,nextcloud-104:…`,
je mindestens 16 Zeichen, z. B. `openssl rand -hex 32`), API neu starten.

### CT 206, danach CT 106 (Samba)

```bash
# Repo-Ordner auf den Container bringen (z. B. per pct push oder git), dann:
sh install.sh samba

# Token (nur der Wert, ohne Zeilen davor)
install -m 600 -o zugriff-sammler -g zugriff-sammler /dev/null /etc/zugriff-sammler/token
nano /etc/zugriff-sammler/token
nano /etc/zugriff-sammler/sammler.conf          # api_url prüfen

# vfs objects der vier Freigaben nachsehen und in samba-audit.conf übernehmen
for s in dokumente scans home api; do
  printf '%s: ' $s; testparm -s --section-name=$s --parameter-name="vfs objects" 2>/dev/null; echo
done
cp /etc/samba/smb.conf /etc/samba/smb.conf.vor-audit
echo 'include = /etc/samba/samba-audit.conf' >> /etc/samba/smb.conf
testparm -s 2>/dev/null | grep -E '^\[|vfs objects|full_audit'
smbcontrol smbd reload-config

journalctl -f SYSLOG_FACILITY=21                   # kommen Zeilen?
systemctl enable --now zugriff-sammler
journalctl -fu zugriff-sammler
```

Beobachten (ein Tag auf CT 206): Menge der Journal-Zeilen
(`journalctl SYSLOG_FACILITY=21 --since -1h | wc -l`), Platz des Journals
(`journalctl --disk-usage`), Last von smbd, Zähler des Sammlers, Ankunft in
`datei_zugriffe`. **Achtung Menge:** jedes Öffnen (auch Lesen) erzeugt eine
Zeile, weil Samba `r` und `w` nicht getrennt protokollieren kann. Drosselt
journald smbd (`Suppressed … messages from smbd.service`), braucht smbd eine
Drop-in-Datei mit `LogRateLimitIntervalSec=0` (oder höherem
`LogRateLimitBurst=`), sonst fehlen Einträge.

### CT 104 (Nextcloud)

```bash
sh install.sh nextcloud
# Token und api_url wie oben

OCC="sudo -u www-data php /var/www/nextcloud/occ"
$OCC config:system:get log.condition               # bestehende Bedingung? Dann ergänzen statt ersetzen
$OCC app:enable admin_audit
$OCC config:system:set log_type_audit --value=file
$OCC config:system:set logfile_audit --value=/var/log/nextcloud/audit.log
# admin_audit schreibt auf Stufe info (1). Statt loglevel global auf 1 zu senken
# (füllt nextcloud.log), nur für admin_audit alles durchlassen:
$OCC config:system:set log.condition apps 0 --value=admin_audit
# Format JSON ist Vorgabe (log_type file schreibt JSON-Zeilen); logdateformat nicht ändern.

tail -f /var/log/nextcloud/audit.log               # nach einer Anmeldung: Zeilen da?
ls -l /var/log/nextcloud/audit.log                 # www-data nextcloud-audit, 0640
systemctl enable --now zugriff-sammler
journalctl -fu zugriff-sammler
```

Hinweis: `logfile_audit` ist die heutige Einstellung; die ältere
`occ config:app:set admin_audit logfile --value=…` aus dem Plan wirkt nur,
wenn `logfile_audit` leer ist (`AuditLogger.php`). Beim ersten Start liest der
Sammler `audit.log` von vorn, Einträge zwischen Einschalten und Start gehen
also nicht verloren.

### Wenn die Unit nicht startet

`status=226/NAMESPACE` heisst: der Container erlaubt die Sandbox-Optionen
nicht (unprivilegiert ohne `nesting`). Dann in einer Drop-in-Datei die
Optionen `ProtectKernelTunables`, `ProtectKernelModules`,
`ProtectControlGroups`, `PrivateTmp` auf `no` setzen, `ProtectSystem=strict`
und `NoNewPrivileges` möglichst behalten.

## Rückweg

Samba (je Server, gefahrlos zuerst auf CT 206):

```bash
systemctl disable --now zugriff-sammler
sed -i '\#^include = /etc/samba/samba-audit.conf#d' /etc/samba/smb.conf
testparm -s >/dev/null && smbcontrol smbd reload-config
```

Nextcloud:

```bash
systemctl disable --now zugriff-sammler
$OCC app:disable admin_audit
$OCC config:system:delete log.condition            # nur wenn vorher leer
```

Ganz entfernen: `/opt/zugriff-sammler`, `/etc/zugriff-sammler`,
`/var/lib/zugriff-sammler`, die Unit samt `.d`-Ordner, `userdel zugriff-sammler`;
in der API das Token aus `ZUGRIFF_SAMMLER_TOKENS` nehmen. Die bereits
gesendeten Einträge löscht der Aufräumjob der API nach 90 Tagen.
