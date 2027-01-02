# Usernetze Haus 9 auf der CRS309 «r9-wohnungen»

Entwurf 14.12.2026. Entscheid Stefan: Die CRS309 `r9-wohnungen` (GBT, von der
Technik verwaltet) übernimmt die Usernetze von Haus 9 und ersetzt den LXC
`rw9-usernetze-router` (CT 509). Dabei wird gleich das Zielbild aus
[`ip-zuordnung.md`](ip-zuordnung.md) gebaut, nicht nur der heutige Stand nachgebaut.

## Stand vor dem Umzug (bis 17.12.2026)

| | Wert |
|---|---|
| Router | CT 509 auf pve1 (HA), `eth0` 100.64.99.9 in VLAN 99, `eth1` 100.64.3.109 (RK-Technik) |
| Steuerung | `router-api` (`router-api/server.js`): `POST/DELETE/GET /vlans` |
| Pro Usernetz | VLAN-Interface, dnsmasq-DHCP, nft-Masquerade über die gemeinsame `.9` |
| Datenbank | `isp_client_vlan_routers` id 7 (`client_vlan_id` 99, Pool `192.168.99.0/24`) |
| Usernetze | genau eines: VLAN 901 «Test-Mueller» (Antrag 3, Wohnung 57), DB `/29`, im CT als `/24` gesetzt |
| Last | 2,8 GB in 16 Tagen |

Es fehlen VRF, IPv6, eine eigene Ausgangsadresse pro Einheit und das `/28`-Raster.

## Ziel

Pro Einheit `n` von Haus 9 (VLAN 99, 9 Einheiten); Entscheid Stefan 14.12.: Grösse frei aus dem Pool, IPv6 aus `:f000::/52`:

| Ebene | Wert | Beispiel 9.2OG.3 (`n` = 9) |
|---|---|---|
| Ausgang im Hausnetz | `100.64.99.<n·10>` | `100.64.99.90` |
| Usernetz IPv4 | immer in `192.168.99.0/24`, `/24`–`/30` nach Antrag. **Gleiches drittes Oktett für alle, Überschneidung zwischen Einheiten ist Absicht** (VRF trennt, Stefan 14.12.) | z. B. `192.168.99.0/29` |
| Usernetz IPv6 | ein `/64` aus dem `/60` der CRS309 | `2a02:16a:1400:f090::/64` |
| WireGuard | aus dem Hausblock, später | `.91` |

Die CRS309 hat heute schon das GBT (VLAN 99, 8, 9) auf sfp8, R9-Clients auf
SFP6/7/8 und eine eigene Adresse in VLAN 99 (100.64.99.2). Die Usernetz-VLANs
sind normale GBT-VLANs. Sie kommen zusätzlich getaggt auf sfp8 dazu, so wie sie
heute per PVE-Trunk zu CT 509 gehen.

### RouterOS pro Einheit

```
# VLAN des Usernetzes (z. B. 901) auf dem GBT-Uplink
/interface vlan add name=un-<vlan> interface=sfp-sfpplus8 vlan-id=<vlan> comment="rosenweg: Usernetz <einheit>"
# eigenes VRF je Einheit: Usernetze verschiedener Einheiten sehen sich nicht
/ip vrf add name=e<n> interfaces=un-<vlan>
/ip address add address=<gateway>/<maske> interface=un-<vlan>
/ip pool add name=un-<vlan> ranges=<dhcp_from>-<dhcp_to>
/ip dhcp-server add name=un-<vlan> interface=un-<vlan> address-pool=un-<vlan> lease-time=12h
/ip dhcp-server network add address=<netz>/<maske> gateway=<gateway> dns-server=100.64.99.1
# Ausgang: Default im VRF zeigt auf die UDM in main
/ip route add routing-table=e<n> dst-address=0.0.0.0/0 gateway=100.64.99.1@main
# Rückweg: Usernetze verschiedener Einheiten überschneiden sich, darum keine
# Route in main. Antworten kommen an .n0 an (pro Einheit eindeutig) und werden
# vor dem Zurückübersetzen ins VRF der Einheit geschickt.
/ip firewall mangle add chain=prerouting in-interface=<vlan99-interface> dst-address=100.64.99.<n·10> action=mark-routing new-routing-mark=e<n> passthrough=no
# eigene Ausgangsadresse der Einheit
/ip address add address=100.64.99.<n·10>/24 interface=<vlan99-interface>
/ip firewall nat add chain=srcnat src-address=<netz>/<maske> action=src-nat to-addresses=100.64.99.<n·10>
```

IPv6: Die CRS309 bekommt wie jeder Client-Router ein `/60` aus
`2a02:16a:1400:f000::/52` (Entscheid 08.12., Vorschlag `f090::/60` für Haus 9).
Die UDM Rosenweg routet es statisch auf die CRS309-Adresse in VLAN 99
(Network-API). Jedes Usernetz bekommt ein `/64` daraus, `::1` als Gateway,
RA/SLAAC auf `un-<vlan>`; damit sind höchstens 16 Usernetze möglich. Kein NAT.
Eingehend nur `established,related`, wie die UDM es für IPv4 macht.

DNS: Weil dieselbe Gateway-Adresse in mehreren VRFs vorkommt, ist die CRS309
nicht DNS-Server. Die Usernetze bekommen die UDM (100.64.99.1); vorher prüfen,
dass `ad.rosenweg4303.ch` dort zum DC (100.64.2.30) aufgelöst wird, wie heute
per dnsmasq-Forward im CT.

### Kern-API

`isp_client_vlan_routers` bekommt eine Art (`lxc` | `routeros`) und für
RouterOS Adresse und Konto. Statt PVE-Trunk und `router-api` arbeitet die
Kern-API dann mit der RouterOS-API über api-ssl (Port 8729, Zertifikat per
Fingerabdruck geprüft; bis 20.12.2026 REST über HTTPS, siehe
`docs/ssh-zugang.md`, «Kern-API über api-ssl»):

| Schritt heute (LXC) | Schritt RouterOS |
|---|---|
| PVE-Trunk `net0` um VLAN ergänzen | VLAN auf sfp8 anlegen |
| Subnetz: Kollision nur innerhalb derselben Einheit (seit 14.12. auch im LXC mit VRF, `docs/routing.md`) | Kollision nur innerhalb derselben Einheit prüfen (`allocateUserSubnet`) |
| `POST /vlans` (Interface, dnsmasq, nft) | VRF, Adresse, Pool, DHCP, Routen, src-nat, IPv6, Firewall wie oben |
| `DELETE /vlans/:id` | dieselben Einträge über ihren Kommentar finden und löschen |

Alle Einträge tragen den Kommentar `rosenweg: un-<vlan>`. So findet die
Kern-API sie wieder, und Handarbeit bleibt unterscheidbar.

Konto: eigener RouterOS-Benutzer `rosenweg-api` in einer Gruppe nur mit
`read,write,api` (`rest-api` entfällt mit api-ssl), Zugriff nur aus
100.64.2.0/24 (Kern-API). Das
Passwort liegt als Docker-Secret wie heute `router_api_token`.

## Umstellung

Stand 16.12.2026:

- Schritt 1 erledigt. Gemessen gegen Init7 übers Internet mit 4 Verbindungen, Test-VLAN 901 auf sfp8:
  - CRS309 mit NAT und VRF: ~875 Mbit/s hoch, ~835 Mbit/s runter.
  - CT 509: 885 Mbit/s hoch.
  - Die Grenze ist der Internetanschluss. Die CPU der CRS309 blieb bei 2–7 %, ohne Filterregeln.
  - VLAN 901 kommt über den USW-Pro-24 R9 Heizungsraum (Port 26, alle VLANs) an.
- Schritt 2 gebaut: `api/lib/usernetz-routeros.js`, Router-Art `lxc` | `routeros` in `isp_client_vlan_routers`.
  - Portfreigaben auf RouterOS waren zuerst gesperrt (seit 01.01.2027 umgesetzt, siehe unten).
  - Ein Wechsel des Geräts ist nur ohne ausgerollte Usernetze möglich. Der Umzug wird ein eigener Ablauf.
  - Abweichend vom Entwurf oben:
    - src-nat und Rückweg laufen über eine Verbindungsmarke `e<n>` statt über `src-address`, weil sich die Netze überschneiden.
    - Es gibt kein fasttrack, weil es `mark-routing` überspringt.
    - Keine IPv4-Forward-Regeln: Das VRF kennt nur die Default-Route zur UDM.
    - Input-Kette: aus dem Usernetz nur DHCP und ICMP.
    - IPv6 bekommt Quellprüfung und lässt eingehend nur established/related und ICMPv6 durch.
    - Das DHCP-Netz ist auf RouterOS global. Gleiche Netze mehrerer Einheiten teilen sich darum einen Eintrag (Kommentar `rosenweg: un-<a>,un-<b>`), sofern das Gateway gleich ist.
    - Überlappende Netze verschiedener Grösse lehnt die Einrichtung ab (#542), z. B. `192.168.99.0/29` in einer Einheit und `192.168.99.0/28` in einer anderen. RouterOS wählt für einen Client das genaueste passende Netz über alle VRFs hinweg; ein Client im /28 bekäme sonst Maske und Optionen des /29. Das gilt auch gegenüber Einträgen ohne `rosenweg`-Kommentar. Nebeneinander liegende Netze (`.0/29` und `.8/29`) sind nicht betroffen, die Linux-Router-CTs auch nicht (eigener dnsmasq je VLAN).
    - Vor dem Anlegen von `.n0` prüft die CRS309 ihre ARP-Tabelle. Kennt sie dort eine fremde MAC für `.n0`, bricht sie ab. Ping geht über REST nicht, auch nicht mit den Rechten test, local, reboot und policy. Zweite Sicherung: Der Umzug entfernt `.n0` zuerst auf CT 509.
- Schritt 3 auf der CRS309 bestanden (16.12.):
  - Test-Usernetz in VLAN 901, eingerichtet von der Bibliothek selbst.
  - DHCP im VRF lief, die Rückweg-Markierungen haben gezählt.
  - Durchsatz mit allen Regeln: 863 Mbit/s hoch, 875 Mbit/s runter, CPU rund 10 %.
  - Danach wieder abgebaut.
- **VRFs wählbar** (Entscheid Stefan 16.12.):
  - Bewohner legen ihre VRFs je Wohnung selbst an (`isp_usernetz_vrfs`, «Mein Zugang»).
  - Jeder Antrag wählt eines (`vrf_id`). Ohne Wahl bekommt das Netz ein eigenes VRF.
  - Namen auf dem Router: `v<id>` für gewählte VRFs, `a<antrag>` für eigene.
  - Netze im selben VRF erreichen sich, verschiedene VRFs nicht.
  - Alle VRFs einer Wohnung gehen über `.n0` hinaus. `.n0` bleibt, bis das letzte VRF der Wohnung weg ist.
  - Innerhalb einer Wohnung überschneiden sich Netze nie.
  - Den VRF-Wechsel eines ausgerollten Netzes richtet die Kern-API sofort auf dem Router ein.
  - Router-CTs (router-api) kennen gewählte VRFs seit PR #495 (ausgerollt 01.01.2027).
- Offen für Schritt 4 (Umzug):
  - Durchsatz mit den Regeln (Mangle, Input).
  - DHCP-Server im VRF.
  - Trennung zweier Einheiten mit gleichem Netz.
  - IPv6: RA/SLAAC, Rückroute `un-<vlan>@e<n>` aus main.

1. **Durchsatz messen:** iperf3 von einem Testgerät in einem Testusernetz über
   die CRS309 (NAT, später auch IPv6), Vergleich mit CT 509. Ziel ist mindestens
   die Leistung des Internetanschlusses pro Einheit.
2. Kern-API: RouterOS-Weg bauen, mit Tests gegen eine Attrappe (seit 20.12.2026 der RouterOS-API über TLS).
3. Testusernetz auf der CRS309 anlegen, prüfen: DHCP, IPv4 über `.n0`,
   IPv6, Trennung zwischen zwei Einheiten, Rückweg.
4. VLAN 901 (Test-Mueller) umziehen: Router-Eintrag 7 auf RouterOS stellen,
   Antrag 3 neu ausrollen (bleibt `192.168.99.0/29`, neu mit IPv6).
5. Zugänge 9.EG.3 und 9.2OG.3 richtig in die Kern-API (siehe unten).
6. CT 509 erst stoppen, wenn alles auf der CRS309 läuft und die Kern-API die
   Konfiguration dort selbst schreibt (Stefan, 14.12.). Erledigt: gestoppt
   17.12., gelöscht 19.12.2026 (siehe unten).

## Umzug 17.12.2026 (einmalig von Hand)

Entscheid Stefan: kein Knopf, einmal von Hand.

1. Router 7 in der DB auf `art=routeros`, `routeros_switch=r9-wohnungen`, `lxc_id` leer.
2. Auf CT 509 `DELETE /vlans/901` (router-api), Trunk 901 aus `net0` entfernt.
3. Auf der CRS309 mit der Kern-API-Bibliothek eingerichtet: VLAN 901,
   `192.168.99.0/29`, Ausgang `100.64.99.90`, VRF `a3`, `2a02:16a:1400:f090::/64`.
4. Die UDM-Route auf `rosenweg: usernetze r9-wohnungen` umgestellt.
   Next Hop ist die SLAAC-Adresse der CRS309.
   Die CRS309 nimmt RA nur auf RW9-Clients an (Interface-Liste `rosenweg-ra`).
5. Test-CT in VLAN 901:
   - DHCP `.6`, Weg `192.168.99.1` → `100.64.99.1`, Ping ins Internet.
   - SLAAC aus `f090::/64`, Ping6 ins Internet.
6. CT 509 gestoppt (HA-Zustand `stopped`, kein Autostart).
7. 19.12.2026, Freigabe Stefan: CT 509 gesichert (PBS-Rosenweg,
   `backup/ct/509/2026-12-19T10:14:06Z`, geschützt), aus HA genommen und
   gelöscht. Er kommt nicht zurück. Haus 9 läuft nur noch über die CRS309
   (Router 7 in `isp_client_vlan_routers`); kein Router-Eintrag und kein
   Rollout (router-api, Pakete) bezieht CT 509 mehr ein.

Noch offen (Issue #430):
- Portfreigabe nur für IPv6 (Variante A, 01.01.2027) auf der CRS309 prüfen.

Erledigt (01.01.2027): Trennungstest zweier Einheiten mit gleichem Netz
(192.168.99.0 in VLAN 901 und 902) bestanden. Portfreigaben auf RouterOS auf der
CRS309 geprüft (IPv4 über .n0 und IPv6 direkt, nur aus den gewählten Häusern).

Erledigt: Wählbare VRFs für Router-CTs (router-api seit PR #495, am 01.01.2027
auf alle 14 Router-CTs ausgerollt; `/health` meldet `vrf-je-zuteilung`).

## Zugänge 9.EG.3 und 9.2OG.3

Stand 19.12.2026: Beide Einheiten haben `haus` = 9 und `einheit_nr`, je einen
Zugang auf der CRS309 (`sfp6-9.EG.3`, `sfp7-9.2OG.3`) und ihre Geräte als
Reservierungen in der Kern-API (mit MAC, damit auch in der MAC-Sperre des Ports).
`.n0` bleibt der Usernetz-Router der Technik. Das Testusernetz 901 gehört zu
Wohnung 57 (9.2OG.3).

| Einheit | Wohnung | `n` | Block | Reserviert |
|---|---|---|---|---|
| 9.EG.3 | 56 | 3 | `100.64.99.30`–`.39` | `.31` pve4 `94:c6:91:a3:f9:f1` (VXLAN-Unterlage zu MTRR9Core1) |
| 9.2OG.3 | 57 | 9 | `100.64.99.90`–`.99` | `.91` UDM Basel WAN3 `e4:38:83:23:25:6f`, `.92` MTRR9Core1 `78:9a:18:09:de:4b` (VXLAN), `.93` Keller-AP Juro `c2:3a:55:2d:3d:32` (TL-WR902AC, VXLAN-Endpunkt), `.99` UNAS Pro `0c:ea:14:ea:09:3a` |

Bereinigt am 19.12.2026:
- **UNAS:** Die Reservierung `.99` stand in der Kern-API, in UniFi war die feste
  Adresse aber ausgeschaltet (`use_fixedip: false`). Die UNAS bezog deshalb `.245`
  aus dem Pool. Wieder eingeschaltet, die UNAS ist seither auf `.99`. Die zweite
  UNAS-MAC `…:3b` (alter Eintrag `.94`, ausgeschaltet) ist der Anschluss im
  Juro-Netz und gehört nicht in den Block.
- **MTRR9Core1** sitzt auf `.92`. `.98` ist frei. UniFi zeigt in der Client-Liste
  bis zum nächsten Neuaufbau der Sitzung noch die Adresse vom Sitzungsbeginn
  (`.98`, bei der UNAS `.245`). Massgebend sind ARP und die feste Adresse.
- **rtr-pve2/rtr-pve3** (CT 151/152 im Juro-Cluster) hatten noch je eine
  Schnittstelle `gbt` in VLAN 99 mit zwei toten WireGuard-Tunneln (seit 14.12.
  ohne Handshake). Abgebaut samt Gegenstellen, siehe Juro #312.

Reservieren lässt sich auch eine belegte Adresse, wenn das Gerät, das sie gerade
benutzt, sie festhalten soll (Knopf «reservieren» mit fester MAC, Website #427).

## Offene Fragen

1. ~~IPv6-Präfix~~: entschieden 14.12., `/60` aus `:f000::/52` für die CRS309.
2. ~~Grösse~~: entschieden 14.12., frei aus dem Pool wie heute. Ein VRF je
   Einheit kann mehrere Usernetze enthalten.
3. **Einheitsnummer `n`:** Sie kommt aus `einheit_nr` der Wohnung, die erst
   teilweise erfasst ist (siehe Adressblock-Funktion).
4. **Ausfall:** CT 509 lief HA auf drei Knoten, die CRS309 ist ein einzelnes
   Gerät. Fällt sie aus, sind in R9 auch R9-Clients weg, also hängen die
   Usernetze ohnehin an ihr.
