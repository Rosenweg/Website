# Paket-Proxy (CT 151 `paket-proxy`)

Interner Zwischenspeicher für Build-Abhängigkeiten der **eigenen GitHub-Runner**
(CT 140/145). Angelegt am 12.12.2026, weil Maven Central unsere gemeinsame
öffentliche IPv4 **je Datei** drosselt (HTTP 429, `Retry-After` rund 18 h; z. B.
Robolectric `nativeruntime-dist-compat-1.0.18.jar`, 159 MB, commons-rosenweg PR #35).

| | |
|---|---|
| Knoten | pve2 (`100.64.2.21`), CT 151, Debian 13, unprivilegiert |
| Adresse | `http://pakete.rosenweg4303.ch` (nur internes DNS der UDM: A `100.64.2.71`, AAAA `2a02:16a:1400:9::71`), vmbr2 |
| Ressourcen | 2 Kerne, 1 GB RAM, 1 GB Swap, 40 GB auf Ceph `lxcs` |
| Zugriff | nur `100.64.0.0/10` und `2a02:16a:1400::/48` (nftables im CT), Port 80 und 22 |
| Software | Reposilite 3.6.9 (OpenJDK 25) hinter nginx 1.26 |

## Wege

| Pfad | Quelle | Cache |
|---|---|---|
| `/central` | `https://repo.maven.apache.org/maven2` | Reposilite, dauerhaft |
| `/google` | `https://dl.google.com/dl/android/maven2` | dito |
| `/gradle-plugins` | `https://plugins.gradle.org/m2` | dito |
| `/jitpack` | `https://jitpack.io` (Lese-Timeout 300 s, baut bei Bedarf) | dito |
| `/pub` | `https://pub.dev` (`PUB_HOSTED_URL=http://pakete.rosenweg4303.ch/pub`) | nginx: JSON 10 min, Archive 365 Tage, `archive_url` umgeschrieben |
| `/gesund` | – | Lebenszeichen für die CI |

Nur GET/HEAD (nginx `limit_except`): Anmelden, Hochladen und die Verwaltung von
Reposilite gehen von aussen nicht. Lesen braucht kein Login.

**IPv6 zuerst:** Reposilite läuft mit `-Djava.net.preferIPv6Addresses=true`.
Maven Central sperrt nur unsere IPv4; über IPv6 kommen die Dateien.

## CI

- **commons-rosenweg:** `.github/actions/vorbereiten`, Schritt «Paket-Proxy».
- **rosenweg-basis:** `.github/actions/paket-proxy`, eingebunden in `app.yml`
  (Jobs `linux`, `web`, `android`).

Beide wirken nur bei `runner.environment == 'self-hosted'` und Linux.
GitHub-gehostete Runner laden weiter direkt. Ein Gradle-Init-Script im aktiven
`GRADLE_USER_HOME` leitet die öffentlichen Maven-Quellen 1:1 um. Für pub zeigen
`PUB_HOSTED_URL` und die `url` in `pubspec.lock` (nur in der Arbeitskopie) auf
den Proxy. Die sha256 der Lockdatei bleiben, `--enforce-lockfile` prüft also
weiter. Ist der Proxy nicht erreichbar, gibt es eine Warnung, und die CI lädt
direkt.

**IPv6 auf den Runnern:** Java nimmt sonst IPv4 zuerst. In den vier
Runner-`.env` (CT 140/145, `/home/runner/actions-runner*/.env`) steht deshalb
`JAVA_TOOL_OPTIONS=-Djava.net.preferIPv6Addresses=system` (seit 12.12.2026,
Sicherung `.env.vor-ipv6-20261212`). Java-Prozesse melden das mit
«Picked up JAVA_TOOL_OPTIONS».

## Dateien hier → im CT

| Datei | Ziel |
|---|---|
| `reposilite.service` | `/etc/systemd/system/reposilite.service` |
| `shared.json` | `/etc/reposilite/shared.json` (Repos als Code; die Oberfläche kann sie nicht ändern) |
| `nginx-paket-proxy.conf` | `/etc/nginx/sites-available/paket-proxy` (Link in `sites-enabled`) |
| `pub-upstream.conf` | `/etc/nginx/snippets/pub-upstream.conf` |
| `nftables.conf` | `/etc/nftables.conf` |

Reposilite: `/opt/reposilite/reposilite.jar` (SHA-256 gegen
`maven.reposilite.com/releases/com/reposilite/reposilite/<v>/…-all.jar.sha256`
geprüft), Daten unter `/var/lib/reposilite`, nginx-Cache unter `/var/cache/nginx/pub`.

## Betrieb

```bash
ssh stefan.mueller@100.64.2.21 'sudo pct exec 151 -- systemctl status reposilite nginx nftables'
curl http://pakete.rosenweg4303.ch/gesund                                   # aus dem Servernetz
curl -sI http://pakete.rosenweg4303.ch/pub/api/archives/path-1.9.1.tar.gz | grep X-Cache
sudo pct exec 151 -- du -sh /var/lib/reposilite /var/cache/nginx/pub
```

**Reposilite aktualisieren:** neue JAR laden, SHA-256 prüfen, nach
`/opt/reposilite/reposilite.jar` legen, `systemctl restart reposilite`.

**Cache leeren** (bei Platzmangel): `systemctl stop reposilite`,
`/var/lib/reposilite/repositories/<id>` löschen, starten. pub:
`/var/cache/nginx/pub/*` löschen, `systemctl reload nginx`.

**Rückweg:** CI-Schritte entfernen (oder ohne Proxy weiterlaufen lassen, sie
fallen von selbst auf direkt zurück), dann `pct stop 151 && pct destroy 151`.

## Offen

- Windows-Runner (VM 142): pub dort noch direkt.
- In den Docker-Containern der Flutter-Jobs (`debian:13`) gibt es nur IPv4 (Docker-Netz ohne IPv6).
