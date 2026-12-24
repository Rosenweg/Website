// node --test api/test/usernetz-routeros.test.js
// Usernetze auf RouterOS (lib/usernetz-routeros.js) gegen eine Attrappe im
// Speicher: Listen je Pfad, PUT/PATCH/DELETE wie die REST-API, ARP-Tabelle.
const test = require('node:test');
const assert = require('node:assert/strict');
const { erstelleUsernetzRouteros, plan, unListe, UsernetzRouterosFehler } = require('../lib/usernetz-routeros');

const UPLINK = 'sfp8-GBT-Uplink';

function attrappe({ arpN0 = null, ohneV6 = false } = {}) {
  let nr = 100;
  const z = {
    '/interface/vlan': [{ '.id': '*u99', name: 'SFP8-RW9-Clients', interface: UPLINK, 'vlan-id': '99', comment: 'rosenweg: VLAN 99' }],
    '/ip/vrf': [{ '.id': '*0', name: 'main', builtin: 'true', interfaces: 'all' }],
    '/ip/address': [{ '.id': '*a1', address: '100.64.99.2/24', interface: 'RW9-Clients', comment: 'CRS309 auf VLAN 99' },
      { '.id': '*a2', address: '100.64.9.126/24', interface: 'SFP8-RK-Clients' }],
    '/ip/pool': [], '/ip/dhcp-server': [], '/ip/dhcp-server/network': [],
    '/ip/firewall/mangle': [], '/ip/firewall/nat': [], '/ip/firewall/filter': [],
    '/ip/route': [{ '.id': '*r1', 'dst-address': '0.0.0.0/0', gateway: '100.64.99.1', 'routing-table': 'main', comment: 'rosenweg: Uplink' }],
    '/ipv6/address': ohneV6 ? [] : [{ '.id': '*v1', address: '2a02:16a:1400:15::2/64', interface: 'RW9-Clients', dynamic: 'true' },
      { '.id': '*v2', address: 'fe80::1/64', interface: 'RW9-Clients' }],
    '/ipv6/route': ohneV6 ? [] : [{ '.id': '*w1', 'dst-address': '::/0', gateway: 'fe80::aa%RW9-Clients', 'routing-table': 'main', active: 'true', dynamic: 'true' }],
    '/ipv6/firewall/filter': [],
    '/ipv6/nd': [{ '.id': '*n0', interface: 'all', 'advertise-dns': 'no', default: 'true' }],
    '/ip/arp': [{ '.id': '*q1', address: '100.64.99.1', 'mac-address': '74:AC:B9:00:00:01', interface: 'RW9-Clients', status: 'reachable' },
      ...(arpN0 ? [{ '.id': '*q2', address: '100.64.99.90', 'mac-address': arpN0, interface: 'RW9-Clients', status: 'stale' }] : [])],
  };
  const log = [];
  async function anfrage(methode, pfad, body) {
    log.push({ methode, pfad, body });
    const basis = Object.keys(z).sort((a, b) => b.length - a.length).find(k => pfad === k || pfad.startsWith(k + '/'));
    if (!basis) throw new Error(`no such command ${pfad}`);
    const liste = z[basis];
    const idTeil = pfad.length > basis.length ? decodeURIComponent(pfad.slice(basis.length + 1)) : null;
    if (methode === 'GET') return liste.map(e => ({ ...e }));
    if (methode === 'PUT') {
      const { 'place-before': vor, ...rest } = body;
      const e = { '.id': `*${nr++}`, ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, String(v)])) };
      if (basis === '/ip/vrf' && liste.some(x => x.name === e.name)) throw new Error('vrf exists');
      const i = vor ? liste.findIndex(x => x['.id'] === vor) : -1;
      if (i >= 0) liste.splice(i, 0, e); else liste.push(e);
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

const UN901 = { vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6',
  einheit: 9, ausgang: '100.64.99.90', client_vlan: 99, vrf: 'v1', prefix6: '2a02:16a:1400:f090::/64', uplink: UPLINK };
const nurUnsere = (z, c) => Object.fromEntries(Object.entries(z).map(([p, l]) => [p, l.filter(e => e.comment === c).length]).filter(([, n]) => n));

test('plan: Netz, Namen, IPv6-Gateway', () => {
  const p = plan(UN901);
  assert.equal(p.netz, '192.168.99.0/29');
  assert.equal(p.iface, 'un-901');
  assert.equal(p.vrf, 'v1');
  assert.throws(() => plan({ ...UN901, vrf: 'main' }), UsernetzRouterosFehler);
  assert.throws(() => plan({ ...UN901, vrf: 'x; rm' }), UsernetzRouterosFehler);
  assert.throws(() => plan({ ...UN901, vrf: undefined }), UsernetzRouterosFehler);
  assert.equal(p.hausGw, '100.64.99.1');
  assert.equal(p.gw6, '2a02:16a:1400:f090::1');
  assert.throws(() => plan({ ...UN901, ausgang: '100.64.19.90' }), UsernetzRouterosFehler);
  assert.throws(() => plan({ ...UN901, vlan: 'x' }), UsernetzRouterosFehler);
  assert.throws(() => plan({ ...UN901, gateway: '192.168.99.1; rm' }), UsernetzRouterosFehler);
});

test('unListe liest geteilte DHCP-Netz-Kommentare', () => {
  assert.deepEqual(unListe('rosenweg: un-901,un-905'), ['un-901', 'un-905']);
  assert.equal(unListe('handarbeit'), null);
});

test('einrichten legt alles an, VLAN erst am Ende ein', async () => {
  const a = attrappe();
  const r = await erstelleUsernetzRouteros(a).einrichten(UN901);
  assert.equal(r.ok, true);
  assert.equal(r.haus_interface, 'RW9-Clients');
  assert.equal(r.nexthop6, '2a02:16a:1400:15::2');
  const vl = a.z['/interface/vlan'].find(e => e.name === 'un-901');
  assert.equal(vl.interface, UPLINK); assert.equal(vl['vlan-id'], '901'); assert.equal(vl.disabled, 'false');
  // eingeschaltet wird als Letztes
  const schreib = a.log.filter(l => l.methode !== 'GET');
  assert.equal(schreib.at(-1).methode, 'PATCH'); assert.deepEqual(schreib.at(-1).body, { disabled: 'false' });
  assert.equal(a.z['/ip/vrf'].find(e => e.name === 'v1').interfaces, 'un-901');
  assert.ok(a.z['/ip/address'].some(e => e.address === '100.64.99.90/24' && e.interface === 'RW9-Clients' && e.comment === 'rosenweg: e9'));
  assert.ok(a.z['/ip/address'].some(e => e.address === '192.168.99.1/29' && e.interface === 'un-901'));
  assert.equal(a.z['/ip/pool'][0].ranges, '192.168.99.2-192.168.99.6');
  assert.equal(a.z['/ip/dhcp-server/network'][0].address, '192.168.99.0/29');
  assert.equal(a.z['/ip/dhcp-server/network'][0]['dns-server'], '100.64.99.1');
  assert.ok(a.z['/ip/route'].some(e => e['routing-table'] === 'v1' && e.gateway === '100.64.99.1@main'));
  const nat = a.z['/ip/firewall/nat'][0];
  assert.equal(nat['connection-mark'], 'v1'); assert.equal(nat.comment, 'rosenweg: vrf v1'); assert.equal(nat['to-addresses'], '100.64.99.90');
  assert.ok(a.z['/ip/firewall/mangle'].some(e => e.action === 'mark-connection' && e['in-interface'] === 'un-901'));
  assert.ok(a.z['/ip/firewall/mangle'].some(e => e.action === 'mark-routing' && e['in-interface'] === 'RW9-Clients' && e['connection-mark'] === 'v1'));
  // Router selbst nur DHCP + ICMP, dann drop
  const inp = a.z['/ip/firewall/filter'].filter(e => e.chain === 'input');
  assert.deepEqual(inp.map(e => e.action), ['accept', 'accept', 'drop']);
  // IPv6: Quellpruefung zuerst, rein nur established
  const f6 = a.z['/ipv6/firewall/filter'];
  assert.equal(f6[0]['src-address'], '!2a02:16a:1400:f090::/64');
  assert.ok(f6.some(e => e.action === 'drop' && e['out-interface'] === 'un-901' && !e['connection-state']));
  assert.ok(a.z['/ipv6/address'].some(e => e.address === '2a02:16a:1400:f090::1/64' && e.advertise === 'yes'));
  assert.ok(a.z['/ipv6/route'].some(e => e['dst-address'] === '::/0' && e['routing-table'] === 'v1' && e.gateway === 'fe80::aa%RW9-Clients@main'));
  assert.ok(a.z['/ipv6/route'].some(e => e['dst-address'] === '2a02:16a:1400:f090::/64' && e.gateway === 'un-901@v1'));
});

test('einrichten ist idempotent', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN901);
  const vorher = JSON.stringify(a.z);
  a.log.length = 0;
  const r = await u.einrichten(UN901);
  assert.deepEqual(r.schritte, []);
  assert.equal(JSON.stringify(a.z), vorher);
  assert.equal(a.log.filter(l => l.methode !== 'GET').length, 0);
  assert.equal(a.log.filter(l => l.pfad === '/ip/arp').length, 0); // .n0 ist schon unser
});

test('geänderter DHCP-Bereich wird nachgeführt', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN901);
  const r = await u.einrichten({ ...UN901, dhcp_to: '192.168.99.5' });
  assert.deepEqual(r.schritte, ['geändert /ip/pool rosenweg: un-901']);
  assert.equal(a.z['/ip/pool'][0].ranges, '192.168.99.2-192.168.99.5');
});

test('.n0 hat im Hausnetz noch eine MAC (CT 509): nichts anlegen', async () => {
  const a = attrappe({ arpN0: 'BC:24:11:10:44:69' });
  await assert.rejects(erstelleUsernetzRouteros(a).einrichten(UN901), /gehört im Hausnetz schon BC:24:11:10:44:69/);
  assert.equal(a.log.filter(l => ['PUT', 'PATCH', 'DELETE'].includes(l.methode)).length, 0);
});

test('fremdes VLAN-Interface: nichts anlegen', async () => {
  const a = attrappe();
  a.z['/interface/vlan'].push({ '.id': '*x', name: 'test901', interface: UPLINK, 'vlan-id': '901' });
  await assert.rejects(erstelleUsernetzRouteros(a).einrichten(UN901), /fremdes Interface/);
});

test('ohne IPv6-Default-Route: Fehler, wenn prefix6 verlangt', async () => {
  const a = attrappe({ ohneV6: true });
  await assert.rejects(erstelleUsernetzRouteros(a).einrichten(UN901), /IPv6-Default-Route/);
  const b = attrappe({ ohneV6: true });
  const r = await erstelleUsernetzRouteros(b).einrichten({ ...UN901, prefix6: null });
  assert.equal(r.ok, true); assert.equal(r.nexthop6, null);
});

test('zwei Einheiten mit gleichem Netz teilen das DHCP-Netz', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten({ ...UN901, prefix6: null });
  await u.einrichten({ ...UN901, vlan: 902, einheit: 3, ausgang: '100.64.99.30', vrf: 'v2', prefix6: null });
  assert.equal(a.z['/ip/dhcp-server/network'].length, 1);
  assert.equal(a.z['/ip/dhcp-server/network'][0].comment, 'rosenweg: un-901,un-902');
  assert.equal(a.z['/ip/vrf'].length, 3);
  // anderes Gateway im gleichen Netz: abgelehnt
  await assert.rejects(u.einrichten({ ...UN901, vlan: 903, einheit: 4, ausgang: '100.64.99.40', vrf: 'v3', gateway: '192.168.99.6', dhcp_from: '192.168.99.1', dhcp_to: '192.168.99.5', prefix6: null }), /dasselbe Gateway/);
});

test('zweites Usernetz im selben VRF: VRF wird ergänzt, Abbau lässt VRF und .n0 stehen', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN901);
  await u.einrichten({ ...UN901, vlan: 904, gateway: '192.168.98.1', dhcp_from: '192.168.98.2', dhcp_to: '192.168.98.6', prefix6: '2a02:16a:1400:f091::/64' });
  assert.equal(a.z['/ip/vrf'].find(e => e.name === 'v1').interfaces, 'un-901,un-904');
  await u.abbauen(901);
  assert.equal(a.z['/ip/vrf'].find(e => e.name === 'v1').interfaces, 'un-904');
  assert.deepEqual(nurUnsere(a.z, 'rosenweg: un-901'), {});
  assert.ok(a.z['/ip/address'].some(e => e.comment === 'rosenweg: e9'));
  assert.ok(a.z['/ip/firewall/nat'].some(e => e.comment === 'rosenweg: vrf v1'));
  await u.abbauen(904);
  assert.deepEqual(nurUnsere(a.z, 'rosenweg: e9'), {});
  assert.deepEqual(nurUnsere(a.z, 'rosenweg: vrf v1'), {});
  assert.deepEqual(nurUnsere(a.z, 'rosenweg: un-904'), {});
  assert.equal(a.z['/ip/vrf'].length, 1);
  // Fremdes bleibt
  assert.ok(a.z['/ip/route'].some(e => e.comment === 'rosenweg: Uplink'));
  assert.ok(a.z['/interface/vlan'].some(e => e.name === 'SFP8-RW9-Clients'));
});

test('abbauen: geteiltes DHCP-Netz bleibt für die andere Einheit', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten({ ...UN901, prefix6: null });
  await u.einrichten({ ...UN901, vlan: 902, einheit: 3, ausgang: '100.64.99.30', vrf: 'v2', prefix6: null });
  await u.abbauen(901);
  assert.equal(a.z['/ip/dhcp-server/network'][0].comment, 'rosenweg: un-902');
  await u.abbauen(902);
  assert.equal(a.z['/ip/dhcp-server/network'].length, 0);
});

test('zustand listet eingerichtete Usernetze', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN901);
  assert.deepEqual(await u.zustand(), [{ vlan: 901, interface: 'un-901', aktiv: true, laeuft: false, vrf: 'v1' }]);
});

test('zwei VRFs einer Wohnung: beide über .n0, .n0 bleibt bis zum letzten VRF', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten({ ...UN901, prefix6: null });
  await u.einrichten({ ...UN901, vlan: 904, vrf: 'a7', gateway: '192.168.98.1', dhcp_from: '192.168.98.2', dhcp_to: '192.168.98.6', prefix6: null });
  assert.deepEqual(a.z['/ip/vrf'].filter(e => e.name !== 'main').map(e => [e.name, e.interfaces]), [['v1', 'un-901'], ['a7', 'un-904']]);
  assert.equal(a.z['/ip/address'].filter(e => e.comment === 'rosenweg: e9').length, 1);
  assert.deepEqual(a.z['/ip/firewall/nat'].map(e => [e['connection-mark'], e['to-addresses']]), [['v1', '100.64.99.90'], ['a7', '100.64.99.90']]);
  await u.abbauen(901);
  assert.equal(a.z['/ip/address'].filter(e => e.comment === 'rosenweg: e9').length, 1); // a7 braucht .n0 noch
  await u.abbauen(904);
  assert.equal(a.z['/ip/address'].filter(e => e.comment === 'rosenweg: e9').length, 0);
});

test('VRF-Wechsel: Netz zieht um, leeres altes VRF weg, .n0 bleibt, kein ARP-Abbruch', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN901);
  a.z['/ip/arp'].push({ '.id': '*q9', address: '100.64.99.90', 'mac-address': 'BC:24:11:00:00:09', status: 'stale' }); // eigene .n0 gilt nicht
  const r = await u.einrichten({ ...UN901, vrf: 'v5' });
  assert.ok(r.schritte.includes('weg VRF v1'));
  assert.ok(!r.schritte.some(x => x.startsWith('weg .n0')));
  assert.deepEqual(a.z['/ip/vrf'].filter(e => e.name !== 'main').map(e => [e.name, e.interfaces]), [['v5', 'un-901']]);
  assert.deepEqual(nurUnsere(a.z, 'rosenweg: vrf v1'), {});
  assert.equal(a.z['/ip/firewall/mangle'].filter(e => e.comment === 'rosenweg: un-901').length, 1);
  assert.equal(a.z['/ip/firewall/mangle'].find(e => e.comment === 'rosenweg: un-901')['new-connection-mark'], 'v5');
  assert.ok(a.z['/ipv6/route'].some(e => e['dst-address'] === '2a02:16a:1400:f090::/64' && e.gateway === 'un-901@v5'));
  assert.ok(a.z['/ip/address'].some(e => e.comment === 'rosenweg: e9'));
  // in ein VRF mit Netz: beide im selben VRF
  await u.einrichten({ ...UN901, vlan: 904, vrf: 'v5', gateway: '192.168.98.1', dhcp_from: '192.168.98.2', dhcp_to: '192.168.98.6', prefix6: null });
  assert.equal(a.z['/ip/vrf'].find(e => e.name === 'v5').interfaces, 'un-901,un-904');
});

test('VRF einer anderen Einheit wird nicht gemischt', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten({ ...UN901, prefix6: null });
  await assert.rejects(u.einrichten({ ...UN901, vlan: 902, einheit: 3, ausgang: '100.64.99.30', prefix6: null, gateway: '192.168.97.1', dhcp_from: '192.168.97.2', dhcp_to: '192.168.97.6' }), /geht über 100.64.99.90 hinaus/);
});

// ---------------- IPv6-DNS im Router Advertisement (24.12.2026) -------------
const DNS6 = '2a02:16a:1400:15::1';
const ndUn = a => a.z['/ipv6/nd'].filter(e => e.interface === 'un-901');

test('IPv6-DNS: ohne dns6 kein ND-Eintrag und nichts gemeldet', async () => {
  const a = attrappe();
  const r = await erstelleUsernetzRouteros(a).einrichten(UN901);
  assert.equal(r.dns6_angekuendigt, null);
  assert.deepEqual(ndUn(a), []);
  assert.equal(a.z['/ipv6/nd'].length, 1); // Standardeintrag unberuehrt
});

test('IPv6-DNS: dns6 legt ND-Eintrag der Schnittstelle an, idempotent, Wechsel und Wegfall werden nachgeführt', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  const r = await u.einrichten({ ...UN901, dns6: DNS6 });
  assert.equal(r.dns6_angekuendigt, DNS6);
  assert.deepEqual(ndUn(a).map(e => [e.interface, e['advertise-dns'], e.dns]), [['un-901', 'yes', DNS6]]);
  assert.deepEqual(a.z['/ipv6/nd'][0], { '.id': '*n0', interface: 'all', 'advertise-dns': 'no', default: 'true' });
  const r2 = await u.einrichten({ ...UN901, dns6: DNS6 });
  assert.deepEqual(r2.schritte, []);
  const r3 = await u.einrichten({ ...UN901, dns6: '2a02:16a:1400:15::53' });
  assert.equal(r3.dns6_angekuendigt, '2a02:16a:1400:15::53');
  assert.deepEqual(ndUn(a).map(e => e.dns), ['2a02:16a:1400:15::53']);
  const r4 = await u.einrichten(UN901);
  assert.equal(r4.dns6_angekuendigt, null);
  assert.deepEqual(ndUn(a), []);
  assert.equal(a.z['/ipv6/nd'].length, 1);
});

test('IPv6-DNS: ohne prefix6 wird dns6 nicht angekündigt; Abbau räumt den ND-Eintrag weg', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  const r = await u.einrichten({ ...UN901, prefix6: null, dns6: DNS6 });
  assert.equal(r.dns6_angekuendigt, null);
  assert.deepEqual(ndUn(a), []);
  await u.einrichten({ ...UN901, dns6: DNS6 });
  assert.equal(ndUn(a).length, 1);
  await u.abbauen(901);
  assert.deepEqual(ndUn(a), []);
  assert.equal(a.z['/ipv6/nd'].length, 1);
});

test('IPv6-DNS: ungültige oder fremde Adresse bricht das Einrichten nicht ab – Netz ohne IPv6-DNS, mit Hinweis', async () => {
  for (const dns6 of ['fe80::1', '2001:db8::1', '2a02:16a:1400:f090::1', 'kein', '2a02:16a:1400:15::1;x']) {
    const a = attrappe();
    const r = await erstelleUsernetzRouteros(a).einrichten({ ...UN901, dns6 });
    assert.equal(r.ok, true, dns6);
    assert.equal(r.dns6_angekuendigt, null, dns6);
    assert.match(r.dns6_hinweis, /^dns6 übergangen: /, dns6);
    assert.deepEqual(ndUn(a), [], dns6);
    assert.ok(a.z['/interface/vlan'].some(e => e.name === 'un-901' && e.disabled === 'false'), dns6);
  }
  const ok = await erstelleUsernetzRouteros(attrappe()).einrichten({ ...UN901, dns6: DNS6 });
  assert.equal(ok.dns6_hinweis, undefined);
});

test('IPv6-DNS: RouterOS meldet advertise-dns als true statt yes – kein zweiter Schreibzugriff', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten({ ...UN901, dns6: DNS6 });
  ndUn(a)[0]['advertise-dns'] = 'true';
  a.log.length = 0;
  const r = await u.einrichten({ ...UN901, dns6: DNS6 });
  assert.deepEqual(r.schritte, []);
  assert.equal(a.log.filter(l => l.methode !== 'GET').length, 0);
});

test('IPv6-DNS: der eigene ND-Eintrag übernimmt die Werte von «all» (ohne «unspecified»)', async () => {
  const a = attrappe();
  // Stand der CRS309 r9-wohnungen am 24.12.2026 (gelesen, nur GET)
  a.z['/ipv6/nd'][0] = { '.id': '*1', interface: 'all', 'ra-interval': '3m20s-10m', 'ra-delay': '3s', mtu: 'unspecified', 'reachable-time': 'unspecified',
    'retransmit-interval': 'unspecified', 'ra-lifetime': '30m', 'ra-preference': 'medium', 'hop-limit': 'unspecified', 'advertise-mac-address': 'true',
    'advertise-dns': 'no', 'managed-address-configuration': 'false', 'other-configuration': 'false', invalid: 'false', default: 'true', disabled: 'false' };
  const vorher = JSON.stringify(a.z['/ipv6/nd'][0]);
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten({ ...UN901, dns6: DNS6 });
  const { '.id': id, ...e } = ndUn(a)[0];
  assert.deepEqual(e, { 'ra-interval': '3m20s-10m', 'ra-delay': '3s', 'ra-lifetime': '30m', 'ra-preference': 'medium', 'advertise-mac-address': 'true',
    'managed-address-configuration': 'false', 'other-configuration': 'false', interface: 'un-901', 'advertise-dns': 'yes', dns: DNS6 });
  assert.equal(JSON.stringify(a.z['/ipv6/nd'][0]), vorher, '«all» bleibt unberührt');
  const r2 = await u.einrichten({ ...UN901, dns6: DNS6 });
  assert.deepEqual(r2.schritte, []);
});

test('IPv6-DNS: vorhandener ND-Eintrag ohne Kommentar (Stand CRS309 nach dem 24.12.2026) wird erkannt, kein zweites Anlegen', async () => {
  const a = attrappe();
  // so liegt der Eintrag nach dem ersten Lauf auf dem Switch: ohne comment
  a.z['/ipv6/nd'].push({ '.id': '*2', interface: 'un-901', 'advertise-dns': 'yes', dns: DNS6, default: 'false', disabled: 'false' });
  // wie RouterOS: je Schnittstelle nur ein Eintrag
  const roh = a.anfrage;
  a.anfrage = async (m, p, b) => {
    if (m === 'PUT' && p === '/ipv6/nd' && a.z['/ipv6/nd'].some(e => e.interface === b.interface)) throw new Error('failure: configuration for this interface already exists');
    return roh(m, p, b);
  };
  const u = erstelleUsernetzRouteros(a);
  const r = await u.einrichten({ ...UN901, dns6: DNS6 });
  assert.equal(r.dns6_angekuendigt, DNS6);
  assert.ok(!r.schritte.some(x => x.includes('/ipv6/nd')), r.schritte.join('; '));
  assert.equal(ndUn(a).length, 1);
  const r2 = await u.einrichten({ ...UN901, dns6: '2a02:16a:1400:15::53' });
  assert.ok(r2.schritte.includes('geändert /ipv6/nd un-901'));
  assert.equal(ndUn(a)[0].dns, '2a02:16a:1400:15::53');
  await u.abbauen(901);
  assert.deepEqual(ndUn(a), []);
});

// ---------------- IPv6: Ping von aussen zu (Entscheid Stefan 24.12.2026) -----
const f6 = a => a.z['/ipv6/firewall/filter'].filter(e => e.comment === 'rosenweg: un-901');
const icmpEin = a => f6(a).filter(e => e.chain === 'forward' && e['out-interface'] === 'un-901' && e.protocol === 'icmpv6');

test('IPv6: von aussen nur ICMPv6-Fehlermeldungen (Typ 1-4), kein Echo; Reihenfolge vor dem drop', async () => {
  const a = attrappe();
  await erstelleUsernetzRouteros(a).einrichten(UN901);
  assert.deepEqual(icmpEin(a).map(e => e['icmp-options']), ['1:0-255', '2:0-255', '3:0-255', '4:0-255']);
  const alle = a.z['/ipv6/firewall/filter'];
  const drop = alle.findIndex(e => e.chain === 'forward' && e.action === 'drop' && e['out-interface'] === 'un-901');
  for (const e of icmpEin(a)) assert.ok(alle.indexOf(e) < drop);
  // der Router selbst bleibt per ICMPv6 erreichbar (Nachbarsuche, Ping aufs Gateway)
  assert.ok(f6(a).some(e => e.chain === 'input' && e.action === 'accept' && e.protocol === 'icmpv6' && e['icmp-options'] === undefined));
});

test('IPv6: Bestand mit «alles ICMPv6» wird umgestellt – Fehlerregeln vor das drop, alte Regel weg, danach idempotent', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN901);
  // Stand vor dem 24.12.2026 nachstellen: eine Regel ohne icmp-options statt der vier
  const liste = a.z['/ipv6/firewall/filter'];
  const erste = liste.indexOf(icmpEin(a)[0]);
  for (const e of icmpEin(a)) liste.splice(liste.indexOf(e), 1);
  liste.splice(erste, 0, { '.id': '*alt', chain: 'forward', action: 'accept', 'out-interface': 'un-901', protocol: 'icmpv6', comment: 'rosenweg: un-901' });
  const r = await u.einrichten(UN901);
  assert.equal(r.schritte.filter(x => x.startsWith('neu /ipv6/firewall/filter')).length, 4);
  assert.ok(r.schritte.some(x => x.includes('ICMPv6 mit Echo')));
  assert.deepEqual(icmpEin(a).map(e => e['icmp-options']), ['1:0-255', '2:0-255', '3:0-255', '4:0-255']);
  const drop = liste.findIndex(e => e.chain === 'forward' && e.action === 'drop' && e['out-interface'] === 'un-901' && e.comment === 'rosenweg: un-901');
  for (const e of icmpEin(a)) assert.ok(liste.indexOf(e) < drop, 'vor dem drop');
  assert.deepEqual((await u.einrichten(UN901)).schritte, []);
});

test('IPv6: RouterOS gibt icmp-options anders zurück (nur Typ) – keine zweite Regel', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN901);
  for (const e of icmpEin(a)) e['icmp-options'] = e['icmp-options'].split(':')[0];
  a.log.length = 0;
  assert.deepEqual((await u.einrichten(UN901)).schritte, []);
  assert.equal(a.log.filter(l => l.methode !== 'GET').length, 0);
  assert.equal(icmpEin(a).length, 4);
});
