// Usernetze mit VRF je Einheit (Entscheid Stefan 14.12.2026).
// Auf dem Usernetz-Router-CT eines Hauses bekommt jede Einheit ein eigenes
// VRF; ihre Usernetze duerfen sich darum mit denen anderer Einheiten
// ueberschneiden. Ausgang ist die .n0 der Einheit im Hausnetz
// (lib/adressblock.js), Umsetzung im CT: router-api/server.js (vrfBefehle).
//
// Hier nur reine Funktionen: welche Einheit ein Antrag hat, welche Subnetze
// fuer die Kollisionspruefung zaehlen und das Ersatzskript fuer den Router-CT.
'use strict';

const net = require('net');
const adressblock = require('./adressblock');

function ipZuZahl(ip) { return ip.split('.').reduce((n, o) => n * 256 + Number(o), 0); }
function cidrBereich(cidr) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(cidr || '').trim());
  if (!m || !net.isIPv4(m[1])) return null;
  const maske = Number(m[2]);
  if (maske < 8 || maske > 32) return null;
  const groesse = 2 ** (32 - maske);
  const start = Math.floor(ipZuZahl(m[1]) / groesse) * groesse;
  return { start, ende: start + groesse - 1, maske };
}

// Einheit eines Antrags fuer den Router: aus haus/einheit_nr der Wohnung.
// Nur wenn der Block im Hausnetz dieses Routers liegt (Block-VLAN = Client-VLAN
// des Routers), sonst null (dann Altbestand: Haupttabelle, Kollision pro Router).
function usernetzEinheit(wohnung, routerClientVlan) {
  if (!wohnung) return null;
  const block = adressblock.blockBerechnen(wohnung.haus, wohnung.einheit_nr);
  if (!block || Number(routerClientVlan) !== block.vlan) return null;
  return {
    einheit: block.einheit_nr,
    ausgang: block.adressen[0].ip,          // .n0
    schluessel: `${block.haus}:${block.einheit_nr}`,
  };
}

// Welche bestehenden Usernetze zaehlen fuer die Ueberschneidung?
// rows: [{ id, subnet_v4, haus, einheit_nr }] desselben Routers.
// Mit Einheit: nur Netze derselben Einheit (das VRF trennt die anderen).
// Ohne Einheit: alle Netze des Routers, wie bisher.
function belegteSubnetze(rows, eigene, routerClientVlan) {
  return (rows || []).filter(r => {
    if (!r || !r.subnet_v4) return false;
    if (!eigene) return true;
    const e = usernetzEinheit(r, routerClientVlan);
    return !!e && e.schluessel === eigene.schluessel;
  });
}

// Erstes Netz, mit dem sich cidr ueberschneidet, sonst null.
function subnetzKollision(cidr, rows, eigene, routerClientVlan) {
  const k = cidrBereich(cidr);
  if (!k) return null;
  for (const r of belegteSubnetze(rows, eigene, routerClientVlan)) {
    const b = cidrBereich(String(r.subnet_v4));
    if (b && !(k.ende < b.start || k.start > b.ende)) return r;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Befehle im CT fuer ein VLAN im VRF seiner Einheit. Muss mit
// router-api/server.js vrfBefehle uebereinstimmen (Test prueft das); Haus-
// Gateway und eth0-Maske ermittelt das Skript erst im CT ($HGW, $M0).
// Namen und Nummern eines VRF wie router-api/server.js vrfNamen: mit p.vrf
// (v<id> gewaehltes VRF der Wohnung, a<antrag> eigenes VRF des Antrags) je
// Zuteilung, ohne das VRF der Einheit wie vor dem 24.12.2026.
const VRF_NAME_RE = /^([va])([1-9]\d{0,7})$/;
function vrfNamen(einheit, vrfName) {
  const n = Number(einheit);
  const m = vrfName === undefined || vrfName === null || vrfName === '' ? null : VRF_NAME_RE.exec(String(vrfName));
  if (!m) {
    if (vrfName !== undefined && vrfName !== null && vrfName !== '') throw new Error('vrf muss v<Nummer> oder a<Nummer> sein');
    return { name: `e${n}`, vrf: `vrf-e${n}`, tabelle: 1000 + n, pref: 900 + n, mark: n };
  }
  const nr = (m[1] === 'v' ? 100000000 : 200000000) + Number(m[2]);
  return { name: m[0], vrf: `vrf-${m[0]}`, tabelle: nr, pref: 890, mark: nr };
}

function vrfSkriptBefehle(p) {
  const v = p.vlan, n = p.einheit, iface = `eth0.${v}`;
  const { name, vrf, tabelle: t, pref, mark } = vrfNamen(n, p.vrf);
  const netz = (() => { const b = cidrBereich(`${p.gateway}/${p.mask}`); return b ? `${[24, 16, 8, 0].map(s => Math.floor(b.start / 2 ** s) % 256).join('.')}/${p.mask}` : ''; })();
  const regel = (chain, r, tag, einf) => ({
    pruef: `nft list chain inet rosenweg ${chain} | grep -qF 'comment "${tag}"'`,
    cmd: `nft '${einf ? 'insert' : 'add'} rule inet rosenweg ${chain} ${r} comment "${tag}"'`,
  });
  return [
    { pruef: `ip link show ${vrf}`, cmd: `ip link add ${vrf} type vrf table ${t}` },
    { cmd: `ip link set ${vrf} up` },
    { pruef: `ip link show ${iface}`, cmd: `ip link add link eth0 name ${iface} type vlan id ${v}` },
    { pruef: `ip -o link show ${iface} | grep -qF ' master ${vrf} '`, cmd: `ip link set ${iface} master ${vrf}` },
    { cmd: `ip link set ${iface} up` },
    { cmd: `ip addr replace ${p.gateway}/${p.mask} dev ${iface}` },
    { cmd: `ip route replace table ${t} unreachable default metric 4278198272` },
    { cmd: `ip route replace table ${t} default via $HGW dev eth0 onlink` },
    { pruef: `ip -4 -o addr show dev eth0 | grep -qF ' inet ${p.ausgang}/'`, cmd: `ip addr add ${p.ausgang}/$M0 dev eth0 noprefixroute` },
    { pruef: `ip rule show | grep -qE '^${pref}:.*fwmark 0x${mark.toString(16)} .*lookup ${t}( |$)'`, cmd: `ip rule add pref ${pref} fwmark ${mark} lookup ${t}` },
    { cmd: `nft 'add chain inet rosenweg raw_pre { type filter hook prerouting priority raw; policy accept; }'` },
    { cmd: `nft 'add chain inet rosenweg raw_out { type filter hook output priority raw; policy accept; }'` },
    { cmd: `nft 'add chain inet rosenweg mangle_pre { type filter hook prerouting priority mangle; policy accept; }'` },
    { cmd: `nft 'add chain inet rosenweg nat_pre { type nat hook prerouting priority dstnat; policy accept; }'` },
    regel('raw_pre', `iifname "${iface}" ct zone set ${n}`, `un-${v}-zone`),
    regel('raw_pre', `iifname "eth0" ip daddr ${p.ausgang} ct zone set ${n}`, `e${n}-zone-ein`),
    regel('raw_out', `oifname "eth0" ip saddr ${p.ausgang} ct zone set ${n}`, `e${n}-zone-aus`),
    regel('mangle_pre', `iifname "${iface}" ct mark set ${mark}`, `un-${v}-vrfmark-${name}`),
    regel('mangle_pre', `iifname "eth0" ct zone ${n} meta mark set ct mark`, `e${n}-markein`),
    regel('forward', `iifname { "${iface}", "${vrf}" } oifname "eth0" ip saddr ${netz} accept`, `un-${v}-fwd-aus`),
    regel('forward', `iifname "eth0" oifname "${iface}" ct zone ${n} ct state established,related accept`, `un-${v}-fwd-ein`),
    regel('forward', `iifname != "eth0" oifname "${iface}" ct mark ${mark} accept`, `un-${v}-fwd-vrf`),
    regel('nat_post', `oifname "eth0" ct zone ${n} snat ip to ${p.ausgang}`, `e${n}-snat`, true),
  ];
}

// IPv6-Befehle im CT fuer ein VLAN mit prefix6 (/64, vorher geprueft). Muss mit
// router-api/server.js v6Befehle uebereinstimmen (Test); $R6 = RA-Router (fe80::)
// auf eth0, ermittelt das Skript im CT.
const V6_BEREICH = '2a02:16a:1400:f000::/52';
function v6SkriptBefehle(p) {
  if (!p.prefix6) return [];
  const v = p.vlan, iface = `eth0.${v}`, mitVrf = p.einheit !== undefined && p.einheit !== null;
  const gw6 = String(p.prefix6).replace(/::\/64$/, '::1');
  const regel = (chain, r, tag, einf) => ({
    pruef: `nft list chain inet rosenweg ${chain} | grep -qF 'comment "${tag}"'`,
    cmd: `nft '${einf ? 'insert' : 'add'} rule inet rosenweg ${chain} ${r} comment "${tag}"'`,
  });
  const b = [
    { cmd: `ip -6 addr replace ${gw6}/64 dev ${iface}` },
    regel('nat_post', `oifname "eth0" ip6 saddr ${V6_BEREICH} accept`, 'usernetz6-kein-nat', true),
    { cmd: `nft 'add chain inet rosenweg raw_pre { type filter hook prerouting priority raw; policy accept; }'` },
    regel('raw_pre', `iifname "${iface}" ip6 saddr != { ${p.prefix6}, fe80::/10, ::/128 } drop`, `un-${v}-quelle6`),
  ];
  let ein = `iifname "${iface}"`;
  if (mitVrf) {
    const n = Number(p.einheit);
    const { vrf, tabelle: t, pref } = vrfNamen(n, p.vrf);
    ein = `iifname { "${iface}", "${vrf}" }`;
    b.push(
      { cmd: `ip -6 route replace table ${t} unreachable default metric 4278198272` },
      { cmd: `ip -6 route replace table ${t} default via $R6 dev eth0` },
      { pruef: `ip -6 rule show pref ${pref} | grep -qE 'to ${p.prefix6} iif eth0 lookup ${t}( |$)'`, cmd: `ip -6 rule add pref ${pref} iif eth0 to ${p.prefix6} lookup ${t}` },
      regel('raw_pre', `iifname "eth0" ip6 daddr ${p.prefix6} ct zone set ${n}`, `un-${v}-zone6`),
    );
  }
  b.push(
    regel('forward', `${ein} oifname "eth0" ip6 saddr ${p.prefix6} accept`, `un-${v}-fwd6-aus`),
    regel('forward', `iifname "eth0" oifname "${iface}" ip6 daddr ${p.prefix6} ct state established,related accept`, `un-${v}-fwd6-ein`),
    regel('forward', `iifname "eth0" oifname "${iface}" ip6 daddr ${p.prefix6} icmpv6 type { destination-unreachable, packet-too-big, time-exceeded, parameter-problem } accept`, `un-${v}-fwd6-fehler`),
    { pruef: `! nft list chain inet rosenweg forward | grep -qF 'comment "un-${v}-fwd6-icmp"'`,
      cmd: `for h in $(nft -a list chain inet rosenweg forward | sed -n 's/.*comment "un-${v}-fwd6-icmp" # handle \\([0-9]*\\)$/\\1/p'); do nft delete rule inet rosenweg forward handle $h; done` },
  );
  return b;
}

// RA nur von der UDM (MAC des IPv4-Gateways). Muss mit router-api/server.js
// raSchutzBefehle uebereinstimmen (Test); $UDMMAC ermittelt das Skript im CT.
// In den einfach gequoteten nft-Befehlen wird die MAC per '"$UDMMAC"' eingesetzt.
const UDMMAC = `'"$UDMMAC"'`;
function raSchutzSkriptBefehle() {
  return [{
    pruef: `nft list chain inet rosenweg input | grep -qF 'comment "ra-nur-udm ${UDMMAC}"'`,
    cmd: `nft 'add rule inet rosenweg input iifname "eth0" icmpv6 type { nd-router-advert, nd-redirect } ether saddr != ${UDMMAC} drop comment "ra-nur-udm ${UDMMAC}"'`,
  }];
}

// Altbestand ohne Einheit: wie router-api/server.js altRegeln / altRegelnVeraltet
// (Test). IPv4 nur aus dem eigenen Subnetz, masquerade nur IPv4.
function altSkriptRegeln(p) {
  const iface = `eth0.${p.vlan}`;
  const b = cidrBereich(p.subnet);
  const netz = b ? `${[24, 16, 8, 0].map(x => Math.floor(b.start / 2 ** x) % 256).join('.')}/${b.maske}` : String(p.subnet);
  return [
    ['forward', `iifname "${iface}" oifname "eth0" ip saddr ${netz} accept`],
    ['forward', `iifname "eth0" oifname "${iface}" ip daddr ${netz} ct state established,related accept`],
    ['nat_post', 'oifname "eth0" meta nfproto ipv4 masquerade'],
  ];
}
function altSkriptVeraltet(vlan) {
  const iface = `eth0.${vlan}`;
  return [
    ['forward', `iifname "${iface}" oifname "eth0" accept # handle`],
    ['forward', `iifname "eth0" oifname "${iface}" ct state established,related accept # handle`],
    ['nat_post', 'oifname "eth0" masquerade # handle'],
  ];
}

// Bash-Skript fuer den Router-CT, wenn router-api nicht erreichbar ist.
// Laeuft als root auf dem PVE-Host (pct exec). Alle Werte sind vorher geprueft
// (Aufrufer: buildRouterLxcProvisionScript). p: {id, name, vlan, subnet, gateway,
// mask, dhcp_from, dhcp_to, lxc, einheit?, ausgang?, prefix6?, praefix60?}. Das Skript schreibt auch
// die Zustandsdatei der router-api, damit ein Neustart das Netz wiederherstellt.
function routerLxcSkript(p) {
  const v = p.vlan, iface = `eth0.${v}`;
  const vrf = p.einheit !== undefined && p.einheit !== null;
  const v6 = p.prefix6 ? { prefix6: p.prefix6 } : {};
  // im VRF die UDM im Hausnetz (p.dns6 von der Kern-API); ohne dns6 dort keiner.
  const dns6 = vrf && p.prefix6 && p.dns6 && /^[0-9a-f:]{3,39}$/.test(String(p.dns6)) ? String(p.dns6) : null;
  const zustand = JSON.stringify(vrf
    ? { vlan: Number(v), gateway: p.gateway, mask: p.mask, dhcp_from: p.dhcp_from, dhcp_to: p.dhcp_to, einheit: p.einheit, ausgang: p.ausgang, ...(p.vrf ? { vrf: p.vrf } : {}), ...v6, ...(dns6 ? { dns6 } : {}) }
    : { vlan: Number(v), gateway: p.gateway, mask: p.mask, dhcp_from: p.dhcp_from, dhcp_to: p.dhcp_to, ...v6 });
  const zeile = (b) => (b.pruef ? `{ ${b.pruef}; } >/dev/null 2>&1 || ${b.cmd}` : b.cmd);
  const ra = p.prefix6 ? `enable-ra\ndhcp-range=::,constructor:${iface},ra-only,64,12h\n` : '';
  // DNS im RA (Entscheid Stefan 24.12.2026): ohne VRF der Router selbst (<Praefix>::1),
  // im VRF die UDM im Hausnetz (p.dns6 von der Kern-API); ohne dns6 dort keiner.
  const gw6 = p.prefix6 ? String(p.prefix6).replace(/::\/64$/, '::1') : null;
  const v6Teil = p.prefix6 ? `# IPv6 ${p.prefix6}: Gateway ::1, kein NAT, rein nur established (+ ICMPv6)
${v6SkriptBefehle(p).map(zeile).join('\n')}
` : '';
  const kopf = `#!/usr/bin/env bash
# Provisioning für Netzwerk-Antrag #${p.id} (${p.name || ''})
#   User-VLAN:    ${v}
#   Subnet:       ${p.subnet}
#   Gateway:      ${p.gateway}/${p.mask}
#   DHCP-Range:   ${p.dhcp_from} - ${p.dhcp_to}
#   Router-LXC:   ${p.lxc}  (Hausnetz ungetaggt auf eth0)
${p.prefix6 ? `#   IPv6:         ${p.prefix6}  (Gateway ::1, SLAAC; /60 des Routers ${p.praefix60 || '?'})\n` : `#   IPv6:         FEHLT (kein subnet_v6) — IPv6 ist Pflicht, Provisioning über die Kern-API nachholen\n`}${vrf ? `#   Einheit:      ${p.einheit}  (VRF vrf-e${p.einheit}, Ausgang ${p.ausgang})\n` : `#   ohne Einheit: Haupttabelle, masquerade auf die eigene Adresse\n`}#
# Ersatz, wenn router-api im CT nicht erreichbar ist. Auf einem PVE-Host
# ausführen, auf dem CT ${p.lxc} läuft (copy/paste). Idempotent.

set -euo pipefail
LXC=${p.lxc}

pct exec $LXC -- bash -s <<'CT' 2>&1 | sed 's/^/  /'
set -euo pipefail
# Weiterleitung fest (überlebt Neustart). IPv6: accept_ra=2 VOR forwarding,
# sonst verliert eth0 die RA-Default-Route der UDM.
printf 'net.ipv4.ip_forward=1\nnet.ipv6.conf.eth0.accept_ra=2\nnet.ipv6.conf.all.forwarding=1\n' > /etc/sysctl.d/90-usernetz-router.conf
sysctl -q -w net.ipv4.ip_forward=1
sysctl -q -w net.ipv6.conf.eth0.accept_ra=2
sysctl -q -w net.ipv6.conf.all.forwarding=1
nft add table inet rosenweg
nft 'add chain inet rosenweg forward { type filter hook forward priority filter; policy drop; }'
nft 'add chain inet rosenweg nat_post { type nat hook postrouting priority srcnat; policy accept; }'
nft 'add chain inet rosenweg input { type filter hook input priority filter; policy accept; }'
# RA nur von der UDM: Vertrauensanker ist die MAC des IPv4-Gateways (ARP).
# Gespeichert für router-api (Neustart ohne ARP-Antwort: gespeicherte gilt).
HGW4=$(ip -4 route show default | awk '$1=="default" && $2=="via" && $5=="eth0" {print $3; exit}')
[ -n "$HGW4" ] && { ping -c1 -W1 "$HGW4" >/dev/null 2>&1 || true; }
UDMMAC=$( { [ -n "$HGW4" ] && ip -4 neigh show "$HGW4" dev eth0; } | grep -vE 'FAILED|INCOMPLETE' | grep -oE 'lladdr [0-9a-f:]{17}' | head -1 | cut -d' ' -f2 || true)
[ -n "$UDMMAC" ] || UDMMAC=$(grep -oE '^[0-9a-f:]{17}$' /etc/rosenweg-router-api/udm-mac 2>/dev/null || true)
if [ -n "$UDMMAC" ]; then
  mkdir -p -m 700 /etc/rosenweg-router-api
  echo "$UDMMAC" > /etc/rosenweg-router-api/udm-mac; chmod 600 /etc/rosenweg-router-api/udm-mac
  for h in $(nft -a list chain inet rosenweg input | grep -F 'comment "ra-nur-udm ' | grep -vF "comment \\"ra-nur-udm $UDMMAC\\"" | grep -oE '[0-9]+$'); do nft delete rule inet rosenweg input handle $h; done
  ${raSchutzSkriptBefehle().map(b => `{ ${b.pruef}; } >/dev/null 2>&1 || ${b.cmd}`).join('\n  ')}
else
  echo "WARNUNG: MAC des Haus-Gateways unbekannt, RA-Schutz nicht aktiv (router-api holt ihn nach)" >&2
fi
`;
  let rumpf;
  if (vrf) {
    rumpf = `# Haus-Gateway und Maske von eth0 (primäre Adresse, nicht die .n0)
HGW=$(ip -4 route show default | awk '$1=="default" && $2=="via" && $5=="eth0" {print $3; exit}')
M0=$(ip -4 -o addr show dev eth0 | awk '!/secondary/ {split($4,a,"/"); print a[2]; exit}')
[ -n "$HGW" ] && [ -n "$M0" ] || { echo "eth0 ohne Default-Route/Adresse" >&2; exit 1; }
${p.prefix6 ? `# RA-Router (UDM, fe80::) für die IPv6-Default-Route im VRF
# Nur ein Router, dessen Nachbareintrag die MAC der UDM hat.
R6=
for k in $(ip -6 route show default | grep -oE 'via fe80:[0-9a-f:]+ dev eth0' | awk '{print $2}'); do
  if [ -z "$UDMMAC" ] || ip -6 neigh show "$k" dev eth0 | grep -qF "lladdr $UDMMAC"; then R6=$k; break; fi
done
[ -n "$R6" ] || { echo "eth0 ohne IPv6-Default-Route der UDM (RA der UDM fehlt)" >&2; exit 1; }
` : ''}# Altbestand dieses VLANs (ohne VRF) aus dem Haupt-dnsmasq nehmen
if [ -f /etc/dnsmasq.d/vlan-${v}.conf ]; then rm -f /etc/dnsmasq.d/vlan-${v}.conf; systemctl restart dnsmasq; fi
# Marke je Einheit (Stand vor dem 24.12.2026) weg: sie würde die Marke je VRF überschreiben
for h in $(nft -a list chain inet rosenweg mangle_pre 2>/dev/null | grep -F 'comment "e${Number(p.einheit)}-mark"' | grep -oE 'handle [0-9]+$' | awk '{print $2}'); do nft delete rule inet rosenweg mangle_pre handle "$h"; done
# VRF, VLAN, Routen, .n0 (nur Zusatzadresse), Regeln
${vrfSkriptBefehle(p).map(zeile).join('\n')}
${v6Teil}# DHCP im VRF: eigene dnsmasq-Instanz nur für dieses VLAN, DNS = Haus-Gateway
mkdir -p /etc/dnsmasq-usernetz
cat > /etc/systemd/system/dnsmasq-usernetz@.service <<'EOF'
[Unit]
Description=dnsmasq DHCP fuer Usernetz VLAN %i (VRF, router-api)
After=network.target

[Service]
Type=simple
ExecStart=/usr/sbin/dnsmasq --keep-in-foreground --conf-file=/etc/dnsmasq-usernetz/%i.conf
Restart=on-failure
RestartSec=5
EOF
systemctl daemon-reload
cat > /etc/dnsmasq-usernetz/${v}.conf <<EOF
# router-api: Usernetz VLAN ${v}, Einheit ${p.einheit} (VRF ${vrfNamen(p.einheit, p.vrf).vrf}), nur DHCP
port=0
bind-interfaces
interface=${iface}
dhcp-range=${p.dhcp_from},${p.dhcp_to},12h
dhcp-option=3,${p.gateway}
dhcp-option=6,$HGW
dhcp-leasefile=/var/lib/misc/dnsmasq-usernetz-${v}.leases
pid-file=/run/dnsmasq-usernetz-${v}.pid
${ra}${p.prefix6 ? `dhcp-option=option6:dns-server${dns6 ? `,[${dns6}]` : ''}\n` : ''}EOF
systemctl restart dnsmasq-usernetz@${v}.service
`;
  } else {
    rumpf = `# VLAN-Interface auf eth0
ip link show ${iface} >/dev/null 2>&1 || ip link add link eth0 name ${iface} type vlan id ${v}
ip link set ${iface} up
ip addr replace ${p.gateway}/${p.mask} dev ${iface}
${v6Teil}# dnsmasq (DHCP + DNS-Forwarder auf dem Gateway${p.prefix6 ? ', RA/SLAAC' : ''})
mkdir -p /etc/dnsmasq.d
cat > /etc/dnsmasq.d/vlan-${v}.conf <<EOF
interface=${iface}
bind-interfaces
dhcp-range=${p.dhcp_from},${p.dhcp_to},12h
dhcp-option=tag:${iface},3,${p.gateway}
dhcp-option=tag:${iface},6,${p.gateway}
${ra}${p.prefix6 ? `dhcp-option=option6:dns-server,[${gw6}]\n` : ''}EOF
echo 'server=/ad.rosenweg4303.ch/100.64.2.30' > /etc/dnsmasq.d/00-forward.conf
systemctl restart dnsmasq
# nftables: Usernetz -> Hausnetz (eth0), nur IPv4 aus dem eigenen Subnetz, masquerade nur IPv4
# Altbestand bis 14.12.2026 (ohne Familie/Quelle) entfernen
${altSkriptVeraltet(v).map(([c, t]) => `for h in $(nft -a list chain inet rosenweg ${c} | grep -F '${t}' | grep -oE '[0-9]+$'); do nft delete rule inet rosenweg ${c} handle $h; done`).join('\n')}
${altSkriptRegeln(p).map(([c, r]) => `nft list chain inet rosenweg ${c} | grep -qF '${r}' || nft 'add rule inet rosenweg ${c} ${r}'`).join('\n')}
`;
  }
  return `${kopf}${rumpf}# Zustand für router-api (Wiederherstellung nach Neustart)
mkdir -p -m 700 /etc/rosenweg-router-api/vlans
echo '${zustand}' > /etc/rosenweg-router-api/vlans/${v}.json
chmod 600 /etc/rosenweg-router-api/vlans/${v}.json
CT

echo
echo "[OK] VLAN ${v} auf CT $LXC eingerichtet."
echo "     Teste DHCP von einem Gerät im VLAN ${v}."
${p.prefix6 ? `echo "     IPv6: UDM braucht die statische Route ${p.praefix60 || '<ROUTER_/60>'} -> globale eth0-Adresse des CT:"
pct exec $LXC -- ip -6 -o addr show dev eth0 scope global | grep -v temporary | awk '{print "       " $4}'
echo "     (UniFi Network-API rest/routing, Name «rosenweg: usernetze CT ${p.lxc}»; die Kern-API legt sie beim Provisioning an)"
` : ''}`;
}

module.exports = { vrfNamen, usernetzEinheit, belegteSubnetze, subnetzKollision, vrfSkriptBefehle, v6SkriptBefehle, raSchutzSkriptBefehle, altSkriptRegeln, altSkriptVeraltet, routerLxcSkript, cidrBereich };
