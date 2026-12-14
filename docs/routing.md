# Routing-Übersicht — Dienste, Adressen, Pfade

Referenz: welcher Dienst hört auf welche Adresse und wie wird durchgeroutet.
Stand: 17.11.2026 (Grundkette, Frontends, Pfade); die Abschnitte ab „DNS für
Web-Routing“ sind vom 6.9.2026. Bei Routing-Fehlern zuerst hier nachsehen.
Sicherheitsregeln für Routen (Freigabe, Konflikte mit eigenen Zonen):
[`sicherheit.md`](sicherheit.md) Abschnitt 4.7.

## Grundkette

```
DNS (Cloudflare) → öffentliche Adresse (public.rosenweg4303.ch) → UDM-DNAT
   → edge-traefik CT 245 (100.64.2.40, TLS) → Frontend-LXC (nginx, HTTP)
   → /api → API CT 128 (100.64.2.52:3000) bzw. offene Energie-Routen → CT 129 (100.64.2.53:3001)
```

- Routen kommen aus zwei Quellen: der Tabelle `isp_reverse_proxy_routes`
  (Pflege in `isp-admin.html`, Sync alle 15 s) und `edge-traefik/extra-routes.yml`
  (fest, von Hand ausgerollt).
- Der frühere Weg CF-Tunnel → Swarm-Traefik (`100.64.2.27`) ist abgebaut.
- Mail (SMTP/IMAP) geht nicht über den Cloudflare-Proxy, sondern per
  TCP-SNI-Router am Edge (siehe unten und `email.md`).

## HTTP-Hosts → Frontend-LXC

| Host | Ziel | Quelle der Route |
|---|---|---|
| `www.rosenweg4303.ch`, `rosenweg4303.ch` | CT 118 `fe-www` `100.64.2.41` | `extra-routes.yml` (`www-lxc-svc`) |
| `isp.rosenweg4303.ch`, `noc.rosenweg4303.ch` | CT 119 `fe-isp` `100.64.2.42` | DB |
| `stweg1..7.rosenweg4303.ch` | CT 120–126 `100.64.2.43–.49` | DB |
| `meg.rosenweg4303.ch` | CT 127 `100.64.2.50` | DB |
| **`rosenweg9.ch`, `www.rosenweg9.ch`** | CT 122 `fe-stweg3` `100.64.2.45` (`$site=stweg3`) | `extra-routes.yml` (`rw9-lxc-svc`) |
| `pwa.rosenweg4303.ch` | CT 130 `fe-pwa` `100.64.2.54` | `extra-routes.yml` (`pwa-lxc-svc`) |
| `passwort.rosenweg4303.ch` | CT 152 `passwort` `http://100.64.2.65:3000`, Rate-Limit 20/s (Spitze 60) je Client-IP, keine Header-Middleware | `extra-routes.yml` (`passwort-lxc-svc`) |
| `whatsapp.rosenweg4303.ch` | CT 116 `http://100.64.2.39:8090` | DB, id=25 |
| `heizung.rosenweg9.ch`, `heizung.rosenweg4303.ch` | ioBroker `100.64.90.50:8082`, **immer** über Authentik | `extra-routes.yml` |
| `contacts.rosenweg4303.ch` | CT 115 `http://100.64.2.38` (TLS endet am Edge, seit 18.11.2026) | `extra-routes.yml` (`contacts-zpush-svc`) |

## Pfad-Routing innerhalb der Frontends (nginx)

Gilt für `frontends-lxc/nginx/{website,stweg,isp,pwa}.conf`:

| Pfad | Ziel | Notiz |
|---|---|---|
| `/api/energy/{surplus,surplus-available,lametric,shelly,solar-live,tariffs,tariffs/current}` | Collector `rw_energy` (CT 129) | nur diese offenen Geräte-/Anzeige-Routen (seit 17.11.2026) |
| übrige `/api/energy/…` | API `rw_api` (CT 128) | Anmeldung + nur zugeordnete Zähler |
| `/api/` | API `rw_api` (CT 128) | `X-Forwarded-Proto https` fest; Code-Endpunkte gedrosselt (`rw_otp`, 10/Min je IP) |
| `/js/`, `/css/` | gemeinsam, am Docroot | hostunabhängig |
| `/solar` | `/$site/pages/solaranlage-live.html` | Kurz-URL (stweg3/rosenweg9.ch) |
| `/zaehler-technik` | `/$site/pages/zaehler-technik.html` | nur stweg3 |
| `/data/`, `*.md`, `*.json` (ausser Freigaben), `.alt` … | 404 | Sperrregeln, siehe `frontends-lxc/README.md` |
| sonst nicht gefunden (stweg) | **`@www_fallback` → 302 `www.rosenweg4303.ch$uri`** | erklärt „landet auf Hauptseite“ bei unbekannten Pfaden |

> **Debug-Tipp:** „wird auf rosenweg4303.ch umgeleitet“ = entweder der Pfad fällt
> in `@www_fallback` (serverseitig, mit curl reproduzierbar) ODER ein
> **gespeicherter 301/302 im Browser** (curl bekommt 200, Browser leitet um →
> privates Fenster testen).

## Mail (direkt, nicht CF)
| Zweck | Endpoint | Backend |
|---|---|---|
| Submission Roamer | `smtp.rosenweg9.ch:587/465` | Router-DNAT → PMG (.31) bzw. Traefik-SNI-Passthrough |
| IMAP Roamer | `imap.rosenweg9.ch:993` | → Mailcow (CT 240) |
| Mailcow-Web/Autoconfig | `mailcow.rosenweg9.ch`, `personen.rosenweg4303.ch` | CT 240 |
| PMG / Quarantäne | `pmg.rosenweg4303.ch`, `quarantine.rosenweg9.ch` | CT 230 (.31) |
| WhatsApp-Inbound | `MX whatsapp.rosenweg4303.ch` → PMG → Transport `intern:[100.64.2.39]:2525` | CT 116; 2525 nur von PMG (IPv4+IPv6), Empfänger nur Aliase |

## Weitere LXC-Dienste
| Dienst | CT / IP | Host |
|---|---|---|
| Mailcow | CT 240 / .33 | mailcow.rosenweg9.ch |
| PMG | CT 230 / .31 | pmg.rosenweg4303.ch |
| WhatsApp-Bridge | CT 116 / .39 | whatsapp.rosenweg4303.ch |
| Z-Push (Kontakte) | CT 115 / .38 | contacts.rosenweg4303.ch (Zertifikat am Edge, siehe `zpush/README.md`) |
| Nextcloud | CT 104 / .36 | (eigenes LXC) |
| Authentik (SSO) | CT 114 / .37 | OAuth/OIDC für alle Frontends |
| Passwortmanager | CT 152 / .65 | passwort.rosenweg4303.ch (OIDC `passwort`, öffentlicher Client mit PKCE) |
| PBX | CT 220 / .55 (pve3) | pbx.rosenweg4303.ch |

## Usernetz-Router (CT 500–518, `router-api`)

Je Haus ein CT: `eth0` = Hausnetz ungetaggt (z. B. 100.64.99.9/24, Gateway
100.64.99.1), Usernetze als `eth0.<vlan>`, Steuerung über `router-api/server.js`
(Kern-API: `pveProvisionRouterLxc`). UniFi gibt die Usernetz-VLANs nur als
`vlan-only` aus; Routing, DHCP, NAT und VRF macht allein der CT.

- **Ohne Einheit** (Altbestand): Haupttabelle, dnsmasq (DHCP + DNS auf dem
  Gateway), `masquerade` auf die eigene `.9`.
- **Mit Einheit** `n` (Wohnung hat `haus`/`einheit_nr`, Entscheid Stefan
  14.12.2026): eigenes VRF `vrf-e<n>` (Tabelle `1000+n`), damit Usernetze
  verschiedener Einheiten sich überschneiden dürfen. Kollision prüft die
  Kern-API nur noch innerhalb derselben Einheit.
  - Hinweg: VRF-Tabelle `default via <Haus-Gateway> dev eth0 onlink`, `snat` auf
    die `.n0` der Einheit. Die `.n0` ist nur Zusatzadresse auf `eth0`
    (`noprefixroute`); die `.9` bleibt primär und Quelle des CT.
  - Rückweg (nft-Tabelle `inet rosenweg`): `raw_pre` setzt `ct zone n` (Eingang
    `eth0.<vlan>` bzw. Ziel `.n0`), Conntrack findet die Verbindung in Zone `n`,
    `mangle_pre` setzt `meta mark n`, `nat_pre` übersetzt zurück, `ip rule pref
    900+n fwmark n lookup 1000+n` führt ins VRF. `raw_out` hält Antworten des CT
    von `.n0` in derselben Zone.
  - DHCP: je VLAN eine eigene dnsmasq-Instanz `dnsmasq-usernetz@<vlan>` nur für
    DHCP (`port=0`, an `eth0.<vlan>` gebunden). DNS (Option 6) ist das
    Haus-Gateway. Der Haupt-dnsmasq kann im VRF nicht lauschen, weil dieselbe
    Gateway-Adresse in mehreren VRFs vorkommt.
  - Regeln tragen Kommentare `un-<vlan>-…` (je VLAN) und `e<n>-…` (je Einheit).
    `DELETE /vlans/<vlan>` räumt VRF, `.n0`, `ip rule` und Einheit-Regeln erst ab,
    wenn kein VLAN der Einheit mehr übrig ist.
- Zustand je VLAN in `/etc/rosenweg-router-api/vlans/<vlan>.json`; beim Start
  stellt `router-api` alles wieder her.
- Beim Ausrollen prüfen: Modul `vrf` auf allen PVE-Hosts geladen
  (`/etc/modules-load.d`), `.n0` in UniFi frei, PVE-Firewall/IP-Filter auf `net0`
  lässt die `.n0` zu, UDM löst `ad.rosenweg4303.ch` zum DC auf.

### IPv6 der Usernetze

Entscheid Stefan 14.12.2026 (Regel «IPv6 Pflicht, was IPv4 erlaubt, muss IPv6
auch»): jedes Usernetz bekommt IPv6 gleichzeitig mit IPv4, ohne NAT. Die
UniFi-Netze der Usernetze bleiben `vlan-only`.

**Verzeichnis `2a02:16a:1400:f000::/52`** (Tabelle `isp_ipv6_praefixe`, Admin:
`GET /api/isp/ipv6-praefixe`, Liste im Tab «Router-LXC» von `isp-admin`):

| 4. Hextet | Zweck | Vergabe |
|---|---|---|
| `f000` (/60) | RK (Kooperation, Router CT 500, Client-VLAN 9) | `usernetz-router` |
| `f010` … `f180` (je /60) | Usernetz-Router je Haus, Hausnummer **lesbar**: `f<HH>0` (Haus 1 → `f010`, 9 → `f090`, 13 → `f130`, 18 → `f180`) | `usernetz-router` |
| `f190` … `f1f0` | Reserve Häuser | `reserve` |
| `f200` … `fff0` | Client-Router der Einheiten (fortlaufend, kommt später) | `client-router` |

Einträge nur über `ipv6PraefixEintragen` (Sperre, Bereichsprüfung, Überschneidung
per `&&` in SQL, `verzeichnisPruefen` in `api/lib/usernetz-ipv6.js`); bei Konflikt
wird abgelehnt. Das /60 eines Routers kommt aus dem Client-VLAN (`h*10+9` → Haus
`h`, VLAN 9 → RK) oder aus `isp_client_vlan_routers.ipv6_praefix` (Override, nur
aus `f000`–`f18f`).

- **/64 je Usernetz:** 4. Hextet `f<HH><i>` mit Index `i` = 0–f (Haus 9, erstes
  Usernetz: `2a02:16a:1400:f090::/64`). Vergabe beim Provisionieren: kleinster
  freier Index, fest in `isp_vlan_requests.subnet_v6` (eindeutig für
  approved/deployed). Gateway `::1` auf `eth0.<vlan>`.
- **UDM:** statische Route `/60 → globale eth0-Adresse des CT` (SLAAC von der UDM,
  `GET /health` → `ipv6_eth0`), über die Network-API `rest/routing`, Name
  `rosenweg: usernetze CT <lxc>`, idempotent (gleicher Name oder gleiches Netz wird
  abgeglichen). Ohne IPv6 auf eth0, ohne UniFi oder ohne freies /64 bricht das
  Provisioning vor jeder Änderung am Router ab (Fehler im Ergebnis, Antrag bleibt
  `approved`).
- **Im CT** (`router-api`, `POST /vlans` mit `prefix6`):
  - sysctl (auch in `/etc/sysctl.d/90-usernetz-router.conf`):
    `net.ipv6.conf.eth0.accept_ra=2` **vor** `net.ipv6.conf.all.forwarding=1`.
    Ohne `accept_ra=2` ignoriert ein weiterleitender CT die RAs der UDM, und beim
    Einschalten löscht der Kernel die RA-Default-Routen aller Interfaces ausser
    denen mit `accept_ra=2`.
  - RA/SLAAC über die vorhandene dnsmasq-Instanz: `enable-ra`,
    `dhcp-range=::,constructor:eth0.<vlan>,ra-only,64,12h`.
    **RDNSS:** Altbestand ja (der Haupt-dnsmasq macht DNS, er kündigt sich selbst
    an); VRF-Instanzen nein (`port=0`, kein DNS im VRF; die globale Adresse der UDM
    ist nicht zuverlässig bekannt). Die Geräte nehmen dort das DNS aus DHCPv4 —
    jedes Usernetz ist Dual-Stack.
  - Ohne Einheit liegt das /64 in `main`. Mit Einheit: VRF-Tabelle `1000+n` bekommt
    `default via <RA-Router fe80::…> dev eth0` (aus `ip -6 route show default`)
    und `unreachable default`; Rückweg `ip -6 rule pref 900+n iif eth0 to <p>/64
    lookup 1000+n` (`iif eth0`, damit andere VRFs nicht direkt hineinkommen) und
    `raw_pre`: `iifname "eth0" ip6 daddr <p>/64 ct zone set n`, sonst findet
    Conntrack die Antwort nicht.
  - nft (`inet rosenweg`): raus `ip6 saddr <p>/64 accept`; rein nur
    `ct state established,related` und ICMPv6 echo-request,
    destination-unreachable, packet-too-big, time-exceeded, parameter-problem
    (Abbild der UDM «rein nur established»). `nat_post` beginnt mit
    `ip6 saddr 2a02:16a:1400:f000::/52 accept` (Kommentar `usernetz6-kein-nat`),
    weil `masquerade` in der inet-Tabelle auch IPv6 übersetzen würde.
  - Zustand je VLAN enthält `prefix6`; Neustart stellt IPv6 mit her, `DELETE`
    und ein geändertes/entferntes `prefix6` räumen Adresse, `ip -6 rule` und
    Regeln (`un-<vlan>-zone6`, `un-<vlan>-fwd6-…`) ab.
- Getestet in Netz-Namensräumen (UDM mit RA, CT, drei Usernetze: zwei Einheiten im
  VRF, ein Altbestand): SLAAC, IPv6 raus mit Client-Adresse (kein NAT), Antwort
  zurück, Ping von aussen, neue TCP-Verbindung von aussen und zwischen Einheiten
  blockiert, Default-Route bleibt beim Einschalten von forwarding, Abbau idempotent.
- **CRS309-Umzug Haus 9:** `f090::/60` wandert mit. Beim Umzug die UDM-Route
  `rosenweg: usernetze CT 509` auf den neuen Next Hop umstellen (bzw. neu
  provisionieren, dann gleicht die Kern-API sie ab) und den Verzeichniseintrag
  dem neuen Router zuordnen.

## Entfernt
- **NetBox** (`netbox.rosenweg4303.ch`) — Stack am 2026-06-19 entfernt (Crash-Loop → Ceph-Stall). Kachel in `netzwerk.html` + DNS + PVE-Token `netbox@pam!collector` noch aufzuräumen.

## DNS für Web-Routing: CNAME statt IP

Wer eine Reverse-Proxy-Route oder eine Weiterleitung anlegt, muss seinen
Namen auf uns zeigen lassen. Empfohlen wird ein **CNAME auf
`public.rosenweg4303.ch`** — und zwar mit Grund: Unsere öffentliche Adresse
ist dynamisch. Ein CNAME folgt ihr von selbst; wer die IP fest einträgt, hat
sie mehrfach in seiner Zone stehen und muss bei jedem Wechsel jeden Eintrag
einzeln nachziehen.

`public.rosenweg4303.ch` trägt in Cloudflare den Kommentar «Public IP for own
reverse proxy / PMG MX» und ist der Name, den auch der DynDNS-Endpunkt
(`/api/cf-ddns?hostname=public`) nachführt. Der ältere
`kooperation.rosenweg4303.ch` zeigt aufs selbe Ziel und bleibt gültig.

`ispCheckDns` unterscheidet vier Fälle und sagt jeweils, was zu tun ist:

| `trifft_ueber` | Bedeutung |
|---|---|
| `cname` | CNAME auf `public.…` — das Ideal |
| `cname_indirekt` | CNAME auf einen anderen unserer Namen (z. B. `kooperation.…`). In Ordnung, Umhängen optional |
| `a` / `aaaa` | Zeigt korrekt, aber über einen festen Eintrag — hier wird der CNAME empfohlen |
| `null` | Zeigt nicht auf uns |

An der **Zonenwurzel** ist kein CNAME erlaubt; dort nennt die Prüfung die
aktuelle Adresse zum Eintragen und sagt, dass sie von Hand nachgezogen
werden muss.

### Zwei Fallen, in die die Prüfung selbst getappt ist (6.9.2026)

**Sie kannte unsere eigene Adresse nicht.** `ROSENWEG_PUBLIC_IPV4/_IPV6` sind
nicht gesetzt, also konnte sie nur einen CNAME auf exakt `public.…`
erkennen — jeder A-Record und jeder CNAME auf einen anderen unserer Namen
galt als «zeigt nicht auf uns». Sie löst die Adresse jetzt aus
`cname_target` auf; eine zweite Stelle mit derselben IP braucht es nicht,
dasselbe Argument wie für den CNAME der Nutzer.

**Sie fragte den falschen Resolver.** Das interne DNS ist geteilt:
`kooperation.rosenweg4303.ch` zeigt drinnen auf `100.64.2.40`, draussen auf
`37.17.232.133`. Im Container gefragt, galt `isp.rosenweg4303.ch` als
fehlerhaft. Die Prüfung fragt jetzt `1.1.1.1`/`8.8.8.8` — die Frage lautet ja,
was die Welt sieht — mit Rückfall auf den System-Resolver, der im Ergebnis
vermerkt wird.

### Namen in unseren eigenen Zonen: automatisch

Die Anwendung hat Cloudflare-Zugang und verwaltet die Zonen
`rosenweg4303.ch` und `rosenweg9.ch`. Liegt der Hostname einer Route dort,
muss ihn niemand von Hand eintragen — im DNS-Dialog erscheint **«DNS jetzt
einrichten»**, und der Server legt den CNAME auf `public.rosenweg4303.ch`
an, prüft sofort nach und schaltet die Route frei.

Zwei Grenzen mit Absicht:

- **Ein vorhandener Eintrag wird nie überschrieben.** Er könnte zu einem
  Dienst gehören, von dem die Route nichts weiss. Der Server meldet
  stattdessen, was dort steht (`Es gibt bereits einen Eintrag — den fassen
  wir nicht an`).
- **`proxied = false` als Vorgabe**, aber frei wählbar. Auf die Zertifikate
  hat das keinen Einfluss: Traefik holt sie per DNS-Challenge über Cloudflare
  (`certificatesResolvers.cf.acme.dnsChallenge`), nicht über den Namen selbst
  — `mcp.` und `noc.` laufen proxied und haben gültige Zertifikate. Der
  Unterschied liegt woanders: proxied verbirgt unsere Adresse und bringt
  Cloudflares Schutz mit, begrenzt aber Uploads und puffert lange
  Verbindungen; ohne Proxy geht es direkt an unseren Edge, ohne Grössen- oder
  Protokollgrenzen, dafür ist die Adresse sichtbar. Für beliebige
  Nutzerdienste ist «ohne» die überraschungsärmere Vorgabe.

### Proxied-Einträge waren ein blinder Fleck

Bei `proxied = true` verbirgt Cloudflare den CNAME und antwortet mit eigenen
Adressen. Eine Prüfung über öffentliches DNS sieht dann weder unseren
Zielnamen noch unsere IP. Am 6.9.2026 galten `noc.`, `mcp.` und `chat.`
darum als «zeigt nicht auf uns», obwohl alle drei tadellos laufen.

Für Namen in unseren Zonen fragt `ispCheckDns` jetzt **Cloudflare direkt**
(`trifft_ueber = 'cloudflare'`, dazu `proxied`), statt aus dem öffentlichen
DNS zu raten. Für fremde Domains bleibt es beim öffentlichen Resolver — dort
ist das die einzige Wahrheit, die zählt.

## Wem ein Eintrag gehört

Reverse-Proxy-Routen, Weiterleitungen und Mail-Relays haben neben
`owner_email` eine Spalte **`owner_group`**. Ist sie gesetzt, gehört der
Eintrag der Gruppe: Wer darin ist, sieht und ändert ihn, und beim Wechsel der
Zuständigkeit wandert er mit — statt an der Adresse dessen zu hängen, der ihn
einmal angelegt hat. Beim Anlegen wählt man im Dialog «mir persönlich» oder
eine Gruppe, in der man selbst ist; eine fremde Gruppe lehnt der Server ab.

Aufgeräumt am 6.9.2026. Vorher standen vier Konventionen nebeneinander:

| vorher | nachher |
|---|---|
| Platzhalter `owner_email = 'system'` (19) | `owner_group = 'technik'` |
| `owner_email = 'technik@rosenweg4303.ch'` (1) | `owner_group = 'technik'` |
| ohne Besitzer (9: `mcp.`, `meg.`, `stweg1–7`) | `owner_group = 'technik'` |
| persönlich auf Stefans Adresse (2) | `whatsapp.` → technik, `test.` bleibt persönlich |
| Mail-Relays auf einer privaten Gmail-Adresse (2) | alle drei `owner_group = 'technik'` |

Der letzte Punkt war der unangenehmste: Zwei Mail-Relays der Siedlung hingen
an einer privaten Gmail-Adresse.

### Falle beim Erweitern des Schemas

Die Spalten kamen über `ALTER TABLE … ADD COLUMN IF NOT EXISTS` **innerhalb**
eines bestehenden `DO`-Blocks. Ein eigener verschachtelter `DO`-Block geht
nicht: Das innere Dollar-Anführungspaar beendet das äussere, und die
Schema-Initialisierung scheitert — die API startet dann gar nicht mehr. Das
gilt auch für ein Dollar-Paar in einem `--`-Kommentar, denn innerhalb eines
dollar-quotierten Blocks ist alles nur Text. Beides ist an diesem Tag
nacheinander passiert.

Wiederherstellung im Ernstfall, ohne auf einen neuen Build zu warten — jeder
Commit liegt in der Registry unter seiner SHA:

```bash
pct exec 128 -- bash -c 'cd /opt/rosenweg-core
  docker pull ghcr.io/rosenweg/rosenweg-api:<letzte-gute-sha>
  docker tag ghcr.io/rosenweg/rosenweg-api:<sha> ghcr.io/rosenweg/rosenweg-api:latest
  docker compose up -d api'
```
