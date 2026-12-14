# Usernetze Haus 9 auf der CRS309 «r9-wohnungen»

Entwurf 14.12.2026. Entscheid Stefan: Die CRS309 `r9-wohnungen` (GBT, von der
Technik verwaltet) übernimmt die Usernetze von Haus 9 und ersetzt den LXC
`rw9-usernetze-router` (CT 509). Dabei wird gleich das Zielbild aus
[`ip-zuordnung.md`](ip-zuordnung.md) gebaut, nicht nur der heutige Stand nachgebaut.

## Heute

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

Pro Einheit `n` von Haus 9 (VLAN 99, 9 Einheiten):

| Ebene | Wert | Beispiel 9.2OG.3 (`n` = 9) |
|---|---|---|
| Ausgang im Hausnetz | `100.64.99.<n·10>` | `100.64.99.90` |
| Usernetz IPv4 | `192.168.99.<n·16>/28` | `192.168.99.144/28` |
| Usernetz IPv6 | ein `/64`, siehe offene Frage 1 | |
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
/ip address add address=192.168.99.<n·16+1>/28 interface=un-<vlan>
/ip pool add name=un-<vlan> ranges=192.168.99.<n·16+2>-192.168.99.<n·16+14>
/ip dhcp-server add name=un-<vlan> interface=un-<vlan> address-pool=un-<vlan> lease-time=12h
/ip dhcp-server network add address=192.168.99.<n·16>/28 gateway=192.168.99.<n·16+1> dns-server=192.168.99.<n·16+1>
# Ausgang: Default im VRF zeigt auf die UDM in main, Rückweg in main ins VRF
/ip route add routing-table=e<n> dst-address=0.0.0.0/0 gateway=100.64.99.1@main
/ip route add dst-address=192.168.99.<n·16>/28 gateway=un-<vlan>@e<n>
# eigene Ausgangsadresse der Einheit
/ip address add address=100.64.99.<n·10>/24 interface=<vlan99-interface>
/ip firewall nat add chain=srcnat src-address=192.168.99.<n·16>/28 action=src-nat to-addresses=100.64.99.<n·10>
```

IPv6 pro Usernetz: Adresse `::1` aus dem `/64` der Einheit, RA/SLAAC auf
`un-<vlan>`. Kein NAT. Eingehend wird nur `established,related` durchgelassen,
wie die UDM es für IPv4 macht. Die UDM routet das Präfix statisch auf die
CRS309 (Network-API).

DNS: Die CRS309 ist Forwarder (`/ip dns allow-remote-requests=yes`, nur aus
den Usernetzen erlaubt), mit `ad.rosenweg4303.ch` → 100.64.2.30 als statischem
Forward, wie heute in dnsmasq.

### Kern-API

`isp_client_vlan_routers` bekommt eine Art (`lxc` | `routeros`) und für
RouterOS Adresse und Konto. Statt PVE-Trunk und `router-api` arbeitet die
Kern-API dann mit der RouterOS-REST-API (`/rest/...`, HTTPS):

| Schritt heute (LXC) | Schritt RouterOS |
|---|---|
| PVE-Trunk `net0` um VLAN ergänzen | VLAN auf sfp8 anlegen |
| `POST /vlans` (Interface, dnsmasq, nft) | VRF, Adresse, Pool, DHCP, Routen, src-nat, IPv6, Firewall wie oben |
| `DELETE /vlans/:id` | dieselben Einträge über ihren Kommentar finden und löschen |

Alle Einträge tragen den Kommentar `rosenweg: un-<vlan>`. So findet die
Kern-API sie wieder, und Handarbeit bleibt unterscheidbar.

Konto: eigener RouterOS-Benutzer `rosenweg-api` in einer Gruppe nur mit
`read,write,api,rest-api`, Zugriff nur aus 100.64.2.0/24 (Kern-API). Das
Passwort liegt als Docker-Secret wie heute `router_api_token`.

## Umstellung

1. **Durchsatz messen:** iperf3 von einem Testgerät in einem Testusernetz über
   die CRS309 (NAT, später auch IPv6), Vergleich mit CT 509. Ziel ist mindestens
   die Leistung des Internetanschlusses pro Einheit.
2. Kern-API: RouterOS-Weg bauen, mit Tests gegen eine Attrappe der REST-API.
3. Testusernetz auf der CRS309 anlegen, prüfen: DHCP, IPv4 über `.n0`,
   IPv6, Trennung zwischen zwei Einheiten, Rückweg.
4. VLAN 901 (Test-Mueller) umziehen: Router-Eintrag 7 auf RouterOS stellen,
   Antrag 3 neu ausrollen; Subnetz nach Raster neu berechnen.
5. Zugänge 9.EG.3 und 9.2OG.3 richtig in die Kern-API (siehe unten).
6. CT 509 erst stoppen, wenn alles auf der CRS309 läuft und die Kern-API die
   Konfiguration dort selbst schreibt (Stefan, 14.12.). Danach eine Woche
   warten, löschen nur nach Freigabe; Doku `infrastruktur.md`/
   `systemuebersicht.md` nachführen.

## Zugänge 9.EG.3 und 9.2OG.3

Beide Einheiten nutzen ihren Hausblock schon, die Kern-API weiss davon nichts
(Stand 14.12.: `haus`/`einheit_nr` leer, kein `isp_subscribers`-Eintrag, keine
Reservierungen).

| Einheit | Wohnung | `n` | Block | Belegt |
|---|---|---|---|---|
| 9.EG.3 | 56 | 3 | `100.64.99.30`–`.39` | `.31` pve4 (VXLAN-Unterlage zu MTRR9Core1) |
| 9.2OG.3 | 57 | 9 | `100.64.99.90`–`.99` | `.93` UDM Basel WAN3, `.94` Ubiquiti 0c:ea:14:ea:09:3a, `.98` MTRR9Core1 (VXLAN) |

Zu tun: `haus` = 9 und `einheit_nr` setzen, je einen Zugang anlegen und die
belegten Adressen als Reservierungen (mit MAC) eintragen, über die Kern-API,
nicht direkt in der Datenbank. `.n0` bleibt der Usernetz-Router der Technik.
Das Testusernetz 901 gehört zu Wohnung 57 (9.2OG.3).

## Offene Fragen

1. **IPv6-Präfix des Usernetzes:** `ip-zuordnung.md` sieht
   `2a02:16a:1400:09<n>1::/64` aus dem Haus-`/56` vor. Am 08.12. ist für
   Client-Router entschieden worden: je ein `/60` aus `2a02:16a:1400:f000::/52`,
   statisch geroutet. Welches gilt für die Usernetze?
2. **`/28` fest oder wählbar?** Heute kann der Antrag `/24` bis `/30` wünschen.
   Das Raster `n·16` passt nur für `/28` pro Einheit. Mehrere Usernetze pro
   Einheit hätten so keinen Platz.
3. **Einheitsnummer `n`:** Sie kommt aus `einheit_nr` der Wohnung, die erst
   teilweise erfasst ist (siehe Adressblock-Funktion).
4. **Ausfall:** CT 509 läuft HA auf drei Knoten, die CRS309 ist ein einzelnes
   Gerät. Fällt sie aus, sind in R9 auch R9-Clients weg, also hängen die
   Usernetze ohnehin an ihr.
