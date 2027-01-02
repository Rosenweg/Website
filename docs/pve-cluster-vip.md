# Proxmox-Cluster: gemeinsame virtuelle IP

**Umgesetzt am 02.01.2027** (Issue #431). Adresse und IPv6 mit Stefan am
01.01.2027 festgelegt. Die Dateien auf den Knoten liegen in [`pve-vip/`](../pve-vip/).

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

Auch ohne Port: `https://pve-cluster1.rosenweg4303.ch` leitet 443 auf 8006 um (siehe «Ohne Port»).

## Ausgangslage (01.01.2027, vor der Umsetzung)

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
- `virtual_router_id` 19: In VLAN 2 läuft schon VRRP, zwischen 100.64.2.27 und .28
  (vrid 29) und eine IPv6-Instanz (vrid 96), gemessen am 02.01.2027 mit
  `tcpdump -ni vmbr2 'ip proto 112 or ip6 proto 112'`. vrid 19 ist frei; unsere
  Instanz meldet sich ohnehin nur per Unicast.
- **IPv6 mit `preferred_lft 0`:** Ohne diese Angabe nimmt der Knoten die wandernde ::19
  als Absender, auch für eigene Verbindungen nach draussen; beim Wechsel rissen die ab.
  Mit `preferred_lft 0` ist ::19 «deprecated»: sie nimmt Verbindungen an, Absender
  bleibt die eigene Adresse (::20/::21/::22). Gilt erst nach `systemctl restart
  keepalived`, ein Reload setzt die bestehende Adresse nicht neu.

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
  virtual_ipaddress_excluded { 2a02:16a:1400:9::19/64 dev vmbr2 preferred_lft 0 }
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

Die Konfiguration liegt im Repo (`pve-vip/`, mit Anleitung), damit sie beim Neuaufsetzen
eines Knotens nicht fehlt.

## Ohne Port

Die Proxmox-Oberfläche lauscht fest auf 8006. Auf allen drei Knoten leitet die Unit
`pve-vip-443` (Skript `/usr/local/sbin/pve-vip-443`) TCP 443 an 100.64.2.19 und ::19 per
iptables `REDIRECT` auf 8006 um, in `PREROUTING` und `OUTPUT`. Die Regel steht überall,
wirkt aber nur auf dem Knoten, der die Adresse gerade hat. Sonst lauscht auf den Knoten
nichts auf 443. In Authentik (Provider «Proxmox VE») sind dafür zusätzlich
`https://pve-cluster1.rosenweg4303.ch`, `https://pve-cluster1.rosenweg4303.ch:8006` und
`https://100.64.2.19:8006` als Rücksprungadressen eingetragen.

## Was danach auf die virtuelle IP zeigt

| Stelle | neu |
|---|---|
| `PVE_API_URL` in `backend-lxc/core/compose.yml`, `docker-stack.yml`, Vorgabe in `api/lib/config.js` (vorher nur pve1) | `https://pve-cluster1.rosenweg4303.ch:8006` |
| DNS `pve-cluster1` auf der UDM Rosenweg (vorher 3 × A .20–.22) | ein A 100.64.2.19, ein AAAA `…:9::19` (02.01.2027) |
| DNS `pve-cluster1` bei Cloudflare (vorher 3 × A 100.64.90.x) | ein A 100.64.2.19, nur DNS, kein AAAA (02.01.2027) |
| `docs/cloudflare.md`, Kommentar in `api/lib/stationconfig.js` | nachgeführt |

**Bleibt beim einzelnen Knoten:**

- NOC-Überwachung (`api/routes/nocserver.js`, Knotenliste in `api/server.js`): soll jeden
  Knoten einzeln sehen.
- Alles mit `pct exec`/`pct push` (Ausroll- und Einrichtskripte, Runner-Wächter):
  `pct` wirkt nur auf dem Knoten, der den Container gerade hat.
- `scripts/rw-web-ausrollen.sh` (`RW_NODE`, per SSH): Jeder Knoten hat einen eigenen
  SSH-Host-Schlüssel. Über die Cluster-IP schlüge die Prüfung des Schlüssels fehl, sobald
  die Adresse wandert. Darum bleibt hier pve1; bei einem Ausfall `RW_NODE` setzen.
- Die Stationen (`api/lib/stationconfig.js`) und der Traefik-Dienst für die Oberfläche
  fragen weiter die Knoten einzeln, der Reihe nach bzw. mit Sticky-Cookie.

## Umsetzung (02.01.2027)

1. pve1: keepalived 2.3.3 (Debian), Prüfskript, Konfiguration. 100.64.2.19 und ::19
   antworten, Oberfläche über beide mit HTTP 200, Zertifikat für `pve-cluster1` gültig.
2. pve2 und pve3 dazu. Ausfalltest: keepalived auf dem Halter gestoppt, die Adresse
   wanderte mit IPv4 und IPv6 auf den nächsten Knoten; von 40 Pings im Abstand von 0,3 s
   fiel einer aus (Umschaltung rund 1 s). Der zurückgekehrte Knoten holte sie nicht zurück.
3. DNS auf der UDM und bei Cloudflare umgestellt (OK Stefan), Umleitung 443 → 8006,
   Rücksprungadressen in Authentik, `PVE_API_URL` (PR).

**Zurück:** `systemctl disable --now keepalived` auf allen Knoten entfernt die Adresse;
DNS wieder auf die drei Einträge.

## Entscheide

- Cloudflare: auf 100.64.2.19 korrigiert statt gelöscht, damit auch ein Knoten, der auf
  1.1.1.1 ausweicht, die richtige Adresse bekommt (Stefan, 02.01.2027).
- Auch ohne Port erreichbar, per Umleitung auf den Knoten statt über den edge-traefik
  (kein zusätzlicher Dienst im Weg; Stefan, 02.01.2027).
