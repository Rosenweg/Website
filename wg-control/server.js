// wg-control — kleiner HTTP-Steuerdienst für den WireGuard-Server.
// Keine externen Abhängigkeiten (nur Node built-ins).
//
// Endpoints (Authorization: Bearer <WG_CONTROL_TOKEN>):
//   GET    /health                 ohne Auth
//   POST   /peers                  body: {name, email, vlan}
//                                  oder {name, vlans: [..]|"alle", public_key} — Sondergeraet,
//                                  ein Tunnel, darin je VLAN ein VXLAN (Ebene 2, siehe README)
//   GET    /peers
//   GET    /peers/:id
//   GET    /peers/:id/config       text/plain
//   GET    /peers/:id/qr           image/png
//   GET    /l2/geraete             MAC-Adressen hinter Sondergeraeten (gelernt auf den VXLAN)
//   PATCH  /peers/:id              body: {vlan} — Heim-VLAN wechseln
//                                  oder {l2_alle: true|false} — Sondergeraet folgt der VLAN-Liste
//   GET    /l2/vlans               VLANs auf Ebene 2 (fest + aus UniFi)
//   PUT    /l2/vlans               body: {vlans: [..]} — VLANs aus UniFi (Kern-API), ohne Neustart
//   DELETE /peers/:id
//
// State: /var/lib/wg-control/state.json (Single Source of Truth)
// WG-Config: /etc/wireguard/wg0.conf wird aus State regeneriert,
//   appliziert via `wg syncconf` (kein Disconnect).
// Routing: pro Heim-VLAN eine Routing-Tabelle (default via 100.64.<vlan>.1)
//   + MASQUERADE pro eth-Egress; pro Peer `ip rule from <peer_ip> table <vlan>`.

import { createServer } from 'node:http';
import { execFileSync, execSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';

const PORT             = parseInt(process.env.WG_CONTROL_PORT || '3001', 10);
const TOKEN            = process.env.WG_CONTROL_TOKEN || '';
const STATE_PATH       = process.env.WG_CONTROL_STATE || '/var/lib/wg-control/state.json';
const WG_CONF_PATH     = '/etc/wireguard/wg0.conf';
const WG_INTERFACE     = 'wg0';
const WG_SUBNET_CIDR   = '192.168.2.0/24';
const WG_SERVER_IP     = '192.168.2.1';
const WG_PEER_START    = 10;
const WG_PEER_END      = 250;
const WG_LISTEN_PORT   = parseInt(process.env.WG_LISTEN_PORT || '51830', 10);
const WG_ENDPOINT_HOST = process.env.WG_ENDPOINT_HOST || 'kooperation.rosenweg4303.ch';
const CLIENT_DNS       = process.env.WG_CLIENT_DNS || '100.64.2.1';

const VLAN_TO_IFACE = {
  9:   'eth1',  // Tiefgarage
  19:  'eth2',  // RW1
  29:  'eth3',  // RW2
  49:  'eth4',  // RW4
  59:  'eth5',  // RW5
  69:  'eth6',  // RW6
  89:  'eth7',  // RW8
  99:  'eth8',  // RW9
  109: 'eth9',  // RW10
  129: 'eth10', // RW12
  139: 'eth11', // RW13
  149: 'eth12', // RW14
  169: 'eth13', // RW16
  179: 'eth14', // RW17
  189: 'eth15', // RW18
};
const ALL_VLANS = Object.keys(VLAN_TO_IFACE).map(Number);

// ---------------------------- Ebene 2 (VXLAN) ----------------------------
// Sondergeraete (Access Points ausser Haus) fuehren ihre VLANs getaggt in EINEM
// VXLAN durch ihren WireGuard-Tunnel (Entscheid Stefan 15.12.2026). Hier endet es:
// je Sondergeraet ein vxp<n> (n = letzte Stelle der Tunneladresse, VNI = l2Vni)
// mit fester Gegenstelle in der VLAN-Bruecke L2_BRUECKE; die Bruecke laesst an
// diesem Anschluss nur die VLANs des Geraets durch. L2_BRUECKE, deren einziger Anschluss nach aussen der Trunk
// L2_TRUNK ist (eigene Schnittstelle des CT, ohne Adresse, VLANs getaggt).
// Die Geraete am Access Point landen so im echten Netz ihres VLANs: Adresse,
// IPv6 und Firewall kommen vom Router des VLANs wie im Haus.
// Die VLAN-Schnittstellen eth1..eth15 (Ebene 3, alle anderen Zugaenge) bleiben
// davon unberuehrt.
const L2_TRUNK   = process.env.WG_L2_TRUNK || 'eth16';
const L2_BRUECKE = 'brl2';
const VXLAN_PORT = 4789;
// VNI eines Sondergeraets: 100000 + letzte Stelle der Tunneladresse. Gleiche Regel
// im Access Point (wg-control/testrouter/rosenweg-ap-einrichten, VNI_BASIS).
const L2_VNI_BASIS = 100000;
function l2Stelle(p) { const m = /^192\.168\.2\.(\d{1,3})$/.exec(String(p.assigned_ip)); const n = m ? Number(m[1]) : NaN; return n >= 1 && n <= 254 ? n : null; }
function l2Vni(p) { const n = l2Stelle(p); return n == null ? null : L2_VNI_BASIS + n; }
function l2Dev(p) { const n = l2Stelle(p); return n == null ? null : `vxp${n}`; }
// Weitere VLANs nur fuer Ebene 2, z. B. Usernetze: WG_L2_VLANS_EXTRA=901,1301
const vlanOk = (v) => Number.isInteger(v) && v >= 2 && v <= 4094;
const L2_VLANS_FEST = [...new Set([...ALL_VLANS, ...String(process.env.WG_L2_VLANS_EXTRA || '')
  .split(',').map((s) => parseInt(s.trim(), 10)).filter(vlanOk)])];
// Dazu die Netze aus UniFi (PUT /l2/vlans durch die Kern-API, Stefan 16.12.2026):
// ein neues VLAN kommt ohne Neustart und ohne neue Anmeldung bei den Sondergeraeten
// mit l2_alle an. Steht in state.l2_vlans_unifi.
function l2Vlans() {
  const unifi = Array.isArray(state?.l2_vlans_unifi) ? state.l2_vlans_unifi : [];
  return [...new Set([...L2_VLANS_FEST, ...unifi])].sort((a, b) => a - b);
}
const L2_VLANS_MAX = 64;
// VLANs eines Sondergeraets: mit l2_alle immer die aktuelle Liste, sonst die beim
// Anlegen gespeicherte.
function peerL2(p) { return p.l2_alle ? l2Vlans() : (Array.isArray(p.l2_vlans) ? p.l2_vlans : []); }

if (!TOKEN) {
  console.error('FATAL: WG_CONTROL_TOKEN not set');
  process.exit(1);
}

// ----------------------------------- State ----------------------------------

// 0600 — nicht die Vorgabe.
//
// In dieser Datei stehen PRIVATE Schluessel: der des Servers und, solange die
// Gegenstelle keinen eigenen mitbringt, einer je Zugang. Wer sie liest, ist im
// Hausnetz, ohne irgendetwas brechen zu muessen.
//
// writeFileSync legt ohne Angabe mit 0666 & ~umask an, also 0644. Am
// 12. August 2026 nachgesehen, und genau so lag sie da — fuenf private
// Schluessel, fuer jeden Prozess im Container lesbar.
const NUR_ROOT = { mode: 0o600 };

function loadState() {
  if (!existsSync(STATE_PATH)) {
    mkdirSync('/var/lib/wg-control', { recursive: true, mode: 0o700 });
    const init = { server_private_key: null, server_public_key: null, peers: [] };
    writeFileSync(STATE_PATH, JSON.stringify(init, null, 2), NUR_ROOT);
    return init;
  }
  return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
}
function saveState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), NUR_ROOT);
}
let state = loadState();

// ----------------------------------- Helpers --------------------------------

function sh(cmd) {
  try { return execSync(cmd, { encoding: 'utf8' }).trim(); }
  catch (err) { throw new Error(`shell failed: ${cmd}\n${err.stderr || err.message}`); }
}
function wgGenKey()  { return execSync('wg genkey', { encoding: 'utf8' }).trim(); }
function wgPubKey(priv) { return execFileSync('wg', ['pubkey'], { input: priv, encoding: 'utf8' }).trim(); }
function wgPresharedKey() { return execSync('wg genpsk', { encoding: 'utf8' }).trim(); }

// Alle Tunneladressen eines Zugangs mit ihrem VLAN. Ein gewoehnlicher Zugang
// hat genau eine (assigned_ip, vlan). Ein Sondergeraet (peer.netze) hat je
// Client-Netz eine weitere: ein Router, der das WLAN "Rosenweg" ausser Haus
// ausstrahlt, schickt den Verkehr jedes WLAN-Passworts mit der Adresse des
// passenden VLANs los. So entscheidet weiterhin die Firewall jedes VLANs,
// und es braucht nur einen Tunnel und einen Schluessel.
const istL2 = (p) => p.l2_alle === true || (Array.isArray(p.l2_vlans) && p.l2_vlans.length > 0);
function peerAdressen(p) {
  return [{ ip: p.assigned_ip, vlan: p.vlan }, ...(Array.isArray(p.netze) ? p.netze : [])];
}

function nextFreeIp(vergeben = []) {
  const used = new Set(vergeben);
  for (const p of state.peers) for (const a of peerAdressen(p)) used.add(a.ip);
  for (let i = WG_PEER_START; i <= WG_PEER_END; i++) {
    const ip = `192.168.2.${i}`;
    if (!used.has(ip)) return ip;
  }
  throw new Error('peer IP pool exhausted');
}

// ----------------------------------- WireGuard ------------------------------

function ensureServerKeys() {
  if (!state.server_private_key) {
    const priv = wgGenKey();
    state.server_private_key = priv;
    state.server_public_key  = wgPubKey(priv);
    saveState(state);
  }
}
// Name landet als Kommentarzeile in wg0.conf: ein Zeilenumbruch darin haette
// eigene [Peer]-Bloecke einschleusen koennen (D-3). Deshalb nur eine Positivliste
// an Zeichen; alles andere wird zu Leerzeichen. Auch beim Rendern angewendet,
// damit Altbestand im State nichts mehr anrichten kann.
function sauberName(v) {
  return String(v ?? '').replace(/[^\p{L}\p{N} ._@+()'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}
function renderWgConf() {
  const lines = [
    '[Interface]',
    `Address = ${WG_SERVER_IP}/24`,
    `PrivateKey = ${state.server_private_key}`,
    `ListenPort = ${WG_LISTEN_PORT}`,
    '',
  ];
  for (const p of state.peers) {
    lines.push(`# ${p.id} | ${sauberName(p.name)} | vlan=${parseInt(p.vlan, 10)}`);
    lines.push('[Peer]');
    lines.push(`PublicKey = ${p.public_key}`);
    if (p.preshared_key) lines.push(`PresharedKey = ${p.preshared_key}`);
    lines.push(`AllowedIPs = ${peerAdressen(p).map((a) => `${a.ip}/32`).join(', ')}`);
    lines.push('');
  }
  return lines.join('\n');
}
function writeWgConf() { writeFileSync(WG_CONF_PATH, renderWgConf(), { mode: 0o600 }); }
function syncWgInterface() { sh(`bash -c 'wg syncconf ${WG_INTERFACE} <(wg-quick strip ${WG_INTERFACE})'`); }
function ensureWgUp() {
  try { sh(`ip link show ${WG_INTERFACE}`); }
  catch { sh(`wg-quick up ${WG_INTERFACE}`); }
}

// ----------------------------------- Routing / NAT --------------------------

function nftReady() {
  sh(`bash -c 'nft list table inet wg-control >/dev/null 2>&1 || nft -f - <<EOF
table inet wg-control {
  chain postrouting {
    type nat hook postrouting priority srcnat;
  }
}
EOF'`);
}
function ensureMasqueradeRules() {
  sh('nft flush chain inet wg-control postrouting');
  for (const vlan of ALL_VLANS) {
    const iface = VLAN_TO_IFACE[vlan];
    sh(`nft add rule inet wg-control postrouting oifname "${iface}" ip saddr ${WG_SUBNET_CIDR} masquerade`);
  }
  // Bewusst KEINE Regel fuer eth0, das Servernetz. Wer aus dem Tunnel
  // an die Server will, geht ueber den Router seines Heim-VLANs — dort
  // entscheidet dessen Firewall darueber. Eine Masquerade auf eth0
  // waere die Abkuerzung daran vorbei und macht den Tunnel zu einer
  // Tuer an der Hausordnung vorbei. Am 29. August 2026 einmal so
  // eingebaut und wieder entfernt: Es sah aus wie die Behebung eines
  // Routing-Fehlers, war aber das Aufreissen einer Sicherheitsgrenze.
}
// In einem LXC sagt network-online.target wenig: Die fuenfzehn
// veth-Schnittstellen bekommen ihre Adressen erst nach dem Dienststart,
// und ein einmaliger Versuch scheitert lautlos mit "Nexthop has invalid
// gateway". Am 25. August 2026 standen 104 solcher Fehler im Protokoll —
// die Tabellen blieben leer, und damit war jede VLAN-Zuordnung
// wirkungslos, ohne dass es je jemandem auffiel. Also wird nachgefasst,
// bis es sitzt.
const VLAN_TABELLEN_VERSUCHE = 12;
const VLAN_TABELLEN_ABSTAND_MS = 5000;
function ensureVlanRoutingTables(versuch = 1) {
  const fehlend = [];
  for (const vlan of ALL_VLANS) {
    try { sh(`ip route flush table ${vlan} 2>/dev/null`); } catch {}
    try { sh(`ip route replace default via 100.64.${vlan}.1 dev ${VLAN_TO_IFACE[vlan]} table ${vlan}`); }
    catch (e) {
      fehlend.push(vlan);
      if (versuch === VLAN_TABELLEN_VERSUCHE) console.warn(`[wg-control] route add table ${vlan} endgueltig fehlgeschlagen:`, e.message);
    }
  }
  if (fehlend.length && versuch < VLAN_TABELLEN_VERSUCHE) {
    setTimeout(() => ensureVlanRoutingTables(versuch + 1), VLAN_TABELLEN_ABSTAND_MS);
  } else if (fehlend.length === 0 && versuch > 1) {
    console.log(`[wg-control] VLAN-Tabellen stehen nach ${versuch} Versuchen`);
  }
}
function clearAllPeerRules() {
  const out = sh('ip rule list');
  for (const line of out.split('\n')) {
    // Beide Formen: die Regel ins Hausnetz (lookup main) und die ins
    // VLAN. Faengt man nur die zweite, bleibt bei jedem Neustart eine
    // Karteileiche liegen, und die Liste waechst still vor sich hin.
    const intern = line.match(/^\d+:\s+from\s+(192\.168\.2\.\d+)\s+to\s+(\S+)\s+lookup\s+main/);
    if (intern) { try { sh(`ip rule del from ${intern[1]} to ${intern[2]} table main`); } catch {} continue; }
    const m = line.match(/^\d+:\s+from\s+(192\.168\.2\.\d+)\s+lookup\s+(\d+)/);
    if (m) { try { sh(`ip rule del from ${m[1]} table ${m[2]}`); } catch {} }
  }
}
// Eine Regel je Peer: Sein ganzer Verkehr nimmt die Tabelle seines
// Heim-VLANs und verlaesst den Gateway ueber dessen Router. Das gilt
// ausdruecklich auch fuer den Weg zu den Servern — nicht als Umweg,
// sondern damit die Firewall des VLANs darueber entscheidet. Ein Peer
// soll behandelt werden wie ein Geraet in seiner Wohnung, sonst waere
// der Tunnel eine Tuer an der Hausordnung vorbei.
function addPeerRule(peer)  { for (const a of peerAdressen(peer)) sh(`ip rule add from ${a.ip} table ${a.vlan}`); }
function delPeerRule(peer)  { for (const a of peerAdressen(peer)) { try { sh(`ip rule del from ${a.ip} table ${a.vlan}`); } catch {} } }

// ----------------------------------- Ebene 2 --------------------------------

function linkDa(name) { try { sh(`ip link show ${name} 2>/dev/null`); return true; } catch { return false; } }

// Baut Bruecke, VXLAN und Weiterleitungstabelle aus dem State; wiederholbar.
// Ohne Trunk-Schnittstelle (CT noch nicht umgestellt) bleibt Ebene 2 aus.
let l2Warnung = false;
function ensureL2() {
  const peers = state.peers.filter(istL2);
  const noetig = new Set(peers.flatMap(peerL2));
  // Zuerst der Filter (aus dem State, also auch nach DELETE ohne alte Eintraege), dann die Schnittstellen.
  ensureL2Filter(peers);
  if (!linkDa(L2_TRUNK)) {
    if (noetig.size && !l2Warnung) { console.warn(`[wg-control] Ebene 2: Trunk ${L2_TRUNK} fehlt, VXLAN bleibt aus`); l2Warnung = true; }
    return;
  }
  if (!linkDa(L2_BRUECKE)) sh(`ip link add ${L2_BRUECKE} type bridge vlan_filtering 1 vlan_default_pvid 0`);
  // Die Bruecke und ihre Anschluesse bekommen keine eigenen Adressen: der CT soll in diesen Netzen nicht auftauchen.
  for (const dev of [L2_BRUECKE, L2_TRUNK]) { try { sh(`ip link set ${dev} addrgenmode none`); } catch {} }
  sh(`ip link set ${L2_TRUNK} master ${L2_BRUECKE}`);
  sh(`ip link set ${L2_BRUECKE} up`);
  sh(`ip link set ${L2_TRUNK} up`);
  const trunkSoll = l2Vlans();
  for (const vlan of trunkSoll) sh(`bridge vlan add vid ${vlan} dev ${L2_TRUNK}`);
  // VLANs, die nicht mehr gefuehrt werden (aus UniFi verschwunden), vom Trunk nehmen.
  try {
    const trunkIst = (JSON.parse(sh(`bridge -j vlan show dev ${L2_TRUNK}`) || '[]')[0]?.vlans || []).map((e) => e.vlan);
    for (const v of trunkIst) if (v !== 1 && !trunkSoll.includes(v)) { try { sh(`bridge vlan del vid ${v} dev ${L2_TRUNK}`); } catch {} }
  } catch {}

  // Je Sondergeraet ein VXLAN; alles andere (fruehere vx<vlan>, entfernte Geraete) weg.
  const soll = new Map(peers.filter((p) => l2Dev(p)).map((p) => [l2Dev(p), p]));
  for (const name of sh(`ip -o link show type vxlan 2>/dev/null | awk -F': ' '{print $2}' | cut -d@ -f1`).split('\n').filter(Boolean)) {
    if (/^vx/.test(name) && !soll.has(name)) { try { sh(`ip link del ${name}`); } catch {} }
  }
  for (const [vx, p] of soll) {
    if (!linkDa(vx)) {
      // df unset: Rahmen bis 1500 Byte passen nicht in den Tunnel (MTU 1380) und werden aussen
      // zerlegt; die Geraete merken davon nichts (Entscheid Stefan 14.12.2026).
      sh(`ip link add ${vx} type vxlan id ${l2Vni(p)} local ${WG_SERVER_IP} remote ${p.assigned_ip} dstport ${VXLAN_PORT} df unset`);
      try { sh(`ip link set ${vx} addrgenmode none`); } catch {}
      sh(`ip link set ${vx} mtu 1500 master ${L2_BRUECKE}`);
      sh(`ip link set ${vx} up`);
    }
    // Nur die VLANs dieses Geraets, getaggt; kein VLAN 1, nichts ungetaggt.
    const alle = l2Vlans();
    const erlaubt = new Set(peerL2(p).map(Number).filter((v) => alle.includes(v)));
    let ist = [];
    try { ist = (JSON.parse(sh(`bridge -j vlan show dev ${vx}`) || '[]')[0]?.vlans || []).map((e) => e.vlan); } catch {}
    for (const v of ist) if (!erlaubt.has(v)) { try { sh(`bridge vlan del vid ${v} dev ${vx}`); } catch {} }
    for (const v of erlaubt) if (!ist.includes(v)) sh(`bridge vlan add vid ${v} dev ${vx}`);
  }
}

// VXLAN nimmt Rahmen von jeder Quelle an, die die VNI kennt. Darum: nur aus dem
// Tunnel, nur von der Adresse eines Sondergeraets und nur mit dessen VNI (l2Vni);
// welche VLANs darin erlaubt sind, regelt die Bruecke je Anschluss. Gewoehnliche Zugaenge (Telefone, Laptops) koennten
// sonst Rahmen in jedes VLAN einspeisen. Die VNI steht 4 Byte nach dem UDP-Kopf
// (@th,96,24). Alles andere an UDP 4789 wird verworfen; diese Sperre steht ab
// nftReady(), also bevor es ueberhaupt ein VXLAN gibt.
function ensureL2Filter(peers) {
  ensureL2Sperre();
  // Eine einzige nft-Transaktion: scheitert sie, bleibt der alte Satz samt Sperre stehen.
  const zeilen = ['flush chain inet wg-control eingang'];
  for (const p of peers) {
    const ip = String(p.assigned_ip);
    const vni = l2Vni(p);
    if (vni == null) continue;
    zeilen.push(`add rule inet wg-control eingang iifname "${WG_INTERFACE}" ip saddr ${ip} udp dport ${VXLAN_PORT} @th,96,24 ${vni} accept`);
  }
  zeilen.push(`add rule inet wg-control eingang udp dport ${VXLAN_PORT} drop`);
  execFileSync('nft', ['-f', '-'], { input: zeilen.join('\n') + '\n' });
}
function ensureL2Sperre() {
  sh(`bash -c 'nft list chain inet wg-control eingang >/dev/null 2>&1 || { nft add chain inet wg-control eingang "{ type filter hook input priority filter - 5; policy accept; }" && nft add rule inet wg-control eingang udp dport ${VXLAN_PORT} drop; }'`);
}

// Welche Geraete stehen hinter welchem Sondergeraet? Aus den gelernten Eintraegen
// der VXLAN: MAC -> Tunneladresse des Sondergeraets.
function l2Geraete() {
  if (!linkDa(L2_BRUECKE)) return [];
  let roh;
  try { roh = JSON.parse(sh(`bridge -j fdb show br ${L2_BRUECKE}`) || '[]'); } catch { return []; }
  const nachDev = Object.fromEntries(state.peers.filter(istL2).filter((p) => l2Dev(p)).map((p) => [l2Dev(p), p]));
  const aus = [];
  for (const e of roh) {
    const p = nachDev[e.ifname || ''];
    if (!p || !e.mac || e.mac === '00:00:00:00:00:00' || !Number.isInteger(e.vlan)) continue;
    aus.push({ mac: e.mac.toLowerCase(), vlan: e.vlan, peer_id: p.id, name: p.name });
  }
  return aus;
}

// ----------------------------------- Live-Status ----------------------------

function wgDump() {
  try {
    const out = execSync(`wg show ${WG_INTERFACE} dump`, { encoding: 'utf8' });
    const lines = out.trim().split('\n').slice(1);
    const map = new Map();
    for (const line of lines) {
      const [pub, , endpoint, allowedIps, handshake, rx, tx] = line.split('\t');
      map.set(pub, {
        endpoint: endpoint === '(none)' ? null : endpoint,
        allowed_ips: allowedIps,
        latest_handshake: handshake === '0' ? null : new Date(parseInt(handshake, 10) * 1000).toISOString(),
        rx_bytes: parseInt(rx, 10) || 0,
        tx_bytes: parseInt(tx, 10) || 0,
      });
    }
    return map;
  } catch { return new Map(); }
}
function peerWithStatus(p, dump) {
  const live = (dump || wgDump()).get(p.public_key);
  return {
    id: p.id, name: p.name, email: p.email, vlan: p.vlan,
    assigned_ip: p.assigned_ip, public_key: p.public_key,
    created_at: p.created_at,
    // nur beim Sondergeraet: alle Adressen mit ihrem VLAN (die erste ist assigned_ip/vlan)
    ...(Array.isArray(p.netze) && p.netze.length ? { netze: peerAdressen(p) } : {}),
    ...(istL2(p) ? { l2_vlans: peerL2(p), l2_alle: p.l2_alle === true } : {}),
    endpoint: live?.endpoint || null,
    latest_handshake: live?.latest_handshake || null,
    rx_bytes: live?.rx_bytes || 0,
    tx_bytes: live?.tx_bytes || 0,
  };
}

// ----------------------------------- Client-Config --------------------------

function allowedFuerClient(peer) {
  // Ohne Angabe wie bisher: alles durch den Tunnel.
  if (!peer.allowed_ips) return '0.0.0.0/0, ::/0';

  // Mit Angabe MUSS das Tunnelnetz selbst dabei sein.
  //
  // AllowedIPs ist bei WireGuard nicht nur eine Route, sondern auch der
  // Filter fuer erlaubte Absender: was der Client von einer Adresse ausserhalb
  // dieser Liste bekommt, verwirft er. Ohne 192.168.2.0/24 erreicht er den
  // Server unter seiner Tunneladresse nicht und verwirft dessen Antworten —
  // der Tunnel steht, der Zaehler bleibt bei 0 empfangen.
  //
  // Am 12. August 2026 genau so aufgetreten, mit AllowedIPs = 100.64.0.0/16.
  const teile = peer.allowed_ips.split(',').map((s) => s.trim()).filter(Boolean);
  if (!teile.includes(WG_SUBNET_CIDR)) teile.push(WG_SUBNET_CIDR);
  return teile.join(', ');
}

// Platzhalter fuer Zugaenge, deren Schluessel auf dem GERAET entstanden ist.
//
// Dann kennt der Server den privaten Teil nicht — das ist der ganze Zweck —
// und kann ihn hier auch nicht einsetzen. Die Gegenstelle ersetzt ihn selbst
// und prueft, dass danach kein Platzhalter mehr dasteht.
export const PRIVATKEY_PLATZHALTER = '%PRIVATKEY%';

function renderClientConf(peer) {
  return [
    '[Interface]',
    `PrivateKey = ${peer.private_key || PRIVATKEY_PLATZHALTER}`,
    `Address = ${peerAdressen(peer).map((a) => `${a.ip}/32`).join(', ')}`,
    `DNS = ${CLIENT_DNS}`,
    '',
    '[Peer]',
    `PublicKey = ${state.server_public_key}`,
    peer.preshared_key ? `PresharedKey = ${peer.preshared_key}` : '',
    `AllowedIPs = ${allowedFuerClient(peer)}`,
    `Endpoint = ${WG_ENDPOINT_HOST}:${WG_LISTEN_PORT}`,
    'PersistentKeepalive = 25',
    '',
  ].filter(Boolean).join('\n');
}

// ----------------------------------- Startup-Sync ---------------------------

function applyAll() {
  ensureServerKeys();
  writeWgConf();
  ensureWgUp();
  syncWgInterface();
  nftReady();
  ensureL2Sperre();
  ensureMasqueradeRules();
  ensureVlanRoutingTables();
  clearAllPeerRules();
  for (const p of state.peers) addPeerRule(p);
  // Ein Fehler auf Ebene 2 darf die gewoehnlichen Zugaenge nicht mitreissen.
  try { ensureL2(); } catch (e) { console.warn('[wg-control] Ebene 2:', e.message); }
}

// ----------------------------------- HTTP -----------------------------------

function send(res, status, payload, contentType) {
  if (Buffer.isBuffer(payload)) {
    res.writeHead(status, { 'Content-Type': contentType || 'application/octet-stream' });
    res.end(payload);
  } else if (typeof payload === 'string') {
    res.writeHead(status, { 'Content-Type': contentType || 'text/plain; charset=utf-8' });
    res.end(payload);
  } else {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 65536) { req.destroy(); reject(new Error('body too large')); } });
    req.on('end',  () => resolve(data));
    req.on('error', reject);
  });
}

// Zeitkonstanter Token-Vergleich (D-15).
const TOKEN_DIGEST = createHash('sha256').update(`Bearer ${TOKEN}`).digest();
function tokenOk(header) {
  if (typeof header !== 'string') return false;
  return timingSafeEqual(createHash('sha256').update(header).digest(), TOKEN_DIGEST);
}

function routeMatch(req, method, pattern) {
  if (req.method !== method) return null;
  const re = new RegExp('^' + pattern.replace(/:[^/]+/g, '([^/]+)') + '$');
  const url = new URL(req.url, 'http://x');
  const m = url.pathname.match(re);
  return m ? m.slice(1) : null;
}

const server = createServer(async (req, res) => {
  try {
    // Health (no auth)
    if (req.method === 'GET' && req.url === '/health') {
      return send(res, 200, { ok: true, peers: state.peers.length, listen_port: WG_LISTEN_PORT });
    }
    // Auth
    if (!tokenOk(req.headers.authorization)) {
      return send(res, 401, { error: 'unauthorized' });
    }

    let m;
    if (req.method === 'GET' && req.url === '/peers') {
      const dump = wgDump();
      return send(res, 200, { peers: state.peers.map(p => peerWithStatus(p, dump)) });
    }

    if (req.method === 'GET' && req.url === '/l2/geraete') {
      return send(res, 200, { geraete: l2Geraete() });
    }

    if (req.method === 'GET' && req.url === '/l2/vlans') {
      return send(res, 200, { vlans: l2Vlans(), fest: [...L2_VLANS_FEST].sort((a, b) => a - b), unifi: state.l2_vlans_unifi || [] });
    }

    // VLANs aus UniFi (Kern-API, regelmaessig). Nur hinzufuegen/ersetzen, was UniFi kennt;
    // die festen VLANs bleiben immer. Leere Liste = UniFi-Anteil leeren.
    if (req.method === 'PUT' && req.url === '/l2/vlans') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!Array.isArray(body.vlans)) return send(res, 400, { error: 'vlans: Liste noetig' });
      const neu = [...new Set(body.vlans.map((v) => parseInt(v, 10)))];
      if (neu.some((v) => !vlanOk(v))) return send(res, 400, { error: 'vlans: nur 2..4094' });
      const sortiert = neu.sort((a, b) => a - b);
      if ([...new Set([...L2_VLANS_FEST, ...sortiert])].length > L2_VLANS_MAX) return send(res, 400, { error: `hoechstens ${L2_VLANS_MAX} VLANs` });
      const vorher = JSON.stringify(state.l2_vlans_unifi || []);
      if (vorher !== JSON.stringify(sortiert)) {
        state.l2_vlans_unifi = sortiert;
        saveState(state);
        console.log(`[wg-control] Ebene 2: VLANs aus UniFi ${sortiert.join(',') || '(keine)'}`);
      }
      // Immer: nach einer Trunk-Aenderung am Host (PVE) Bruecke und VLANs neu setzen.
      try { ensureL2(); } catch (e) { console.warn('[wg-control] Ebene 2:', e.message); }
      return send(res, 200, { vlans: l2Vlans() });
    }

    if ((m = routeMatch(req, 'GET', '/peers/:id'))) {
      const p = state.peers.find(x => x.id === m[0]);
      if (!p) return send(res, 404, { error: 'not found' });
      return send(res, 200, peerWithStatus(p));
    }

    // Nachtraeglich gibt es eine Konfiguration nur, wenn der Server den
    // privaten Schluessel ueberhaupt hat. Wo das Geraet ihn selbst erzeugt hat,
    // waere das Ergebnis eine Datei mit einem Platzhalter darin — also nichts,
    // was jemand gebrauchen kann. Lieber ein klarer Fehler als ein Download,
    // der stumm nicht funktioniert.
    if ((m = routeMatch(req, 'GET', '/peers/:id/config'))) {
      const p = state.peers.find(x => x.id === m[0]);
      if (!p) return send(res, 404, { error: 'not found' });
      if (!p.private_key) return send(res, 409, { error: 'Schluessel liegt auf dem Geraet — hier gibt es keine Konfiguration' });
      return send(res, 200, renderClientConf(p), 'text/plain; charset=utf-8');
    }

    if ((m = routeMatch(req, 'GET', '/peers/:id/qr'))) {
      const p = state.peers.find(x => x.id === m[0]);
      if (!p) return send(res, 404, { error: 'not found' });
      if (!p.private_key) return send(res, 409, { error: 'Schluessel liegt auf dem Geraet — hier gibt es keinen QR-Code' });
      const png = execFileSync('qrencode', ['-t', 'PNG', '-o', '-', '-s', '6'], {
        input: renderClientConf(p), maxBuffer: 4 * 1024 * 1024,
      });
      return send(res, 200, png, 'image/png');
    }

    if (req.method === 'POST' && req.url === '/peers') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const { name, email, allowed_ips, public_key } = body;
      let { vlan } = body;
      // Sondergeraet: ein Tunnel mit einer Adresse, darin je VLAN ein VXLAN (Ebene 2).
      // "alle" = jedes VLAN, das dieser Dienst auf Ebene 2 fuehrt. Das gewoehnliche VLAN
      // (vlan/assigned_ip, fuer den eigenen Verkehr des Geraets) ist das erste Client-VLAN der Liste.
      let l2 = null;
      if (body.vlans !== undefined) {
        const L2_VLANS = l2Vlans();
        const liste = body.vlans === 'alle' ? L2_VLANS
          : Array.isArray(body.vlans) ? body.vlans.map((v) => parseInt(v, 10)) : null;
        if (!liste || !liste.length || liste.length > L2_VLANS.length) return send(res, 400, { error: 'vlans: Liste von VLANs oder "alle"' });
        const unbekannt = liste.find((v) => !L2_VLANS.includes(v));
        if (unbekannt !== undefined) return send(res, 400, { error: `unknown vlan ${unbekannt}` });
        if (new Set(liste).size !== liste.length) return send(res, 400, { error: 'vlans: jedes VLAN nur einmal' });
        // Ein Zugang in viele Netze ist so maechtig wie ein Zugangspunkt des Hauses. Sein
        // privater Schluessel entsteht auf dem Geraet und liegt nie hier (vgl. unten).
        if (!public_key) return send(res, 400, { error: 'vlans: nur mit public_key (Schluessel entsteht auf dem Geraet)' });
        l2 = [...liste].sort((a, b) => a - b);
        vlan = l2.find((v) => VLAN_TO_IFACE[v]);
        if (vlan === undefined) return send(res, 400, { error: 'vlans: mindestens ein Client-VLAN noetig' });
      }
      const nameSauber = sauberName(name);
      if (!nameSauber) return send(res, 400, { error: 'name required' });
      if (email && !/^[^@\s]{1,64}@[^@\s]{1,190}$/.test(String(email))) return send(res, 400, { error: 'email ungueltig' });
      // allowed_ips landet in der Client-Konfiguration: nur Adressen/Praefixe, keine Zeilenumbrueche.
      if (allowed_ips && !/^[0-9A-Fa-f:.\/, ]{1,200}$/.test(String(allowed_ips))) return send(res, 400, { error: 'allowed_ips ungueltig' });
      if (!VLAN_TO_IFACE[vlan]) return send(res, 400, { error: `unknown vlan ${vlan}` });

      // Bringt die Gegenstelle ihren eigenen oeffentlichen Schluessel mit,
      // erzeugt der Server KEINEN privaten. Das ist die Art, wie WireGuard
      // gedacht ist: ein privater Schluessel verlaesst nie das Geraet, auf dem
      // er entstanden ist.
      //
      // Bis zum 12. August 2026 lief hier immer 'wg genkey', und der private
      // Schluessel lag danach dauerhaft in state.json — fuenf Stueck, Modus
      // 0644. Ein Laptop, der seinen Zugang beim Abmelden loescht, entfernte
      // damit nur die Kopie; das Original blieb liegen.
      //
      // Der ISP-Weg schickt keinen Schluessel mit und bekommt darum weiterhin
      // ein fertiges Paket mit Konfiguration und QR-Code — dort sitzt ein
      // Mensch vor einem Telefon und kann nichts erzeugen.
      let priv = null;
      let pub;
      if (public_key) {
        pub = String(public_key).trim();
        if (!/^[A-Za-z0-9+/]{42}[A-Za-z0-9+/=]{2}$/.test(pub)) {
          return send(res, 400, { error: 'public_key ist kein WireGuard-Schluessel' });
        }
        if (state.peers.some((p) => p.public_key === pub)) {
          return send(res, 409, { error: 'public_key schon vergeben' });
        }
      } else {
        priv = wgGenKey();
        pub = wgPubKey(priv);
      }

      const erste = nextFreeIp();
      const peer = {
        id: randomUUID(),
        name: nameSauber,
        email: email ? String(email).toLowerCase() : null,
        vlan: parseInt(vlan, 10),
        assigned_ip: erste,
        ...(l2 ? { l2_vlans: l2 } : {}),
        // "alle" + l2_alle: folgt kuenftigen VLANs (GET /l2/vlans) statt der Momentaufnahme
        ...(l2 && body.vlans === 'alle' && body.l2_alle === true ? { l2_alle: true } : {}),
        public_key: pub,
        private_key: priv,
        preshared_key: wgPresharedKey(),
        // Welche Ziele durch den Tunnel gehen. Ohne Angabe wie bisher alles.
        // Laptops bekommen hier 100.64.0.0/16: sie behalten ausser Haus ihren
        // eigenen Weg ins Internet, nur das Hausnetz laeuft durch den Tunnel.
        allowed_ips: allowed_ips ? String(allowed_ips).slice(0, 200) : null,
        created_at: new Date().toISOString(),
      };

      state.peers.push(peer);
      saveState(state);
      writeWgConf();
      syncWgInterface();
      addPeerRule(peer);
      if (l2) { try { ensureL2(); } catch (e) { console.warn('[wg-control] Ebene 2:', e.message); } }

      return send(res, 200, { ...peerWithStatus(peer), config: renderClientConf(peer) });
    }

    // Heim-VLAN eines bestehenden Zugangs wechseln (geteilte Telefone: abgemeldet RK-Clients,
    // angemeldet das Haus der Person). Schluessel, Adresse und Tunnel bleiben; nur die Regel
    // "from <peer> table <vlan>" wechselt. Offene Verbindungen des alten VLANs werden gekappt,
    // damit nach dem Abmelden nichts im Netz der Person weiterlaeuft.
    if ((m = routeMatch(req, 'PATCH', '/peers/:id'))) {
      const peer = state.peers.find(x => x.id === m[0]);
      if (!peer) return send(res, 404, { error: 'not found' });
      // Ein Sondergeraet ist in mehreren Netzen zugleich: da gibt es kein Heim-VLAN zu wechseln.
      const body = JSON.parse((await readBody(req)) || '{}');
      // Sondergeraet auf Ebene 2: der aktuellen VLAN-Liste folgen (oder wieder einfrieren).
      if (istL2(peer) && typeof body.l2_alle === 'boolean' && body.vlan === undefined) {
        if (body.l2_alle) peer.l2_alle = true;
        else { peer.l2_vlans = peerL2(peer); delete peer.l2_alle; }
        saveState(state);
        try { ensureL2(); } catch (e) { console.warn('[wg-control] Ebene 2:', e.message); }
        return send(res, 200, peerWithStatus(peer));
      }
      if ((Array.isArray(peer.netze) && peer.netze.length) || istL2(peer)) return send(res, 409, { error: 'Sondergeraet: VLANs stehen fest (loeschen und neu anlegen)' });
      const vlan = parseInt(body.vlan, 10);
      if (!VLAN_TO_IFACE[vlan]) return send(res, 400, { error: `unknown vlan ${body.vlan}` });
      if (vlan !== peer.vlan) {
        delPeerRule(peer);
        peer.vlan = vlan;
        addPeerRule(peer);
        saveState(state);
        writeWgConf();   // nur der Kommentar "vlan=" aendert sich, kein syncconf noetig
        try { execFileSync('conntrack', ['-D', '-s', peer.assigned_ip], { stdio: 'ignore' }); } catch {}
      }
      return send(res, 200, peerWithStatus(peer));
    }

    if ((m = routeMatch(req, 'DELETE', '/peers/:id'))) {
      const idx = state.peers.findIndex(x => x.id === m[0]);
      if (idx < 0) return send(res, 404, { error: 'not found' });
      const peer = state.peers[idx];
      delPeerRule(peer);
      state.peers.splice(idx, 1);
      saveState(state);
      writeWgConf();
      try { syncWgInterface(); } catch {}
      if (istL2(peer)) { try { ensureL2(); } catch (e) { console.warn('[wg-control] Ebene 2:', e.message); } }
      return send(res, 200, { ok: true });
    }

    return send(res, 404, { error: 'route not found' });
  } catch (err) {
    console.error('[wg-control]', err);
    return send(res, 500, { error: err.message });
  }
});

applyAll();
// WG_CONTROL_BIND: nur auf der LAN-Adresse lauschen (z. B. 100.64.2.34); Default wie bisher alle.
server.listen(PORT, process.env.WG_CONTROL_BIND || '0.0.0.0', () => {
  console.log(`wg-control listening on :${PORT} | endpoint=${WG_ENDPOINT_HOST}:${WG_LISTEN_PORT} | peers=${state.peers.length}`);
});
