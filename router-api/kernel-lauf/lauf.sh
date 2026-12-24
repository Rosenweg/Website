#!/usr/bin/env bash
# Kernel-Lauf der echten router-api in privaten Namensraeumen (kein root noetig, nichts
# ausserhalb der Namensraeume wird angefasst; laeuft NICHT in der CI):
#   unshare -rnm bash router-api/kernel-lauf/lauf.sh
# Braucht: unshare/nsenter, iproute2, nft (/usr/sbin), node, python3. Kein dnsmasq:
# systemctl ist eine Attrappe, DHCP/RA von dnsmasq werden hier NICHT geprueft (die
# Testgeraete haben feste Adressen); geprueft wird alles, was im Kernel liegt:
# VRF je Zuteilung, Marken, snat ueber die .n0, Trennung zwischen VRFs, Erreichbarkeit
# im selben VRF, IPv6, Portfreigaben, Neustart mit Bestand, VRF-Wechsel, Abbau.
# Aufbau: «UDM» (h0, 100.64.169.1) -- eth0 Router (100.64.169.9, Haus 16) -- je VLAN ein Testgeraet.
# Vorlage: Lauf des Pruefers zu Website#495 (24.12.2026).
HIER=$(cd "$(dirname "$0")" && pwd); SRV=${1:-$HIER/../server.js}
W=$(mktemp -d /tmp/router-api-kernel.XXXXXX); cd "$W"; cp "$HIER/ra.js" .
export PATH=$W/bin:/usr/sbin:/sbin:$PATH
mount -t tmpfs tmpfs /etc; mkdir -p /etc/rosenweg-router-api /etc/dnsmasq.d /etc/sysctl.d /etc/systemd/system; echo labtoken > /etc/rosenweg-router-api/token
mkdir -p bin; printf '#!/bin/sh\necho "$@" >> %s/systemctl.log\nexit 0\n' "$W" > bin/systemctl; chmod +x bin/systemctl; : > systemctl.log
ns() { unshare -n sleep 300 >/dev/null 2>&1 & echo $!; }
HP=$(ns); P1=$(ns); P2=$(ns); P3=$(ns); P4=$(ns); XP=$(ns); sleep 0.3
H() { nsenter -t $HP -n "$@"; }
C() { local p=$1; shift; nsenter -t $p -n "$@"; }
ip link set lo up
ip link add eth0 type veth peer name h0 netns $HP
H ip link set lo up; H ip link set h0 address e4:38:83:4d:02:e7; H ip addr add 100.64.169.1/24 dev h0; H ip link set h0 up; H ip addr add 1.1.1.1/32 dev lo
H ip -6 addr add 2a02:16a:1400:5::1/64 dev h0 nodad; H ip -6 addr add 2001:db8::1/128 dev lo nodad; H sysctl -q -w net.ipv6.conf.all.forwarding=1 net.ipv4.ip_forward=1
ip addr add 100.64.169.9/24 dev eth0; ip link set eth0 up; ip route add default via 100.64.169.1 onlink dev eth0
ip -6 addr add 2a02:16a:1400:5::9/64 dev eth0 nodad; sleep 1.5
ULL=$(H ip -6 -o addr show dev h0 scope link | grep -oE 'fe80:[0-9a-f:]+')
ip -6 route add default via $ULL dev eth0 proto ra; ping -6 -c1 -W1 $ULL%eth0 >/dev/null; ping -c1 -W1 100.64.169.1 >/dev/null
H ip -6 route add 2a02:16a:1400:f160::/60 via 2a02:16a:1400:5::9
# «Internet» hinter der UDM ueber eine Strecke mit MTU 1300 (fuer den PMTU-Test)
H ip link add x0 type veth peer name x1 netns $XP; H ip link set x0 mtu 1300 up; H ip -6 addr add 2001:db8:ffff::1/64 dev x0 nodad
nsenter -t $XP -n ip link set lo up; nsenter -t $XP -n ip link set x1 mtu 1300 up; nsenter -t $XP -n ip -6 addr add 2001:db8:ffff::2/64 dev x1 nodad
nsenter -t $XP -n ip -6 addr add 2001:db8:1::1/128 dev lo nodad; nsenter -t $XP -n ip -6 route add default via 2001:db8:ffff::1
H ip -6 route add 2001:db8:1::1/128 via 2001:db8:ffff::2
i=0; for pv in "$P1 1691 241 0" "$P2 1692 242 1" "$P3 1693 243 2" "$P4 1694 241 3"; do set -- $pv
  H ip link add link h0 name c$2 type vlan id $2; H ip link set c$2 netns $1
  C $1 ip link set lo up; C $1 ip addr add 192.168.$3.2/29 dev c$2; C $1 ip link set c$2 up; C $1 ip route add default via 192.168.$3.1
  C $1 sysctl -q -w net.ipv6.conf.c$2.accept_ra=0; C $1 ip -6 addr add 2a02:16a:1400:f16$4::2/64 dev c$2 nodad; C $1 ip -6 route add default via 2a02:16a:1400:f16$4::1; done
H nft add table inet z; H nft 'add chain inet z in { type filter hook input priority 0; }'
H nft 'add rule inet z in ip saddr 100.64.169.240 icmp type echo-request counter comment "v4-von-240"'
H nft 'add rule inet z in ip saddr 100.64.169.230 icmp type echo-request counter comment "v4-von-230"'
H nft 'add rule inet z in ip saddr 192.168.0.0/16 counter comment "v4-ohne-snat-FEHLER"'
H nft 'add rule inet z in ip6 saddr 2a02:16a:1400:f160::/60 icmpv6 type echo-request counter comment "v6-ohne-nat"'
# router-api aufrufen; danach warten, bis frisch gesetzte IPv6-Adressen die DAD-Pruefung
# hinter sich haben (1-2 s «tentative»; so lange antwortet das Gateway ::1 noch nicht -
# im Betrieb heisst das: nach dem Einrichten/Umhaengen kurz kein IPv6).
RA() { node ra.js "$@"; for i in $(seq 1 30); do ip -6 addr show tentative | grep -q tentative || break; sleep 0.2; done; }
start() { node $SRV > srv.log 2>&1 & SP=$!; for i in $(seq 1 100); do sleep 0.3; node ra.js GET /vlans 2>&1 | grep -q "^{" && break; done; }
t() { local soll=$1 name=$2; shift 2; if "$@" >/dev/null 2>&1; then ist=GEHT; else ist=ZU; fi; [ $ist = $soll ] && echo "  ok     $ist  $name" || { echo "  FALSCH $ist (soll $soll)  $name"; FALSCH=1; }; }
P="ping -c2 -W1 -i0.2"; P6="ping -6 -c2 -W1 -i0.2"
B24='"mask":29,"einheit":24,"ausgang":"100.64.169.240"'; D6='"dns6":"2a02:16a:1400:5::1"'
n() { echo "{\"vlan\":$1,\"gateway\":\"192.168.$2.1\",\"dhcp_from\":\"192.168.$2.2\",\"dhcp_to\":\"192.168.$2.6\",$3,\"prefix6\":\"2a02:16a:1400:f16$4::/64\",$D6}"; }
matrix() {
  t GEHT "1691 -> UDM / 1.1.1.1" C $P1 $P 1.1.1.1
  t GEHT "1692 -> 1.1.1.1" C $P2 $P 1.1.1.1
  t GEHT "1693 -> 1.1.1.1" C $P3 $P 1.1.1.1
  t GEHT "1694 (Einheit 23, gleiches Netz wie 1691) -> 1.1.1.1" C $P4 $P 1.1.1.1
  t GEHT "IPv6 1691 -> 2001:db8::1" C $P1 $P6 2001:db8::1
  t GEHT "IPv6 1692 -> 2001:db8::1" C $P2 $P6 2001:db8::1
  t GEHT "IPv6 1693 -> 2001:db8::1" C $P3 $P6 2001:db8::1
  t GEHT "IPv6 1694 -> 2001:db8::1" C $P4 $P6 2001:db8::1
  # Entscheid Stefan 24.12.2026: Ping von aussen in Usernetze zu (wie bei IPv4)
  t ZU   "IPv6-Ping UDM -> 1691 (von aussen)" H $P6 2a02:16a:1400:f160::2
  t ZU   "IPv6-Ping 1694 (andere Wohnung) -> 1691" C $P4 $P6 2a02:16a:1400:f160::2
  t ZU   "IPv6-Ping 1691 -> 1694 (andere Wohnung)" C $P1 $P6 2a02:16a:1400:f163::2
  t GEHT "IPv6-Ping 1691 -> eigenes Gateway ::1" C $P1 $P6 2a02:16a:1400:f160::1
  t ZU   "1692 -> Gateway von 1691" C $P2 $P 192.168.241.1
  t ZU   "UDM -> 1691 direkt ohne Verbindung" H sh -c "ip route add 192.168.241.0/29 via 100.64.169.9; $P 192.168.241.2; r=\$?; ip route del 192.168.241.0/29; exit \$r"
}
verb() { local p=$1 ziel=$2 port=$3; C $p python3 -c "
import socket,sys
fam=socket.AF_INET6 if ':' in sys.argv[1] else socket.AF_INET
s=socket.socket(fam); s.settimeout(2)
try:
    s.connect((sys.argv[1],int(sys.argv[2]))); print(s.recv(100).decode())
except Exception as e: print('keine Verbindung')" $ziel $port; }
srv() { C $1 python3 -c "
import socket,sys
def l(fam,a):
    s=socket.socket(fam); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind((a,8080)); s.listen(5)
    while True:
        c,q=s.accept(); c.send((sys.argv[1]+' quelle '+q[0].replace('::ffff:','')).encode()); c.close()
l(socket.AF_INET6,'::')" $2 & }
erw() { local name=$1 soll=$2 ist=$3; case "$ist" in *"$soll"*) echo "  ok     $name: $ist";; *) echo "  FALSCH $name: «$ist» (soll «$soll»)"; FALSCH=1;; esac; }

echo "=== 1 Start leer"; start; RA GET /health | grep -o '"faehigkeiten":[^]]*]'
echo "=== 2 Einrichten: 1691+1693 in a9001, 1692 in v9002 (Einheit 24), 1694 in a9005 (Einheit 23, gleiches IPv4-Netz wie 1691)"
RA POST /vlans "$(n 1691 241 "$B24,\"vrf\":\"a9001\"" 0)" | cut -c1-260
RA POST /vlans "$(n 1692 242 "$B24,\"vrf\":\"v9002\"" 1)" | cut -c1-120
RA POST /vlans "$(n 1693 243 "$B24,\"vrf\":\"a9001\"" 2)" | cut -c1-120
RA POST /vlans "$(n 1694 241 '"mask":29,"einheit":23,"ausgang":"100.64.169.230","vrf":"a9005"' 3)" | cut -c1-120
echo "--- zweiter POST gleich: $(RA POST /vlans "$(n 1691 241 "$B24,\"vrf\":\"a9001\"" 0)" | cut -c1-140)"
echo "--- ip rule"; ip rule show; ip -6 rule show
echo "--- vrf"; ip -br link show type vrf | cut -d' ' -f1 | tr '\n' ' '; echo; ip -o link show | grep -oE 'eth0\.[0-9]+@eth0.*master [a-z0-9-]+' | sed 's/@.*master/ master/' | tr '\n' ';'; echo
echo "--- eth0"; ip -4 -o addr show dev eth0 | sed 's/.*inet //; s/valid_lft.*//' | tr '\n' ';'; echo
echo "--- RA-Zeile dnsmasq 1691: $(grep option6 /etc/dnsmasq-usernetz/1691.conf)"
echo "--- Verkehr"; matrix
t GEHT "1691 -> 1693 (gleiches VRF)" C $P1 $P 192.168.243.2
t GEHT "1693 -> 1691 (gleiches VRF)" C $P3 $P 192.168.241.2
t GEHT "IPv6 1691 -> 1693 (gleiches VRF)" C $P1 $P6 2a02:16a:1400:f162::2
t ZU   "1691 -> 1692 (anderes VRF, gleiche Wohnung)" C $P1 $P 192.168.242.2
t ZU   "IPv6-Ping 1691 -> 1692 (anderes VRF, gleiche Wohnung)" C $P1 $P6 2a02:16a:1400:f161::2
t ZU   "IPv6-Ping 1692 -> 1693 (anderes VRF)" C $P2 $P6 2a02:16a:1400:f162::2
# PMTU: hinter der UDM liegt ein Ziel hinter einer Strecke mit MTU 1300; die Fehlermeldung
# «packet too big» der UDM muss beim Geraet ankommen (sonst haengen grosse Uebertragungen).
C $P1 ping -6 -c2 -W1 -i0.2 -s 1400 2001:db8:1::1 >/dev/null 2>&1
erw "PMTU: packet-too-big kommt bei 1691 an" "mtu 1300" "$(C $P1 ip -6 route get 2001:db8:1::1 | grep -o 'mtu [0-9]*')"
t GEHT "IPv6 1691 -> Ziel hinter MTU 1300 mit 1400 Byte (nach PMTU)" C $P1 ping -6 -c2 -W1 -i0.2 -s 1400 2001:db8:1::1
t ZU   "1692 -> 1691" C $P2 $P 192.168.241.2
echo "--- Zaehler UDM"; H nft list table inet z | grep counter | sed 's/^\s*/  /'
echo "=== 3 Portfreigaben (je eine in v9002 und a9001)"
srv $P1 p1691; srv $P2 p1692; srv $P3 p1693; srv $P4 p1694; sleep 0.5
RA PUT /vlans/1692/portfreigaben '{"freigaben":[{"id":1,"oeffentlicher_port":16001,"ziel_ip":"192.168.242.2","ziel_port":8080,"protokoll":"tcp","umfang":"gbt","quellen_v4":["100.64.169.0/24"],"quellen_v6":[],"ziel_ip6":"2a02:16a:1400:f161::2"}]}' | cut -c1-160
RA PUT /vlans/1691/portfreigaben '{"freigaben":[{"id":2,"oeffentlicher_port":16002,"ziel_ip":"192.168.241.2","ziel_port":8080,"protokoll":"tcp","umfang":"gbt","quellen_v4":["100.64.169.0/24"],"quellen_v6":[]}]}' | cut -c1-160
erw "UDM -> .240:16001" "p1692 quelle 100.64.169.1" "$(verb $HP 100.64.169.240 16001)"
erw "UDM -> .240:16002" "p1691 quelle 100.64.169.1" "$(verb $HP 100.64.169.240 16002)"
erw "UDM -> .240:16003 (nicht freigegeben)" "keine Verbindung" "$(verb $HP 100.64.169.240 16003)"
erw "1693 -> 1691:8080 (gleiches VRF)" "p1691 quelle 192.168.243.2" "$(verb $P3 192.168.241.2 8080)"
erw "1692 -> 1691:8080 (anderes VRF)" "keine Verbindung" "$(verb $P2 192.168.241.2 8080)"
erw "IPv6 UDM -> 1691:8080 (keine IPv6-Freigabe)" "keine Verbindung" "$(verb $HP 2a02:16a:1400:f160::2 8080)"
erw "IPv6 UDM -> 1692:8080 (IPv6-Freigabe, aber Quelle nicht in quellen_v6)" "keine Verbindung" "$(verb $HP 2a02:16a:1400:f161::2 8080)"
erw "IPv6 TCP 1691 -> 1693:8080 (gleiches VRF)" "p1693 quelle 2a02:16a:1400:f160::2" "$(verb $P1 2a02:16a:1400:f162::2 8080)"
erw "IPv6 TCP 1691 -> 1692:8080 (anderes VRF, gleiche Wohnung)" "keine Verbindung" "$(verb $P1 2a02:16a:1400:f161::2 8080)"
erw "IPv6 TCP 1692 -> 1693:8080 (anderes VRF)" "keine Verbindung" "$(verb $P2 2a02:16a:1400:f162::2 8080)"
erw "1694 (andere Wohnung) -> .240:16002" "keine Verbindung" "$(verb $P4 100.64.169.240 16002)"
echo "=== 4 Neustart der router-api mit Bestand"
kill $SP; sleep 0.5
# wie nach einem Neustart des CT: alles im Kernel weg, nur die Zustandsdateien bleiben
nft delete table inet rosenweg; for v in 1691 1692 1693 1694; do ip link del eth0.$v; done
for d in $(ip -br link show type vrf | cut -d' ' -f1); do ip link del $d; done
ip addr del 100.64.169.240/24 dev eth0; ip addr del 100.64.169.230/24 dev eth0
while ip rule del pref 890 2>/dev/null; do :; done; while ip -6 rule del pref 890 2>/dev/null; do :; done
echo "  vorher leer: VRFs $(ip -br link show type vrf | wc -l), Regeln 890: $(ip rule show | grep -c '^890:')"
start; echo "  wiederhergestellt: $(grep -c 'wiederhergestellt$' srv.log), nicht: $(grep -c 'nicht wiederhergestellt' srv.log)"; grep 'nicht wiederhergestellt' srv.log | head -3
echo "  danach: VRFs $(ip -br link show type vrf | cut -d' ' -f1 | tr '\n' ' '), Regeln 890: $(ip rule show | grep -c '^890:') + v6 $(ip -6 rule show | grep -c '^890:')"
matrix
t GEHT "1691 -> 1693 (gleiches VRF)" C $P1 $P 192.168.243.2
t ZU   "1691 -> 1692 (anderes VRF)" C $P1 $P 192.168.242.2
erw "UDM -> .240:16001 nach Neustart" "p1692 quelle 100.64.169.1" "$(verb $HP 100.64.169.240 16001)"
echo "  nft-Regeln doppelt nach Neustart: $(nft list table inet rosenweg | grep -o 'comment "[^"]*"' | sort | uniq -d | tr '\n' ' ')(leer = keine)"
echo "=== 5 VRF-Wechsel: 1693 von a9001 nach v9002"
RA POST /vlans "$(n 1693 243 "$B24,\"vrf\":\"v9002\"" 2)" | cut -c1-140
ip -o link show | grep -oE 'eth0\.1693@eth0.*master [a-z0-9-]+' | sed 's/@.*master/ master/'
ip -4 -o addr show dev eth0 | grep -c '100.64.169.240' | sed 's/^/  .240 noch da (1 = ja): /'
matrix
t ZU   "1691 -> 1693 (jetzt anderes VRF)" C $P1 $P 192.168.243.2
t GEHT "1692 -> 1693 (jetzt gleiches VRF)" C $P2 $P 192.168.243.2
t GEHT "IPv6 1692 -> 1693 (jetzt gleiches VRF)" C $P2 $P6 2a02:16a:1400:f162::2
erw "IPv6 TCP 1691 -> 1693:8080 (jetzt anderes VRF)" "keine Verbindung" "$(verb $P1 2a02:16a:1400:f162::2 8080)"
erw "IPv6 TCP 1692 -> 1693:8080 (jetzt gleiches VRF)" "p1693 quelle 2a02:16a:1400:f161::2" "$(verb $P2 2a02:16a:1400:f162::2 8080)"
erw "TCP 1692 -> 1693:8080 (jetzt gleiches VRF)" "p1693 quelle 192.168.242.2" "$(verb $P2 192.168.243.2 8080)"
echo "=== 6 Wechsel, der nicht geht (Netz von 1693 ueberschneidet 1691): Netz muss stehen bleiben"
RA POST /vlans '{"vlan":1693,"gateway":"192.168.241.1","dhcp_from":"192.168.241.2","dhcp_to":"192.168.241.6",'"$B24"',"vrf":"a9001"}' | cut -c1-200
t GEHT "1693 -> 1.1.1.1 nach abgelehntem Wechsel" C $P3 $P 1.1.1.1
t GEHT "1692 -> 1693 nach abgelehntem Wechsel" C $P2 $P 192.168.243.2
echo "--- VRF eines anderen: $(RA POST /vlans "$(n 1694 241 '"mask":29,"einheit":23,"ausgang":"100.64.169.230","vrf":"v9002"' 3)" | cut -c1-160)"
echo "=== 7 Abbau"
RA DELETE /vlans/1691 | cut -c1-80; echo "  nach 1691: VRFs $(ip -br link show type vrf | cut -d' ' -f1 | tr '\n' ' ') .240: $(ip -4 -o addr show dev eth0 | grep -c 169.240)"
RA DELETE /vlans/1693 | cut -c1-80; echo "  nach 1693: VRFs $(ip -br link show type vrf | cut -d' ' -f1 | tr '\n' ' ') .240: $(ip -4 -o addr show dev eth0 | grep -c 169.240)"
RA DELETE /vlans/1692 | cut -c1-80; echo "  nach 1692: VRFs $(ip -br link show type vrf | cut -d' ' -f1 | tr '\n' ' ') .240: $(ip -4 -o addr show dev eth0 | grep -c 169.240)"
t GEHT "1694 (Einheit 23) laeuft weiter" C $P4 $P 1.1.1.1
RA DELETE /vlans/1694 | cut -c1-80
echo "--- danach"; ip rule show; ip -6 rule show; echo "VRFs: $(ip -br link show type vrf | wc -l)"; ip -4 -o addr show dev eth0 | sed 's/.*inet //; s/ .*//' | tr '\n' ' '; echo
ls /etc/rosenweg-router-api/vlans /etc/rosenweg-router-api/portfreigaben /etc/dnsmasq-usernetz 2>/dev/null | tr '\n' ' '; echo
nft list table inet rosenweg | grep -c comment | sed 's/^/Regeln mit Kommentar uebrig: /'; nft list table inet rosenweg | grep comment | cut -c1-150
echo "=== 8 Umzug wie Antrag 4: Netz ohne VRF (Altbestand) -> VRF a4"
H nft 'add rule inet z in ip saddr 100.64.169.9 icmp type echo-request counter comment "v4-von-9"'
RA POST /vlans '{"vlan":1691,"gateway":"192.168.241.1","mask":29,"dhcp_from":"192.168.241.2","dhcp_to":"192.168.241.6","prefix6":"2a02:16a:1400:f160::/64"}' | cut -c1-200
t GEHT "Altbestand 1691 -> 1.1.1.1" C $P1 $P 1.1.1.1
t GEHT "Altbestand IPv6 1691 -> 2001:db8::1" C $P1 $P6 2001:db8::1
echo "  Quelle .9 (Pakete): $(H nft list table inet z | grep v4-von-9 | grep -o 'packets [0-9]*')  RA-Zeile: $(grep option6 /etc/dnsmasq.d/vlan-1691.conf)"
RA POST /vlans "$(n 1691 241 '"mask":29,"einheit":24,"ausgang":"100.64.169.240","vrf":"a4"' 0)" | cut -c1-330
H nft reset counters table inet z >/dev/null 2>&1
t GEHT "nach Umzug 1691 -> 1.1.1.1" C $P1 $P 1.1.1.1
t GEHT "nach Umzug IPv6 1691 -> 2001:db8::1" C $P1 $P6 2001:db8::1
echo "  Quelle .9: $(H nft list table inet z | grep v4-von-9 | grep -o 'packets [0-9]*'), Quelle .240: $(H nft list table inet z | grep v4-von-240 | grep -o 'packets [0-9]*')"
echo "  $(ip -o link show | grep -oE 'eth0\.1691@eth0.*master [a-z0-9-]+' | sed 's/@.*master/ master/'); Altdatei da: $(ls /etc/dnsmasq.d/ | grep -c vlan-1691); RA-Zeile: $(grep option6 /etc/dnsmasq-usernetz/1691.conf)"
echo "  alte Regeln ohne Kommentar uebrig: $(nft list table inet rosenweg | grep 'eth0.1691' | grep -vc comment)"
echo "=== 9 Stand ohne VRF-Namen (aeltere Kern-API): vrf-e24, alte Marke je Einheit wird weggeraeumt"
RA DELETE /vlans/1691 | cut -c1-60
nft 'add chain inet rosenweg mangle_pre { type filter hook prerouting priority mangle; policy accept; }'
nft 'add rule inet rosenweg mangle_pre ct zone 24 ct mark set 24 meta mark set 24 comment "e24-mark"'
# fruehere Regel «ICMPv6 mit Echo von aussen» nachstellen: muss beim Einrichten verschwinden
nft 'add rule inet rosenweg forward iifname "eth0" oifname "eth0.1691" ip6 daddr 2a02:16a:1400:f160::/64 icmpv6 type { echo-request, destination-unreachable, packet-too-big, time-exceeded, parameter-problem } accept comment "un-1691-fwd6-icmp"'
RA POST /vlans "$(n 1691 241 '"mask":29,"einheit":24,"ausgang":"100.64.169.240"' 0)" | cut -c1-200
RA POST /vlans "$(n 1692 242 '"mask":29,"einheit":24,"ausgang":"100.64.169.240","vrf":"v9002"' 1)" | cut -c1-90
echo "  alte Marke uebrig: $(nft list table inet rosenweg | grep -c 'comment "e24-mark"'); $(ip rule show | grep -E '^(890|924):' | tr '\n' ';')"
erw "alte ICMPv6-Regel mit Echo weg (Anzahl)" "0" "$(nft list table inet rosenweg | grep -c 'comment "un-1691-fwd6-icmp"')"
t ZU   "IPv6-Ping UDM -> 1691 nach Umstellung der alten Regel" H $P6 2a02:16a:1400:f160::2
t GEHT "vrf-e24: 1691 -> 1.1.1.1" C $P1 $P 1.1.1.1
t GEHT "v9002 neben vrf-e24: 1692 -> 1.1.1.1" C $P2 $P 1.1.1.1
t ZU   "vrf-e24 1691 -> v9002 1692" C $P1 $P 192.168.242.2
RA DELETE /vlans/1691 | cut -c1-60; RA DELETE /vlans/1692 | cut -c1-60
echo "  danach: VRFs $(ip -br link show type vrf | wc -l), Regeln: $(ip rule show | grep -cE '^(890|924):'), .240: $(ip -4 -o addr show dev eth0 | grep -c 169.240)"
[ -n "$FALSCH" ] && echo "=== ERGEBNIS: ES GIBT ABWEICHUNGEN" || echo "=== ERGEBNIS: alle Erwartungen erfuellt"
kill $SP $HP $P1 $P2 $P3 $P4 $XP $(jobs -p) 2>/dev/null
rm -rf "$W"
[ -z "$FALSCH" ]
