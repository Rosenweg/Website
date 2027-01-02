# Usernetze mit VXLAN (Entwurf)

Entwurf 18.12.2026. Entscheid Stefan: Neben dem heutigen Usernetz (ein GBT-VLAN,
geroutet vom Usernetz-Router) kann eine Wohnung im ISP-Portal ein Usernetz der Art
**VXLAN** beantragen. Das Netz ist wie heute an Ports und per WLAN-Passwort (PPSK)
im Rosenweg verfügbar. Der Usernetz-Router legt in einem eigenen VRF des VXLANs eine Brücke
zwischen diesem VLAN und einem VXLAN an, dessen Gegenstellen die Wohnung selbst angibt.

**Fest ist nur die Brücke VXLAN ↔ Rosenweg-VLAN** (Entscheid Stefan 18.12.).
Alles andere am VXLAN bestimmt seine Besitzerin (eine Wohnung oder die Technik):
VNI, Port, Quelladresse, Gegenstellen, Unterlage, MTU und Lernen. Auch Adressen
und Routing im Netz gehören ihr.

Leitziel (Stefan 18.12.): das dynamischste Netz mit der grösstmöglichen Sicherheit.
Bewohner werden nicht unnötig eingeschränkt. Was die Plattform absichern kann, sichert
sie ab, mit sicherer Vorgabe; Lockerungen sind bewusst wählbar.

**Zustimmung:** Betrifft ein Antrag eine andere Partei, braucht es deren OK
(siehe «Zustimmung»). Eine Wohnung ist eine Partei. Der Router macht in diesem Netz kein Gateway, kein DHCP und kein NAT.
Das gilt für **alle Usernetz-Router**: die LXC-Router mit `router-api`
(CT 500–518) und die CRS309 `r9-wohnungen` (RouterOS).

Umsetzung: PR #423 (noch nicht ausgerollt, auf Hardware ungetestet).

## Anlass

Juro (Wohnungen 56 und 57) hat zwei Shelly Pro 1PM in der UV, die die Leitungen
in die Keller R92OG und R9EG messen. Früher lagen sie per Kabel in den Juro-VLANs
913 und 914, die damals durch das GBT liefen. Diese VLANs sind aus dem GBT
entfernt. Seither sind die Shellys offline. Juro betreibt schon einen VXLAN-Tunnel
(VNI 900) zwischen MTRR9Core1 (`100.64.99.92`), pve4 (`100.64.99.31`) und dem
Keller-AP (`100.64.99.93`). Statt die Juro-VLANs wieder ins GBT zu holen, soll ein
Usernetz die Shellys per VXLAN zu Juro bringen. Das GBT sieht dabei nur das
Usernetz-VLAN.

## Bild

```
Port/WLAN im Rosenweg ── GBT-VLAN des Usernetzes ── Brücke auf dem Usernetz-Router ══ VXLAN ══ Gegenstellen
                         (vlan-only in UniFi)        (eigenes VRF je VXLAN, ohne IP)          (vom Bewohner angegeben)
```

## Antrag

Neue Felder im Netz-Antrag, neben dem heutigen `kind subnet`:

| Feld | Vorgabe | Bemerkung |
|---|---|---|
| `art` | `vlan` (heute) \| `vxlan` | |
| `vni` | frei, 1–16777215 | Die Kern-API prüft nur, dass die VNI auf diesem Router nicht schon vergeben ist. Ist sie belegt, lehnt sie mit «VNI auf diesem Router belegt» ab, ohne zu nennen, wer sie hat; Formular und Antwort schlagen die nächste freie vor (Stefan 18.12.). Die Gerätenamen (`vx<vni>`, `br-vx<vni>`, `vrf-vx<vni>`, `wg-vx<vni>`) hängen an der VNI. |
| `port` | 4789 (`klar`), 51820 (`wireguard`) | UDP-Zielport der Unterlage, bei `wireguard` der Port von WireGuard (siehe «Unterlage»). Quelle und Port zusammen sind je Router eindeutig (siehe «Gegenstellen»). |
| `unterlage` | `wireguard` | `wireguard`: VXLAN läuft verschlüsselt über WireGuard (siehe «Unterlage»). `klar`: VXLAN direkt über das Hausnetz, bewusst gewählt. |
| `quelle` | `.n0` der Einheit | jede Adresse aus dem eigenen Hausblock (`100.64.<VLAN>.<n·10>`–`.<n·10+9>`), die nicht anderweitig belegt ist |
| `gegenstellen` | Liste von IPv4-Adressen im Rosenweg, bei `wireguard` je mit öffentlichem Schlüssel | siehe «Gegenstellen» und «Zustimmung» |
| `mtu` | 1500 | MTU von VXLAN und Brücke |
| `vlans` | das Usernetz-VLAN selbst, ungetaggt | Liste der Rosenweg-VLANs, die das VXLAN trägt, je mit Lage innen (siehe «Weitere VLANs») |
| `lernen` | aus | aus: nur Flut-Einträge je Gegenstelle (Kopf-Replikation); an: MAC-Lernen aus der Unterlage |
| WLAN-Passwort | wie heute | PPSK im WLAN «Rosenweg», zeigt auf das Usernetz-VLAN (`api/lib/wlan-ppsk.js`) |

Das Usernetz-VLAN, die Portfreigaben und das WLAN-Passwort laufen wie bei
`art = vlan`. Neu ist nur die Brücke auf dem Router. Änderungen an VXLAN-Feldern
richtet die Kern-API sofort auf dem Router ein, wie heute den VRF-Wechsel.

## Weitere VLANs

Ein VXLAN kann mehrere Netze der Wohnung tragen, nicht nur das eigene Usernetz-VLAN.

- Eintragen lassen sich nur Rosenweg-VLANs, die **eigenen Netzen der Wohnung**
  zugeordnet sind, die gerade einträgt. Das prüft die Kern-API. Fremde VLANs, GBT-Hausnetze und
  Infrastruktur-VLANs gehen nicht.
- Je VLAN wählt die Wohnung die Lage im VXLAN:
  - `untagged`: höchstens ein VLAN je VXLAN.
  - `tag <id>`: frei wählbare innere VLAN-ID von 1 bis 4094. Sie darf gleich der Rosenweg-ID
    sein oder abweichen, zum Beispiel Rosenweg 901 → innen 913. Jede innere ID nur einmal
    je VXLAN.
- Ein Rosenweg-VLAN hängt höchstens an einem VXLAN.
- Eine Wohnung ist eine Partei (Stefan 18.12.): Wer dort wohnt, hängt alle Netze der
  Wohnung ein und nimmt sie heraus, ohne Zustimmung, auch Netze von Mitbewohnern
  (z.B. WG). Es zählen nur Bewohner (Mieter, Mitbewohner, selbst bewohnende
  Eigentümer), nicht ein Eigentümer, der nicht dort wohnt (wie beim VRF-Beitritt).
- Ein Netz im VXLAN ist reine Schicht 2: Der Router ist darin kein Gateway, kein
  DHCP und kein NAT. Hängt eine Wohnung ein bestehendes, geroutetes Usernetz ein,
  verliert es beim Einhängen Gateway, DHCP und NAT im Einheits-VRF. Nimmt sie es
  wieder heraus, bekommt es sie zurück. Das Formular zeigt das vor dem Speichern an.
- Netze anderer Wohnungen kommen nur über ein geteiltes VXLAN dazu (siehe «Geteilte VXLANs»).
- Auf dem Router wird die Brücke VLAN-fähig. Jedes Rosenweg-VLAN wird als Port mit
  seiner inneren ID eingehängt, ungetaggt dort, wo es im GBT ankommt. Das VXLAN ist
  Mitglied aller inneren IDs, getaggt bzw. als PVID für `untagged`.

```
# LXC: VLAN-fähige Brücke
ip link add br-vx<vni> type bridge vlan_filtering 1
ip link set eth0.<vlan> master br-vx<vni>
bridge vlan add dev eth0.<vlan> vid <innen> pvid untagged
bridge vlan add dev vx<vni> vid <innen> [pvid untagged]   # untagged nur beim einen VLAN
bridge vlan del dev eth0.<vlan> vid 1; bridge vlan del dev vx<vni> vid 1
```

RouterOS: `/interface bridge` mit `vlan-filtering=yes`, `bridge port`
`un-<vlan>` mit `pvid=<innen>`, `/interface bridge vlan` mit `tagged=vx-<vni>`
bzw. `untagged=vx-<vni>`.

## Geteilte VXLANs

Ein VXLAN kann Netze **mehrerer Wohnungen** tragen. Beispiel: Juro mit den Wohnungen
56 (9.EG.3) und 57 (9.2OG.3).

- Das VXLAN ist ein **eigenes Objekt** mit einer Besitzerin: einer Wohnung oder der
  Technik. Sie legt Quelle, VNI, Port, Unterlage, MTU, Lernen und Gegenstellen fest.
  Teilnehmerinnen beantragen Änderungen daran, die Besitzerin bewilligt.
- Die Besitzerin lädt weitere Wohnungen ein. Eine eingeladene Wohnung nimmt an und
  hängt danach eigene Netze an. Jede Wohnung wählt nur aus ihren eigenen Netzen und
  kann sie jederzeit wieder herausnehmen.
- Eine Einladung lässt sich zurückziehen. Dabei fallen die Netze dieser Wohnung aus dem VXLAN.
- Innere VLAN-IDs sind im ganzen VXLAN eindeutig, über alle Wohnungen hinweg.
- Jedes VXLAN bekommt ein **eigenes VRF** (`vx<vni>`), nicht das einer Einheit.
  Sonst gehörte es faktisch einer Wohnung allein. Die Brücke hat heute keine
  IP-Adresse. Das VRF hält sie trotzdem sauber getrennt und lässt später L3 im VXLAN zu,
  ohne Einheits-VRFs zu berühren.
- Gegenstellen-Vorschläge kommen aus den Hausblöcken aller beteiligten Wohnungen.
- Wird eine Wohnung gekündigt oder fällt sie aus der Kern-API, nimmt der Router ihre Netze heraus. Gehört ihr das VXLAN, wird es erst gelöscht, wenn keine andere Wohnung mehr daran hängt. Vorher übernimmt eine andere Wohnung den Besitz; sie muss die Übergabe annehmen. Ein VXLAN der Technik bleibt bestehen.

Datenmodell (Vorschlag): `isp_vxlans` (Besitz `wohnung` oder `technik` ausdrücklich,
nie als leeres Feld; Besitzer-Wohnung, Router, VNI, Port, Quelle,
MTU, Lernen), `isp_vxlan_gegenstellen`, `isp_vxlan_wohnungen` (Einladung, Annahme)
und im Netz-Antrag `vxlan_id` und `vxlan_innen` (`untagged` oder Tag).

## Formular

Keine freie Eingabe von VLAN-Nummern (Stefan 18.12.).

- **Netze:** Tabelle aller Netze der Wohnung (Name, Rosenweg-VLAN, Port/WLAN).
  - Je Zeile ein Häkchen «im VXLAN».
  - Netze, die schon an einem anderen VXLAN hängen, sind ausgegraut, mit Hinweis wo.
- **Lage innen:** je Zeile ein Auswahlknopf «ungetaggt» (nur einmal wählbar) oder
  das Zahlenfeld «Tag innen», vorbelegt mit der Rosenweg-ID. Doppelte IDs markiert das
  Formular sofort.
- **Gegenstellen:** Liste mit Vorschlägen aus den belegten Adressen des eigenen
  Hausblocks und der Blöcke angenommener Teilnehmerinnen (Reservierungen mit Namen).
  Freie Eingabe im Rosenweg ist zusätzlich möglich. Das Formular zeigt je Gegenstelle,
  ob eine Zustimmung nötig ist und von wem.
- **Geroutete Netze:** Zeile mit Hinweis «verliert Gateway, DHCP und NAT, bekommt sie
  beim Herausnehmen zurück».
- **Quelle:** Dropdown mit den freien Adressen des eigenen Hausblocks, vorbelegt
  mit `.n0`.
- **VNI, Port, MTU, Lernen:** Felder mit Vorgabe, eingeklappt unter «Erweitert».

## ISP-Admin

Im ISP-Admin (`isp-admin`) legt die Technik VXLAN-Netze als **direkte Einträge** an
und ändert sie dort, ohne Antrag und ohne Freigabeschritt. Was die Technik selbst
einträgt, gilt als von ihr bewilligt. Die Zustimmung betroffener Wohnungen braucht es
trotzdem. Es gelten dieselben Felder.
Die Kern-API richtet den Eintrag sofort auf dem Router ein. Für Bewohner bleibt der Weg
über den Netz-Antrag in «Mein Zugang».

## Gegenstellen

- **Nur Adressen im Rosenweg** (`100.64.0.0/10`), auch ausserhalb des eigenen
  Hausblocks. Gegenstellen im Internet gibt es von ISP-Seite her nicht (Entscheid
  Stefan 18.12.).
- Gegenstellen ausserhalb des eigenen Blocks brauchen eine Zustimmung (siehe
  «Zustimmung»). Bis dahin gibt der Router sie nicht frei; der Rest des VXLANs läuft.
- Die Liste ist zugleich die Freigabe: Die Firewall des Routers lässt auf
  `quelle`/`port` nur UDP von den eingetragenen Gegenstellen zu. Alles andere
  verwirft sie. Wer nicht in der Liste steht, kommt nicht ins Netz.
- **Quelle und Port sind je VXLAN eindeutig.** Die Firewall sieht die VNI nicht.
  Teilten sich zwei VXLANs Quelle und Port, verwürfe die Drop-Regel des einen die
  Gegenstellen des anderen. Ausserdem könnte jede freigegebene Gegenstelle mit einer
  fremden VNI in das andere VXLAN senden. Ein zweites VXLAN braucht darum eine andere
  Quelle oder einen anderen Port. Das prüft die Kern-API.
- **Die Firewall prüft keine Zieladresse** (Umsetzung PR #423, zweite Durchsicht).
  VXLAN und WireGuard lauschen auf allen Adressen des Routers (Linux: ein Socket je
  Port, er unterscheidet nur die VNI). Ein Filter auf `quelle` liesse Rahmen an die
  Hauptadresse, eine `.n0` oder die Transferadresse durch. Darum:
  - CT: `iifname "eth0" udp dport <port> @vni ip saddr { <gegenstellen> } accept`
    (nur aus der Unterlage), sonst `udp dport <port> drop` auf jeder Schnittstelle,
    beides ohne Zieladresse. Der Socket nimmt auch aus den Usernetzen (`eth0.<vlan>`)
    an, darum verwirft der Drop überall. Bei `wireguard` zusätzlich
    `udp dport 4789 drop` für alles, was nicht aus `wg-vx<vni>` kommt.
  - RouterOS sieht die VNI nicht: Der Port ist dort je Router eindeutig, auch bei
    `klar` und auf verschiedenen Quellen. Ein klares VXLAN auf 4789 und WireGuard auf
    demselben Router schliessen sich aus (VXLAN im Tunnel läuft auf 4789). Annehmen
    nur mit `in-interface` = Hausnetz-Schnittstelle.
  - **Höchstens ein VXLAN mit WireGuard je RouterOS-Router**, bis die Hardware geprüft
    ist: Alle VXLANs im Tunnel liefen auf 4789, und RouterOS filtert keine VNI. Ein Peer
    des einen VXLANs könnte über seinen Tunnel in ein anderes senden.
  - **Gesperrte Ports:** UDP-Ports, auf denen ein Router selbst Dienste anbietet, sind
    nie VXLAN- oder WireGuard-Port, sonst verwürfe der Drop den Dienst: 53 (DNS),
    67/68 (DHCP), 69, 123 (NTP), 161/162, 500/4500, 514, 546/547 (DHCPv6), 1194
    (OpenVPN), 1701, 1900, 2000 (Bandbreitentest), 3799 (RADIUS-CoA), 5353, 5678 und
    20561 (RouterOS). Auf RouterOS prüft das Einrichten zusätzlich die Ports fremder
    WireGuard-Schnittstellen und eingeschalteter Dienste (`/ip/service`). Es ist eine gezielte Liste, kein pauschales
    «unter 1024». TCP-Dienste wie SSH oder `router-api` trifft der UDP-Filter nicht.
  - Die Regeln stehen, bevor das VXLAN hochfährt.
- Bei `unterlage = klar` prüft die Freigabe nur die Absenderadresse. Wer im Hausnetz
  hängt, kann sie fälschen und Rahmen ins VXLAN einspielen. Darum ist `wireguard` die
  Vorgabe (siehe «Unterlage»).
- Der Router selbst ist keine Gegenstelle.
- Unterlage ist das Hausnetz (Tabelle `main`). Nur die Brücke liegt im VRF des VXLANs.
- Ohne `lernen` geht Flut-Verkehr (Broadcast, unbekannte Ziele) als Kopie an jede
  Gegenstelle. Eine Multicast-Unterlage gibt es nicht.

## Zustimmung

Betrifft ein Antrag eine andere Partei, braucht es ihr OK, mindestens das der Partei,
die nicht beantragt hat (Entscheid Stefan 18.12.).

| Fall | Wer stimmt zu |
|---|---|
| Netz derselben Wohnung | niemand (eine Wohnung ist eine Partei) |
| Netz einer anderen Wohnung | nur über ein geteiltes VXLAN (Einladung, siehe unten) |
| Gegenstelle im Hausblock einer anderen Wohnung | diese Wohnung |
| Gegenstelle ausserhalb aller Wohnungsblöcke (Infrastruktur) | die Technik; siehe unten |
| Wohnung als Teilnehmerin (Einladung) | die eingeladene Wohnung, oder die Technik im ISP-Admin für sie (mit Vermerk, Entscheid 01.01.2027) |
| Besitzübergabe an eine andere Wohnung | die neue Besitzerin |

- Die eigene `.n0` gehört zum Block der Wohnung. Als Quelle löst sie nichts aus; als
  Gegenstelle ist sie gesperrt (der Router ist nie Gegenstelle).
- **Adressen ausserhalb aller Wohnungsblöcke:** Die Technik bewilligt den Antrag und
  wird damit **Besitzerin des ganzen VXLANs**. Die beantragende Wohnung wird
  angenommene Teilnehmerin, ihre Netze bleiben im VXLAN. Lehnt die Technik ab, bleibt
  die Wohnung Besitzerin, und die Gegenstelle wird nicht freigegeben.
- Was noch wartet, sieht die betroffene Partei in «Mein Zugang» bzw. die Technik im
  ISP-Admin. Eine Zustimmung lässt sich zurückziehen; dann fällt die Gegenstelle wieder
  heraus. Eine Wohnung nimmt ihre Netze jederzeit selbst heraus oder tritt aus.
- Zustimmen kann nur, wer in der betroffenen Wohnung wohnt. **Ausnahme ISP-Admin**
  (Entscheid Stefan 18.12.): Die Technik darf im ISP-Admin direkt für eine Wohnung
  handeln (anlegen, Netze einhängen, Gegenstellen im Block der Wohnung freigeben),
  ohne Zustimmung, aber mit Vermerk. Die Wohnung sieht in «Mein Zugang» am VXLAN und
  am betroffenen Netz, was die Technik wann geändert hat, und kann ihre Netze
  jederzeit selbst herausnehmen bzw. Zustimmungen zurückziehen. Die Rolle der Technik
  gilt nur im ausdrücklichen ISP-Admin-Weg, nie still, wenn eine Person mit
  Technik-Rechten in «Mein Zugang» als Bewohnerin handelt.
- Besitzwechsel: Gegenstellen im Block der bisherigen Besitzerin gelten danach als von
  ihr bewilligt (widerrufbar; tritt sie aus, warten sie wieder). Gegenstellen im Block
  der neuen Besitzerin brauchen keine fremde Zustimmung mehr. Bekommt eine Gegenstelle
  mit fremder Zustimmung einen neuen Schlüssel, wartet sie wieder.
- Wird eine Wohnung gelöscht, warten Gegenstellen in ihrem Block auf die Technik. Die
  Gegenstellen, denen sie zugestimmt hat, fallen weg. Die betroffenen VXLANs werden
  sofort abgeglichen. Ändert sich ein Hausblock, bestimmt die Kern-API die
  Zuständigkeit aller Gegenstellen neu. Liegt die Quelle nicht mehr im Block der
  Besitzerin, kommt deren `.n0` (wenn frei); der Abgleich baut die alte Quelle ab.
  Sonst wird das VXLAN angehalten (nichts auf dem Router), bis die Besitzerin eine
  neue Quelle wählt. Beides mit Vermerk.
- Freigaben der Technik für eine Wohnung sieht diese auch dann unter «Zustimmungen»,
  wenn sie am VXLAN nicht beteiligt ist, und kann sie dort zurückziehen.
- Je VXLAN und Wohnung sind höchstens 5 Änderungsanträge offen.
- Vorschläge und Formulare zeigen Reservierungen einer Wohnung erst, wenn sie
  angenommen hat.

## Unterlage

- **`wireguard` (Vorgabe):** Der Router hat je VXLAN eine WireGuard-Schnittstelle
  `wg-vx<vni>` auf `quelle`/`port`. Den Schlüssel erzeugt der Router; das Portal zeigt
  nur den öffentlichen. Je Gegenstelle trägt die Besitzerin deren öffentlichen
  Schlüssel ein. Das VXLAN läuft über ein Transfernetz in diesem Tunnel, das die
  Kern-API je VXLAN vergibt (Vorschlag: ein `/24` aus `100.127.0.0/16`, Router `.1`).
  Ohne gültigen Schlüssel kommt niemand ins VXLAN, auch nicht mit gefälschter Adresse.
- **`klar`:** VXLAN direkt über das Hausnetz, wie bei Juro (VNI 900). Nur bewusst
  wählbar, mit Hinweis auf die fälschbare Absenderadresse.
- Bei `wireguard` sinkt die nutzbare MTU um 80 Byte (aussen 1420). Innen 1500 geht
  dann nur mit Fragmentierung; Vorgabe innen für `wireguard`: 1370.
- **Quelle bei `wireguard`:** die Adresse, die die Gegenstellen als WireGuard-Endpunkt
  eintragen (veröffentlichter Endpunkt). Der Router antwortet unter Umständen von seiner
  Hauptadresse (die Quelle ist `noprefixroute`), und WireGuard folgt dem Absender
  (Roaming). Darum lässt die Firewall den WireGuard-Port von den Gegenstellen an jede
  Adresse des Routers zu; WireGuard prüft jeden Rahmen ohnehin mit dem Schlüssel.
  Eine Routing-Regel mit `fwmark` und `src <quelle>` wäre die Alternative; sie
  vertrüge sich schlechter mit den VRFs und brächte keine zusätzliche Sicherheit.
- Port bei `wireguard` (Umsetzung PR #423): WireGuard und VXLAN lauschen unter Linux
  und RouterOS auf allen Adressen des Routers. Darum ist `port` der Port von WireGuard
  (Vorgabe 51820, nie 4789) und je Router nur einmal vergeben; im Tunnel läuft VXLAN
  immer auf 4789. Peers: Endpunkt `<gegenstelle>:<port>`, `allowed-ips <transfer>/32`,
  Keepalive 25 s; die Gegenstelle lauscht also auf demselben Port.
- Aus dem Tunnel nimmt der Router nur VXLAN an seine Transferadresse an (im CT auch nur
  mit der eigenen VNI) und leitet nichts weiter.
- Auf der CRS309 geprüft (Hardware-Test #429, siehe «RouterOS»). Im CT (`router-api`)
  noch offen: WireGuard und VXLAN über WireGuard, Durchsatz.

## Router

### LXC (`router-api`)

Je Usernetz der Art `vxlan`:

```
ip link add vx<vni> type vxlan id <vni> local <quelle> dstport <port> [nolearning] mtu <mtu>
bridge fdb append 00:00:00:00:00:00 dev vx<vni> dst <gegenstelle>   # je Gegenstelle
ip link add br-vx<vni> type bridge vlan_filtering 1   # siehe «Weitere VLANs»
ip link set eth0.<vlan> master br-vx<vni>
ip link set vx<vni> master br-vx<vni>
ip link add vrf-vx<vni> type vrf table <2000+…>  # eigenes VRF je VXLAN
ip link set br-vx<vni> master vrf-vx<vni>      # keine Adresse, kein dnsmasq, kein NAT
# quelle ≠ .n0: als Zusatzadresse auf eth0 (noprefixroute), wie die .n0
# nft (vor dem Hochfahren): udp dport <port> @th,96,24 <vni> ip saddr { <gegenstellen> } accept,
#      sonst udp dport <port> drop - ohne ip daddr (siehe «Gegenstellen»)
```

- Muster wie die Rolle `pve-vxlan` bei Juro: VXLAN ohne `remote`, Flut-Einträge
  je Gegenstelle, fremde Flut-Einträge räumt der Abgleich weg.
- Der Zustand kommt in `/etc/rosenweg-router-api/vlans/<vlan>.json`
  (`art`, `vni`, `port`, `quelle`, `gegenstellen`, `mtu`, `lernen`). Beim Start stellt `router-api`
  den Zustand wieder her. `DELETE /vlans/<vlan>` nimmt das VLAN aus der Brücke; mit dem letzten VLAN räumt es `vx<vni>` und
  `br-vx<vni>` mit ab.
- Neue Endpunkte sind nicht nötig, `POST /vlans` bekommt die zusätzlichen Felder.
- Beim Ausrollen prüfen:
  - Das Modul `vxlan` ist auf allen PVE-Hosts geladen.
  - Der PVE-Filter auf `net0` lässt UDP 4789 bzw. den Port des VXLANs zu, bei
    `wireguard` den WireGuard-Port (Vorgabe 51820).

### RouterOS (CRS309 `r9-wohnungen`)

```
/interface vxlan add name=vx-<vni> vni=<vni> port=<port> local-address=<quelle> mtu=<mtu> learning=<lernen> comment="rosenweg: vx-<vni>"
/interface vxlan vteps add interface=vx-<vni> remote-ip=<gegenstelle> comment="rosenweg: vx-<vni>"
/interface bridge add name=br-vx<vni> comment="rosenweg: vx-<vni>"
/interface bridge port add bridge=br-vx<vni> interface=un-<vlan> comment="rosenweg: un-<vlan>"
/interface bridge port add bridge=br-vx<vni> interface=vx-<vni> comment="rosenweg: vx-<vni>"
/ip vrf add name=vx<vni> interfaces=br-vx<vni> comment="rosenweg: vx-<vni>"   # eigenes VRF, ohne Adresse, Pool und DHCP
/ip firewall filter add chain=input protocol=udp dst-port=<port> src-address-list=vx-<vni>-gegenstellen action=accept comment="rosenweg: vx-<vni>"
/ip firewall filter add chain=input protocol=udp dst-port=<port> action=drop comment="rosenweg: vx-<vni>"
# wireguard zusätzlich: in-interface=wg-vx<vni> dst-address=<transfer .1> dst-port=4789 accept,
#   dst-port=4789 drop, in-interface=wg-vx<vni> drop; welche Quelle ein VXLAN braucht,
#   steht in der Adressliste vx-<vni>-quelle
```

- **Hardware-Test #429** (CRS309, RouterOS 7.22, 2 × 800 MHz, 01.01.2027): ein Test-VXLAN
  mit einer Linux-Gegenstelle und einem Client im Usernetz, zuerst `klar`, dann `wireguard`.

  | Prüfung | Ergebnis |
  |---|---|
  | Brücke im VRF, `local-address` in `main` | geht, L2 durch in beide Richtungen |
  | Eingangsfilter | UDP von Adressen ausserhalb der Gegenstellen wird verworfen, auch bei `wireguard` an 4789 und am WireGuard-Port |
  | VNI-Trennung | eine fremde VNI von einer freigegebenen Gegenstelle kommt nicht ins VXLAN |
  | Feldnamen der REST-API | alle wie erwartet (`/console/inspect`) |
  | Durchsatz `klar` | etwa 235 Mbit/s bei rund 91 % CPU; 150 Mbit/s bei 55–75 % |
  | Durchsatz `wireguard` | 50 Mbit/s bei rund 45 % CPU, 80 Mbit/s bei bis 77 % CPU; Grenze also etwa 80–90 Mbit/s für alle verschlüsselten VXLANs zusammen |
  | MTU `wireguard` 1370 | innen 1370 mit DF geht durch, es wird nicht fragmentiert |
  | MTU `klar` 1500 | siehe «MTU»: mit DF gehen innen nur 1450 durch |
  | Roaming `wireguard` | wechselt die Gegenstelle ihren Port, folgt der Router sofort; eine andere Adresse weist der Filter ab (gewollt) |

  Alles läuft über dieselbe CPU wie die gerouteten Usernetze. Mehrere gleichzeitig
  ausgelastete VXLANs bremsen darum auch diese.
- Reihenfolge beim Einrichten mit `wireguard`: RouterOS lehnt eine Filterregel für eine
  Schnittstelle ab, die es noch nicht gibt. Darum zuerst die Regeln ohne `wg-vx<vni>`,
  dann die Schnittstelle, dann deren Regeln, erst danach Transferadresse und Peers (PR #548).
- **Bandbreite: auf RouterOS keine Grenze je VXLAN möglich** (Hardware-Test #429,
  01.01.2027). VXLAN und Software-Brücke laufen über die CPU; auf der CRS309 brauchten
  etwa 235 Mbit/s über VXLAN rund 91 % CPU, darunter leiden auch die gerouteten
  Usernetze. Die CPU ist damit die Obergrenze für alle VXLANs zusammen. Geprüft und
  wirkungslos:
  - `/queue simple` und `/queue tree` auf `vx-<vni>`: zählen 0 Byte, mit und ohne
    FastPath (`allow-fast-path`), weil der Verkehr nur durch die Brücke läuft (Layer 2).
  - Paketgrenze (`limit`) im Brückenfilter: die Brücke sieht zusammengefasste Pakete
    (2500 bis 4800 Byte), die Grenze greift nicht; `limit` in Bit lehnt RouterOS ab.
  - `/queue interface` auf `vx-<vni>`, `un-<vlan>` oder `br-vx<vni>`: RouterOS lehnt
    ab («non rate limit queues are useless on this interface»). Auf dem Uplink-Port
    würde sie alle Wohnungen zusammen begrenzen.
  - `use-ip-firewall` auf der Brücke würde die simple queue greifen lassen, gilt in
    RouterOS 7 aber für alle Brücken des Routers und kostet CPU: nicht verwendet.
  Eine Grenze je Wohnung gehört darum, wenn nötig, auf die UniFi-Seite. Eine Queue
  `vx-<vni>` mit unserem Kommentar aus #546 räumt die Kern-API beim nächsten Abgleich weg.
- RouterOS 7.22 führt jede VXLAN- und WireGuard-Schnittstelle selbst als dynamischen
  Dienst `vxlan` bzw. `wireguard` in `/ip/service` (Hardware-Test #429, 01.01.2027).
  Die Portprüfung nimmt diese aus; Ports von Schnittstellen prüft sie über
  `/interface/vxlan` und `/interface/wireguard`, auch fremde.
- Kommentare: `rosenweg: vx-<vni>` für alles, was zum VXLAN gehört, `rosenweg: un-<vlan>` für den Brückenport des Usernetzes. So findet die Kern-API die Einträge wieder (`api/lib/usernetz-routeros.js`).

## MTU

Vorgabe ist innen 1500 Byte. Die Unterlage (Hausnetz) hat ebenfalls 1500, darum
fragmentieren die Endpunkte das äussere UDP-Paket. So läuft es bei Juro (VNI 900,
seit 18.12.2026 mit 1500). Wer keine Fragmente will, setzt `mtu` tiefer (1450) und
sorgt im eigenen Netz für passende MTU bzw. MSS. Über Kabel geht das gut. Über WLAN- und Mesh-Strecken gehen
Fragmente verloren (Messung Keller-AP, 18.12.2026). Gegenstellen sollten darum per
Kabel am Hausnetz hängen.

**RouterOS (Hardware-Test #429):** Die CRS309 fragmentiert das äussere Paket nur, wenn
das innere Paket kein DF trägt (innen 1500 und 3000 gingen durch). Mit DF gehen bei
`klar` innen nur 1450 Byte durch; grössere verwirft die CRS309 ohne ICMP-Meldung, in
beide Richtungen. Path-MTU-Discovery im Usernetz sieht das nicht. Darum ist auf
RouterOS-Routern die Vorgabe für `klar` innen **1450** (Entscheid Stefan 02.01.2027);
auf den Router-CTs bleibt sie 1500. Ein eigener Wert bleibt möglich. Bei `wireguard`
(Vorgabe 1370) passt die MTU.

**Linux-Gegenstelle in einem LXC:** Ohne `ethtool -K vx<vni> tx off` brach TCP von der
Gegenstelle ins VXLAN auf etwa 2.5 Mbit/s ein (Prüfsummen-Offload). Ob das auch die
Router-CTs (`router-api`) betrifft, ist noch zu prüfen.

## Schleifen

- Eine Gegenstelle darf das Netz nie zurück auf ein GBT-VLAN legen, das ohnehin
  schon beim Router ankommt. Sonst entsteht eine Schleife durch das GBT
  (so wie früher mit VLAN 9 bei Juro).
- Prüfen kann die Kern-API das nicht. Der Antrag zeigt den Hinweis, und der
  Bewohner bestätigt ihn.
- Auf dem Router:
  - `br-vx<vni>` ohne STP-Weiterleitung von BPDUs ins GBT;
  - eine Begrenzung für Broadcast und Multicast auf `vx<vni>`, Wert noch offen.

## Erster Anwendungsfall: Juro-Shellys

| | ShellyR92OGK | ShellyR9EGK |
|---|---|---|
| MAC (Ethernet) | `30:c6:f7:81:ce:e7` | `30:c6:f7:89:ec:a3` |
| Port | USW-Pro-24 R9 Heizungsraum, Port 19 | Port 20 |
| Wohnung | 57 (9.2OG.3) | 56 (9.EG.3) |
| Netz | Usernetz der Wohnung 57 | Usernetz der Wohnung 56 |
| VXLAN | geteilt, Besitzerin Wohnung 57, VNI von Juro gewählt | dasselbe, Wohnung 56 eingeladen |
| Lage innen | `tag 913` | `tag 914` |
| Gegenstellen | `.92` MTRR9Core1, `.31` pve4, `.93` Keller-AP | dieselben |
| Zustimmung | `.92`, `.93` im Block von 57: keine; `.31` im Block von 56: Wohnung 56 | stimmt als Teilnehmerin zu |
| Unterlage | `wireguard` (Vorgabe) oder `klar`, Wahl von Juro | dieselbe |
| Bei Juro | VNI in die Brücke, 913 getaggt | dieselbe VNI, 914 getaggt |

Bei Juro hängt die Gegenstelle die VNI in ihre Brücke an das jeweilige VLAN.
Das ist Juro-seitig und gehört ins Juro-Repo.

## Offene Fragen

1. ~~Gegenstellen im Internet?~~ Entschieden 18.12.: nein, nur Adressen im Rosenweg.
2. Grenzwert für Broadcast und Multicast auf `vx<vni>`: gar keiner, damit die Wohnung frei bleibt, oder ein grosszügiger Schutz für den Router?
3. Altbestand ohne Einheit (kein VRF): VXLAN nur mit Einheit?
4. ~~CRS309: Software-Brücke und Durchsatz~~ geprüft (#429), siehe «RouterOS».
5. ~~MTU-Vorgabe für `klar` auf RouterOS~~ entschieden 02.01.2027: 1450, siehe «MTU».
