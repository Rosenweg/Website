// node --test api/test/usernetz-vxlan-routeros.test.js
// Usernetze mit VXLAN auf RouterOS (lib/usernetz-vxlan-routeros.js) gegen eine
// Attrappe der REST-API im Speicher (wie usernetz-routeros.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { erstelleVxlanRouteros, plan, VxlanRouterosFehler } = require('../lib/usernetz-vxlan-routeros');
const { erstelleUsernetzRouteros } = require('../lib/usernetz-routeros');
const vxLib = require('../lib/usernetz-vxlan');
const routerApi = require('../../router-api/server.js');

const UPLINK = 'sfp8-GBT-Uplink';

function attrappe({ arp = [], extra = {} } = {}) {
  let nr = 100;
  const z = {
    '/interface': [], '/routing/table': [],
    '/interface/vlan': [{ '.id': '*u99', name: 'SFP8-RW9-Clients', interface: UPLINK, 'vlan-id': '99', comment: 'rosenweg: VLAN 99' }],
    '/interface/vxlan': [], '/interface/vxlan/vteps': [], '/interface/bridge': [], '/interface/bridge/port': [],
    '/interface/bridge/vlan': [], '/interface/bridge/filter': [],
    '/ip/vrf': [{ '.id': '*0', name: 'main', builtin: 'true', interfaces: 'all' }],
    '/ip/address': [{ '.id': '*a1', address: '100.64.99.2/24', interface: 'RW9-Clients', comment: 'CRS309 auf VLAN 99' }],
    '/ip/firewall/address-list': [], '/ip/firewall/filter': [{ '.id': '*f0', chain: 'input', action: 'accept', 'connection-state': 'established,related' }],
    '/ip/arp': [{ '.id': '*q1', address: '100.64.99.1', 'mac-address': '74:AC:B9:00:00:01', interface: 'RW9-Clients', status: 'reachable' }, ...arp],
    // für das geroutete Usernetz (lib/usernetz-routeros.js)
    '/ip/pool': [], '/ip/dhcp-server': [], '/ip/dhcp-server/network': [], '/ip/firewall/mangle': [], '/ip/firewall/nat': [],
    '/ip/route': [], '/ipv6/address': [], '/ipv6/route': [], '/ipv6/firewall/filter': [], '/ipv6/firewall/address-list': [], '/ipv6/nd': [],
    '/interface/wireguard': [], '/interface/wireguard/peers': [], '/queue/simple': [],
    '/ip/service': [{ '.id': '*s1', name: 'ssh', port: '22', disabled: 'false' }, { '.id': '*s2', name: 'api', port: '8728', disabled: 'false' },
      { '.id': '*s3', name: 'www', port: '80', disabled: 'true' }, { '.id': '*s4', name: 'winbox', port: '8291', disabled: 'false' }],
    ...extra,
  };
  const log = [];
  async function anfrage(methode, pfad, body) {
    log.push({ methode, pfad, body });
    // ?.proplist=a,b: nur diese Felder (wie RouterOS)
    const [ohneQ, q] = pfad.split('?');
    const proplist = q && /^\.proplist=/.test(q) ? q.slice(10).split(',') : null;
    pfad = ohneQ;
    const basis = Object.keys(z).sort((a, b) => b.length - a.length).find(k => pfad === k || pfad.startsWith(k + '/'));
    if (!basis) throw new Error(`no such command ${pfad}`);
    const liste = z[basis];
    const idTeil = pfad.length > basis.length ? decodeURIComponent(pfad.slice(basis.length + 1)) : null;
    if (basis === '/interface' && methode === 'GET') return z['/ip/vrf'].filter(v => v.name !== 'main').map(v => ({ name: v.name, type: 'vrf' }));
    if (basis === '/routing/table' && methode === 'GET') return [{ name: 'main' }, ...z['/ip/vrf'].filter(v => v.name !== 'main').map(v => ({ name: v.name, dynamic: 'true' }))];
    if (methode === 'GET') return liste.map(e => proplist ? Object.fromEntries(Object.entries(e).filter(([k]) => proplist.includes(k))) : { ...e });
    if (methode === 'PUT') {
      const { 'place-before': vor, ...rest } = body;
      // wie RouterOS: eine Regel für eine Schnittstelle, die es (noch) nicht gibt, wird abgelehnt
      // (hier nur für VXLAN-Regeln geprüft)
      if (basis === '/ip/firewall/filter' && rest['in-interface'] && /^rosenweg: vx-/.test(String(rest.comment || ''))) {
        const namen = new Set([...Object.entries(z).filter(([k]) => k.startsWith('/interface/') && !k.includes('/port') && !k.includes('/vteps') && !k.includes('/peers')).flatMap(([, l]) => l.map(x => x.name)), ...z['/ip/address'].map(x => x.interface)]);
        if (!namen.has(rest['in-interface'])) throw new Error('input does not match any value of interface');
      }
      const e = { '.id': `*${nr++}`, ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, String(v)])) };
      if (['/ip/vrf', '/interface/bridge', '/interface/vxlan', '/interface/vlan', '/interface/wireguard'].includes(basis) && liste.some(x => x.name === e.name)) throw new Error(`${basis} ${e.name} exists`);
      // RouterOS erzeugt den Schlüssel selbst
      if (basis === '/interface/wireguard') Object.assign(e, { 'private-key': 'GEHEIM-privat-verlaesst-den-Router-nie', 'public-key': `${'R'.repeat(42)}A=` });
      const i = vor ? liste.findIndex(x => x['.id'] === vor) : -1;
      if (i >= 0) liste.splice(i, 0, e); else liste.push(e);
      // wie RouterOS 7.22: jede VXLAN-/WireGuard-Schnittstelle erscheint als dynamischer Dienst
      if (basis === '/interface/vxlan') z['/ip/service'].push({ '.id': `*d${nr++}`, name: 'vxlan', port: e.port, proto: 'udp', dynamic: 'true', disabled: 'false' });
      if (basis === '/interface/wireguard') z['/ip/service'].push({ '.id': `*d${nr++}`, name: 'wireguard', port: e['listen-port'], proto: 'udp', dynamic: 'true', disabled: 'false' });
      return e;
    }
    const i = liste.findIndex(x => x['.id'] === idTeil);
    if (i < 0) throw new Error(`no such item ${idTeil}`);
    if (methode === 'PATCH') { Object.assign(liste[i], Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)]))); return liste[i]; }
    if (methode === 'DELETE') { liste.splice(i, 1); return null; }
    throw new Error(methode);
  }
  return { z, log, anfrage };
}

// Juro: VNI 900, Wohnung 57 (VLAN 901, innen 913) und 56 (VLAN 905, innen 914)
const JURO = { vxlan_id: 5, vni: 900, port: 4789, quelle: '100.64.99.90', mtu: 1450, lernen: false, unterlage: 'klar',
  gegenstellen: ['100.64.99.92', '100.64.99.31', '100.64.99.93'],
  netze: [{ vlan: 901, innen: 913 }, { vlan: 905, innen: 914 }], client_vlan: 99, uplink: UPLINK };
const mit = (z, c) => Object.fromEntries(Object.entries(z).map(([p, l]) => [p, l.filter(e => e.comment === c).length]).filter(([, n]) => n));

test('plan: Namen, Brücken-VIDs, Grenzen', () => {
  const p = plan(JURO);
  assert.equal(p.vx, 'vx-900');
  assert.equal(p.br, 'br-vx900');
  assert.equal(p.vrf, 'vx900');
  assert.equal(p.pvidVx, 1);
  assert.deepEqual(p.netze.map(n => [n.iface, n.vid, n.untagged]), [['un-901', 913, false], ['un-905', 914, false]]);
  const u = plan({ ...JURO, netze: [{ vlan: 901, innen: 'untagged' }, { vlan: 905, innen: 901 }] });
  assert.equal(u.pvidVx, 4094, 'Rosenweg-ID 901 ist innen getaggt belegt');
  for (const f of [{ vni: 0 }, { mtu: 9000 }, { quelle: '100.64.19.90' }, { quelle: '100.64.99.90; /system reset' }, { gegenstellen: ['100.64.99.90'] },
    { netze: [{ vlan: 901, innen: 913 }, { vlan: 905, innen: 913 }] }, { netze: [{ vlan: 901, innen: 'untagged' }, { vlan: 905, innen: 'untagged' }] }, { uplink: '' }]) {
    assert.throws(() => plan({ ...JURO, ...f }), VxlanRouterosFehler, JSON.stringify(f));
  }
});

test('Brücken-VIDs gleich wie im Router-CT (router-api vxlanVids)', () => {
  for (const m of [[{ vlan: 901, innen: 913 }], [{ vlan: 901, innen: 'untagged' }, { vlan: 905, innen: 901 }, { vlan: 906, innen: 4094 }], [{ vlan: 905, innen: 'untagged' }]]) {
    assert.deepEqual([...vxLib.brueckenVids(m)], [...routerApi.vxlanVids(m)]);
  }
});

test('einrichten: VXLAN, vteps, Brücke im eigenen VRF, Ports, Filter, Quelle', async () => {
  const a = attrappe();
  const r = await erstelleVxlanRouteros(a).einrichten(JURO);
  assert.equal(r.ok, true);
  assert.equal(r.haus_interface, 'RW9-Clients');
  const vx = a.z['/interface/vxlan'][0];
  assert.deepEqual({ ...vx, '.id': undefined }, { '.id': undefined, name: 'vx-900', vni: '900', port: '4789', 'local-address': '100.64.99.90', mtu: '1450', learning: 'no', comment: 'rosenweg: vx-900' });
  assert.deepEqual(a.z['/interface/vxlan/vteps'].map(e => [e.interface, e['remote-ip'], e.comment]),
    JURO.gegenstellen.map(g => ['vx-900', g, 'rosenweg: vx-900']));
  const br = a.z['/interface/bridge'][0];
  assert.equal(br.name, 'br-vx900');
  assert.equal(br['vlan-filtering'], 'yes');
  assert.equal(br['protocol-mode'], 'none');
  assert.deepEqual(a.z['/ip/vrf'].find(v => v.name === 'vx900'), { '.id': a.z['/ip/vrf'][1]['.id'], name: 'vx900', interfaces: 'br-vx900', comment: 'rosenweg: vx-900' });
  // Quelle als Adresse im Hausnetz
  assert.ok(a.z['/ip/address'].some(e => e.address === '100.64.99.90/24' && e.interface === 'RW9-Clients' && e.comment === 'rosenweg: vx-900'));
  // Netze: VLAN-Interface, Port mit pvid = innere ID, Brücken-VLAN getaggt auf vx-900
  assert.deepEqual(a.z['/interface/vlan'].filter(e => e.comment === 'rosenweg: un-901').map(e => [e.name, e.interface, e['vlan-id']]), [['un-901', UPLINK, '901']]);
  const p901 = a.z['/interface/bridge/port'].find(e => e.interface === 'un-901');
  assert.equal(p901.pvid, '913');
  assert.equal(p901.comment, 'rosenweg: un-901');
  assert.equal(p901['frame-types'], 'admit-only-untagged-and-priority-tagged');
  const pvx = a.z['/interface/bridge/port'].find(e => e.interface === 'vx-900');
  assert.equal(pvx['frame-types'], 'admit-only-vlan-tagged');
  assert.equal(pvx.comment, 'rosenweg: vx-900');
  assert.deepEqual(a.z['/interface/bridge/vlan'].map(e => [e['vlan-ids'], e.tagged, e.untagged, e.comment]),
    [['913', 'vx-900', 'un-901', 'rosenweg: un-901'], ['914', 'vx-900', 'un-905', 'rosenweg: un-905']]);
  // keine BPDUs, keine Flut-Grenze ohne Entscheid
  assert.deepEqual(a.z['/interface/bridge/filter'].map(e => [e['in-bridge'], e['dst-mac-address'], e.action]), [['br-vx900', '01:80:C2:00:00:00/FF:FF:FF:FF:FF:FF', 'drop']]);
  // Firewall: Adressliste = Freigabe, accept vor drop
  assert.deepEqual(a.z['/ip/firewall/address-list'].map(e => [e.list, e.address]),
    [...JURO.gegenstellen.map(g => ['vx-900-gegenstellen', g]), ['vx-900-quelle', '100.64.99.90']]);
  // B1: ohne dst-address (VXLAN lauscht auf allen Adressen des Routers)
  const f = a.z['/ip/firewall/filter'].filter(e => e.comment === 'rosenweg: vx-900');
  // N1: annehmen nur aus dem Hausnetz, verwerfen auf jeder Schnittstelle
  assert.deepEqual(f.map(e => [e.action, e['in-interface'] || '', e['dst-address'] || '', e['dst-port'], e.protocol, e['src-address-list'] || '']),
    [['accept', 'RW9-Clients', '', '4789', 'udp', 'vx-900-gegenstellen'], ['drop', '', '', '4789', 'udp', '']]);
  // kein Gateway, kein DHCP, kein NAT
  for (const p of ['/ip/pool', '/ip/dhcp-server', '/ip/firewall/nat', '/ip/firewall/mangle']) assert.equal(a.z[p].length, 0, p);
});

test('einrichten ist idempotent', async () => {
  const a = attrappe();
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  const n = a.log.filter(x => x.methode !== 'GET').length;
  const r = await u.einrichten(JURO);
  assert.deepEqual(r.schritte, []);
  assert.equal(a.log.filter(x => x.methode !== 'GET').length, n);
});

test('Änderungen: Gegenstellen, Lage innen, ungetaggt, Netz heraus', async () => {
  const a = attrappe();
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  await u.einrichten({ ...JURO, mtu: 1500, lernen: true, gegenstellen: ['100.64.99.92', '100.64.99.94'], netze: [{ vlan: 901, innen: 'untagged' }] });
  assert.equal(a.z['/interface/vxlan'][0].mtu, '1500');
  assert.equal(a.z['/interface/vxlan'][0].learning, 'yes');
  assert.deepEqual(a.z['/interface/vxlan/vteps'].map(e => e['remote-ip']).sort(), ['100.64.99.92', '100.64.99.94']);
  assert.deepEqual(a.z['/ip/firewall/address-list'].filter(e => e.list === 'vx-900-gegenstellen').map(e => e.address).sort(), ['100.64.99.92', '100.64.99.94']);
  // 905 ist heraus: Port, Brücken-VLAN, VLAN-Interface weg
  assert.equal(mit(a.z, 'rosenweg: un-905')['/interface/vlan'], undefined);
  assert.ok(!a.z['/interface/bridge/port'].some(e => e.interface === 'un-905'));
  // 901 ungetaggt: intern VID 901, vx-900 pvid 901 und admit-all
  assert.equal(a.z['/interface/bridge/port'].find(e => e.interface === 'un-901').pvid, '901');
  const pvx = a.z['/interface/bridge/port'].find(e => e.interface === 'vx-900');
  assert.equal(pvx.pvid, '901');
  assert.equal(pvx['frame-types'], 'admit-all');
  assert.deepEqual(a.z['/interface/bridge/vlan'].map(e => [e['vlan-ids'], e.tagged, e.untagged]), [['901', '', 'un-901,vx-900']]);
});

test('fail-closed: fremde Einträge, geroutetes Usernetz, fremde Quelle', async () => {
  const fremd = attrappe({ extra: { '/interface/bridge': [{ '.id': '*b1', name: 'br-vx900' }] } });
  await assert.rejects(erstelleVxlanRouteros(fremd).einrichten(JURO), /Brücke br-vx900 gibt es schon/);
  const vlan = attrappe({ extra: { '/interface/vlan': [{ '.id': '*v1', name: 'vlan901', interface: UPLINK, 'vlan-id': '901' }] } });
  await assert.rejects(erstelleVxlanRouteros(vlan).einrichten(JURO), /fremdes Interface vlan901/);
  const arp = attrappe({ arp: [{ '.id': '*q9', address: '100.64.99.90', 'mac-address': '30:C6:F7:00:00:01', status: 'stale' }] });
  await assert.rejects(erstelleVxlanRouteros(arp).einrichten(JURO), /gehört im Hausnetz schon/);
  assert.equal(arp.z['/interface/vxlan'].length, 0, 'nichts angelegt');
  // geroutetes Usernetz auf VLAN 901: erst abbauen (lib/usernetz-routeros.js), dann geht es
  const l3 = attrappe({ extra: { '/ipv6/address': [{ '.id': '*v1', address: '2a02:16a:1400:15::2/64', interface: 'RW9-Clients' }],
    '/ipv6/route': [{ '.id': '*w1', 'dst-address': '::/0', gateway: 'fe80::aa%RW9-Clients', 'routing-table': 'main', active: 'true' }] } });
  const un = erstelleUsernetzRouteros(l3);
  await un.einrichten({ vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6',
    einheit: 9, ausgang: '100.64.99.90', client_vlan: 99, vrf: 'v1', prefix6: '2a02:16a:1400:f090::/64', uplink: UPLINK });
  await assert.rejects(erstelleVxlanRouteros(l3).einrichten(JURO), /noch als geroutetes Usernetz/);
  await un.abbauen(901);
  await erstelleVxlanRouteros(l3).einrichten(JURO);
  assert.ok(l3.z['/interface/bridge/port'].some(e => e.interface === 'un-901'));
});

test('Quelle = .n0 einer Einheit mit Usernetz: bleibt, kein zweiter Eintrag', async () => {
  const a = attrappe({ extra: { '/ip/address': [
    { '.id': '*a1', address: '100.64.99.2/24', interface: 'RW9-Clients' },
    { '.id': '*a2', address: '100.64.99.90/24', interface: 'RW9-Clients', comment: 'rosenweg: e9' }] } });
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  assert.equal(a.z['/ip/address'].filter(e => e.address === '100.64.99.90/24').length, 1);
  await u.abbauen(900);
  assert.ok(a.z['/ip/address'].some(e => e.comment === 'rosenweg: e9'), '.n0 der Einheit bleibt');
});

test('zwei VXLANs auf derselben Quelle (anderer Port): alle accept vor jedem drop, Quelle bleibt beim Abbau', async () => {
  const a = attrappe();
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  await u.einrichten({ ...JURO, vxlan_id: 6, vni: 901, port: 4790, gegenstellen: ['100.64.99.95'], netze: [{ vlan: 906, innen: 10 }] });
  const f = a.z['/ip/firewall/filter'].filter(e => /^rosenweg: vx-/.test(e.comment || '')).map(e => `${e.comment.slice(-3)} ${e.action}`);
  const letzterAccept = Math.max(...f.map((x, i) => (x.endsWith('accept') ? i : -1)));
  const ersterDrop = f.findIndex(x => x.endsWith('drop'));
  assert.ok(letzterAccept < ersterDrop, f.join(' | '));
  await u.abbauen(900);
  assert.deepEqual(Object.keys(mit(a.z, 'rosenweg: vx-900')), []);
  assert.deepEqual(a.z['/ip/address'].filter(e => e.address === '100.64.99.90/24').map(e => e.comment), ['rosenweg: vx-901']);
  assert.ok(!a.z['/interface/vlan'].some(e => e.name === 'un-901' || e.name === 'un-905'));
  assert.ok(a.z['/interface/vlan'].some(e => e.name === 'un-906'));
  await u.abbauen(901);
  assert.equal(a.z['/ip/address'].length, 1);
  assert.equal(a.z['/interface/vlan'].length, 1);
  assert.equal(a.z['/ip/vrf'].length, 1);
  assert.equal(a.z['/interface/bridge'].length, 0);
});

test('Flut-Grenze (offene Frage 2) als Brückenfilter, wenn gesetzt', async () => {
  const a = attrappe();
  await erstelleVxlanRouteros(a).einrichten({ ...JURO, flut_pps: 2000 });
  assert.deepEqual(a.z['/interface/bridge/filter'].map(e => [e['packet-type'] || '-', e.action, e.limit || '-']), [
    ['-', 'drop', '-'], ['broadcast', 'accept', '2000/1s,2000'], ['broadcast', 'drop', '-'], ['multicast', 'accept', '2000/1s,2000'], ['multicast', 'drop', '-']]);
});

test('zustand: VXLANs mit Gegenstellen und Netzen', async () => {
  const a = attrappe();
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  assert.deepEqual(await u.zustand(), [{ vni: 900, interface: 'vx-900', laeuft: false, quelle: '100.64.99.90', unterlage: 'klar', gegenstellen: JURO.gegenstellen, netze: ['un-901', 'un-905'] }]);
});

const S1 = `${'A'.repeat(42)}E=`, S2 = `${'B'.repeat(42)}I=`;
const JURO_WG = { ...JURO, unterlage: 'wireguard', port: 51820, transfer: '100.127.3.1/24', mtu: 1370,
  gegenstellen: [{ adresse: '100.64.99.92', schluessel: S1, transfer: '100.127.3.2' }, { adresse: '100.64.99.93', schluessel: S2, transfer: '100.127.3.3' }] };

test('VNI je Router eindeutig, auch mit anderem Port; Meldung ohne Besitzer', async () => {
  const a = attrappe();
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  a.z['/interface/vxlan'][0].name = 'vx-900-alt';   // als hätte ein anderes VXLAN die VNI
  a.z['/interface/vxlan'][0].comment = 'rosenweg: vx-77';
  await assert.rejects(u.einrichten({ ...JURO, port: 4790 }), /VNI 900 ist auf diesem Router belegt$/);
});

test('Quellenwechsel: alte Quelle weg, oder an ein anderes VXLAN weitergegeben', async () => {
  const a = attrappe();
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  await u.einrichten({ ...JURO, quelle: '100.64.99.95' });
  assert.deepEqual(a.z['/ip/address'].filter(e => e.comment === 'rosenweg: vx-900').map(e => e.address), ['100.64.99.95/24']);
  assert.ok(!a.z['/ip/address'].some(e => e.address === '100.64.99.90/24'), 'alte Quelle abgebaut');
  assert.deepEqual(a.z['/ip/firewall/address-list'].filter(e => e.list === 'vx-900-quelle').map(e => e.address), ['100.64.99.95']);
  // braucht ein anderes VXLAN die alte Quelle noch, bleibt sie (mit dessen Kommentar)
  await u.einrichten({ ...JURO, vxlan_id: 6, vni: 901, port: 4790, quelle: '100.64.99.96', gegenstellen: ['100.64.99.94'], netze: [{ vlan: 906, innen: 10 }] });
  await u.einrichten({ ...JURO, quelle: '100.64.99.96' });
  await u.einrichten({ ...JURO, quelle: '100.64.99.97' });
  assert.deepEqual(a.z['/ip/address'].filter(e => e.address === '100.64.99.96/24').map(e => e.comment), ['rosenweg: vx-901']);
});

test('B1: Port je Router eindeutig, auch bei klar und auf anderer Quelle; 4789 neben WireGuard nur im Tunnel', async () => {
  const a = attrappe();
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  const ANDERS = { ...JURO, vxlan_id: 6, vni: 901, quelle: '100.64.99.96', gegenstellen: ['100.64.99.94'], netze: [{ vlan: 906, innen: 10 }] };
  await assert.rejects(u.einrichten(ANDERS), /Port 4789 ist auf diesem Router belegt/);
  // WireGuard-VXLAN braucht 4789 im Tunnel: neben einem klaren VXLAN auf 4789 nicht
  await assert.rejects(u.einrichten({ ...JURO_WG, vxlan_id: 6, vni: 901, netze: [{ vlan: 906, innen: 10 }] }), /belegt/);
  await u.einrichten({ ...ANDERS, port: 4790 });
  const b = attrappe();
  const v = erstelleVxlanRouteros(b);
  await v.einrichten(JURO_WG);
  await assert.rejects(v.einrichten({ ...ANDERS }), /Port 4789/);
  await assert.rejects(v.einrichten({ ...JURO_WG, vxlan_id: 6, vni: 901, quelle: '100.64.99.96', netze: [{ vlan: 906, innen: 10 }] }), /vorerst nur eines/);
  // klar auf dem WireGuard-Port: belegt
  await assert.rejects(v.einrichten({ ...ANDERS, port: 51820 }), /Port 51820/);
  // R1: ein zweites WireGuard-VXLAN teilte 4789 im Tunnel, RouterOS filtert keine VNI -> vorerst abgelehnt
  await assert.rejects(v.einrichten({ ...JURO_WG, vxlan_id: 6, vni: 901, port: 51821, transfer: '100.127.4.1/24',
    gegenstellen: [{ adresse: '100.64.99.94', schluessel: S1, transfer: '100.127.4.2' }], netze: [{ vlan: 906, innen: 10 }] }), /vorerst nur eines/);
});

test('N2: zwei VXLANs auf derselben Quelle (.n0, nur Port verschieden) - je VXLAN eigene Quellen-Liste', async () => {
  const a = attrappe();
  // RouterOS lehnt dieselbe Adresse zweimal in einer Liste ab
  const anfrage = a.anfrage;
  a.anfrage = async (m, pfad, body) => {
    if (m === 'PUT' && pfad === '/ip/firewall/address-list' && a.z[pfad].some(e => e.list === body.list && e.address === body.address)) throw new Error('failure: already have such entry');
    return anfrage(m, pfad, body);
  };
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  await u.einrichten({ ...JURO, vxlan_id: 6, vni: 901, port: 4790, gegenstellen: ['100.64.99.94'], netze: [{ vlan: 906, innen: 10 }] });
  assert.deepEqual(a.z['/ip/firewall/address-list'].filter(e => /-quelle$/.test(e.list)).map(e => [e.list, e.address]),
    [['vx-900-quelle', '100.64.99.90'], ['vx-901-quelle', '100.64.99.90']]);
  // Abbau von 900: die Quelle bleibt für 901
  await u.abbauen(900);
  assert.deepEqual(a.z['/ip/address'].filter(e => e.address === '100.64.99.90/24').map(e => e.comment), ['rosenweg: vx-901']);
});

test('N1: Ports von Router-Diensten nie als VXLAN-Port', () => {
  for (const port of [53, 67, 123, 547, 5678]) assert.throws(() => plan({ ...JURO, port }), /Dienst des Routers/, String(port));
});

test('Filter: vor einer allgemeinen Regel in input (Drop-Regel der CRS309)', async () => {
  const a = attrappe({ extra: { '/ip/firewall/filter': [
    { '.id': '*f0', chain: 'input', action: 'accept', 'connection-state': 'established,related' },
    { '.id': '*f1', chain: 'input', action: 'accept', 'in-interface': 'RW9-Clients', comment: 'allgemein' },
    { '.id': '*f2', chain: 'input', action: 'drop', comment: 'alles andere' }] } });
  await erstelleVxlanRouteros(a).einrichten(JURO);
  const f = a.z['/ip/firewall/filter'].map(e => `${e.comment}:${e.action}`);
  assert.deepEqual(f, ['undefined:accept', 'rosenweg: vx-900:accept', 'rosenweg: vx-900:drop', 'allgemein:accept', 'alles andere:drop']);
});

test('WireGuard: Schnittstelle, Peers, Transferadresse, VXLAN im Tunnel; nur der öffentliche Schlüssel', async () => {
  const a = attrappe();
  const u = erstelleVxlanRouteros(a);
  const r = await u.einrichten(JURO_WG);
  assert.equal(r.wg_schluessel, `${'R'.repeat(42)}A=`);
  assert.ok(!JSON.stringify(r).includes('GEHEIM'), 'privater Schlüssel nie in der Antwort');
  const wg = a.z['/interface/wireguard'][0];
  assert.deepEqual([wg.name, wg['listen-port'], wg.mtu, wg.comment], ['wg-vx900', '51820', '1420', 'rosenweg: vx-900']);
  assert.deepEqual(a.z['/interface/wireguard/peers'].map(e => [e['public-key'], e['endpoint-address'], e['endpoint-port'], e['allowed-address']]),
    [[S1, '100.64.99.92', '51820', '100.127.3.2/32'], [S2, '100.64.99.93', '51820', '100.127.3.3/32']]);
  assert.ok(a.z['/ip/address'].some(e => e.address === '100.127.3.1/24' && e.interface === 'wg-vx900'));
  const vx = a.z['/interface/vxlan'][0];
  assert.deepEqual([vx['local-address'], vx.port], ['100.127.3.1', '4789']);
  assert.deepEqual(a.z['/interface/vxlan/vteps'].map(e => e['remote-ip']), ['100.127.3.2', '100.127.3.3']);
  const f = a.z['/ip/firewall/filter'].filter(e => e.comment === 'rosenweg: vx-900').map(e => [e.action, e['in-interface'] || '', e['dst-address'] || '', e['dst-port'] || '']);
  // B2: Accept ohne dst-address (Antwort von einer anderen Adresse, Roaming); B1: 4789 nur aus dem Tunnel
  assert.deepEqual(f, [['accept', 'RW9-Clients', '', '51820'], ['accept', 'wg-vx900', '100.127.3.1', '4789'], ['drop', '', '', '51820'], ['drop', '', '', '4789'], ['drop', 'wg-vx900', '', '']]);
  assert.ok(!a.log.some(x => x.methode === 'GET' && x.pfad === '/interface/wireguard'), 'WireGuard nur mit .proplist lesen');
  assert.ok(a.log.filter(x => x.pfad.startsWith('/interface/wireguard?')).every(x => !x.pfad.includes('private-key')));
  // idempotent
  assert.deepEqual((await u.einrichten(JURO_WG)).schritte, []);
  // Peer weg, zurück auf klar: WireGuard-Teile weg
  await u.einrichten({ ...JURO_WG, gegenstellen: [JURO_WG.gegenstellen[0]] });
  assert.equal(a.z['/interface/wireguard/peers'].length, 1);
  await u.einrichten(JURO);
  assert.equal(a.z['/interface/wireguard'].length, 0);
  assert.equal(a.z['/interface/wireguard/peers'].length, 0);
  assert.ok(!a.z['/ip/address'].some(e => e.interface === 'wg-vx900'));
  // Abbau räumt auch WireGuard ab
  await u.einrichten(JURO_WG);
  await u.abbauen(900);
  assert.deepEqual(Object.keys(mit(a.z, 'rosenweg: vx-900')), []);
});

test('WireGuard: Eingaben streng (Schlüssel, Transfernetz, Port 4789 im Tunnel)', () => {
  assert.equal(plan(JURO_WG).local, '100.127.3.1');
  for (const f of [{ transfer: '100.126.3.1/24' }, { port: 4789 }, { gegenstellen: [{ adresse: '100.64.99.92', schluessel: 'kurz', transfer: '100.127.3.2' }] },
    { gegenstellen: [{ adresse: '100.64.99.92', schluessel: S1, transfer: '100.127.4.2' }] },
    { gegenstellen: [{ adresse: '100.64.99.92', schluessel: S1, transfer: '100.127.3.2' }, { adresse: '100.64.99.93', schluessel: S1, transfer: '100.127.3.3' }] }]) {
    assert.throws(() => plan({ ...JURO_WG, ...f }), VxlanRouterosFehler, JSON.stringify(f));
  }
});

test('Nachtrag 4: Sperrliste (2000, 3799, 1194) und belegte Ports des Routers (fremde WireGuard, /ip/service)', async () => {
  for (const port of [2000, 3799, 1194]) assert.throws(() => plan({ ...JURO, port }), /Dienst des Routers/, String(port));
  const a = attrappe({ extra: { '/interface/wireguard': [{ '.id': '*w1', name: 'wg-verwaltung', 'listen-port': '13231', comment: 'Verwaltung', 'private-key': 'GEHEIM' }] } });
  const u = erstelleVxlanRouteros(a);
  await assert.rejects(u.einrichten({ ...JURO, port: 13231 }), /WireGuard-Schnittstelle wg-verwaltung/);
  await assert.rejects(u.einrichten({ ...JURO, port: 8728 }), /Dienst api/);
  await u.einrichten({ ...JURO, port: 80 });   // www ist ausgeschaltet
  // ein WireGuard-VXLAN darf seinen Tunnelport 4789 nicht mit einem Dienst teilen
  const b = attrappe({ extra: { '/ip/service': [{ '.id': '*s9', name: 'x', port: '4789', disabled: 'false' }] } });
  await assert.rejects(erstelleVxlanRouteros(b).einrichten(JURO_WG), /Port 4789 belegt der Dienst x/);
  assert.ok(a.log.some(x => x.pfad === '/ip/service?.proplist=name,port,disabled,dynamic'));
});

test('Hardware-Test #429: dynamischer Dienst «vxlan»/«wireguard» der eigenen Schnittstelle sperrt den zweiten Lauf nicht', async () => {
  for (const e of [JURO, JURO_WG]) {
    const a = attrappe();
    const u = erstelleVxlanRouteros(a);
    await u.einrichten(e);
    assert.ok(a.z['/ip/service'].some(d => d.dynamic === 'true' && d.name === 'vxlan'), 'Attrappe legt den Dienst an wie RouterOS');
    await u.einrichten(e);   // z. B. beim Provisionieren: vorher «Port … belegt der Dienst vxlan»
  }
  // ein fremder, nicht dynamischer Dienst auf dem Port sperrt weiterhin
  const b = attrappe({ extra: { '/ip/service': [{ '.id': '*s9', name: 'vxlan', port: '4789', disabled: 'false', dynamic: 'false' }] } });
  await assert.rejects(erstelleVxlanRouteros(b).einrichten(JURO_WG), /Port 4789 belegt der Dienst vxlan/);
  // eine fremde VXLAN-Schnittstelle (ohne unseren Kommentar) auf dem Port sperrt
  const c = attrappe({ extra: { '/interface/vxlan': [{ '.id': '*x1', name: 'vx-fremd', vni: '77', port: String(JURO.port), comment: 'Verwaltung' }] } });
  await assert.rejects(erstelleVxlanRouteros(c).einrichten(JURO), /VXLAN-Schnittstelle vx-fremd/);
});

test('Bandbreite: keine Queue mehr; alte eigene Queue vx-<vni> wird weggeräumt, fremde bleibt', async () => {
  const a = attrappe();
  const u = erstelleVxlanRouteros(a);
  await u.einrichten(JURO);
  assert.deepEqual(a.z['/queue/simple'], []);
  assert.ok(!a.log.some(x => x.methode !== 'GET' && x.pfad.startsWith('/queue/simple')));
  // Queue aus #546 (unser Kommentar): einrichten räumt sie weg
  a.z['/queue/simple'].push({ '.id': '*q9', name: 'vx-900', target: 'vx-900', 'max-limit': '100000000/100000000', comment: 'rosenweg: vx-900' });
  await u.einrichten(JURO);
  assert.deepEqual(a.z['/queue/simple'], []);
  // abbauen räumt sie ebenfalls weg
  a.z['/queue/simple'].push({ '.id': '*q8', name: 'vx-900', target: 'vx-900', comment: 'rosenweg: vx-900' });
  await u.abbauen(900);
  assert.deepEqual(a.z['/queue/simple'], []);
  // fremde Queue (anderer Kommentar) bleibt unangetastet und sperrt nicht
  const fremde = { '.id': '*q1', name: 'vx-900', target: 'ether1', 'max-limit': '10M/10M', comment: 'andere' };
  const b = attrappe({ extra: { '/queue/simple': [fremde] } });
  await erstelleVxlanRouteros(b).einrichten(JURO);
  assert.deepEqual(b.z['/queue/simple'], [fremde]);
});
