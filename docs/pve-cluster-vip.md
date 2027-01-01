# Proxmox-Cluster: gemeinsame virtuelle IP (Plan)

Stand 01.01.2027, **noch nicht umgesetzt** (Issue #431). Adresse und IPv6 mit
Stefan am 01.01.2027 festgelegt.

## Ziel

Eine Adresse für den ganzen Cluster: Wer «irgendeinen Knoten» braucht (Proxmox-API,
Weboberfläche, `pvesh`), spricht `pve-cluster1.rosenweg4303.ch` an und erreicht
immer einen laufenden Knoten, auch wenn einer ausfällt.

| | IPv4 | IPv6 |
|---|---|---|
| virtuelle IP | **100.64.2.19** | **2a02:16a:1400:9::19** |
| pve1 | 100.64.2.20 | 2a02:16a:1400:9::20 |
| pve2 | 100.64.2.21 | 2a02:16a:1400:9::21 |
| pve3 | 100.64.2.22 | 2a02:16a:1400:9::22 |

Netz RK-Dienste (VLAN 2, 100.64.2.0/24, Brücke `vmbr2`). 100.64.2.19 liegt
ausserhalb des DHCP-Bereichs (.100–.254), war beim Prüfen frei (kein Ping, in
keiner Container-Konfiguration) und braucht darum keine Reservierung auf der UDM.
Auch `::19` antwortete nicht.

## Ausgangslage (01.01.2027)

- `pve-cluster1` ist heute keine virtuelle IP, sondern **drei A-Einträge** (DNS-Round-Robin).
  Fällt ein Knoten aus, scheitert etwa jede dritte Verbindung.
- Die Einträge widersprechen sich: Der DNS der UDM Rosenweg (100.64.2.1) liefert
  100.64.2.20/.21/.22, Cloudflare die alten 100.64.90.20/.21/.22 (gibt es nicht mehr).
  Die Knoten haben 1.1.1.1 als zweiten Nameserver und können so die falschen bekommen.
- Die Zertifikate passen schon: Auf allen drei Knoten gilt das Let's-Encrypt-Zertifikat
  von Port 8006 für `pve-cluster1.rosenweg4303.ch` und den eigenen Namen.
- Proxmox-Firewall aus, keepalived noch nirgends installiert.

## keepalived

Auf pve1–pve3 je eine VRRP-Instanz; IPv4 und IPv6 hängen an derselben Instanz und
wandern immer zusammen.

- **Unicast** zwischen den drei Knoten (`unicast_peer`), kein Multicast über die Switches.
- Alle starten als `BACKUP` mit `nopreempt`: Kommt ein Knoten zurück, holt er die Adresse
  nicht zurück (kein Hin und Her). Priorität pve1 110, pve2 100, pve3 90.
- **Prüfung** (`track_script`, alle 5 s, 2 Fehlschläge): Der Knoten hält die Adresse nur,
  wenn
  1. die Proxmox-Oberfläche lokal antwortet (`https://127.0.0.1:8006/`) und
  2. der Knoten zur Mehrheit gehört (`corosync-quorumtool -s` meldet `Quorate: Yes`).
     Ohne Mehrheit ist `/etc/pve` nur lesbar; ein solcher Knoten darf die Adresse nicht haben.
- Beim Wechsel meldet keepalived die Adresse per Gratuitous ARP bzw. Unsolicited NA;
  Umschaltzeit wenige Sekunden.
- `virtual_router_id`: vor dem Einrichten prüfen, dass in VLAN 2 kein anderes VRRP läuft
  (`tcpdump -ni vmbr2 vrrp` einige Minuten).

Entwurf (`/etc/keepalived/keepalived.conf` auf pve1; pve2/pve3 gleich bis auf
`priority`, `unicast_src_ip` und `unicast_peer`):

```
global_defs {
  router_id pve1
  enable_script_security
  script_user root
}

vrrp_script pve_ok {
  script "/usr/local/sbin/pve-vip-pruefen"
  interval 5
  fall 2
  rise 2
}

vrrp_instance PVE_VIP {
  state BACKUP
  nopreempt
  interface vmbr2
  virtual_router_id 19
  priority 110
  advert_int 1
  unicast_src_ip 100.64.2.20
  unicast_peer { 100.64.2.21 100.64.2.22 }
  virtual_ipaddress { 100.64.2.19/24 dev vmbr2 }
  # IPv6 wandert mit derselben Instanz (VRRP-Meldungen nur über IPv4-Unicast)
  virtual_ipaddress_excluded { 2a02:16a:1400:9::19/64 dev vmbr2 }
  track_script { pve_ok }
}
```

Prüfskript `/usr/local/sbin/pve-vip-pruefen` (root, 0755):

```sh
#!/bin/sh
curl -sk --max-time 3 -o /dev/null https://127.0.0.1:8006/ || exit 1
corosync-quorumtool -s 2>/dev/null | grep -q '^Quorate: *Yes' || exit 1
exit 0
```

Die Konfiguration kommt ins Repo (`pve-vip/`), damit sie beim Neuaufsetzen eines Knotens
nicht fehlt.

## Was danach auf die virtuelle IP zeigt

| Stelle | neu |
|---|---|
| `PVE_API_URL` in `backend-lxc/core/compose.yml`, `docker-stack.yml`, Vorgabe in `api/lib/config.js` (heute nur pve1) | `https://pve-cluster1.rosenweg4303.ch:8006` |
| `scripts/rw-web-ausrollen.sh`: Bestandsliste per `pvesh` (`RW_NODE`) | `pve-cluster1` |
| DNS `pve-cluster1` auf der UDM Rosenweg | ein A-Eintrag 100.64.2.19, ein AAAA `…:9::19` |
| DNS `pve-cluster1` bei Cloudflare (100.64.90.x) | offen: korrigieren oder löschen |
| `docs/cloudflare.md`, Kommentar in `api/lib/stationconfig.js` | nachführen |

**Bleibt beim einzelnen Knoten:**

- NOC-Überwachung (`api/routes/nocserver.js`, Knotenliste in `api/server.js`): soll jeden
  Knoten einzeln sehen.
- Alles mit `pct exec`/`pct push` (Ausroll- und Einrichtskripte, Runner-Wächter):
  `pct` wirkt nur auf dem Knoten, der den Container gerade hat.

## Ablauf

1. keepalived und Prüfskript auf **pve1** einrichten: Antworten 100.64.2.19 und `::19`?
   Oberfläche über `https://100.64.2.19:8006` erreichbar?
2. pve2 und pve3 dazunehmen. Ausfalltest: keepalived auf dem Halter stoppen, die Adresse
   muss wandern; danach wieder starten, sie darf nicht zurückspringen.
3. DNS auf der UDM umstellen (ausdrückliches OK von Stefan), dann `PVE_API_URL` und
   `rw-web-ausrollen.sh` (PR), dann Doku.

**Zurück:** `systemctl disable --now keepalived` auf allen Knoten entfernt die Adresse;
DNS wieder auf die drei Einträge.

## Offen

- [ ] Cloudflare-Einträge 100.64.90.x: korrigieren oder löschen (Entscheid Stefan)
- [ ] OK für die DNS-Änderung auf der UDM Rosenweg (beim Umsetzen)
- [ ] Umsetzung freigeben
