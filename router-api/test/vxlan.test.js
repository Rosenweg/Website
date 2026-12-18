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
  gegenstellen: ['100.64.99.92', '100.64.99.31', '100.64.99.93'], mtu: 1450, lernen: false, innen: 913 };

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
  assert.ok(z.includes('insert rule inet rosenweg input ip daddr 100.64.99.90 udp dport 4789 @th,96,24 900 ip saddr { 100.64.99.92, 100.64.99.31, 100.64.99.93 } accept comment "vx-900-ein"'));
  assert.ok(z.includes('add rule inet rosenweg input ip daddr 100.64.99.90 udp dport 4789 drop comment "vx-900-zu"'));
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
  assert.deepEqual(b, ['ip link delete vx900', 'ip link delete br-vx900', 'ip route flush table 2900', 'ip -6 route flush table 2900',
    'ip link delete vrf-vx900', 'ip addr del 100.64.99.95/24 dev eth0']);
  assert.ok(!r.vxlanAbbauBefehle(900, null, null).some(x => x.cmd.includes('addr del')));
});

test('Übersicht für /health', () => {
  const u = r.vxlanUebersicht([J, { ...J, vlan: 905, innen: 914 }, { vlan: 902, gateway: '192.168.99.1' }]);
  assert.deepEqual(u, [{ vni: 900, vxlan_id: 5, quelle: '100.64.99.90', port: 4789, gegenstellen: 3, vlans: [{ vlan: 901, innen: 913 }, { vlan: 905, innen: 914 }] }]);
});
