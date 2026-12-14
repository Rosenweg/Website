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
function vrfSkriptBefehle(p) {
  const v = p.vlan, n = p.einheit, iface = `eth0.${v}`, vrf = `vrf-e${n}`, t = 1000 + n, pref = 900 + n;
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
    { pruef: `ip rule show | grep -qE '^${pref}:.*lookup ${t}( |$)'`, cmd: `ip rule add pref ${pref} fwmark ${n} lookup ${t}` },
    { cmd: `nft 'add chain inet rosenweg raw_pre { type filter hook prerouting priority raw; policy accept; }'` },
    { cmd: `nft 'add chain inet rosenweg raw_out { type filter hook output priority raw; policy accept; }'` },
    { cmd: `nft 'add chain inet rosenweg mangle_pre { type filter hook prerouting priority mangle; policy accept; }'` },
    { cmd: `nft 'add chain inet rosenweg nat_pre { type nat hook prerouting priority dstnat; policy accept; }'` },
    regel('raw_pre', `iifname "${iface}" ct zone set ${n}`, `un-${v}-zone`),
    regel('raw_pre', `iifname "eth0" ip daddr ${p.ausgang} ct zone set ${n}`, `e${n}-zone-ein`),
    regel('raw_out', `oifname "eth0" ip saddr ${p.ausgang} ct zone set ${n}`, `e${n}-zone-aus`),
    regel('mangle_pre', `ct zone ${n} ct mark set ${n} meta mark set ${n}`, `e${n}-mark`),
    regel('forward', `iifname { "${iface}", "${vrf}" } oifname "eth0" ip saddr ${netz} accept`, `un-${v}-fwd-aus`),
    regel('forward', `iifname "eth0" oifname "${iface}" ct zone ${n} ct state established,related accept`, `un-${v}-fwd-ein`),
    regel('nat_post', `oifname "eth0" ct zone ${n} snat ip to ${p.ausgang}`, `e${n}-snat`, true),
  ];
}

// Bash-Skript fuer den Router-CT, wenn router-api nicht erreichbar ist.
// Laeuft als root auf dem PVE-Host (pct exec). Alle Werte sind vorher geprueft
// (Aufrufer: buildRouterLxcProvisionScript). p: {id, name, vlan, subnet, gateway,
// mask, dhcp_from, dhcp_to, lxc, einheit?, ausgang?}. Das Skript schreibt auch
// die Zustandsdatei der router-api, damit ein Neustart das Netz wiederherstellt.
function routerLxcSkript(p) {
  const v = p.vlan, iface = `eth0.${v}`;
  const vrf = p.einheit !== undefined && p.einheit !== null;
  const zustand = JSON.stringify(vrf
    ? { vlan: Number(v), gateway: p.gateway, mask: p.mask, dhcp_from: p.dhcp_from, dhcp_to: p.dhcp_to, einheit: p.einheit, ausgang: p.ausgang }
    : { vlan: Number(v), gateway: p.gateway, mask: p.mask, dhcp_from: p.dhcp_from, dhcp_to: p.dhcp_to });
  const zeile = (b) => (b.pruef ? `{ ${b.pruef}; } >/dev/null 2>&1 || ${b.cmd}` : b.cmd);
  const kopf = `#!/usr/bin/env bash
# Provisioning für Netzwerk-Antrag #${p.id} (${p.name || ''})
#   User-VLAN:    ${v}
#   Subnet:       ${p.subnet}
#   Gateway:      ${p.gateway}/${p.mask}
#   DHCP-Range:   ${p.dhcp_from} - ${p.dhcp_to}
#   Router-LXC:   ${p.lxc}  (Hausnetz ungetaggt auf eth0)
${vrf ? `#   Einheit:      ${p.einheit}  (VRF vrf-e${p.einheit}, Ausgang ${p.ausgang})\n` : `#   ohne Einheit: Haupttabelle, masquerade auf die eigene Adresse\n`}#
# Ersatz, wenn router-api im CT nicht erreichbar ist. Auf einem PVE-Host
# ausführen, auf dem CT ${p.lxc} läuft (copy/paste). Idempotent.

set -euo pipefail
LXC=${p.lxc}

pct exec $LXC -- bash -s <<'CT' 2>&1 | sed 's/^/  /'
set -euo pipefail
# Weiterleitung fest (überlebt Neustart)
echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/90-usernetz-router.conf
sysctl -q -w net.ipv4.ip_forward=1
nft add table inet rosenweg
nft 'add chain inet rosenweg forward { type filter hook forward priority filter; policy drop; }'
nft 'add chain inet rosenweg nat_post { type nat hook postrouting priority srcnat; policy accept; }'
nft 'add chain inet rosenweg input { type filter hook input priority filter; policy accept; }'
`;
  let rumpf;
  if (vrf) {
    rumpf = `# Haus-Gateway und Maske von eth0 (primäre Adresse, nicht die .n0)
HGW=$(ip -4 route show default | awk '$1=="default" && $2=="via" && $5=="eth0" {print $3; exit}')
M0=$(ip -4 -o addr show dev eth0 | awk '!/secondary/ {split($4,a,"/"); print a[2]; exit}')
[ -n "$HGW" ] && [ -n "$M0" ] || { echo "eth0 ohne Default-Route/Adresse" >&2; exit 1; }
# Altbestand dieses VLANs (ohne VRF) aus dem Haupt-dnsmasq nehmen
if [ -f /etc/dnsmasq.d/vlan-${v}.conf ]; then rm -f /etc/dnsmasq.d/vlan-${v}.conf; systemctl restart dnsmasq; fi
# VRF, VLAN, Routen, .n0 (nur Zusatzadresse), Regeln
${vrfSkriptBefehle(p).map(zeile).join('\n')}
# DHCP im VRF: eigene dnsmasq-Instanz nur für dieses VLAN, DNS = Haus-Gateway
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
# router-api: Usernetz VLAN ${v}, Einheit ${p.einheit} (VRF vrf-e${p.einheit}), nur DHCP
port=0
bind-interfaces
interface=${iface}
dhcp-range=${p.dhcp_from},${p.dhcp_to},12h
dhcp-option=3,${p.gateway}
dhcp-option=6,$HGW
dhcp-leasefile=/var/lib/misc/dnsmasq-usernetz-${v}.leases
pid-file=/run/dnsmasq-usernetz-${v}.pid
EOF
systemctl restart dnsmasq-usernetz@${v}.service
`;
  } else {
    rumpf = `# VLAN-Interface auf eth0
ip link show ${iface} >/dev/null 2>&1 || ip link add link eth0 name ${iface} type vlan id ${v}
ip link set ${iface} up
ip addr replace ${p.gateway}/${p.mask} dev ${iface}
# dnsmasq (DHCP + DNS-Forwarder auf dem Gateway)
mkdir -p /etc/dnsmasq.d
cat > /etc/dnsmasq.d/vlan-${v}.conf <<EOF
interface=${iface}
bind-interfaces
dhcp-range=${p.dhcp_from},${p.dhcp_to},12h
dhcp-option=tag:${iface},3,${p.gateway}
dhcp-option=tag:${iface},6,${p.gateway}
EOF
echo 'server=/ad.rosenweg4303.ch/100.64.2.30' > /etc/dnsmasq.d/00-forward.conf
systemctl restart dnsmasq
# nftables: Usernetz -> Hausnetz (eth0), masquerade
nft list chain inet rosenweg forward | grep -qF 'iifname "${iface}" oifname "eth0" accept' || nft add rule inet rosenweg forward iifname '"${iface}"' oifname '"eth0"' accept
nft list chain inet rosenweg forward | grep -qF 'iifname "eth0" oifname "${iface}" ct state established,related accept' || nft add rule inet rosenweg forward iifname '"eth0"' oifname '"${iface}"' ct state established,related accept
nft list chain inet rosenweg nat_post | grep -qF 'oifname "eth0" masquerade' || nft add rule inet rosenweg nat_post oifname '"eth0"' masquerade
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
`;
}

module.exports = { usernetzEinheit, belegteSubnetze, subnetzKollision, vrfSkriptBefehle, routerLxcSkript, cidrBereich };
