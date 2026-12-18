# Usernetze mit VXLAN

Entwurf 18.12.2026. Entscheid Stefan: Neben dem heutigen Usernetz (ein GBT-VLAN,
geroutet vom Usernetz-Router) kann eine Wohnung im ISP-Portal ein Usernetz der Art
**VXLAN** beantragen. Das Netz ist wie heute an Ports und per WLAN-Passwort (PPSK)
im Rosenweg verfügbar. Der Usernetz-Router legt in einem eigenen VRF des VXLANs eine Brücke
zwischen diesem VLAN und einem VXLAN an, dessen Gegenstellen die Wohnung selbst angibt.

**Fest ist nur die Brücke VXLAN ↔ Rosenweg-VLAN** (Entscheid Stefan 18.12.).
Alles andere am VXLAN bestimmt die Wohnung: VNI, Port, Quelladresse,
Gegenstellen, MTU und Lernen. Auch Adressen, Routing und Sicherheit im Netz
gehören ihr. Der Router macht in diesem Netz kein Gateway, kein DHCP und kein NAT.
Das gilt für **alle Usernetz-Router**: die LXC-Router mit `router-api`
(CT 500–518) und die CRS309 `r9-wohnungen` (RouterOS).

## Stand

Gebaut (Code und Tests, noch nicht ausgerollt, nicht auf der CRS309 geprüft):

| Teil | Wo |
|---|---|
| Prüfungen der Kern-API, Vorschläge der offenen Fragen | `api/lib/usernetz-vxlan.js` (`OFFENE_FRAGEN`) |
| Datenmodell, Endpunkte `/api/isp/vxlans…`, Netz-Antrag `art = vxlan` | `api/server.js` |
| Router-CT | `router-api/server.js`, Abschnitt «VXLAN» |
| RouterOS (CRS309) | `api/lib/usernetz-vxlan-routeros.js` |
| Formular (Portal und ISP-Admin) | `js/vxlan-formular.js`, `isp-mein-zugang.html`, `isp-admin.html` |
| Tests | `api/test/usernetz-vxlan*.test.js`, `router-api/test/vxlan.test.js` |

Abweichungen und Ergänzungen zum Entwurf:

- Ein Netz der Art `vxlan` hat im Antrag `kind = vlan`: der Router routet es
  nicht. Ein schon geroutetes Usernetz (`kind = subnet`) kann an ein VXLAN
  gehängt werden; dann baut der Router das Gateway ab und richtet es beim
  Herausnehmen wieder ein.
- Ein Netz mit Portweiterleitungen kommt nicht ins VXLAN (es gibt dort keine `.n0`).
- Ein Netz hängt nur an einem VXLAN desselben Usernetz-Routers. VXLANs über
  Häuser mit verschiedenen Routern gehen (noch) nicht.
- `router-api` merkt sich im Zustand zusätzlich `vxlan_id`. Gehört eine VNI auf
  dem Router schon einem anderen VXLAN, lehnt er ab (Gerätename `vx<vni>`).
- Die Firewall prüft im CT die VNI im VXLAN-Kopf (`@th,96,24`), damit eine
  Gegenstelle eines VXLANs nicht in ein anderes VXLAN mit derselben Quelle und
  demselben Port senden kann. Auf RouterOS geht das nicht (siehe unten).
- Das ungetaggte Netz bekommt in der Brücke intern seine Rosenweg-ID als VID,
  ist die innen schon getaggt belegt, die höchste freie.
- MTU 1280–1500 (mehr geht über das GBT-VLAN nicht).
- Endpunkte: `GET /api/isp/vxlans`, `GET /api/isp/vxlans/formular`,
  `POST /api/isp/vxlans`, `PUT /api/isp/vxlans/:id`, `PUT …/:id/netze`,
  `POST …/:id/einladungen`, `POST …/:id/annehmen`, `DELETE …/:id/wohnungen/:wid`,
  `PUT …/:id/besitz`, `DELETE …/:id`, `POST …/:id/abgleich` (Technik).

Noch nicht gebaut: Wird eine Wohnung gekündigt, nimmt erst der nächste Abgleich
des VXLANs ihre Netze heraus (die Kern-API berücksichtigt nur Besitzerin und
angenommene Wohnungen); ein eigener Auslöser bei der Kündigung fehlt.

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
| `vni` | frei, 1–16777215 | Die Kern-API prüft nur, dass die VNI auf diesem Router mit dieser Quelladresse nicht schon vergeben ist. |
| `port` | 4789 | UDP-Zielport |
| `quelle` | `.n0` der Einheit | jede Adresse aus dem eigenen Hausblock (`100.64.<VLAN>.<n·10>`–`.<n·10+9>`), die nicht anderweitig belegt ist |
| `gegenstellen` | Liste von IPv4-Adressen | frei; siehe «Gegenstellen» |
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

- Das VXLAN ist ein **eigenes Objekt** mit einer Besitzer-Wohnung. Diese legt Quelle
  (aus ihrem Hausblock), VNI, Port, MTU, Lernen und Gegenstellen fest.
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
- Wird eine Wohnung gekündigt oder fällt sie aus der Kern-API, nimmt der Router ihre Netze heraus. Gehört ihr das VXLAN, wird es erst gelöscht, wenn keine andere Wohnung mehr daran hängt. Vorher übernimmt eine andere Wohnung den Besitz.

Datenmodell (Vorschlag): `isp_vxlans` (Besitzer-Wohnung, Router, VNI, Port, Quelle,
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
  Hausblocks (Reservierungen mit Namen). Freie Eingabe ist zusätzlich möglich, weil
  Gegenstellen beliebig sein dürfen.
- **Quelle:** Dropdown mit den freien Adressen des eigenen Hausblocks, vorbelegt
  mit `.n0`.
- **VNI, Port, MTU, Lernen:** Felder mit Vorgabe, eingeklappt unter «Erweitert».

## ISP-Admin

Im ISP-Admin (`isp-admin`) legt die Technik VXLAN-Netze als **direkte Einträge** an
und ändert sie dort, ohne Antrag und ohne Freigabeschritt. Es gelten dieselben Felder.
Die Kern-API richtet den Eintrag sofort auf dem Router ein. Für Bewohner bleibt der Weg
über den Netz-Antrag in «Mein Zugang».

## Gegenstellen

- Die Wohnung trägt sie frei ein, auch ausserhalb ihres Hausblocks.
- Die Liste ist zugleich die Freigabe: Die Firewall des Routers lässt auf
  `quelle`/`port` nur UDP von den eingetragenen Gegenstellen zu. Alles andere
  verwirft sie. Wer nicht in der Liste steht, kommt nicht ins Netz.
- Der Router selbst ist keine Gegenstelle.
- Unterlage ist das Hausnetz (Tabelle `main`). Nur die Brücke liegt im VRF des VXLANs.
- Ohne `lernen` geht Flut-Verkehr (Broadcast, unbekannte Ziele) als Kopie an jede
  Gegenstelle. Eine Multicast-Unterlage gibt es nicht.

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
# nft: udp dport <port> ip daddr <quelle> ip saddr { <gegenstellen> } accept, sonst drop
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
  - Der PVE-Filter auf `net0` lässt UDP 4789 zu (und die Quelle, wenn sie nicht die `.n0` ist).
  - Die Unterlage bleibt `main`, obwohl `vx<vni>` über die Brücke im VRF hängt.
  - Mit `br_netfilter` auf dem Host: die Regel `vx-<vni>-bruecke` in `forward` lässt
    den Brückenverkehr durch.
- Gebaut: Brücke mit `vlan_default_pvid 0` und `stp_state 0`; nft-Kommentare
  `vx-<vni>-ein`, `-zu`, `-bruecke` (Tabelle `inet rosenweg`) und `-bpdu`, `-flut`
  (Tabelle `bridge rosenweg`).

### RouterOS (CRS309 `r9-wohnungen`)

```
/interface vxlan add name=vx-<vni> vni=<vni> port=<port> local-address=<quelle> mtu=<mtu> learning=<lernen> comment="rosenweg: vx-<vni>"
/interface vxlan vteps add interface=vx-<vni> remote-ip=<gegenstelle> comment="rosenweg: vx-<vni>"
/interface bridge add name=br-vx<vni> comment="rosenweg: vx-<vni>"
/interface bridge port add bridge=br-vx<vni> interface=un-<vlan> comment="rosenweg: un-<vlan>"
/interface bridge port add bridge=br-vx<vni> interface=vx-<vni> comment="rosenweg: vx-<vni>"
/ip vrf add name=vx<vni> interfaces=br-vx<vni> comment="rosenweg: vx-<vni>"   # eigenes VRF, ohne Adresse, Pool und DHCP
/ip firewall filter add chain=input protocol=udp dst-address=<quelle> dst-port=<port> src-address-list=vx-<vni>-gegenstellen action=accept comment="rosenweg: vx-<vni>"
/ip firewall filter add chain=input protocol=udp dst-address=<quelle> dst-port=<port> action=drop comment="rosenweg: vx-<vni>"
```

- Gebaut gegen eine Attrappe der REST-API, **nicht auf der CRS309 geprüft**. Vor dem Ausrollen prüfen:
  - Ein Filter input nach Quelle und Port trennt VXLANs mit derselben Quelle
    und demselben Port nicht nach VNI. Bis das geklärt ist: je VXLAN eine
    eigene Quelle oder einen eigenen Port.
  - Brückenfilter `limit` (nur mit Grenzwert, Frage 2) in der Schreibweise `n/1s,n`.
  - Lässt sich eine VXLAN-Brücke einem VRF zuordnen, während `local-address` in `main` liegt?
  - Wie viel Durchsatz bleibt? VXLAN und Software-Brücke laufen über die CPU, nicht über den Switch-Chip.
- Kommentare: `rosenweg: vx-<vni>` für alles, was zum VXLAN gehört, `rosenweg: un-<vlan>` für den Brückenport des Usernetzes. So findet die Kern-API die Einträge wieder (`api/lib/usernetz-routeros.js`).

## MTU

Vorgabe ist innen 1500 Byte. Die Unterlage (Hausnetz) hat ebenfalls 1500, darum
fragmentieren die Endpunkte das äussere UDP-Paket. Wer das nicht will, setzt `mtu`
tiefer (1450) und sorgt im eigenen Netz für passende MTU bzw. MSS. So läuft es auch bei Juro
(VNI 900). Über Kabel geht das gut. Über WLAN- und Mesh-Strecken gehen
Fragmente verloren (Messung Keller-AP, 18.12.2026). Gegenstellen sollten darum per
Kabel am Hausnetz hängen.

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
| Bei Juro | VNI in die Brücke, 913 getaggt | dieselbe VNI, 914 getaggt |

Bei Juro hängt die Gegenstelle die VNI in ihre Brücke an das jeweilige VLAN.
Das ist Juro-seitig und gehört ins Juro-Repo.

## Offene Fragen

Gebaut ist jeweils der Vorschlag, an einer Stelle änderbar (`OFFENE_FRAGEN` in
`api/lib/usernetz-vxlan.js`); zu bestätigen:

1. Gegenstellen ausserhalb des Hausnetzes, also über die UDM ins Internet: erlauben?
   Die Unterlage wäre dann nicht mehr nur das GBT, und die Antworten kämen von
   aussen. Vorschlag: zuerst nur Hausnetze, später Internet als eigene Option.
2. Grenzwert für Broadcast und Multicast auf `vx<vni>`: gar keiner, damit die Wohnung frei bleibt, oder ein grosszügiger Schutz für den Router?
3. Altbestand ohne Einheit (kein VRF): VXLAN nur mit Einheit?
4. CRS309: Software-Brücke und Durchsatz, siehe oben.

Gebaut:

| Frage | gebaut | Schalter |
|---|---|---|
| 1 | nur Gegenstellen in `100.64.0.0/10` | `gegenstellenNurHausnetz: true` |
| 2 | kein Grenzwert; die Regel ist vorbereitet (CT: nft `limit rate over`, RouterOS: Brückenfilter) | `flutGrenzePps: null` (Zahl = Pakete/s) |
| 3 | VXLAN nur mit Einheit: ohne Hausblock keine Quelle | `nurMitEinheit: true` |
| 4 | offen, nur auf der CRS309 zu messen | — |
