// node --test router-api/test/vxlan.test.js
// Usernetze mit VXLAN im Router-CT (docs/usernetze-vxlan.md): reine Funktionen.
const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../server.js');

const UMG = r.eth0Parsen(
  '2: eth0    inet 100.64.99.9/24 brd 100.64.99.255 scope global eth0\n',
  'default via 100.64.99.1 dev eth0 onlink\n');

// Juro: Wohnung 57 (Einheit 9), VNI 900, Gegenstellen MTRR9Core1, pve4, Keller-AP
const J = { vlan: 901, art: 'vxlan', vxlan_id: 5, vni: 900, port: 4789, quelle: '100.64.99.90',
  gegenstellen: ['100.64.99.92', '100.64.99.31', '100.64.99.93'], mtu: 1450, lernen: false, innen: 913, unterlage: 'klar' };

test('Eingaben: art vxlan, streng geprüft, ohne Gateway/DHCP/NAT', () => {
  const p = r.eingabenPruefen(J);
  assert.deepEqual(p, J);
  assert.equal(r.eingabenPruefen({ ...J, innen: 'untagged' }).innen, 'untagged');
  assert.equal(r.eingabenPruefen({ ...J, port: undefined, mtu: undefined }).port, 4789);
  assert.deepEqual(r.eingabenPruefen({ ...J, gegenstellen: ['100.64.99.92', '100.64.99.92'] }).gegenstellen, ['100.64.99.92']);
  for (const [k, v] of [['vni', 0], ['vni', 16777216], ['vni', '900; rm'], ['port', 70000], ['mtu', 9000], ['innen', 0],
    ['innen', 4095], ['quelle', '100.64.99.90; reboot'], ['gegenstellen', ['100.64.99.92 dst 1.2.3.4']], ['gegenstellen', '100.64.99.92'],
    ['lernen', 'ja'], ['vxlan_id', 0], ['flut_pps', 0], ['gateway', '192.168.1.1'], ['einheit', 9]]) {
    assert.throws(() => r.eingabenPruefen({ ...J, [k]: v }), Error, `${k}=${v}`);
  }
  assert.throws(() => r.eingabenPruefen({ ...J, gegenstellen: ['100.64.99.90'] }), /eigene Gegenstelle/);
  assert.throws(() => r.eingabenPruefen({ ...J, art: 'gre' }), /art/);
  assert.throws(() => r.eingabenPruefen({ ...J, gegenstellen: Array.from({ length: 33 }, (_, i) => `100.64.99.${100 + i}`) }), /hoechstens/);
  // ohne art bleibt alles wie bisher
  assert.equal(r.eingabenPruefen({ vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6' }).art, undefined);
});

test('Umgebung: Quelle im Hausnetz, nicht der Router, VNI gehört einem VXLAN', () => {
  const p = r.eingabenPruefen(J);
  r.vxlanUmgebungPruefen(p, UMG, []);
  assert.throws(() => r.vxlanUmgebungPruefen({ ...p, quelle: '100.64.9.90' }, UMG, []), /nicht im eth0-Netz/);
  assert.throws(() => r.vxlanUmgebungPruefen({ ...p, quelle: '100.64.99.9' }, UMG, []), /eigene Adresse/);
  assert.throws(() => r.vxlanUmgebungPruefen({ ...p, quelle: '100.64.99.1' }, UMG, []), /Haus-Gateway/);
  assert.throws(() => r.vxlanUmgebungPruefen({ ...p, gegenstellen: ['100.64.99.9'] }, UMG, []), /eigene Gegenstelle/);
  assert.throws(() => r.vxlanUmgebungPruefen(p, UMG, [{ ...J, vlan: 905, vxlan_id: 6, innen: 914 }]), /schon zu VXLAN #6/);
  assert.throws(() => r.vxlanUmgebungPruefen(p, UMG, [{ ...J, vlan: 905 }]), /innere ID 913/);
  assert.throws(() => r.vxlanUmgebungPruefen({ ...p, innen: 'untagged' }, UMG, [{ ...J, vlan: 905, innen: 'untagged' }]), /ungetaggt/);
  r.vxlanUmgebungPruefen(p, UMG, [{ ...J, vlan: 905, innen: 914 }, { vlan: 902, gateway: '192.168.99.1', mask: 29 }]);
});

test('Befehle: VRF, Quelle als Zusatzadresse, VXLAN ohne remote, VLAN-fähige Brücke', () => {
  const cmd = r.vxlanBefehle(r.eingabenPruefen(J), UMG).map(b => b.cmd);
  const i = s => cmd.findIndex(c => c.includes(s));
  assert.equal(cmd[0], 'ip link add vrf-vx900 type vrf table 2900');
  assert.ok(cmd.includes('ip addr add 100.64.99.90/24 dev eth0 noprefixroute'));
  assert.ok(cmd.includes('ip link add vx900 type vxlan id 900 local 100.64.99.90 dstport 4789 nolearning'));
  assert.ok(!cmd.some(c => / remote | group /.test(c)), 'kein remote, keine Multicast-Unterlage');
  assert.ok(cmd.includes('ip link set vx900 mtu 1450'));
  assert.ok(cmd.includes('ip link add br-vx900 type bridge vlan_filtering 1 vlan_default_pvid 0 stp_state 0'));
  assert.ok(cmd.includes('ip link set br-vx900 master vrf-vx900'));
  assert.ok(cmd.includes('ip link set eth0.901 master br-vx900'));
  assert.ok(cmd.includes('ip addr flush dev eth0.901'), 'kein Gateway im VXLAN-Netz');
  assert.ok(cmd.includes('ip route replace table 2900 unreachable default metric 4278198272'));
  assert.ok(i('master vrf-vx900') < i('ip link set vx900 master br-vx900'));
  assert.ok(i('ip link set eth0.901 master') < i('ip link set br-vx900 up'), 'erst am Ende up');
  assert.ok(!cmd.some(c => /dnsmasq|snat|masquerade/.test(c)));
  const l = r.vxlanBefehle(r.eingabenPruefen({ ...J, lernen: true }), UMG).map(b => b.cmd);
  assert.ok(l.includes('ip link add vx900 type vxlan id 900 local 100.64.99.90 dstport 4789 learning'));
});

test('Brücken-VIDs: getaggt = innere ID, ungetaggt intern frei gewählt', () => {
  const m = r.vxlanVids([{ vlan: 901, innen: 913 }, { vlan: 905, innen: 'untagged' }]);
  assert.deepEqual(m.get(901), { vid: 913, untagged: false });
  assert.deepEqual(m.get(905), { vid: 905, untagged: true });
  const k = r.vxlanVids([{ vlan: 901, innen: 905 }, { vlan: 905, innen: 'untagged' }, { vlan: 906, innen: 4094 }]);
  assert.deepEqual(k.get(905), { vid: 4093, untagged: true }, 'Rosenweg-ID innen schon belegt');
  const soll = r.vxlanBrueckeSoll(900, [{ vlan: 901, innen: 913 }, { vlan: 905, innen: 'untagged' }]);
  assert.deepEqual(soll, {
    vx900: [{ vid: 905, pvid: true, untagged: true }, { vid: 913, pvid: false, untagged: false }],
    'eth0.901': [{ vid: 913, pvid: true, untagged: true }],
    'eth0.905': [{ vid: 905, pvid: true, untagged: true }],
  });
});

test('Brücken-VLANs abgleichen: vid 1 und Fremdes weg, Fehlendes dazu', () => {
  const ist = r.bridgeVlansParsen(JSON.stringify([
    { ifname: 'eth0.901', vlans: [{ vlan: 1, flags: ['PVID', 'Egress Untagged'] }] },
    { ifname: 'vx900', vlans: [{ vlan: 913 }, { vlan: 950, vlanEnd: 951 }] },
    { ifname: 'br-vx900', vlans: [] },
  ]));
  assert.deepEqual(ist.vx900.map(x => x.vid), [913, 950, 951]);
  const soll = r.vxlanBrueckeSoll(900, [{ vlan: 901, innen: 913 }, { vlan: 905, innen: 'untagged' }]);
  const b = r.bridgeVlanAbgleichBefehle(soll, ist, ['vx900', 'eth0.901']).map(x => x.cmd);
  assert.deepEqual(b, [
    'bridge vlan del dev vx900 vid 950',
    'bridge vlan del dev vx900 vid 951',
    'bridge vlan add dev vx900 vid 905 pvid untagged',
    'bridge vlan del dev eth0.901 vid 1',
    'bridge vlan add dev eth0.901 vid 913 pvid untagged',
  ]);
  assert.deepEqual(r.bridgeVlansParsen('kaputt'), {});
});

test('VXLAN-Gerät: Parameter erkennen (sonst neu anlegen)', () => {
  const p = r.eingabenPruefen(J);
  const d = '12: vx900: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1450 qdisc noqueue master br-vx900 state UNKNOWN \\    link/ether 6e:1f:00:00:00:01 brd ff:ff:ff:ff:ff:ff promiscuity 1 \\    vxlan id 900 local 100.64.99.90 srcport 0 0 dstport 4789 nolearning ttl auto ageing 300 udpcsum';
  assert.equal(r.vxlanLinkStimmt(d, p), true);
  assert.equal(r.vxlanLinkStimmt(d, { ...p, port: 4790 }), false);
  assert.equal(r.vxlanLinkStimmt(d, { ...p, quelle: '100.64.99.9' }), false);
  assert.equal(r.vxlanLinkStimmt(d, { ...p, lernen: true }), false);
  assert.equal(r.vxlanLinkStimmt(d.replace('local', 'remote 100.64.99.92 local'), p), false);
  assert.equal(r.vxlanLinkStimmt('', p), false);
});

test('Flut-Einträge je Gegenstelle, fremde räumt der Abgleich weg', () => {
  const ist = r.fdbFlutParsen([
    '00:00:00:00:00:00 dst 100.64.99.92 self permanent',
    '00:00:00:00:00:00 dst 100.64.99.200 self permanent',
    '30:c6:f7:81:ce:e7 dst 100.64.99.92 self',
    '33:33:00:00:00:01 dev vx900 self permanent',
  ].join('\n'));
  assert.deepEqual(ist, ['100.64.99.92', '100.64.99.200']);
  assert.deepEqual(r.fdbAbgleichBefehle('vx900', ist, J.gegenstellen).map(b => b.cmd), [
    'bridge fdb del 00:00:00:00:00:00 dev vx900 dst 100.64.99.200',
    'bridge fdb append 00:00:00:00:00:00 dev vx900 dst 100.64.99.31',
    'bridge fdb append 00:00:00:00:00:00 dev vx900 dst 100.64.99.93',
  ]);
});

test('nft: UDP nur von den Gegenstellen mit dieser VNI, sonst drop; keine BPDUs', () => {
  const s = r.vxlanNftSkript(r.eingabenPruefen(J), [{ chain: 'input', handle: 7 }], [{ chain: 'forward', handle: 3 }]);
  const z = s.trim().split('\n');
  assert.ok(z.includes('delete rule inet rosenweg input handle 7'));
  assert.ok(z.includes('delete rule bridge rosenweg forward handle 3'));
  assert.ok(z.includes('insert rule inet rosenweg input iifname "eth0" udp dport 4789 @th,96,24 900 ip saddr { 100.64.99.92, 100.64.99.31, 100.64.99.93 } accept comment "vx-900-ein"'));
  // B1: VXLAN lauscht auf 0.0.0.0 - der Drop gilt für jede Adresse des Routers
  assert.ok(z.includes('add rule inet rosenweg input udp dport 4789 drop comment "vx-900-zu"'));
  assert.ok(!z.some(x => / input .*ip daddr/.test(x)), 'kein Filter auf die Zieladresse');
  assert.ok(z.findIndex(x => x.includes('delete')) < z.findIndex(x => x.includes('vx-900-ein')), 'erst alte weg');
  assert.ok(z.includes('add rule bridge rosenweg forward meta ibrname "br-vx900" ether daddr 01:80:c2:00:00:00 drop comment "vx-900-bpdu"'));
  assert.ok(!s.includes('vx-900-flut'), 'ohne Grenzwert keine Flut-Regel (offene Frage 2)');
  assert.ok(r.vxlanNftSkript({ ...r.eingabenPruefen(J), flut_pps: 2000 }, [], []).includes('meta pkttype { broadcast, multicast } limit rate over 2000/second drop comment "vx-900-flut"'));
  // ohne Gegenstellen: nur drop
  const leer = r.vxlanNftSkript({ ...r.eingabenPruefen(J), gegenstellen: [] }, [], []);
  assert.ok(!leer.includes('vx-900-ein') && leer.includes('vx-900-zu'));
  // Suchtexte treffen nur dieses VXLAN
  const listing = 'table inet rosenweg {\n  chain input {\n    ip daddr 100.64.99.90 udp dport 4789 drop comment "vx-900-zu" # handle 7\n    ip daddr 100.64.99.90 udp dport 4789 drop comment "vx-9000-zu" # handle 8\n  }\n}';
  assert.deepEqual(r.regelnFinden(listing, r.vxlanSuchtexte(900)), [{ chain: 'input', handle: 7 }]);
});

test('Abbau: Geräte, VRF-Tabelle, Quelle nur wenn mitgegeben', () => {
  const b = r.vxlanAbbauBefehle(900, '100.64.99.95', 24).map(x => x.cmd);
  assert.deepEqual(b, ['ip link delete vx900', 'ip link delete wg-vx900', 'ip link delete br-vx900', 'ip route flush table 2900', 'ip -6 route flush table 2900',
    'ip link delete vrf-vx900', 'ip addr del 100.64.99.95/24 dev eth0']);
  assert.ok(!r.vxlanAbbauBefehle(900, null, null).some(x => x.cmd.includes('addr del')));
});

test('Übersicht für /health', () => {
  const u = r.vxlanUebersicht([J, { ...J, vlan: 905, innen: 914 }, { vlan: 902, gateway: '192.168.99.1' }]);
  assert.deepEqual(u, [{ vni: 900, vxlan_id: 5, quelle: '100.64.99.90', port: 4789, unterlage: 'klar', gegenstellen: 3, vlans: [{ vlan: 901, innen: 913 }, { vlan: 905, innen: 914 }] }]);
});

// WireGuard als Unterlage (Vorgabe der Kern-API): Transfernetz 100.127.3.0/24
const S1 = `${'A'.repeat(42)}E=`, S2 = `${'B'.repeat(42)}I=`;
const W = { ...J, unterlage: 'wireguard', port: 51820, mtu: 1370, transfer: '100.127.3.1/24',
  gegenstellen: [{ adresse: '100.64.99.92', schluessel: S1, transfer: '100.127.3.2' }, { adresse: '100.64.99.31', schluessel: S2, transfer: '100.127.3.3' }] };

test('WireGuard: Eingaben streng geprüft', () => {
  const p = r.eingabenPruefen(W);
  assert.deepEqual(p, W);
  for (const [k, v] of [['transfer', '100.127.3.0/24'], ['transfer', '100.64.3.1/24'], ['transfer', '100.127.03.1/24'], ['port', 4789],
    ['gegenstellen', [{ adresse: '100.64.99.92', schluessel: 'x', transfer: '100.127.3.2' }]],
    ['gegenstellen', [{ adresse: '100.64.99.92', schluessel: S1, transfer: '100.127.4.2' }]],
    ['gegenstellen', [{ adresse: '100.64.99.92', schluessel: S1, transfer: '100.127.3.1' }]],
    ['gegenstellen', [{ adresse: '100.64.99.92', schluessel: S1, transfer: '100.127.3.2' }, { adresse: '100.64.99.93', schluessel: S1, transfer: '100.127.3.3' }]],
    ['gegenstellen', [{ adresse: '100.64.99.92', schluessel: `${S1}; reboot`, transfer: '100.127.3.2' }]],
    ['gegenstellen', ['100.64.99.92']], ['unterlage', undefined]]) {
    assert.throws(() => r.eingabenPruefen({ ...W, [k]: v }), Error, `${k}=${JSON.stringify(v)}`);
  }
});

test('WireGuard: Schnittstelle mit Schlüssel vom Router, VXLAN im Tunnel auf das Transfernetz', () => {
  const p = r.eingabenPruefen(W);
  const b = r.vxlanBefehle(p, UMG);
  const cmd = b.map(x => x.cmd);
  const datei = r.wgSchluesselDatei(5);
  assert.equal(datei, '/etc/rosenweg-router-api/wg/vx-5.key');
  assert.equal(b.find(x => x.schritt === 'wg_schluessel').pruef, `test -s ${datei}`);
  assert.ok(cmd.includes(`umask 077 && mkdir -p /etc/rosenweg-router-api/wg && wg genkey > ${datei}`), 'Schlüssel entsteht auf dem Router');
  assert.ok(cmd.includes('ip link add wg-vx900 type wireguard'));
  assert.ok(cmd.includes(`wg set wg-vx900 listen-port 51820 private-key ${datei}`));
  assert.ok(cmd.includes('ip addr replace 100.127.3.1/24 dev wg-vx900'));
  assert.ok(cmd.includes('ip link set wg-vx900 mtu 1420'));
  assert.ok(cmd.includes('ip link add vx900 type vxlan id 900 local 100.127.3.1 dstport 4789 nolearning'));
  assert.ok(cmd.includes('ip addr add 100.64.99.90/24 dev eth0 noprefixroute'), 'Quelle bleibt Adresse im Hausnetz');
  assert.ok(cmd.findIndex(c => c.includes('wg-vx900 up')) < cmd.findIndex(c => c.includes('type vxlan')));
  assert.ok(!cmd.some(c => /PRIVATE|genkey \|/.test(c)), 'kein Schlüssel in einem Befehl');
  assert.deepEqual(r.vxlanUnterlage(p), { local: '100.127.3.1', dstport: 4789, ziele: ['100.127.3.2', '100.127.3.3'] });
  assert.deepEqual(r.vxlanUnterlage(r.eingabenPruefen(J)).ziele, J.gegenstellen);
});

test('WireGuard: Peers abgleichen (fremde weg, jede Gegenstelle mit Endpunkt und Transferadresse)', () => {
  const p = r.eingabenPruefen(W);
  const S3 = `${'C'.repeat(42)}M=`;
  // `wg show … endpoints` / `allowed-ips` (nie `dump`: der enthält den privaten Schlüssel)
  const ist = r.wgPeersParsen(`${S1}\t100.64.99.92:51820\n${S3}\t(none)\n`, `${S1}\t100.127.3.2/32\n${S3}\t100.127.3.9/32\n`);
  assert.deepEqual(ist[1], { schluessel: S3, endpoint: '(none)', allowed: '100.127.3.9/32' });
  assert.deepEqual(ist.map(x => x.schluessel), [S1, S3]);
  assert.deepEqual(r.wgPeerBefehle(p, ist).map(x => x.cmd), [
    `wg set wg-vx900 peer ${S3} remove`,
    `wg set wg-vx900 peer ${S1} endpoint 100.64.99.92:51820 allowed-ips 100.127.3.2/32 persistent-keepalive 25`,
    `wg set wg-vx900 peer ${S2} endpoint 100.64.99.31:51820 allowed-ips 100.127.3.3/32 persistent-keepalive 25`,
  ]);
  assert.equal(r.wgPeersStimmen(p, ist), false);
  assert.equal(r.wgPeersStimmen(p, [ist[0], { schluessel: S2, endpoint: '100.64.99.31:51820', allowed: '100.127.3.3/32' }]), true);
});

test('WireGuard: nft nur Gegenstellen (an jede Adresse), Port sonst zu, 4789 nur aus dem Tunnel und nur diese VNI', () => {
  const z = r.vxlanNftSkript(r.eingabenPruefen(W), [], []).trim().split('\n');
  // B2: ohne ip daddr - der Router antwortet von der Hauptadresse, die Gegenstelle roamt dorthin
  assert.ok(z.includes('insert rule inet rosenweg input iifname "eth0" udp dport 51820 ip saddr { 100.64.99.92, 100.64.99.31 } accept comment "vx-900-ein"'));
  // B1: VXLAN im Tunnel lauscht auf 0.0.0.0:4789 - von aussen zu
  assert.ok(z.includes('add rule inet rosenweg input udp dport 4789 drop comment "vx-900-tunnelport"'));
  assert.ok(!z.some(x => /udp dport 51820.*ip daddr|ip daddr 100\.64/.test(x)));
  assert.ok(z.includes('insert rule inet rosenweg input iifname "wg-vx900" ip daddr 100.127.3.1 udp dport 4789 @th,96,24 900 accept comment "vx-900-tunnel"'));
  assert.ok(z.includes('add rule inet rosenweg input udp dport 51820 drop comment "vx-900-zu"'));
  assert.ok(z.includes('add rule inet rosenweg input iifname "wg-vx900" drop comment "vx-900-tunnelzu"'));
  assert.ok(!z.some(x => /forward .*wg-vx900.*accept/.test(x)), 'aus dem Tunnel wird nichts weitergeleitet');
});

test('Quelle eines VXLANs: VNI und Port je Router eindeutig, WireGuard-Port auf allen Adressen', () => {
  const p = r.eingabenPruefen(W);
  assert.throws(() => r.vxlanUmgebungPruefen(p, UMG, [{ ...J, vlan: 905, vxlan_id: 6, vni: 901, port: 51820, quelle: '100.64.99.95' }]), /WireGuard lauscht/);
  assert.throws(() => r.vxlanUmgebungPruefen(r.eingabenPruefen(J), UMG, [{ ...J, vlan: 905, vxlan_id: 6, vni: 901 }]), /quelle 100.64.99.90 und port 4789/);
  r.vxlanUmgebungPruefen(r.eingabenPruefen(J), UMG, [{ ...J, vlan: 905, vxlan_id: 6, vni: 901, port: 4790 }]);
  assert.throws(() => r.vxlanUmgebungPruefen(p, UMG, [{ ...W, vlan: 905, vxlan_id: 6, vni: 901, port: 51821 }]), /transfer/);
});

test('N1: Ports eigener Dienste nie als VXLAN-Port; annehmen nur aus eth0, verwerfen überall', () => {
  for (const port of [53, 67, 68, 123, 547]) assert.throws(() => r.eingabenPruefen({ ...J, port }), /Dienst des Routers/, String(port));
  for (const p of [r.eingabenPruefen(J), r.eingabenPruefen(W)]) {
    const z = r.vxlanNftSkript(p, [], []).trim().split('\n');
    assert.ok(z.filter(x => / accept comment "vx-900-ein"/.test(x)).every(x => x.includes('iifname "eth0"')));
    // Drops ohne iifname: der VXLAN-Socket nimmt auch aus den Usernetzen (eth0.<vlan>) an
    assert.ok(z.filter(x => /-zu"|-tunnelport"/.test(x)).every(x => !x.includes('iifname')));
  }
});

test('Server: nft-Regeln vor dem Hochfahren, nie wg show dump', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  const f = src.slice(src.indexOf('function addVlanVxlan('), src.indexOf('function vxlanVlanAbbauen('));
  assert.ok(f.indexOf('vxlanRegelnSetzen(p, steps)') > 0 && f.indexOf('vxlanRegelnSetzen(p, steps)') < f.indexOf('vxlanBefehle(p, umg)'));
  assert.ok(!/wg show [^`]*dump/.test(src), 'dump gibt den privaten Schlüssel aus');
});

test('Quellenwechsel: alte Quelle nur weg, wenn kein VXLAN und keine Einheit sie braucht', () => {
  const zust = [{ ...J, quelle: '100.64.99.95' }, { vlan: 902, einheit: 9, ausgang: '100.64.99.90' }];
  assert.equal(r.quelleGebraucht('100.64.99.90', zust), true, '.n0 einer Einheit');
  assert.equal(r.quelleGebraucht('100.64.99.95', zust), true);
  assert.equal(r.quelleGebraucht('100.64.99.95', zust, { ohneVni: 900 }), false);
  assert.equal(r.quelleGebraucht('100.64.99.96', zust), false);
});

test('Abbau mit WireGuard: Schlüssel nur weg, wenn das VXLAN den Router verlässt', () => {
  const b = r.vxlanAbbauBefehle(900, null, null, { schluesselVon: 5 }).map(x => x.cmd);
  assert.ok(b.includes('ip link delete wg-vx900'));
  assert.ok(b.includes('rm -f /etc/rosenweg-router-api/wg/vx-5.key'));
  assert.ok(!r.vxlanAbbauBefehle(900, null, null).some(x => x.cmd.includes('rm -f')));
  const u = r.vxlanUebersicht([W], () => S1);
  assert.equal(u[0].unterlage, 'wireguard');
  assert.equal(u[0].wg_schluessel, S1);
});
