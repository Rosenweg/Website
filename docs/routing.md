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
  14.12.2026): das Netz liegt in einem VRF, damit Usernetze verschiedener
  Einheiten sich überschneiden dürfen. Kollision prüft die Kern-API nur noch
  innerhalb derselben Einheit.
  - **VRF je Zuteilung** (Entscheid Stefan 16.12.2026, in den CTs seit
    24.12.2026): die Kern-API schickt `vrf` mit – `v<id>` für ein von den
    Bewohnern gewähltes VRF, sonst `a<antrag>` für ein eigenes (gleiche Namen wie
    auf der CRS309). Gerät `vrf-<name>`, Tabelle und Marke `100000000+id` bzw.
    `200000000+antrag` (über dem Bereich der VXLAN-Tabellen), `ip rule pref 890
    fwmark <Marke> lookup <Tabelle>`. Netze in verschiedenen VRFs derselben
    Wohnung erreichen sich nicht direkt (jede Tabelle hat nur die Default-Route
    zur UDM); Netze im selben VRF schon. `.n0`, `snat` und Conntrack-Zone bleiben
    je Einheit: alle VRFs einer Wohnung gehen über dieselbe `.n0` hinaus, und die
    Netze einer Wohnung dürfen sich auch über VRFs hinweg nicht überschneiden
    (prüfen Kern-API und `vrfPruefen`). Ein VRF-Name gehört genau einer Einheit.
    Im selben VRF lässt `forward` VLAN↔VLAN zu (`iifname != "eth0" oifname
    "eth0.<vlan>" ct mark <Marke> accept`, Kommentar `un-<vlan>-fwd-vrf`, IPv4
    und IPv6); von `eth0` her gelten nur «established» und die Portfreigaben.
    Ohne `vrf` (ältere Kern-API, alter Zustand) gilt wie zuvor `vrf-e<n>`,
    Tabelle `1000+n`, `pref 900+n fwmark n`. Die Kern-API fragt vor jeder
    Änderung über `GET /health` (`faehigkeiten` enthält `vrf-je-zuteilung`), ob
    der CT das kann, und bricht sonst ab («router-api im CT ist zu alt»).
    Wechselt ein Netz das VRF, prüft die router-api das Ziel, bevor sie das alte
    abbaut. Kernel-Lauf in privaten Namensräumen (ohne root, nicht in der CI):
    `unshare -rnm bash router-api/kernel-lauf/lauf.sh` – VRFs, Marken, snat,
    Trennung, gleiches VRF, IPv6, Portfreigaben, Neustart mit Bestand,
    VRF-Wechsel, Umzug aus dem Altbestand, Abbau (dnsmasq selbst nicht).
  - Hinweg: VRF-Tabelle `default via <Haus-Gateway> dev eth0 onlink`, `snat` auf
    die `.n0` der Einheit. Die `.n0` ist nur Zusatzadresse auf `eth0`
    (`noprefixroute`); die `.9` bleibt primär und Quelle des CT.
  - Rückweg (nft-Tabelle `inet rosenweg`): `raw_pre` setzt `ct zone n` (Eingang
    `eth0.<vlan>` bzw. Ziel `.n0`), Conntrack findet die Verbindung in Zone `n`,
    `mangle_pre` holt die Marke des VRF aus der Verbindung (`iifname "eth0" ct
    zone n meta mark set ct mark`, Kommentar `e<n>-markein`; der Hinweg hat sie
    mit `iifname "eth0.<vlan>" ct mark set <Marke>` hineingeschrieben, Kommentar
    `un-<vlan>-vrfmark-<name>`), `nat_pre` übersetzt zurück, `ip rule … fwmark
    <Marke>` führt in die Tabelle des VRF. `raw_out` hält Antworten des CT von
    `.n0` in derselben Zone. Die frühere Marke je Einheit (`e<n>-mark`) räumt
    die router-api beim Einrichten weg.
  - DHCP: je VLAN eine eigene dnsmasq-Instanz `dnsmasq-usernetz@<vlan>` nur für
    DHCP (`port=0`, an `eth0.<vlan>` gebunden). DNS (Option 6) ist das
    Haus-Gateway. Der Haupt-dnsmasq kann im VRF nicht lauschen, weil dieselbe
    Gateway-Adresse in mehreren VRFs vorkommt.
  - Regeln tragen Kommentare `un-<vlan>-…` (je VLAN) und `e<n>-…` (je Einheit).
    `DELETE /vlans/<vlan>` räumt das VRF (Gerät, Tabelle, `ip rule`) ab, wenn
    kein VLAN mehr darin liegt, und `.n0` samt Einheit-Regeln erst, wenn kein
    VLAN der Einheit mehr übrig ist. Wechselt ein VLAN das VRF innerhalb der
    Einheit, bleibt die `.n0` stehen.
- **Art vxlan** ([`usernetze-vxlan.md`](usernetze-vxlan.md), Entscheide Stefan
  18.12.2026): das VLAN wird nicht geroutet, sondern auf die Brücke `br-vx<vni>`
  (VLAN-fähig, ohne STP, `vlan_default_pvid 0`) zu einem VXLAN `vx<vni>` gelegt,
  dessen Gegenstellen die Wohnung angibt. Kein Gateway, kein DHCP, kein NAT.
  - `vx<vni>` ohne `remote`, `local <quelle>`, Flut-Einträge `00:00:00:00:00:00`
    je Gegenstelle (Kopf-Replikation), fremde räumt der Abgleich weg.
  - Eigenes VRF `vrf-vx<vni>` je VXLAN (Tabelle `2000+vni`, nur `unreachable`),
    Unterlage bleibt `main`. Die Quelle ist Zusatzadresse auf `eth0`
    (`noprefixroute`) wie die `.n0`; die `.n0` bleibt, solange ein VXLAN sie nutzt.
  - nft `inet rosenweg input`: UDP an Quelle/Port mit dieser VNI nur von den
    Gegenstellen (`vx-<vni>-ein`, oben), sonst `drop` (`vx-<vni>-zu`, unten);
    `bridge rosenweg forward`: keine BPDUs (`vx-<vni>-bpdu`).
  - Unterlage `wireguard` (Vorgabe): `wg-vx<vni>` lauscht auf dem Port, Adresse
    `<transfer .1>/24` aus `100.127.0.0/16`, je Gegenstelle ein Peer; `vx<vni>` läuft
    mit `local <transfer .1>` auf 4789 durch den Tunnel. Den privaten Schlüssel erzeugt
    der CT (`/etc/rosenweg-router-api/wg/vx-<vxlan_id>.key`, 0600), heraus geht nur der
    öffentliche (`/health`). Braucht `wireguard-tools` im CT.
  - `POST /vlans` mit `art: 'vxlan'` (Felder des VXLANs + `innen`), `DELETE
    /vlans/<vlan>` nimmt das VLAN aus der Brücke; mit dem letzten VLAN gehen
    VXLAN, Brücke, VRF, Regeln und die unbenutzte Quelle. Die Kern-API schickt
    bei jeder Änderung des VXLANs alle seine Netze.
  - RouterOS (CRS309): `api/lib/usernetz-vxlan-routeros.js`, Kommentare
    `rosenweg: vx-<vni>` und `rosenweg: un-<vlan>`.
- Zustand je VLAN in `/etc/rosenweg-router-api/vlans/<vlan>.json`; beim Start
  stellt `router-api` alles wieder her.
- Beim Ausrollen prüfen: Modul `vrf` (für VXLAN auch `vxlan`) auf allen PVE-Hosts geladen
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
| `f200` … `fff0` | Client-Router der Einheiten (je Haus ein Block aus 16 /60: Haus 1 → `f2xx`, 2 → `f3xx`, 4 → `f4xx`, 5 → `f5xx`, 6 → `f6xx`, 8 → `f7xx`, 9 → `f8xx`, 10 → `f9xx`, 12 → `faxx`, 13 → `fbxx`, 14 → `fcxx`, 16 → `fdxx`, 17 → `fexx`, 18 → `ffxx`; siehe «IPv6 für eigene Client-Router») | `client-router` |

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
    **RDNSS** (Entscheid 24.12.2026, «die UDM, wie bei IPv4»): ohne VRF
    ausdrücklich `<Präfix>::1` (der Haupt-dnsmasq macht DNS; vorher kündigte
    dnsmasq seine Link-Local-Adresse an). Im VRF (`port=0`, kein DNS im CT) die
    IPv6-Adresse der UDM im Hausnetz, die die Kern-API als `dns6` mitgibt (aus
    `stat/device`, `lib/netz-ipv6-angaben.js`); ohne `dns6` keiner. Auf der
    CRS309 dasselbe über einen eigenen `/ipv6/nd`-Eintrag je `un-<vlan>`
    (`advertise-dns=yes dns=<UDM>`), kein DNS-Dienst am Switch.
    Der Eintrag übernimmt die Werte des Eintrags «all» (RA-Intervall, Lebensdauer
    usw.), weil er «all» für die Schnittstelle ablöst. Ein fehlender oder
    unpassender `dns6` bricht das Einrichten nicht ab: das Netz kommt ohne
    IPv6-DNS, die Antwort nennt den Grund (`dns6_hinweis`).
    Der Router meldet `dns6_angekuendigt`; nur das steht in
    `isp_vlan_requests.dns_v6` und wird als «IPv6-DNS» angezeigt.
  - Ohne Einheit liegt das /64 in `main`. Mit Einheit: die Tabelle des VRF (`1000+n` bzw. je Zuteilung, siehe oben) bekommt
    `default via <RA-Router fe80::…> dev eth0` (aus `ip -6 route show default`)
    und `unreachable default`; Rückweg `ip -6 rule pref 900+n iif eth0 to <p>/64
    lookup 1000+n` (`iif eth0`, damit andere VRFs nicht direkt hineinkommen) und
    `raw_pre`: `iifname "eth0" ip6 daddr <p>/64 ct zone set n`, sonst findet
    Conntrack die Antwort nicht.
  - nft (`inet rosenweg`): raus `ip6 saddr <p>/64 accept`; rein nur
    `ct state established,related` und die ICMPv6-Fehlermeldungen
    destination-unreachable, packet-too-big, time-exceeded, parameter-problem
    (Kommentar `un-<vlan>-fwd6-fehler`; Abbild der UDM «rein nur established»).
    **Kein Echo-Request von aussen** (Entscheid Stefan 24.12.2026: Ping in
    Usernetze zu wie bei IPv4 – auch aus einem anderen VRF derselben Wohnung
    und von der UDM). Ping hinaus, im selben VRF und aufs eigene Gateway geht.
    Die frühere Regel mit Echo (`un-<vlan>-fwd6-icmp`) räumt die router-api
    beim Einrichten und beim Start weg. Auf der CRS309 entsprechend vier
    Regeln `protocol=icmpv6 icmp-options=<1–4>:0-255` statt «alles ICMPv6».
    **CRS309, Filter im VRF:** Verkehr *aus* einem Usernetz erkennt RouterOS
    nur an der VRF-Schnittstelle (`in-interface=<vrf>`), nicht an `un-<vlan>`
    (IPv4-Regel mit dem Mitglied ist «invalid», IPv6-Regel zählte 0 Pakete –
    gelesen am Gerät 24.12.2026); Verkehr *ins* Usernetz trägt
    `out-interface=un-<vlan>`. Darum je Usernetz: Adressliste
    `rosenweg-<vrf>` mit seinem Präfix, `drop in-interface=<vrf>
    src-address-list=!rosenweg-<vrf>` (Quellprüfung), `accept
    in-interface=<vrf> out-interface=un-<vlan> src-address-list=rosenweg-<vrf>`
    vor dem `drop out-interface=un-<vlan>` – so erreichen sich Netze im
    selben VRF in beide Richtungen, egal in welcher Reihenfolge sie angelegt
    wurden. input-Regeln (IPv4 und IPv6) nennen ebenfalls das VRF. Der
    Abgleich ersetzt ältere Regeln beim nächsten Provisionieren.
    Am Gerät belegt 24.12.2026 (Antrag 3, `un-901`/`a3`): keine Regel mehr
    «invalid», die Zähler der `<vrf>`-Regeln steigen (Ping aufs Gateway,
    TCP auf den Switch gesperrt, Ping von aussen gesperrt). Noch ohne
    Treffer: ICMPv6-Fehlerregeln, Quellprüfung, «gleiches VRF».
    **Verwaltung des Switch über seine Hausnetz-Adresse** (100.64.99.2 bzw.
    seine SLAAC-Adresse in RW9-Clients) ist aus dem Usernetz nicht
    erreichbar – gemessen 24.12.2026 aus VLAN 901 (Ping und TCP 22/8291/8729,
    IPv4 und IPv6: Zeitüberschreitung). Dieser Schutz ist **nicht durch eine
    eigene Regel erzwungen**: für das Hausnetz gibt es keine input-Regel.
    Er beruht auf dem Zusammenspiel von (a) Diensten ssh/winbox/api-ssl auf
    `vrf=main` mit Adressliste 100.64.2.0/24, 100.64.9.0/24, 100.64.99.0/24
    und (b) dem Weg: das VRF kennt nur die Default-Route zur UDM, der
    Verkehr käme also über die UDM zurück – bei IPv4 mit der eigenen
    `.n0`-Adresse des Switch als Quelle (die in der erlaubten Liste läge).
    Welcher Teil genau sperrt, ist nicht untersucht. Nach Änderungen an den
    Diensten, der Adressliste, den Routen des VRF oder der UDM-Firewall
    erneut messen. `nat_post` beginnt mit
    `ip6 saddr 2a02:16a:1400:f000::/52 accept` (Kommentar `usernetz6-kein-nat`),
    weil `masquerade` in der inet-Tabelle auch IPv6 übersetzen würde.
  - Zustand je VLAN enthält `prefix6`; Neustart stellt IPv6 mit her, `DELETE`
    und ein geändertes/entferntes `prefix6` räumen Adresse, `ip -6 rule` und
    Regeln (`un-<vlan>-zone6`, `un-<vlan>-fwd6-…`) ab.
- Getestet in Netz-Namensräumen (UDM mit RA, CT, drei Usernetze: zwei Einheiten im
  VRF, ein Altbestand): SLAAC, IPv6 raus mit Client-Adresse (kein NAT), Antwort
  zurück, Ping von aussen, neue TCP-Verbindung von aussen und zwischen Einheiten
  blockiert, Default-Route bleibt beim Einschalten von forwarding, Abbau idempotent.
- **CRS309-Umzug Haus 9 (erledigt 17.12.2026):** `f090::/60` ist mitgewandert.
  Die UDM-Route heisst jetzt `rosenweg: usernetze r9-wohnungen` und zeigt auf
  die SLAAC-Adresse der CRS309 in RW9-Clients.

### Probelauf eines Usernetz-Routers (LXC)

Vor dem ersten echten Netz nach einer Änderung an `router-api`: zuerst der
Kernel-Lauf (`unshare -rnm bash router-api/kernel-lauf/lauf.sh`, ohne root),
dann im echten CT ohne Usernetz. Stand 24.12.2026: CT 516 (`rw16`, pve1,
eth0 `100.64.169.9/24`), Test-Einheit 24 mit `.240` – vorher gegen Ping, den
DHCP-Bereich des Hausnetzes und die Client-Liste der UDM prüfen; Test-VLANs
(z. B. 1691–1693) dürfen nirgends vergeben sein.

- Aufrufe im CT über `node` (kein curl): `POST /vlans` mit `einheit`,
  `ausgang`, `vrf` wie im Kernel-Lauf (zwei VLANs in `a9001`, eines in `v9002`).
- Testgeräte als Netz-Namensräume auf pve1 mit **festen Adressen**. Kein
  `dhclient` ohne `-sf /bin/true` (er schriebe sonst `/etc/resolv.conf` von pve1
  um); DHCP per `tcpdump` belegen. `vmbr1` filtert VLANs: je Test-VLAN
  `bridge vlan add dev vmbr1 vid <v> self` (am Schluss `del`). `net0` des CT hat
  kein `trunks=`: bestehende Zeile sichern, mit `trunks=` setzen, am Schluss
  genau die alte Zeile zurück.
- Erwartet: Geräte `vrf-a9001`/`vrf-v9002`, `ip rule` `890: … fwmark 0xbebe529
  lookup 200009001` und `… 0x5f6042a lookup 100009002`, `.240` als
  Zusatzadresse (`noprefixroute`), Quelle nach aussen `.240`, gleiches VRF
  erreichbar, anderes VRF nicht.
- Portfreigabe testen **ohne freie Adresse im Hausnetz**: pve1 erreicht die
  `.240` über die UDM mit Quelle `100.64.2.20` (`ip route get`, gelesen
  24.12.2026). Freigabe mit `"umfang":"gbt","quellen_v4":["100.64.2.20/32"]`,
  dann von pve1 `curl 100.64.169.240:<Port>`. Ob die UDM diesen Weg
  durchlässt, ist nicht geprüft – scheitert es, mit `tcpdump -ni veth516i0`
  nachsehen, ob das Paket den CT erreicht.
- VRF-Wechsel (gleicher POST mit anderem `vrf`), Neustart
  (`systemctl restart rosenweg-router-api`, Journal «wiederhergestellt»).
- Abbau: `DELETE /vlans/<v>` je VLAN. Ein VRF verschwindet erst, wenn kein
  VLAN mehr darin liegt – **nach einem VRF-Wechsel also in der neuen
  Zuordnung** (ist 1693 nach `v9002` gewechselt, geht `vrf-a9001` schon mit
  1691). Die `.240` geht mit dem letzten VLAN der Einheit. Danach: kein
  VRF-Gerät, `ip rule` nur `0`, `32766`, `32767` und `1000 … [l3mdev-table]`
  (bleibt), nft-Tabelle nur noch RA-Schutz und `usernetz6-kein-nat`, keine
  Zustandsdateien.

### IPv6 für eigene Client-Router

Entscheid Stefan 16.12.2026: die UDM Rosenweg kann kein DHCPv6-PD an Router
dahinter. Ein eigener Router eines Bewohners (z. B. eine eigene UDM, deren WAN in
der Wohnung hängt) bekommt darum ein **/60 aus `f200`–`fff0`**, das die UDM
Rosenweg **statisch** an seine globale WAN-Adresse routet.

- **Antrag** (Bewohner, `isp-mein-zugang` → «IPv6-Präfix für eigenen Router
  beantragen»): nur ein Gerät mit **Reservierung am eigenen Anschluss** (MAC).
  Tabelle `isp_ipv6_client_antraege` (`beantragt` → `aktiv` | `abgelehnt`;
  `aktiv` → `entzogen`), je Gerät und Anschluss höchstens ein offener/aktiver.
  API: `GET/POST /api/isp/ipv6-client/me`, `DELETE …/me/:id` (nur offene).
  Bei `aktiv` sieht der Bewohner das /60, die 16 /64 daraus und die Hinweise
  (statische Präfixe im Router, kein NAT, eingehend selbst sperren, WAN per SLAAC
  mit fester Adresse, Gateway = Link-Local der UDM).
- **Technik** (`isp-admin` → Tab «IPv6 Client-Router», `ispIsAdmin`):
  `GET /api/isp/ipv6-client` zeigt offene Anträge mit **Next-Hop-Vorschlag**
  (`lib/client-router-ipv6.js` `nextHopVorschlag`): aus UniFi `stat/sta` die
  Adressen der MAC im /64 des Haus-Client-Netzes; Vorrang gesehene EUI-64 >
  genau eine gesehene > mehrere (mehrdeutig) > **aus der MAC berechnete EUI-64
  (nicht gesehen, deutlich markiert)**. Der Next Hop ist vor dem Bestätigen
  änderbar und muss global im /48 liegen, nicht in `f000::/52`.
  - `POST …/:id/bestaetigen {next_hop}`: unter `pg_advisory_xact_lock` das
    nächste freie /60 im Block des Hauses (`hausBlock`, `naechsterFreierPraefix`, Überschneidung mit
    dem ganzen Verzeichnis), `verzeichnisPruefen`, Eintrag in
    `isp_ipv6_praefixe` (`zweck client-router`, `subscriber_id`, `geraet_mac`,
    `next_hop`), dann UDM-Route `rest/routing` (Name
    `Client-Router <praefix> (<Anschluss>)`, idempotent wie bei den
    Usernetz-Routern). Scheitert die UDM, wird alles zurückgerollt.
  - `POST …/:id/next-hop`, `POST …/:id/ablehnen {grund}`,
    `POST …/:id/entziehen` (erst alle UDM-Routen mit genau diesem Netz löschen,
    dann den Verzeichniseintrag; das /60 ist frei).
- **Firewall Technik:** `lib/technik-freigabe.js` nimmt die /60 über
  `isp_ipv6_praefixe.subscriber_id` in die Gruppe «Technik IPv6» (Anschlüsse von
  Technik-Personen).
- Ohne PD bleibt die WAN-Adresse des Routers Sache des Bewohners: ändert sie sich,
  muss die Technik den Next Hop nachziehen.

### Portweiterleitungen (Portfreigaben)

Entscheid Stefan 14.12.2026. Code: `api/lib/portfreigaben.js` (reine Funktionen,
Tests `api/test/portfreigaben.test.js`), Routen in `api/server.js`
(`/api/isp/portfreigaben…`), im CT `router-api` (`PUT /vlans/<vlan>/portfreigaben`,
Tests `router-api/test/portfreigaben.test.js`). Tabelle `isp_portfreigaben`.

**Ablauf:** Bewohner beantragt beim Anschluss seiner Wohnung (`isp-mein-zugang.html`,
Abschnitt «Portweiterleitungen») → Status `beantragt`, die Technik bekommt eine
WhatsApp-Meldung, eingerichtet wird **nichts**. Technik/Präsident bewilligt im
Tab «Portweiterleitungen» von `isp-admin.html` (dann Router-CT und UDM, Status
`aktiv` bzw. `fehler` mit Text) oder lehnt mit Grund ab (`abgelehnt`, Bewohner
sieht den Grund). Löschen durch den Bewohner baut sofort ab. Die Technik kann
auch direkt anlegen (gleich bewilligt). Höchstens 20 je Anschluss (Wohnung).

**Ziele:**

| Art | Ziel | Bedingung |
|---|---|---|
| Usernetz | Gerät im Usernetz (Antrag `kind subnet`, `deployed`) | Usernetz im VRF der Einheit (mit `.n0`); Altbestand ohne Einheit geht nicht |
| Gerät | Gerät mit Reservierung im Adressblock des Anschlusses (z. B. `100.64.99.99`) | Reservierung muss bestehen; solange Freigaben darauf zeigen, lässt sie sich nicht lösen |

**Öffentliche Portnummer** = Hausnummer × 1000 + laufende Nummer (Haus 9 →
9001–9999, Haus 13 → 13001–13999). Vergabe schon beim Antrag (nächste freie des
Hauses, Sperre per advisory lock, eindeutiger Teilindex ohne `abgelehnt`), damit
Bewohner und Technik vor der Bewilligung genau sehen, was eingerichtet wird, und
die Nummer sich nicht mehr ändert; Ablehnen gibt sie frei. Nie vergeben: Ports,
die auf der UDM schon für anderes weitergeleitet sind (5060/5061, 8883,
10000–10100, live geprüft), UDM-eigene (8443, 8843, 8880) und 8080 (router-api im
CT). Ein direktes Gerät mit Umfang «nur im GBT» braucht keine Nummer (es ist
unter seiner eigenen Adresse erreichbar).

**Umfang:** `gbt` (nur aus dem Rosenweg-Netz) oder `internet` (aus dem Internet
und zusätzlich aus den gewählten Häusern).

**IPv4 oder IPv6, eines ist Pflicht** (Entscheid Stefan 01.01.2027, Variante A,
Spalte `nur_ipv6`). IPv6 hat weiterhin kein NAT: eine Freigabe nur für IPv6 öffnet
die eigene Adresse des Geräts auf dem echten Port, aus denselben Quellen wie bei
IPv4 (gewählte Häuser, bei `internet` zusätzlich von ausserhalb
`2a02:16a:1400::/48`). Dafür gibt es keine öffentliche Nummer, kein DNAT auf die
`.n0`, keine UDM-Weiterleitung und keine IPv4-Policy. «Erreichbar» zeigt nur
`[ip6]:Port`.
- Usernetz: IPv4-Feld leer ⇒ nur IPv6 (`ziel_ip` bleibt leer).
- Direktes Gerät: Die Reservierung (IPv4) bleibt Pflicht, weil sie das Gerät per
  MAC nachweist (EUI-64). Mit «Nur IPv6 freigeben» wird IPv4 nicht weitergeleitet.
- DB-Prüfung `isp_pf_ip_chk`: mindestens eine Adresse; `nur_ipv6` verlangt
  `ziel_ip6`; ein Gerät am Anschluss hat immer `ziel_ip`.
- router-api meldet `pf-nur-ipv6` (`/health`, GET/PUT `…/portfreigaben` mit
  `nur_ipv6: true`). Die Kern-API schickt einem älteren CT keine Einträge ohne
  IPv4 (Fehler «zu alt», fail-closed). Auf RouterOS entfallen Adressliste v4,
  mangle und dstnat; es bleibt nur der IPv6-`accept` vor dem drop.

**Quell-Häuser** (Entscheid Stefan 14.12.2026, Spalte `quell_haeuser INTEGER[]`,
`0` = Kooperation/RK): aus welchen Häusern des GBT zugegriffen werden darf.
Wählbar sind die Häuser, die es gibt (`api/lib/haeuser.js`: 1, 2, 4, 5, 6, 8, 9,
10, 12, 13, 14, 16, 17, 18) und RK; Vorgabe in der UI alle. Bei `gbt` mindestens
eines, bei `internet` darf die Liste leer sein (dann nur aus dem Internet).
Bestand ohne Wert = alle (beim Start gesetzt, Code behandelt NULL ebenso). Gilt
für IPv4 und IPv6. Die Technik sieht die Wahl beim Bewilligen und kann sie
anpassen (`POST …/:id/bewilligen` mit `quell_haeuser`). Geräte im selben
Haus-Client-Netz wie ein direktes Gerät erreichen es immer (Layer 2, ohne UDM).

| Wo | Quelle eines Hauses `h` |
|---|---|
| UDM | Zone mit dem Client-Netz VLAN `h*10+9` (RK: VLAN 9 → «Rosenweg Kooperation»). Live gelesen 14.12.2026: je Haus eine Zone «Rosenweg <h>», darin auch Technik/Dienste/Kameras des Hauses — die UDM filtert also je Haus (Zone), nicht je Netz. Hat ein gewähltes Haus keine Zone, fällt es weg (nie offener). |
| Router-CT IPv4 | Haus-Client-Netz `100.64.<h*10+9>.0/24` (RK `100.64.9.0/24`); Usernetze kommen per SNAT von ihrer `.n0`, die darin liegt. Technik-/Dienste-Netze nicht (dort wohnt niemand). |
| Router-CT IPv6 | `/64` des Haus-Client-Netzes (per PD, aus den UniFi-Clients wie beim IPv6-Besitznachweis) **und** das Usernetz-`/60` des Hauses `2a02:16a:1400:f<HH>0::/60` (RK `f000::/60`). Ist das `/64` unbekannt, ist das Haus für IPv6 zu (fail-closed, nur das `/60` offen) und die Freigabe zeigt einen Hinweis (Spalte `hinweis`). |

**Usernetz (im Router-CT, nft-Tabelle `inet rosenweg`, Kommentare `pf-<vlan>-<id>-…`):**

- `nat_pre`: `iifname "eth0" ip daddr <.n0> <proto> dport <öff.> meta mark set <Marke> ct mark set <Marke> dnat ip to <Gerät>:<Port>`.
  `raw_pre` setzt für Ziel `.n0` schon `ct zone n`; die Marke des Ziel-VRF setzt
  die Regel selbst (eine neue Verbindung von aussen hat noch keine), damit führt
  das Routing in die Tabelle des VRF.
- `forward`: `ct zone n ct status dnat ct state new ip saddr { <Quellnetze> } ip daddr <Gerät> <proto> dport <Port> accept`
  (Tag `fwd-haus-<proto>`); bei `internet` zusätzlich `ip saddr != 100.64.0.0/10 …` (Tag `fwd-<proto>`).
- IPv6 (ohne NAT): `forward … ct state new ip6 saddr { <Quellnetze v6> } ip6 daddr <Gerät-IPv6> <proto> dport <Port> accept`,
  bei `internet` zusätzlich `ip6 saddr != 2a02:16a:1400::/48 …`.
- Die Kern-API schickt je Freigabe `quellen_v4`/`quellen_v6` (der CT prüft: nur
  Netzadressen im GBT bzw. Rosenweg-/48). Ohne diese Felder (alte Zustandsdatei)
  gilt wie früher das ganze GBT. Der CT meldet `quellen: true` (GET und PUT); fehlt
  das, bricht die Kern-API ab («router-api im CT ist zu alt») — darum zuerst
  router-api ausrollen.
- Antworten über die bestehenden Regeln (`un-<vlan>-fwd-aus`, Conntrack).
- Die Kern-API schickt je VLAN immer die **ganze** Soll-Liste; der CT ersetzt
  alle `pf-<vlan>-…` in **einer** `nft -f`-Transaktion (scheitert sie, bleibt
  alles wie vorher). Zustand `/etc/rosenweg-router-api/portfreigaben/<vlan>.json`
  mit **Bindung** (Einheit, `.n0`, Gateway/Maske, IPv6-Präfix): nach jedem
  `addVlan` (Start, Provisioning) neu gesetzt, aber nur, wenn die Bindung noch
  passt; sonst (Einheit/`.n0`/Netz geändert, kein VRF mehr) wird die Liste
  verworfen und alle `pf-<vlan>-…` entfernt. Scheitert das Setzen, werden die
  Regeln ebenfalls entfernt (fail-closed). `DELETE /vlans/<vlan>` räumt mit ab.
  Das Ersatzskript (`buildRouterLxcProvisionScript`) setzt keine Freigaben;
  router-api holt sie beim nächsten Start nach, sonst «Abgleich» in isp-admin.
- Getestet in Netz-Namensräumen (seit 24.12.2026 `router-api/kernel-lauf/lauf.sh`; UDM, CT mit VRF aus `vrfBefehle`/`v6Befehle`,
  Gerät): GBT-Quelle auf `.n0:9001` → Gerät `:80` mit erhaltener Quelladresse;
  Internet-Quelle auf eine gbt-Freigabe blockiert; internet-Freigabe TCP und UDP
  offen; IPv6 gbt nur aus dem /48, internet von überall; nicht freigegebene Ports
  zu.

**UDM** (nur Network-API, nur Einträge mit Namen `Rosenweg Portfreigabe…`, nie
Juro oder fremde; Soll-Liste immer vollständig aus allen aktiven Freigaben, erst
löschen, dann ändern, dann anlegen):

- Die UDM Rosenweg läuft mit **zonenbasierter Firewall** (Network 11.1,
  `site-feature-migration ZONE_BASED_FIREWALL`, `rest/firewallrule` leer). Zwischen
  den Haus-Zonen gilt «Block All»; selbst innerhalb einer Haus-Zone ist ausser
  «Rosenweg 9 → Rosenweg 9» (Internal All) nichts offen. Darum braucht auch ein
  **direktes Gerät mit Umfang gbt** eine Regel: sonst ist es nur im eigenen
  Client-Netz (ohne die UDM) erreichbar.
- **Firewall-Policies** (`v2 …/firewall-policies`): Quelle = die Zonen der
  gewählten Quell-Häuser (siehe oben), Ziel = Zone des Haus-Client-Netzes (VLAN `haus*10+9`),
  `matching_target IP`, Port `SPECIFIC`. IPv4: `.n0`:<öff. Port> (Usernetz) bzw.
  Gerät:<Port>. IPv6: Gerät:<Port>, bei `internet` zusätzlich aus `External`. Je
  Quelle/Ziel/Protokoll und genau gleicher Portmenge eine Policy mit allen
  Adressen, die genau diese Ports haben — Adressen × Ports ist so je Quelle nie
  mehr als freigegeben. Name `Rosenweg Portfreigabe: <Quelle> → <Ziel> <proto> <ports>`.
- **Portweiterleitung** (`rest/portforward`, nur `internet`, IPv4): WAN:<öff.> →
  `.n0`:<öff.> (Usernetz) bzw. Gerät:<Port>; Felder wie die bestehenden
  Weiterleitungen (`pfwd_interface all`, `wan`+`wan2`). Die UDM legt dazu selbst
  «Allow Port Forward …» an. Name `Rosenweg Portfreigabe <öff.> (#<id>)`.
- Erreichbar aus dem Internet unter `public.rosenweg4303.ch:<öff.>` (dynamische
  Adresse, CNAME-Ziel) bzw. `[<IPv6>]:<Port>`.

**IPv6-Besitznachweis (direkte Geräte):** zugelassen ist nur die feste
SLAAC-Adresse aus der MAC der Reservierung (EUI-64) im /64 des Haus-Client-Netzes
(das häufigste /64, das UniFi bei Clients dieses Netzes sieht; das Präfix kommt
per PD). Privacy- oder zufällige Adressen werden abgelehnt («Gerät braucht eine
feste IPv6-Adresse aus seiner MAC (EUI-64)»): was UniFi gerade sieht, beweist
nichts über Adressen von Geräten, die offline sind. Bei jedem Abgleich
(Einrichten, Löschen, «Abgleich», stündlich) wird neu geprüft (Reservierung noch
da, Kennung passt zur MAC, /64 falls bekannt); bei Widerspruch wird die Freigabe
deaktiviert (`fehler`) und geschlossen. Bei Usernetzen muss die IPv6 im /64 des
Usernetzes liegen (der CT prüft das ebenfalls).

**Stündlicher Abgleich** (und Knopf «Abgleich»): UDM und alle Router-CTs mit
Usernetz-Freigaben werden auf den DB-Stand gebracht, inklusive Häuserwahl. Die
Haus-/64 können per PD wechseln; stündlich wird ein CT nur gesetzt, wenn seine
gespeicherte Liste abweicht, und gar nicht, wenn UniFi gerade keine Netze liefert
(sonst gingen alle Haus-/64 kurz zu).

**Usernetz auf RouterOS (CRS309, seit 01.01.2027; `portfreigabenSetzen` in
`api/lib/usernetz-routeros.js`, Kommentar `rosenweg: pf-<vlan>-<id>`):**

- Adressliste `rosenweg-pf-<vlan>-<id>` (IPv4 und IPv6) mit den Quellnetzen.
- `/ip firewall mangle` prerouting, **vor** der Rückweg-Markierung des VRF:
  neue Verbindung im Hausnetz auf `.n0:<öff.>` aus der Liste (bei `internet`
  zusätzlich `src-address=!100.64.0.0/10`) → `mark-connection` mit der Marke
  des VRF. Die Rückweg-Markierung (`mark-routing`) schickt sie dann ins VRF.
- `/ip firewall nat` dstnat nur mit dieser Marke → Gerät:Port. Ohne Marke
  (fremde Quelle) gibt es kein DNAT, das Paket bleibt beim Router in main.
- IPv6: `/ipv6 firewall filter` forward accept auf `<ip6>:<Port>` aus der Liste
  (bzw. ausserhalb `2a02:16a:1400::/48`), vor dem `drop` des Usernetzes.
- Die Kern-API schickt je VLAN die ganze Soll-Liste; angelegt wird nur, was
  fehlt, gelöscht, was zu viel ist (zweiter Lauf schreibt nichts). Scheitert ein
  Schritt, entfernt der Router alle `pf-<vlan>-…` (zu), danach setzt die Kern-API
  die bisherige Liste neu. Nach dem Einrichten eines RouterOS-Usernetzes (z. B.
  VRF-Wechsel) zieht die Kern-API seine Freigaben nach; der Abbau entfernt sie zuerst.
- Noch nicht auf der Hardware geprüft (Issue #430, zusammen mit dem Trennungstest).

**Fail-closed:** Einrichten = erst Router-CT (atomar), dann UDM; scheitert ein
Schritt, werden beide auf die bisherigen aktiven Freigaben zurückgesetzt, Status
`fehler` mit Text. Abbau = erst UDM, dann CT; Fehler lassen den Eintrag als
`fehler` stehen (zählt nicht mehr als aktiv).

**Ausrollen:** Kern-API (Tabelle legt sie selbst an) und `router-api` auf allen
Usernetz-Router-CTs (neue Version, Dienst neu starten); keine Handarbeit an der
UDM nötig.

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
