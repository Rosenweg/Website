# IP-Zuordnung je Haus und Einheit

Stand 11. August 2026, gemessen an UniFi und der Objektverwaltung.

Die Einheit ist der Anker. Ihre Nummer bestimmt die Adressen auf **jeder**
Ebene — Hausnetz, Usernetz hinter dem Router, WireGuard. Wer die Einheit
kennt, kennt ihre Adressen überall, ohne irgendwo nachzuschlagen.

## Die drei Ebenen

| Ebene | IPv4 | IPv6 |
|---|---|---|
| Hausnetz (`.n0` Usernetz-Router/VRF-Interface, `.n1`–`.n9` frei) | `100.64.<VLAN>.<n·10>` – `.<n·10+9>` | `2a02:16a:1400:<HH><n>0::/64` |
| Usernetz hinter dem Router | `192.168.<VLAN>.<n·16>/28` | `2a02:16a:1400:<HH><n>1::/64` |
| WireGuard | über die UDM auf `.n0` (kein eigener IPv4) | `2a02:16a:1400:<HH><n>2::/64` |
| frei für Weiteres | — | 13 weitere `/64` im `/60` |

In IPv6 geht die Idee ohne Kompromiss auf: die Einheit bekommt ein `/60`,
und jede Ebene ein eigenes `/64` darin. In IPv4 ist der Platz zu klein für
eigene Netze je Ebene — dort verbindet die **Nummer** die Ebenen, nicht die
Adresse: derselbe Faktor `n` in jeder Formel.

## Häuser

| Haus | VLAN | Hausnetz | Usernetz-Pool | IPv6-Präfix | Einheiten | DHCP heute |
|---|---|---|---|---|---|---|
| RK | 9 | `100.64.9.0/24` | `192.168.9.0/24` | `2a02:16a:1400:1f00::/56` | 0 | `.6–.254` |
| RW1 | 19 | `100.64.19.0/24` | `192.168.19.0/24` | `2a02:16a:1400:0100::/56` | 9 | `.6–.254` |
| RW2 | 29 | `100.64.29.0/24` | `192.168.29.0/24` | `2a02:16a:1400:0200::/56` | 8 | `.200–.254` |
| RW4 | 49 | `100.64.49.0/24` | `192.168.49.0/24` | `2a02:16a:1400:0400::/56` | 7 | `.6–.254` |
| RW5 | 59 | `100.64.59.0/24` | `192.168.59.0/24` | `2a02:16a:1400:0500::/56` | 9 | `.6–.254` |
| RW6 | 69 | `100.64.69.0/24` | `192.168.69.0/24` | `2a02:16a:1400:0600::/56` | 7 | `.6–.254` |
| RW8 | 89 | `100.64.89.0/24` | `192.168.89.0/24` | `2a02:16a:1400:0800::/56` | 7 | `.6–.254` |
| RW9 | 99 | `100.64.99.0/24` | `192.168.99.0/24` | `2a02:16a:1400:0900::/56` | 9 | `.200–.254` |
| RW10 | 109 | `100.64.109.0/24` | `192.168.109.0/24` | `2a02:16a:1400:1000::/56` | 6 | `.6–.254` |
| RW12 | 129 | `100.64.129.0/24` | `192.168.129.0/24` | `2a02:16a:1400:1200::/56` | 6 | `.100–.254` |
| RW13 | 139 | `100.64.139.0/24` | `192.168.139.0/24` | `2a02:16a:1400:1300::/56` | 9 | `.200–.254` |
| RW14 | 149 | `100.64.149.0/24` | `192.168.149.0/24` | `2a02:16a:1400:1400::/56` | 1 | `.100–.254` |
| RW16 | 169 | `100.64.169.0/24` | `192.168.169.0/24` | `2a02:16a:1400:1600::/56` | 1 | `.100–.254` |
| RW17 | 179 | `100.64.179.0/24` | `192.168.179.0/24` | `2a02:16a:1400:1700::/56` | 10 | `.100–.254` |
| RW18 | 189 | `100.64.189.0/24` | `192.168.189.0/24` | `2a02:16a:1400:1800::/56` | 7 | `.100–.254` |

## Aufteilung im Hausnetz `100.64.<VLAN>.0/24`

| Bereich | Zweck |
|---|---|
| `.1` | Gateway (UniFi) |
| `.2`–`.8` | Infrastruktur |
| `.9` | Usernetze-Router (LXC) |
| `.10`–`.19` | Einheit 1 |
| `.20`–`.29` | Einheit 2 |
| `.30`–`.39` | Einheit 3 |
| `.40`–`.49` | Einheit 4 |
| `.50`–`.59` | Einheit 5 |
| `.60`–`.69` | Einheit 6 |
| `.70`–`.79` | Einheit 7 |
| `.80`–`.89` | Einheit 8 |
| `.90`–`.99` | Einheit 9 |
| `.100`–`.109` | Einheit 10 |
| `.110`–`.119` | Einheit 11 |
| `.120`–`.129` | Einheit 12 |
| `.130`–`.139` | Einheit 13 |
| `.140`–`.149` | Einheit 14 |
| `.150`–`.199` | frei — Reserve für Einheiten 15+ oder weitere Infrastruktur. Nur in RK (VLAN 9): Verwaltungsadressen der Access Points (siehe unten) |
| `.200`–`.254` | DHCP: Gäste, Handwerker, alles Flüchtige |

## DHCP: erledigt am 11. August 2026

Stefan hat die Bereiche in UniFi umgestellt — auf `.200` statt der
vorgeschlagenen `.150`. Das ist die bessere Wahl: die vierzehn Blöcke enden
bei `.149`, und `.150`–`.199` bleibt als Reserve.

| Haus-VLANs | DHCP |
|---|---|
| 14 von 15 | `.200`–`.254` |
| RK (VLAN 9) | **noch `.6`–`.254`** |

RK steht noch aus. Solange dort ab `.6` vergeben wird, sind die Blöcke in
diesem einen Netz nicht frei — `desktop-test` etwa hält `100.64.9.128`, was
in den Block von Einheit 12 fiele.

Die sieben festen Reservierungen aus dem Blockbereich brauchen weiterhin eine
neue Adresse. Welche es sind, steht in diesem Dokument nicht (die frühere Liste
fehlt); die festen Reservierungen sind in UniFi zu prüfen. Drei davon sind
Einheiten-Router, die unter der neuen Systematik ohnehin die erste Adresse ihres
Blocks bekommen.

## Ausgerechnet: Haus 13, Einheit 3

| Ebene | Adresse |
|---|---|
| Hausnetz | `100.64.139.30` – `.39` |
| Usernetz | `192.168.139.48/28` |
| IPv6 Einheit | `2a02:16a:1400:1330::/60` |
| — davon Hausnetz | `2a02:16a:1400:1330::/64` |
| — davon Usernetz | `2a02:16a:1400:1331::/64` |
| — davon WireGuard | `2a02:16a:1400:1332::/64` |

## Access Points ausser Haus: `100.65.<VLAN>.0/24`

Reserviert am 13. Dezember 2026 für Rosenweg-Access-Points im Tunnelbetrieb
(«Spezialrouter», z. B. der Testrouter – siehe `wg-control/testrouter/`).

| Bereich | Zweck |
|---|---|
| `100.65.0.0/24` | ausgenommen: `100.65.0.1` steht bei einigen UniFi-Geräten als zweiter Namensdienst. Ein Netz dazu gibt es in UniFi nicht (siehe unten) |
| `100.65.<VLAN>.0/24` | Netz dieses VLANs **hinter** einem Access Point ausser Haus, VLAN 1–254 |
| `100.65.<VLAN>.1` | der Access Point selbst: Gateway, DHCP, Namensdienst, Oberfläche `router.rosenweg` |
| `100.65.255.0/24` | Notfall-WLAN jedes Access Points («Rosenweg-Setup» offen, nur Oberfläche `100.65.255.1`, kein Weiterleiten; sendet nur ohne Uplink, ohne Tunnel oder bei ausgeschaltetem WLAN) |
| `fd10:501c:3a58:<VLAN>::/64` | dasselbe für IPv6 (privat, `255` = Notfall-WLAN), nur im Notbetrieb; in der Siedlung nicht geroutet |

Dieselbe VLAN-Nummer wie im Hausnetz: wer in der Siedlung in `100.64.99.0/24`
landet, landet am Access Point ausser Haus in `100.65.99.0/24`.

* **Alle solchen Access Points benutzen dieselben Netze.** Sie setzen jedes VLAN
  auf eine eigene Tunneladresse um (`192.168.2.x`, von wg-control vergeben); in
  der Siedlung ist `100.65.<VLAN>.x` nie zu sehen und wird dort nicht geroutet.
* **Bewusst nicht in `100.64.0.0/16`:** das ist das Hausnetz, genau das routen
  die Tunnel, und daran lesen Telefone und Laptops «im Haus» ab.
* **In der Siedlung selbst kommen in `100.65.0.0/16` keine Client-Netze dazu**
  (Stefan, 13. Dezember 2026) – nur so bleibt der Bereich an der Adresse erkennbar.
* Die Telefon-App erkennt einen solchen Access Point genau daran: Gateway
  `100.65.<VLAN>.1`, das zugleich Namensdienst ist.
* Access Points **in** der Siedlung (Betrieb «siedlung») brauchen nichts davon:
  sie reichen die VLANs durch, die Geräte bekommen ihre Hausnetz-Adresse.

## Verwaltungsadressen der Access Points: `100.64.9.150`–`.199`

Reserviert am 15. Dezember 2026. Jeder Rosenweg-Access-Point, der über die
API angemeldet ist, bekommt im Technik-Netz RK (VLAN 9) eine feste Adresse und
einen festen, eindeutigen Namen. Darüber erreicht man seine Oberfläche, auch
wenn er ausser Haus steht und die VLANs über den Tunnel durchreicht.

| Was | Wert |
|---|---|
| IPv4 | `100.64.9.150`–`100.64.9.199`, eine je Access Point, vergeben von der API (Seite «Access Points», `https://isp.rosenweg4303.ch/accesspoints.html`); belegte Adressen lässt sie aus |
| Gateway | `100.64.9.1` |
| IPv6 | eine feste Adresse aus dem `/64`, das VLAN 9 tatsächlich hat – derzeit `2a02:16a:1400:12::/64` (in der API: `AP_VERWALTUNG_PRAEFIX6`) |
| Name | `<name>.ap.rosenweg4303.ch`, öffentlich eingetragen (A und AAAA); die IPv4-Adresse ist nur im Rosenweg-Netz erreichbar |

Der Access Point trägt die Adresse fest ein (Feld `verwaltung` der Vorgabe),
er holt sie nicht per DHCP.

Stand in UniFi (abgefragt am 15. Dezember 2026):

* **DHCP in VLAN 9 vergibt noch `.6`–`.254`** (siehe oben), der Block liegt also
  mitten im DHCP-Bereich. Feste Reservierungen gibt es im Block keine; ein
  Gerät hielt zum Zeitpunkt der Abfrage eine DHCP-Adresse daraus
  (`100.64.9.174`). Der DHCP-Dienst prüft vor dem Vergeben, ob eine Adresse
  antwortet; sauber ist es erst, wenn der Bereich in UniFi um den Block
  gekürzt ist. Die API überspringt beim Zuteilen Adressen, die gerade belegt
  oder fest reserviert sind. Offen bleibt: ist ein Access Point länger aus,
  kann DHCP seine Adresse inzwischen einem anderen Gerät geben.
* **IPv6 in VLAN 9 kommt per Präfix-Delegation vom WAN.** Eine feste
  IPv6-Adresse gilt nur, solange das Präfix gleich bleibt; ändert es sich,
  müssen Vorgabe und AAAA-Eintrag nachgezogen werden. Das Präfix weicht von
  der Tabelle «Häuser» oben ab (dort für RK `2a02:16a:1400:1f00::/56`).

## Was es in UniFi wirklich gibt

Am 13. Dezember 2026 über die UniFi-API abgefragt (`rest/networkconf`,
35 Einträge; `rest/routing`: keine statischen Routen).

| VLAN | Name | Netz | Art |
|---|---|---|---|
| — | Inter-Building Network | `100.64.0.0/24` | Corporate |
| 2 | RK-Dienste | `100.64.2.0/24` | Corporate |
| 3 | RK-Technik | `100.64.3.0/24` | Corporate |
| 4 | Proxmox Sync | — | nur VLAN |
| 5 | Ceph Sync | — | nur VLAN |
| 6 | RK-OSPF | `100.64.6.0/26` | Corporate |
| 7 | RK-BGP | `100.64.6.64/26` | Corporate |
| 8 | Rosenweg-Guest | `192.168.2.0/24` | Guest |
| 9 | RK-Clients | `100.64.9.0/24` | Corporate |
| 19 | RW1-Clients | `100.64.19.0/24` | Corporate |
| 20 | RW2-Technik | `100.64.20.0/24` | Corporate |
| 29 | RW2-Clients | `100.64.29.0/24` | Corporate |
| 49 | RW4-Clients | `100.64.49.0/24` | Corporate |
| 59 | RW5-Clients | `100.64.59.0/24` | Corporate |
| 69 | RW6-Clients | `100.64.69.0/24` | Corporate |
| 89 | RW8-Clients | `100.64.89.0/24` | Corporate |
| 90 | RW9-Technik | `100.64.90.0/24` | Corporate |
| 91 | RW9-Dienste | `100.64.91.0/24` | Corporate |
| 92 | RW9-Kameras | `100.64.92.0/24` | Corporate |
| 99 | RW9-Clients | `100.64.99.0/24` | Corporate |
| 109 | RW10-Clients | `100.64.109.0/24` | Corporate |
| 129 | RW12-Clients | `100.64.129.0/24` | Corporate |
| 139 | RW13-Clients | `100.64.139.0/24` | Corporate |
| 149 | RW14-Clients | `100.64.149.0/24` | Corporate |
| 169 | RW16-Clients | `100.64.169.0/24` | Corporate |
| 179 | RW17-Clients | `100.64.179.0/24` | Corporate |
| 189 | RW18-Clients | `100.64.189.0/24` | Corporate |
| 901 | Test-Mueller | — | nur VLAN |
| 911 | MUELLER-911 | — | nur VLAN |
| 912 | MUELLER-912 | — | nur VLAN |
| 1301 | Test-Mueller-2 | — | nur VLAN |
| — | Rosenweg Wireguard Client | `192.168.9.0/24` | VPN der UDM |
| — | One-Click VPN | `192.168.14.0/24` | VPN der UDM |

Dazu die beiden WAN-Anschlüsse (Internet 1, Internet 2).

**Alle Netze der Anlage liegen in `100.64.0.0/16`.** In `100.65.0.0/16` und im
Rest von `100.64.0.0/10` kennt UniFi kein Netz und keine Route. Nicht geprüft
ist, was die Router hinter RK-OSPF und RK-BGP selbst ankündigen.

Das Gastnetz und das Tunnelnetz von wg-control (CT 113) heissen beide
`192.168.2.0/24`; siehe dazu `unifi.md`.

## Grenzen, die man kennen muss

**Rollen im Block (13.12.2026, Stefan):** `.n0` ist die Schnittstelle des
Usernetz-Routers für die Einheit und wird von der Technik vorgegeben. Der
WireGuard-Zugang ins Usernetz kommt von aussen über die UDM auf `.n0` und
braucht keine eigene Adresse. `.n1`–`.n9` reservieren die Bewohner selbst
(ISP › Mein Zugang). Frühere Fassung: `.n1` WireGuard, `.n2` WAN eigener
Router — verworfen. In IPv6 stellt sich die Frage nicht — dort hat jede Ebene
ihr eigenes `/64`.

**Einheit 10 bis 14 heissen in IPv6 `a` bis `e`.** Eine Hexstelle hat
16 Werte: eine für die Infrastruktur, eine für temporär, bleiben 14.

**Nicht jedes VLAN ist ein Haus.** RK-Dienste (2), RK-Technik (3), Guest (8),
RW2-Technik (20), RW9-Technik/Dienste/Kameras (90/91/92) liegen daneben und
bleiben ausserhalb dieser Systematik.
# Hergeleitete Einheiten

Regel: laufende Nummer von unten nach oben, innerhalb des Geschosses
links nach rechts. Der Geschossaufbau folgt aus den bekannten Stockwerken.

## Haus 6 — VLAN 69

*Beleg: 6.EG.1/2 sind 01/02; RW6-06 steht im 2. OG*

| Nr | bisher | neu | IPv4-Block | IPv6 |
|---|---|---|---|---|
| 1 | 6.EG.1 | **6.EG.1** | `100.64.69.10`–`.19` | `2a02:16a:1400:0610::/60` |
| 2 | 6.EG.2 | **6.EG.2** | `100.64.69.20`–`.29` | `2a02:16a:1400:0620::/60` |
| 3 | RW6-03 | **6.1OG.1** | `100.64.69.30`–`.39` | `2a02:16a:1400:0630::/60` |
| 4 | RW6-04 | **6.1OG.2** | `100.64.69.40`–`.49` | `2a02:16a:1400:0640::/60` |
| 5 | — (nicht vorhanden) | **6.2OG.1** | `100.64.69.50`–`.59` | `2a02:16a:1400:0650::/60` |
| 6 | RW6-06 | **6.2OG.2** | `100.64.69.60`–`.69` | `2a02:16a:1400:0660::/60` |

## Haus 8 — VLAN 89

*Beleg: 8.EG.2 ist 02; RW8-03 und -05 im 1. OG, RW8-06 im 2. OG*

| Nr | bisher | neu | IPv4-Block | IPv6 |
|---|---|---|---|---|
| 1 | RW8-01 | **8.EG.1** | `100.64.89.10`–`.19` | `2a02:16a:1400:0810::/60` |
| 2 | 8.EG.2 | **8.EG.2** | `100.64.89.20`–`.29` | `2a02:16a:1400:0820::/60` |
| 3 | RW8-03 | **8.1OG.1** | `100.64.89.30`–`.39` | `2a02:16a:1400:0830::/60` |
| 4 | RW8-04 | **8.1OG.2** | `100.64.89.40`–`.49` | `2a02:16a:1400:0840::/60` |
| 5 | RW8-05 | **8.1OG.3** | `100.64.89.50`–`.59` | `2a02:16a:1400:0850::/60` |
| 6 | RW8-06 | **8.2OG.1** | `100.64.89.60`–`.69` | `2a02:16a:1400:0860::/60` |
| 7 | RW8-07 | **8.2OG.2** | `100.64.89.70`–`.79` | `2a02:16a:1400:0870::/60` |

## Haus 13 — VLAN 139

*Beleg: 1305 steht im 1. OG — und 13.1OG.2 ist genau die fehlende Einheit*

| Nr | bisher | neu | IPv4-Block | IPv6 |
|---|---|---|---|---|
| 1 | 13.EG.1 | **13.EG.1** | `100.64.139.10`–`.19` | `2a02:16a:1400:1310::/60` |
| 2 | 13.EG.2 | **13.EG.2** | `100.64.139.20`–`.29` | `2a02:16a:1400:1320::/60` |
| 3 | 13.EG.3 | **13.EG.3** | `100.64.139.30`–`.39` | `2a02:16a:1400:1330::/60` |
| 4 | 13.1OG.1 | **13.1OG.1** | `100.64.139.40`–`.49` | `2a02:16a:1400:1340::/60` |
| 5 | 1305 | **13.1OG.2** | `100.64.139.50`–`.59` | `2a02:16a:1400:1350::/60` |
| 6 | 13.1OG.3 | **13.1OG.3** | `100.64.139.60`–`.69` | `2a02:16a:1400:1360::/60` |
| 7 | 13.2OG.1 | **13.2OG.1** | `100.64.139.70`–`.79` | `2a02:16a:1400:1370::/60` |
| 8 | 13.2OG.2 | **13.2OG.2** | `100.64.139.80`–`.89` | `2a02:16a:1400:1380::/60` |
| 9 | 13.2OG.3 | **13.2OG.3** | `100.64.139.90`–`.99` | `2a02:16a:1400:1390::/60` |

## Haus 14 — VLAN 149

*Beleg: 02/03 im EG, 04/05 im 1. OG, 06/07 im 2. OG — alle sechs belegt*

| Nr | bisher | neu | IPv4-Block | IPv6 |
|---|---|---|---|---|
| 1 | 14.EG.1 | **14.EG.1** | `100.64.149.10`–`.19` | `2a02:16a:1400:1410::/60` |
| 2 | 1402 | **14.EG.2** | `100.64.149.20`–`.29` | `2a02:16a:1400:1420::/60` |
| 3 | 1403 | **14.EG.3** | `100.64.149.30`–`.39` | `2a02:16a:1400:1430::/60` |
| 4 | 1404 | **14.1OG.1** | `100.64.149.40`–`.49` | `2a02:16a:1400:1440::/60` |
| 5 | 1405 | **14.1OG.2** | `100.64.149.50`–`.59` | `2a02:16a:1400:1450::/60` |
| 6 | 1406 | **14.2OG.1** | `100.64.149.60`–`.69` | `2a02:16a:1400:1460::/60` |
| 7 | 1407 | **14.2OG.2** | `100.64.149.70`–`.79` | `2a02:16a:1400:1470::/60` |

## Haus 16 — VLAN 169

*Beleg: 01/02 im EG, 03 im 1. OG, 16.1OG.2 ist 04, 05/06 im 2. OG*

| Nr | bisher | neu | IPv4-Block | IPv6 |
|---|---|---|---|---|
| 1 | 1601 | **16.EG.1** | `100.64.169.10`–`.19` | `2a02:16a:1400:1610::/60` |
| 2 | 1602 | **16.EG.2** | `100.64.169.20`–`.29` | `2a02:16a:1400:1620::/60` |
| 3 | 1603 | **16.1OG.1** | `100.64.169.30`–`.39` | `2a02:16a:1400:1630::/60` |
| 4 | 16.1OG.2 | **16.1OG.2** | `100.64.169.40`–`.49` | `2a02:16a:1400:1640::/60` |
| 5 | 1605 | **16.2OG.1** | `100.64.169.50`–`.59` | `2a02:16a:1400:1650::/60` |
| 6 | 1606 | **16.2OG.2** | `100.64.169.60`–`.69` | `2a02:16a:1400:1660::/60` |


# Offene Punkte

Der Entwurf steht, die Umsetzung wartet auf drei Entscheidungen und die Pläne.

## Vor dem Einbau zu klären

1. **Haus 4** — 2+2+2 (drei Geschosse) oder 3+3 (zwei Geschosse)? Beide passen
   zu den bekannten Stockwerken. Die Wertquoten (85/69 | 85/72 | 72/103) sprechen
   für 2+2+2: zweimal dieselbe Paarung übereinander, oben eine abweichende.
   Stefan hat bestätigt, dass die Stockwerke von RW4-02 und RW4-04 in der
   Objektverwaltung vertauscht sind — das ist zu korrigieren.
2. **Links oder rechts ist die `.1`?** Entscheidet bei jedem Geschoss mit zwei
   Einheiten, welche die `.1` bekommt. Betrifft die Häuser 2, 4, 6, 8, 14, 16.
3. **Zwei Zählrichtungen im Bestand.** Die Häuser 8, 13, 14, 16 zählen von unten,
   die Häuser 2 und 17 von oben (Beleg: `RW17-07 rechts 0.3` = Erdgeschoss,
   `RW2-07` = "Parterre links"). Das ist keine Unsauberkeit in den Daten,
   sondern zwei verschiedene Konventionen — die Richtung gehört je Haus
   festgehalten.

## Ohne Pläne nicht herleitbar

Häuser **1, 5, 6, 10, 12** — 37 Einheiten. Weder Name noch Stockwerk noch
Wertquote geben genug her. Bei Haus 6 fällt `RW6-04` mit Wertquote 12 (sonst 55)
aus dem Rahmen; bei 10 und 12 lassen sich `10.2OG.2` und `12.2OG.1` nicht in die
laufende Nummerierung einfügen, ohne eine bestehende Nummer doppelt zu belegen.

Ebenso offen: die vier Hobbyräume ohne Hauszuordnung (Objekt-IDs 58, 215, 216,
217).

## Datenlücken, die dabei aufgefallen sind

* `flaeche_m2` und `zimmer` sind bei **allen** Einheiten leer. Einziges
  Grössenmerkmal ist die Wertquote.
* `stockwerk` fehlt bei 53 von 112 Einheiten und steht sonst in fünf
  Schreibweisen ("Erdgeschoss" neben "Parterre links", "2. Obergeschoss" neben
  "2. OG rechts").
* Fünf Benennungsmuster nebeneinander: `9.EG.1`, `RW1-01`, `10.1`, `1305`,
  `Hobbyraum`.

## Reihenfolge der Umsetzung

1. DHCP-Bereiche in UniFi auf `.200–.254` — am 11. August 2026 für 14 von 15
   Haus-VLANs erledigt (siehe „DHCP: erledigt am 11. August 2026“); offen ist nur
   RK (VLAN 9). Voraussetzung für die Blöcke.
2. Einheiten umbenennen und `haus` + `einheit_nr` als feste Felder einführen.
3. IP-Zuordnung darauf aufsetzen: berechnete Vorgabe, gespeicherte Ausnahme.
