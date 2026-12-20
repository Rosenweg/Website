# Plan: Zugriffsprotokolle für Fileserver und Nextcloud

Stand 20.12.2026 · nur Plan, nichts geändert · Grundlage: `fileserver-lxc/` (CT 106/206), Nextcloud CT 104 (`/var/www/nextcloud`), Aufräumjob in `api/server.js` (wie `connection_log`), Zugriffsliste in `api/routes/email-archive.js` (`email_archive_zugriffe`) als Muster

Anlass: Bei der Durchsicht der Zugriffsprotokolle (20.12.2026) zeigte sich, dass sich für Dateien nicht nachvollziehen lässt, wer was geändert oder gelöscht hat.

---

## 1. Ist-Zustand

| Wo | Was wird festgehalten | Lücke |
|---|---|---|
| Fileserver CT 106 (pve2) / CT 206 (pve1), Samba | nur Dienstlog (`logging = file`), `dokumente` hat `vfs objects = recycle` | kein Datei-Audit (`full_audit` aus): wer welche Datei geändert, umbenannt oder gelöscht hat, steht nirgends |
| Nextcloud CT 104 | `admin_audit` installiert, **ausgeschaltet** | Anmeldungen, Freigaben, Löschungen, Admin-Änderungen nicht festgehalten |
| Haupt-API (CT 128) | `audit_log` (~105 000 Einträge, Trigger `audit_trigger_fn`), `ssh_zugriff`, `email_archive_zugriffe`, `connection_log` (6 Monate) | Samba und Nextcloud fehlen |

Auf den Fileservern laufen weder `rsyslog` noch `systemd-journal-upload`.

## 2. Entscheide Stefan 20.12.2026

1. **Samba: nur Änderungen** festhalten: Schreiben (neue oder geänderte Datei), Umbenennen/Verschieben, Löschen, Ordner anlegen/löschen. **Kein** Öffnen/Lesen (zu viele Einträge durch Indexer, Virenscanner, Vorschau).
2. **Nextcloud: `admin_audit` einschalten.**
3. **Ablage in der API-Datenbank**, eine gemeinsame Ansicht im Admin-Bereich mit Suche nach Person und Datei.
4. **90 Tage** aufbewahren, dann automatisch löschen. Lesen dürfen nur **NOC und Technik**.

## 3. Was in einen Eintrag kommt

Nur: Zeit, Quelle (`samba`/`nextcloud`), Server, Person (AD-Konto bzw. Nextcloud-Konto), Adresse des Geräts, Aktion, Freigabe, Pfad (bei Umbenennen alter und neuer Pfad), Ergebnis (ok/Fehler).

Bleibt draussen: Dateiinhalte, Passwörter, Tokens. Bei Nextcloud werden Freigabe-Links nur mit Kennung gespeichert, nie mit dem Link-Geheimnis.

## 4. Samba (CT 106 und CT 206)

- `vfs objects = full_audit` (bei `dokumente` zusätzlich zu `recycle`, Reihenfolge `full_audit recycle`) für die Freigaben `dokumente`, `scans`, `home`, `api`.
- `full_audit:success = openat renameat unlinkat mkdirat`, `full_audit:failure = none`. `openat` meldet, ob zum Lesen (`r`) oder Schreiben (`w`) geöffnet wurde; der Sammler behält nur `w`. Die einzelnen Schreibvorgänge (`pwrite`) werden bewusst nicht festgehalten.
- `full_audit:prefix = %u|%I|%S`, `full_audit:facility = LOCAL5`, `full_audit:priority = NOTICE`.
- **`profiles` bleibt draussen**: Windows-Profile schreiben bei jeder Anmeldung Tausende Dateien, ohne Nutzen für die Frage «wer hat das gelöscht».
- Ablage in `fileserver-lxc/samba-audit.conf` (Einbindung per `include` in `smb.conf`), auf **beiden** Servern gleich, damit es nach einem keepalived-Schwenk weiterläuft.

Hinweis: Programme wie Word öffnen eine Datei beim Speichern mehrmals. Der Sammler fasst alle Schreibzugriffe von Person + Datei innerhalb von 60 Sekunden zu **einem** Eintrag «geändert» zusammen (Feld `anzahl`).

## 5. Nextcloud (CT 104)

- `occ app:enable admin_audit`, `occ config:app:set admin_audit logfile --value=/var/log/nextcloud/audit.log` (eigene Datei statt `nextcloud.log`), Log-Format JSON.
- Logrotate für die Datei (7 Tage lokal reichen, die API hält 90 Tage).
- Übernommen werden: Anmeldung ok/fehlgeschlagen, Datei angelegt/geändert/umbenannt/gelöscht/wiederhergestellt, Freigabe angelegt/geändert/entfernt, Benutzer- und Gruppenänderungen, App an/aus.

## 6. Sammler

Ein kleiner Dienst `zugriff-sammler` (Python, systemd, kein Docker) je Quelle:

| Ort | Liest | Weg |
|---|---|---|
| CT 106, CT 206 | Journal (`SYSLOG_FACILITY=21`, also LOCAL5) per `journalctl -f -o json` | Zusammenfassen (Abschnitt 4), Stapel alle 30 s |
| CT 104 | `/var/log/nextcloud/audit.log` (folgt der Datei, merkt sich die Stelle) | Stapel alle 30 s |

- Schickt `POST /api/intern/zugriffe` an die Haupt-API, höchstens 1000 Einträge je Stapel.
- Zugang: eigenes Dienst-Token je Server (nur dieses Recht, in `/etc/zugriff-sammler/token`, Rechte 600). Token kommt aus der API-`.env` auf CT 128, nicht ins Repo.
- Ist die API nicht erreichbar, puffert der Sammler bis 50 MB auf der Platte und schickt nach. Verlorene Einträge zählt er und meldet die Zahl im nächsten Stapel.
- Code und Unit-Dateien unter `fileserver-lxc/zugriff-sammler/`, Tests für das Zusammenfassen und das Lesen der Nextcloud-Zeilen.

## 7. Server (Haupt-API)

- Tabelle `datei_zugriffe` (id, zeit, quelle, server, konto, user_id null, ip, aktion, freigabe, pfad, pfad_neu, ergebnis, anzahl, empfangen_at). Indizes auf `zeit DESC`, `(konto, zeit DESC)` und Pfadsuche (`pg_trgm`).
- `konto` wird beim Eintragen der Person zugeordnet (AD-Konto → `user_id`), damit die Suche nach Person auch über umbenannte Konten geht.
- `POST /api/intern/zugriffe`: nur Dienst-Token, Felder streng geprüft, Grössengrenze.
- Aufräumen im bestehenden Aufräumjob: `DELETE FROM datei_zugriffe WHERE zeit < NOW() - INTERVAL '90 days'`.
- Ansicht **«Zugriffsprotokoll»** im ISP-Admin (NOC), nur Technik:
  - Filter: Zeitraum, Quelle, Person, Pfad (Teilwort), Aktion.
  - Daneben dieselbe Suche über `audit_log`, `ssh_zugriff` und `email_archive_zugriffe` in einer Zeitleiste je Person (nur lesen, Tabellen bleiben wie sie sind).
  - Jeder Aufruf der Ansicht wird selbst in `audit_log` festgehalten (wer hat wen gesucht).
- Datenschutzerklärung ergänzen: was festgehalten wird, 90 Tage, wer es sieht.

## 8. Wellen

| Welle | Inhalt | Repo / Ort | Aufwand |
|---|---|---|---|
| 1 | API: Tabelle, Endpunkt, Dienst-Token, Aufräumen, Datenschutzerklärung | `Rosenweg/website` | S–M |
| 2 | Sammler (Samba + Nextcloud) mit Tests | `fileserver-lxc/zugriff-sammler/` | M |
| 3 | Samba `full_audit` auf CT 206 (BACKUP) einschalten, einen Tag beobachten (Menge, Last), dann CT 106; Nextcloud `admin_audit` einschalten | CT 104/106/206 | S |
| 4 | Ansicht «Zugriffsprotokoll» im NOC mit Zeitleiste | `Rosenweg/website` | M |

## 9. Stand 20.12.2026: umgesetzt

| Welle | PR | Stand |
|---|---|---|
| 1 API (`datei_zugriffe`, `POST /api/intern/zugriffe`, 90 Tage) | #442 | live auf CT 128; ungültige Einträge werden einzeln abgewiesen |
| 2 Sammler | #443 | im Repo `fileserver-lxc/zugriff-sammler/`; nimmt nur Journal-Zeilen von smbd als root an |
| 3 Einschalten | — | CT 206 und CT 106: `full_audit` per `include` am Ende von `smb.conf` (Sicherung `smb.conf.vor-audit-20261220`); CT 104: `admin_audit`, `logfile_audit`, `log.condition` (Sicherung `/root/config.php.vor-audit-20261220`); Sammler auf allen dreien aktiv |
| 4 NOC-Ansicht | #447 | Reiter «Zugriffsprotokoll» in `isp-admin.html` (fe-isp, CT 119), nur Gruppe `technik`; jeder Aufruf in `zugriffsprotokoll_aufrufe` und damit in `audit_log` |

Abweichungen vom Plan:
- Prefix `%u|%I|%S|%P` statt `%u|%I|%S`: full_audit schreibt absolute Pfade, `%P` macht sie relativ.
- Samba kennt kein «angelegt» (O_CREAT steht nicht in der Zeile): auf dem Fileserver immer `geaendert`. Gelöschte Ordner erkennt der Sammler nur, wenn er sie vorher gesehen hat.
- Samba schreibt auch Lese-`openat` ins Journal (der Sammler verwirft sie). Journal auf den Fileservern ist auf 200 MB begrenzt.
- Sammler senden direkt an CT 128 (`api_url` IPv6, Port 3000), nicht über Cloudflare.
- Nextcloud-Konten sind `preferred_username` aus Authentik = AD-Anmeldename, die Zuordnung zur Person klappt.
- Es gibt keinen SSH-Login-Verlauf (nur offene Sitzungen in `ssh_sitzung`); die Zeitleiste zeigt Schlüsseländerungen aus `audit_log`.

## 10. Offen

- Sollen Bewohnerinnen und Bewohner später ihre **eigenen** Einträge sehen können (Auskunftsrecht)? Vorerst nicht, Auskunft über die Technik.
- Menge nach Welle 3 messen. Wird es zu viel, `scans` und `api` herausnehmen (dort schreiben fast nur Dienste).
