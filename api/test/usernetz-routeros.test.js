// node --test api/test/usernetz-routeros.test.js
// Usernetze auf RouterOS (lib/usernetz-routeros.js) gegen eine Attrappe im
// Speicher: Listen je Pfad, PUT/PATCH/DELETE wie die REST-API, ARP-Tabelle.
const test = require('node:test');
const assert = require('node:assert/strict');
const { erstelleUsernetzRouteros, plan, unListe, UsernetzRouterosFehler, pfPruefen } = require('../lib/usernetz-routeros');

const UPLINK = 'sfp8-GBT-Uplink';

function attrappe({ arpN0 = null, ohneV6 = false, vrfSpaet = 0, tabelleSpaet = 0, filterAblehnen = 0, mangleAblehnen = 0, ablehnArt = 'trap', ablehnText = 'input does not match any value of interface' } = {}) {
  let nr = 100;
  const z = {
    '/interface': [], '/routing/table': [],
    '/interface/vlan': [{ '.id': '*u99', name: 'SFP8-RW9-Clients', interface: UPLINK, 'vlan-id': '99', comment: 'rosenweg: VLAN 99' }],
    '/ip/vrf': [{ '.id': '*0', name: 'main', builtin: 'true', interfaces: 'all' }],
    '/ip/address': [{ '.id': '*a1', address: '100.64.99.2/24', interface: 'RW9-Clients', comment: 'CRS309 auf VLAN 99' },
      { '.id': '*a2', address: '100.64.9.126/24', interface: 'SFP8-RK-Clients' }],
    '/ip/pool': [], '/ip/dhcp-server': [], '/ip/dhcp-server/network': [],
    '/ip/firewall/mangle': [], '/ip/firewall/nat': [], '/ip/firewall/filter': [], '/ip/firewall/address-list': [],
    '/ip/route': [{ '.id': '*r1', 'dst-address': '0.0.0.0/0', gateway: '100.64.99.1', 'routing-table': 'main', comment: 'rosenweg: Uplink' }],
    '/ipv6/address': ohneV6 ? [] : [{ '.id': '*v1', address: '2a02:16a:1400:15::2/64', interface: 'RW9-Clients', dynamic: 'true' },
      { '.id': '*v2', address: 'fe80::1/64', interface: 'RW9-Clients' }],
    '/ipv6/route': ohneV6 ? [] : [{ '.id': '*w1', 'dst-address': '::/0', gateway: 'fe80::aa%RW9-Clients', 'routing-table': 'main', active: 'true', dynamic: 'true' }],
    '/ipv6/firewall/filter': [], '/ipv6/firewall/address-list': [],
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
    // Schnittstellenliste: VRFs erscheinen dort (auf Wunsch erst nach einigen Abfragen)
    if (basis === '/interface' && methode === 'GET') return vrfSpaet-- > 0 ? [] : z['/ip/vrf'].filter(v => v.name !== 'main').map(v => ({ name: v.name, type: 'vrf' }));
    // Routing-Tabellen: je VRF eine (dynamisch), auf Wunsch erst nach einigen Abfragen
    if (basis === '/routing/table' && methode === 'GET') return [{ name: 'main' }, ...(tabelleSpaet-- > 0 ? [] : z['/ip/vrf'].filter(v => v.name !== 'main').map(v => ({ name: v.name, dynamic: 'true' })))];
    // Rueckweg-Markierung: die neue Tabelle ist zuerst unbekannt
    if (basis === '/ip/firewall/mangle' && methode === 'PUT' && body && body['new-routing-mark'] && mangleAblehnen-- > 0) throw Object.assign(new Error('input does not match any value of new-routing-mark'), { art: ablehnArt });
    // frisch angelegtes VRF: die Firewall lehnt die Regel zuerst ab
    if (basis === '/ip/firewall/filter' && methode === 'PUT' && filterAblehnen-- > 0) throw Object.assign(new Error(ablehnText), { art: ablehnArt });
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
  assert.equal(f6[0]['in-interface'], 'v1'); assert.equal(f6[0]['src-address-list'], '!rosenweg-v1');
  assert.deepEqual(a.z['/ipv6/firewall/address-list'].map(e => [e.list, e.address, e.comment]), [['rosenweg-v1', '2a02:16a:1400:f090::/64', 'rosenweg: un-901']]);
  // Regeln nennen die VRF-Schnittstelle, nie das Mitglied un-901 als in-interface (IPv4: ungültig)
  assert.ok(inp.every(e => e['in-interface'] === 'v1'));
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

test('#542: überlappendes DHCP-Netz anderer Grösse einer anderen Einheit wird abgelehnt, ohne etwas anzulegen', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten({ ...UN901, prefix6: null });                       // 192.168.99.0/29
  const vorher = JSON.stringify(a.z);
  const gross = { ...UN901, vlan: 902, einheit: 3, ausgang: '100.64.99.30', vrf: 'v2', mask: 28, dhcp_to: '192.168.99.14', prefix6: null };   // 192.168.99.0/28
  await assert.rejects(u.einrichten(gross), /überlappt mit 192\.168\.99\.0\/29 \(un-901\)/);
  assert.equal(JSON.stringify(a.z), vorher, 'nichts angelegt');
  // auch umgekehrt: kleineres Netz in einem grösseren
  const b = attrappe();
  const v = erstelleUsernetzRouteros(b);
  await v.einrichten(gross);
  await assert.rejects(v.einrichten({ ...UN901, prefix6: null }), /überlappt mit 192\.168\.99\.0\/28 \(un-902\)/);
  // fremder Eintrag ohne unseren Kommentar sperrt ebenso
  const c = attrappe();
  c.z['/ip/dhcp-server/network'].push({ '.id': '*n9', address: '192.168.99.0/24', gateway: '192.168.99.254', comment: 'Verwaltung' });
  await assert.rejects(erstelleUsernetzRouteros(c).einrichten({ ...UN901, prefix6: null }), /ohne rosenweg-Kommentar/);
  // nebeneinander liegende Netze überlappen nicht
  const d = attrappe();
  const w = erstelleUsernetzRouteros(d);
  await w.einrichten({ ...UN901, prefix6: null });
  await w.einrichten({ ...UN901, vlan: 902, einheit: 3, ausgang: '100.64.99.30', vrf: 'v2', gateway: '192.168.99.9', dhcp_from: '192.168.99.10', dhcp_to: '192.168.99.14', prefix6: null });   // 192.168.99.8/29
  assert.equal(d.z['/ip/dhcp-server/network'].length, 2);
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
  assert.ok(r.schritte.some(x => x.includes('(veraltet)')));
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


// ---------------- Filter im VRF: Regeln greifen nur über die VRF-Schnittstelle ----
// Auswertung wie am CRS309 gemessen (24.12.2026): erste passende Regel gilt, ohne Treffer
// accept. in-interface sieht bei Verkehr aus einem VRF-Mitglied die VRF-Schnittstelle (eine
// Regel mit in-interface=un-<vlan> trifft in forward nie), out-interface das Mitglied.
function urteil6(a, { ein, aus, src, zustand = 'new', protocol = 'tcp', typ = null }) {
  const vrf = a.z['/ip/vrf'].find(v => v.name !== 'main' && String(v.interfaces).split(',').includes(ein));
  const einSicht = vrf ? vrf.name : ein;
  const inListe = l => a.z['/ipv6/firewall/address-list'].some(e => e.list === l && src.startsWith(e.address.replace(/::\/64$/, ':')));
  for (const r of a.z['/ipv6/firewall/filter']) {
    if (r.chain !== 'forward') continue;
    if (r['in-interface'] && r['in-interface'] !== einSicht) continue;
    if (r['out-interface'] && r['out-interface'] !== aus) continue;
    if (r['connection-state'] && !r['connection-state'].split(',').includes(zustand)) continue;
    if (r.protocol && r.protocol !== protocol) continue;
    if (r['icmp-options'] && r['icmp-options'].split(':')[0] !== String(typ)) continue;
    if (r['src-address']) { const neg = r['src-address'].startsWith('!'); const pr = r['src-address'].replace('!', '').replace(/::\/64$/, ':'); if (src.startsWith(pr) === neg) continue; }
    if (r['src-address-list']) { const neg = r['src-address-list'].startsWith('!'); if (inListe(r['src-address-list'].replace('!', '')) === neg) continue; }
    return r.action;
  }
  return 'accept';
}
const UN_A = UN901; // zuerst angelegt
const UN_B = { ...UN901, vlan: 904, gateway: '192.168.98.1', dhcp_from: '192.168.98.2', dhcp_to: '192.168.98.6', prefix6: '2a02:16a:1400:f091::/64' };
const UN_C = { ...UN901, vlan: 905, vrf: 'a7', gateway: '192.168.97.1', dhcp_from: '192.168.97.2', dhcp_to: '192.168.97.6', prefix6: '2a02:16a:1400:f092::/64' };
const QA = '2a02:16a:1400:f090::10', QB = '2a02:16a:1400:f091::10', QC = '2a02:16a:1400:f092::10';

test('gleiches VRF, A vor B angelegt: IPv6 geht in BEIDE Richtungen; anderes VRF und aussen bleiben zu', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN_A); await u.einrichten(UN_B); await u.einrichten(UN_C);
  assert.equal(urteil6(a, { ein: 'un-901', aus: 'un-904', src: QA }), 'accept', 'A -> B');
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'un-901', src: QB }), 'accept', 'B -> A (Satz von A steht davor)');
  // anderes VRF: kommt über die UDM vom Hausnetz zurück -> wie von aussen
  assert.equal(urteil6(a, { ein: 'RW9-Clients', aus: 'un-901', src: QC }), 'drop');
  assert.equal(urteil6(a, { ein: 'RW9-Clients', aus: 'un-904', src: '2001:db8::1' }), 'drop');
  // direkt aus dem anderen VRF (falls je eine Route entstünde): ebenfalls zu
  assert.equal(urteil6(a, { ein: 'un-905', aus: 'un-901', src: QC }), 'drop');
  assert.equal(urteil6(a, { ein: 'un-901', aus: 'un-905', src: QA }), 'drop');
  // Rückweg und ICMPv6-Fehler von aussen gehen, Echo nicht
  assert.equal(urteil6(a, { ein: 'RW9-Clients', aus: 'un-901', src: '2001:db8::1', zustand: 'established' }), 'accept');
  assert.equal(urteil6(a, { ein: 'RW9-Clients', aus: 'un-901', src: '2001:db8::1', protocol: 'icmpv6', typ: 2 }), 'accept');
  assert.equal(urteil6(a, { ein: 'RW9-Clients', aus: 'un-901', src: '2001:db8::1', protocol: 'icmpv6', typ: 128 }), 'drop');
  // hinaus geht es
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'RW9-Clients', src: QB }), 'accept');
  // fremde Quelladresse aus dem VRF: nie weiter, auch nicht ins Nachbarnetz desselben VRF
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'RW9-Clients', src: QC }), 'drop');
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'un-901', src: '2001:db8::1' }), 'drop');
  // zweiter Lauf ändert nichts
  for (const n of [UN_A, UN_B, UN_C]) assert.deepEqual((await u.einrichten(n)).schritte, []);
});

test('gleiches VRF: umgekehrte Reihenfolge (B vor A) verhält sich gleich; Abbau von A lässt B geschützt', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN_B); await u.einrichten(UN_A);
  assert.equal(urteil6(a, { ein: 'un-901', aus: 'un-904', src: QA }), 'accept');
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'un-901', src: QB }), 'accept');
  await u.abbauen(901);
  assert.deepEqual(nurUnsere(a.z, 'rosenweg: un-901'), {});
  assert.deepEqual(a.z['/ipv6/firewall/address-list'].map(e => e.address), ['2a02:16a:1400:f091::/64']);
  assert.equal(urteil6(a, { ein: 'RW9-Clients', aus: 'un-904', src: QA }), 'drop');
  assert.equal(a.z['/ip/firewall/filter'].filter(e => e.chain === 'input' && e['in-interface'] === 'v1').map(e => e.action).join(), 'accept,accept,drop');
});

test('Bestand vom CRS309 (Regeln mit in-interface=un-901, IPv4 ungültig): wird auf die VRF-Schnittstelle umgestellt, danach idempotent', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN_A); await u.einrichten(UN_B);
  // Stand 24.12.2026 nachstellen (gelesen am Gerät): Sätze beider Netze mit un-<vlan>
  const c = v => `rosenweg: un-${v}`;
  a.z['/ipv6/firewall/address-list'].length = 0;
  a.z['/ip/firewall/filter'] = [901, 904].flatMap(v => [
    { chain: 'input', action: 'accept', protocol: 'udp', 'in-interface': `un-${v}`, 'dst-port': '67' },
    { chain: 'input', action: 'accept', protocol: 'icmp', 'in-interface': `un-${v}` },
    { chain: 'input', action: 'drop', 'in-interface': `un-${v}` }].map((r, i) => ({ '.id': `*b4${v}${i}`, ...r, comment: c(v) })));
  a.z['/ipv6/firewall/filter'] = [[901, 'f090'], [904, 'f091']].flatMap(([v, n]) => [
    { chain: 'forward', action: 'drop', 'src-address': `!2a02:16a:1400:${n}::/64`, 'in-interface': `un-${v}` },
    { chain: 'forward', action: 'accept', 'connection-state': 'established,related', 'out-interface': `un-${v}` },
    { chain: 'forward', action: 'accept', protocol: 'icmpv6', 'out-interface': `un-${v}` },
    { chain: 'forward', action: 'accept', 'in-interface': `un-${v}` },
    { chain: 'forward', action: 'drop', 'out-interface': `un-${v}` },
    { chain: 'input', action: 'accept', protocol: 'icmpv6', 'in-interface': `un-${v}` },
    { chain: 'input', action: 'drop', 'in-interface': `un-${v}` }].map((r, i) => ({ '.id': `*b6${v}${i}`, ...r, comment: c(v) })));
  // so war es: zwischen den Netzen desselben VRF ging nichts, die Quellprüfung griff nicht
  assert.equal(urteil6(a, { ein: 'un-901', aus: 'un-904', src: QA }), 'drop');
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'un-901', src: QB }), 'drop');
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'RW9-Clients', src: QC }), 'accept');
  await u.einrichten(UN_A);
  // schon nach dem Lauf für A allein: B bleibt am Netz (sein Präfix steht in der Liste) und
  // erreicht A; A erreicht B erst nach dem Lauf für B (dessen Satz ist noch alt)
  assert.deepEqual(a.z['/ipv6/firewall/address-list'].map(e => [e.list, e.address, e.comment]).sort(),
    [['rosenweg-v1', '2a02:16a:1400:f090::/64', c(901)], ['rosenweg-v1', '2a02:16a:1400:f091::/64', c(904)]]);
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'RW9-Clients', src: QB }), 'accept', 'B geht weiter hinaus');
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'un-901', src: QB }), 'accept');
  assert.equal(urteil6(a, { ein: 'un-901', aus: 'un-904', src: QA }), 'drop');
  await u.einrichten(UN_B);
  assert.equal(urteil6(a, { ein: 'un-901', aus: 'un-904', src: QA }), 'accept');
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'un-901', src: QB }), 'accept');
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'RW9-Clients', src: QC }), 'drop');
  assert.equal(urteil6(a, { ein: 'RW9-Clients', aus: 'un-901', src: '2001:db8::1' }), 'drop');
  // keine Regel nennt mehr un-<vlan> als in-interface in forward oder in IPv4
  assert.ok(!a.z['/ip/firewall/filter'].some(e => /^un-/.test(e['in-interface'] || '')));
  assert.ok(!a.z['/ipv6/firewall/filter'].some(e => e.chain === 'forward' && /^un-/.test(e['in-interface'] || '')));
  // das abschliessende drop steht je Satz hinter allen accept-Regeln des Satzes
  for (const v of [901, 904]) {
    const satz = a.z['/ipv6/firewall/filter'].filter(e => e.comment === c(v) && e.chain === 'forward');
    assert.equal(satz.at(-1).action, 'drop'); assert.equal(satz.at(-1)['in-interface'], undefined);
  }
  for (const n of [UN_A, UN_B]) assert.deepEqual((await u.einrichten(n)).schritte, []);
});

test('VRF-Wechsel: Filterregeln und Adressliste ziehen mit, nichts nennt mehr das alte VRF', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros(a);
  await u.einrichten(UN_A); await u.einrichten(UN_B);
  a.log.length = 0;
  const rw = await u.einrichten({ ...UN_B, vrf: 'v5' });
  // fail-closed: zuerst das Usernetz aus, zuletzt wieder ein (Abbruch dazwischen = Netz aus, nicht offen)
  const schreib = a.log.filter(l => l.methode !== 'GET');
  assert.deepEqual(schreib[0].body, { disabled: 'true' }); assert.ok(schreib[0].pfad.startsWith('/interface/vlan/'));
  assert.deepEqual(schreib.at(-1).body, { disabled: 'false' });
  assert.equal(rw.schritte[0], 'un-904 aus (VRF-Wechsel)'); assert.equal(rw.schritte.at(-1), 'un-904 ein');
  const alle = [...a.z['/ip/firewall/filter'], ...a.z['/ipv6/firewall/filter']];
  assert.ok(!alle.some(e => e.comment === 'rosenweg: un-904' && (e['in-interface'] === 'v1' || String(e['src-address-list'] || '').includes('rosenweg-v1'))));
  assert.deepEqual(a.z['/ipv6/firewall/address-list'].map(e => [e.list, e.comment]).sort(), [['rosenweg-v1', 'rosenweg: un-901'], ['rosenweg-v5', 'rosenweg: un-904']]);
  // jetzt getrennte VRFs: gegenseitig zu
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'un-901', src: QB }), 'drop');
  assert.equal(urteil6(a, { ein: 'un-901', aus: 'un-904', src: QA }), 'drop');
  assert.equal(urteil6(a, { ein: 'un-904', aus: 'RW9-Clients', src: QB }), 'accept');
  for (const n of [UN_A, { ...UN_B, vrf: 'v5' }]) assert.deepEqual((await u.einrichten(n)).schritte, []);
});


// ---------------- frisch angelegtes VRF (Abbruch am CRS309, 24.12.2026) ----
test('neues VRF: wartet, bis /interface es zeigt, und wiederholt eine abgelehnte Regel – Netz kommt hoch', async () => {
  const a = attrappe({ vrfSpaet: 3, filterAblehnen: 2 });
  const pausen = [];
  const r = await erstelleUsernetzRouteros({ ...a, warte: async ms => { pausen.push(ms); } }).einrichten(UN901);
  assert.equal(r.ok, true);
  assert.deepEqual(pausen, [500, 500, 500, 1500, 1500]);
  assert.equal(a.z['/ip/firewall/filter'].filter(e => e['in-interface'] === 'v1').length, 3);
  assert.equal(a.z['/interface/vlan'].find(e => e.name === 'un-901').disabled, 'false');
  // erst nach dem Erscheinen des VRF wird die erste Regel geschrieben
  const i = a.log.findIndex(l => l.methode === 'PUT' && l.pfad === '/ip/vrf');
  const j = a.log.findIndex(l => l.methode === 'PUT' && l.pfad === '/ip/firewall/filter');
  assert.equal(a.log.slice(i, j).filter(l => l.pfad === '/interface').length, 4);
});

test('neues VRF: bleibt die Regel abgelehnt, bricht der Lauf ab und das Usernetz bleibt aus; der nächste Lauf holt alles nach', async () => {
  const a = attrappe({ filterAblehnen: 99 });
  const u = erstelleUsernetzRouteros({ ...a, warte: async () => {} });
  await assert.rejects(() => u.einrichten(UN901), /does not match/);
  assert.equal(a.z['/interface/vlan'].find(e => e.name === 'un-901').disabled, 'true');
  // «Gerät nimmt die Regel jetzt an»: gleicher Zustand, neuer Lauf
  const a2 = attrappe(); Object.assign(a2.z, a.z);
  const r = await erstelleUsernetzRouteros({ ...a2, warte: async () => {} }).einrichten(UN901);
  assert.equal(r.schritte.at(-1), 'un-901 ein');
  assert.equal(a2.z['/ip/firewall/filter'].filter(e => e['in-interface'] === 'v1').length, 3);
});

test('Zeitlimit beim Anlegen einer Regel: KEIN zweiter Versuch (die Regel könnte schon stehen) – Abbruch, Netz bleibt aus', async () => {
  const a = attrappe({ filterAblehnen: 1, ablehnArt: 'zeit', ablehnText: 'Zeitlimit 8000 ms überschritten' });
  const pausen = [];
  await assert.rejects(() => erstelleUsernetzRouteros({ ...a, warte: async ms => { pausen.push(ms); } }).einrichten(UN901), /Zeitlimit/);
  assert.deepEqual(pausen, []);
  assert.equal(a.log.filter(l => l.methode === 'PUT' && l.pfad === '/ip/firewall/filter').length, 1);
  assert.equal(a.z['/interface/vlan'].find(e => e.name === 'un-901').disabled, 'true');
});

// ------------------------------ Portfreigaben --------------------------------
const PF_GBT = { id: 11, oeffentlicher_port: 9001, ziel_ip: '192.168.99.3', ziel_port: 80, protokoll: 'tcp', umfang: 'gbt',
  quellen_v4: ['100.64.19.0/24', '100.64.99.0/24'], quellen_v6: ['2a02:16a:1400:1::/64'] };
const PF_NETZ = { id: 12, oeffentlicher_port: 9002, ziel_ip: '192.168.99.4', ziel_port: 443, protokoll: 'beide', umfang: 'internet',
  ziel_ip6: '2a02:16a:1400:f090::4', quellen_v4: [], quellen_v6: [] };
const pfEintraege = (z, vlan = 901) => Object.fromEntries(Object.entries(z)
  .map(([p, l]) => [p, l.filter(e => new RegExp(`^rosenweg: pf-${vlan}-\\d+$`).test(String(e.comment || '')))]).filter(([, l]) => l.length));
const schreibend = log => log.filter(x => x.methode !== 'GET');

async function eingerichtet(opt = {}) {
  const a = attrappe(opt);
  const u = erstelleUsernetzRouteros({ anfrage: a.anfrage, warte: async () => {} });
  await u.einrichten(UN901);
  return { a, u };
}

test('Portfreigaben: Markierung vor dem Rückweg, DNAT, Adresslisten, IPv6 vor dem drop', async () => {
  const { a, u } = await eingerichtet();
  const r = await u.portfreigabenSetzen(901, [PF_GBT, PF_NETZ]);
  assert.equal(r.freigaben, 2);
  assert.equal(r.vrf, 'v1');
  const pf = pfEintraege(a.z);
  assert.deepEqual(pf['/ip/firewall/address-list'].map(e => [e.list, e.address]),
    [['rosenweg-pf-901-11', '100.64.19.0/24'], ['rosenweg-pf-901-11', '100.64.99.0/24']]);
  // IPv6-Liste nur mit ziel_ip6 (PF_GBT hat keins, PF_NETZ keine Häuser): keine unbenutzte Liste
  assert.equal(pf['/ipv6/firewall/address-list'], undefined);
  // gbt: nur die Liste; internet ohne Häuser: nur ausserhalb des GBT, je Protokoll
  const m = pf['/ip/firewall/mangle'];
  assert.equal(m.length, 3);
  assert.ok(m.every(e => e['dst-address'] === '100.64.99.90' && e['new-connection-mark'] === 'v1' && e['connection-state'] === 'new' && e['in-interface'] === 'RW9-Clients'));
  assert.equal(m.find(e => e['dst-port'] === '9001')['src-address-list'], 'rosenweg-pf-901-11');
  assert.deepEqual(m.filter(e => e['dst-port'] === '9002').map(e => [e.protocol, e['src-address']]), [['tcp', '!100.64.0.0/10'], ['udp', '!100.64.0.0/10']]);
  const mangle = a.z['/ip/firewall/mangle'];
  const rueck = mangle.findIndex(e => e.comment === 'rosenweg: vrf v1' && e.action === 'mark-routing');
  assert.ok(m.every(e => mangle.indexOf(mangle.find(x => x['.id'] === e['.id'])) < rueck), 'Markierung muss vor der Rückweg-Markierung stehen');
  const nat = pf['/ip/firewall/nat'];
  assert.deepEqual(nat.map(e => [e.protocol, e['dst-port'], e['to-addresses'], e['to-ports'], e['connection-mark']]),
    [['tcp', '9001', '192.168.99.3', '80', 'v1'], ['tcp', '9002', '192.168.99.4', '443', 'v1'], ['udp', '9002', '192.168.99.4', '443', 'v1']]);
  // IPv6 nur für die Freigabe mit ziel_ip6, vor dem abschliessenden drop des Usernetzes
  const f6 = a.z['/ipv6/firewall/filter'];
  const offen = pf['/ipv6/firewall/filter'];
  assert.deepEqual(offen.map(e => [e.protocol, e['dst-address'], e['dst-port'], e['src-address']]),
    [['tcp', '2a02:16a:1400:f090::4', '443', '!2a02:16a:1400::/48'], ['udp', '2a02:16a:1400:f090::4', '443', '!2a02:16a:1400::/48']]);
  const drop = f6.findIndex(e => e.comment === 'rosenweg: un-901' && e.chain === 'forward' && e.action === 'drop' && e['out-interface'] === 'un-901');
  assert.ok(offen.every(e => f6.findIndex(x => x['.id'] === e['.id']) < drop), 'IPv6-Öffnung muss vor dem drop stehen');
});

test('Portfreigaben: zweiter Lauf ändert nichts, leere Liste räumt alles weg', async () => {
  const { a, u } = await eingerichtet();
  await u.portfreigabenSetzen(901, [PF_GBT, PF_NETZ]);
  a.log.length = 0;
  const r = await u.portfreigabenSetzen(901, [PF_NETZ, PF_GBT]);
  assert.equal(r.unveraendert, true);
  assert.deepEqual(schreibend(a.log), []);
  // eine Freigabe weg: nur deren Einträge
  await u.portfreigabenSetzen(901, [PF_NETZ]);
  assert.ok(!Object.values(pfEintraege(a.z)).flat().some(e => e.comment === 'rosenweg: pf-901-11'));
  assert.ok(Object.values(pfEintraege(a.z)).flat().some(e => e.comment === 'rosenweg: pf-901-12'));
  await u.portfreigabenSetzen(901, []);
  assert.deepEqual(pfEintraege(a.z), {});
});

test('Portfreigaben: geänderte Freigabe ersetzt die alten Einträge', async () => {
  const { a, u } = await eingerichtet();
  await u.portfreigabenSetzen(901, [PF_GBT]);
  await u.portfreigabenSetzen(901, [{ ...PF_GBT, ziel_ip: '192.168.99.5', quellen_v4: ['100.64.19.0/24'] }]);
  const pf = pfEintraege(a.z);
  assert.deepEqual(pf['/ip/firewall/nat'].map(e => e['to-addresses']), ['192.168.99.5']);
  assert.deepEqual(pf['/ip/firewall/address-list'].map(e => e.address), ['100.64.19.0/24']);
  assert.equal(pf['/ip/firewall/mangle'].length, 1);
});

test('Portfreigaben: ungültige Eingaben schreiben nichts', async () => {
  const { a, u } = await eingerichtet();
  a.log.length = 0;
  const falsch = [
    { ...PF_GBT, ziel_ip: '192.168.98.3' }, { ...PF_GBT, ziel_ip: '192.168.99.1' }, { ...PF_GBT, ziel_ip: '192.168.99.7' },
    { ...PF_GBT, quellen_v4: ['10.0.0.0/8'] }, { ...PF_GBT, quellen_v4: ['100.64.19.1/24'] }, { ...PF_GBT, quellen_v4: undefined },
    { ...PF_GBT, quellen_v6: ['2001:db8::/64'] }, { ...PF_GBT, oeffentlicher_port: 70000 }, { ...PF_GBT, protokoll: 'icmp' },
    { ...PF_GBT, umfang: 'alle' }, { ...PF_NETZ, ziel_ip6: '2a02:16a:1400:f091::4' }, { ...PF_NETZ, ziel_ip6: '2a02:16a:1400:f090::1' },
    { ...PF_GBT, ziel_ip: '192.168.99.3; /system reset' },
  ];
  for (const f of falsch) await assert.rejects(u.portfreigabenSetzen(901, [f]), UsernetzRouterosFehler, JSON.stringify(f));
  await assert.rejects(u.portfreigabenSetzen(901, [PF_GBT, { ...PF_NETZ, id: 11 }]), /doppelt/);
  await assert.rejects(u.portfreigabenSetzen(901, [PF_GBT, { ...PF_NETZ, oeffentlicher_port: 9001 }]), /doppelt/);
  assert.deepEqual(schreibend(a.log), []);
});

test('Portfreigaben: Fehler mitten im Setzen schliesst alles (fail-closed)', async () => {
  const { a, u } = await eingerichtet();
  await u.portfreigabenSetzen(901, [PF_GBT]);
  const echt = a.anfrage;
  let n = 0;
  const u2 = erstelleUsernetzRouteros({ warte: async () => {}, anfrage: async (m, p, b) => {
    if (m === 'PUT' && p === '/ip/firewall/nat' && n++ === 1) throw Object.assign(new Error('timeout'), { art: 'zeit' });
    return echt(m, p, b);
  } });
  await assert.rejects(u2.portfreigabenSetzen(901, [PF_GBT, PF_NETZ]), /timeout/);
  assert.deepEqual(pfEintraege(a.z), {});
});

test('Portfreigaben: Usernetz nicht eingerichtet', async () => {
  const a = attrappe();
  const u = erstelleUsernetzRouteros({ anfrage: a.anfrage, warte: async () => {} });
  await assert.rejects(u.portfreigabenSetzen(901, [PF_GBT]), /nicht eingerichtet/);
  const r = await u.portfreigabenSetzen(901, []);
  assert.equal(r.freigaben, 0);
});

test('Portfreigaben: fremde und andere VLANs bleiben unberührt', async () => {
  const { a, u } = await eingerichtet();
  a.z['/ip/firewall/nat'].push({ '.id': '*h1', chain: 'dstnat', action: 'dst-nat', comment: 'handarbeit' },
    { '.id': '*h2', chain: 'dstnat', action: 'dst-nat', comment: 'rosenweg: pf-902-3' });
  await u.portfreigabenSetzen(901, [PF_GBT]);
  await u.portfreigabenSetzen(901, []);
  assert.deepEqual(a.z['/ip/firewall/nat'].filter(e => ['*h1', '*h2'].includes(e['.id'])).length, 2);
});

test('Portfreigaben: VRF-Wechsel setzt die Marke neu, vor die neue Rückweg-Markierung', async () => {
  const { a, u } = await eingerichtet();
  await u.portfreigabenSetzen(901, [PF_GBT]);
  await u.einrichten({ ...UN901, vrf: 'v2' });
  // ohne Nachziehen zeigen die Einträge noch auf v1: der Abgleich ersetzt sie
  const r = await u.portfreigabenSetzen(901, [PF_GBT]);
  assert.equal(r.vrf, 'v2');
  const pf = pfEintraege(a.z);
  assert.ok(pf['/ip/firewall/mangle'].every(e => e['new-connection-mark'] === 'v2'));
  assert.ok(pf['/ip/firewall/nat'].every(e => e['connection-mark'] === 'v2'));
  const mangle = a.z['/ip/firewall/mangle'];
  const rueck = mangle.findIndex(e => e.comment === 'rosenweg: vrf v2' && e.action === 'mark-routing');
  assert.ok(pf['/ip/firewall/mangle'].every(e => mangle.findIndex(x => x['.id'] === e['.id']) < rueck));
});

test('Portfreigaben: Abbau des Usernetzes entfernt sie zuerst', async () => {
  const { a, u } = await eingerichtet();
  await u.portfreigabenSetzen(901, [PF_GBT, PF_NETZ]);
  const r = await u.abbauen(901);
  assert.deepEqual(pfEintraege(a.z), {});
  assert.ok(r.schritte[0].includes('pf-901'));
});

test('pfPruefen: internet ohne Häuser ist erlaubt, gbt braucht die Liste', () => {
  const b = { gateway: '192.168.99.1', mask: 29, prefix6: [0x2a02, 0x16a, 0x1400, 0xf090] };
  assert.equal(pfPruefen([PF_NETZ], b)[0].quellen_v4.length, 0);
  assert.throws(() => pfPruefen([{ ...PF_GBT, quellen_v4: null }], b), UsernetzRouterosFehler);
});

test('Portfreigaben: IPv6 in anderer Schreibweise vom Router gilt als gleich', async () => {
  const { a, u } = await eingerichtet();
  await u.portfreigabenSetzen(901, [PF_GBT, PF_NETZ]);
  // so, wie RouterOS es zurückgeben könnte: ausgeschrieben bzw. gross
  for (const e of a.z['/ipv6/firewall/filter']) if (e['dst-address'] === '2a02:16a:1400:f090::4') e['dst-address'] = '2A02:16A:1400:F090:0:0:0:4';
  for (const e of a.z['/ipv6/firewall/address-list']) e.address = '2a02:016a:1400:0001:0000:0000:0000:0000/64';
  a.log.length = 0;
  const r = await u.portfreigabenSetzen(901, [PF_GBT, PF_NETZ]);
  assert.equal(r.unveraendert, true);
  assert.deepEqual(schreibend(a.log), []);
});

test('frisches VRF: Routing-Tabelle erscheint spät, Markierung zuerst abgelehnt -> wartet und wiederholt', async () => {
  const a = attrappe({ tabelleSpaet: 3, mangleAblehnen: 2 });
  const u = erstelleUsernetzRouteros({ anfrage: a.anfrage, warte: async () => {} });
  const r = await u.einrichten({ ...UN901, vrf: 'a5' });
  assert.equal(r.ok, true);
  assert.ok(a.z['/ip/firewall/mangle'].some(e => e.comment === 'rosenweg: vrf a5' && e['new-routing-mark'] === 'a5'));
  assert.equal(a.z['/interface/vlan'].find(v => v.comment === 'rosenweg: un-901').disabled, 'false');
});

test('Markierung bleibt abgelehnt: Abbruch, Usernetz bleibt aus', async () => {
  const a = attrappe({ mangleAblehnen: 99 });
  const u = erstelleUsernetzRouteros({ anfrage: a.anfrage, warte: async () => {} });
  await assert.rejects(u.einrichten({ ...UN901, vrf: 'a5' }), /new-routing-mark/);
  assert.equal(a.z['/interface/vlan'].find(v => v.comment === 'rosenweg: un-901').disabled, 'true');
});

test('Portfreigaben: Einzeladressen mit /128 bzw. /32 vom Router gelten als gleich', async () => {
  const { a, u } = await eingerichtet();
  await u.portfreigabenSetzen(901, [PF_GBT, PF_NETZ]);
  // so gab es die CRS309 am 01.01.2027 zurück
  for (const e of a.z['/ipv6/firewall/filter']) if (e['dst-address'] === '2a02:16a:1400:f090::4') e['dst-address'] = '2a02:16a:1400:f090::4/128';
  for (const e of a.z['/ip/firewall/nat']) if (e['to-addresses'] === '192.168.99.4') e['to-addresses'] = '192.168.99.4/32';
  for (const e of a.z['/ip/firewall/mangle']) if (e['dst-address'] === '100.64.99.90') e['dst-address'] = '100.64.99.90/32';
  a.log.length = 0;
  const r = await u.portfreigabenSetzen(901, [PF_GBT, PF_NETZ]);
  assert.equal(r.unveraendert, true);
  assert.deepEqual(schreibend(a.log), []);
});

test('Portfreigaben nur IPv6: keine Adressliste v4, keine Markierung, kein DNAT', async () => {
  const { a, u } = await eingerichtet();
  const nur6 = { id: 13, ziel_port: 8080, protokoll: 'tcp', umfang: 'gbt', ziel_ip6: '2a02:16a:1400:f090::4',
    quellen_v4: ['100.64.19.0/24'], quellen_v6: ['2a02:16a:1400:1::/64'] };
  await u.portfreigabenSetzen(901, [nur6]);
  const pf = pfEintraege(a.z);
  assert.equal(pf['/ip/firewall/address-list'], undefined);
  assert.equal(pf['/ip/firewall/mangle'], undefined);
  assert.equal(pf['/ip/firewall/nat'], undefined);
  assert.deepEqual(pf['/ipv6/firewall/address-list'].map(e => e.address), ['2a02:16a:1400:1::/64']);
  assert.deepEqual(pf['/ipv6/firewall/filter'].map(e => [e['dst-address'], e['dst-port'], e['src-address-list']]),
    [['2a02:16a:1400:f090::4', '8080', 'rosenweg-pf-901-13']]);
  const b = { gateway: '192.168.99.1', mask: 29, prefix6: [0x2a02, 0x16a, 0x1400, 0xf090] };
  assert.throws(() => pfPruefen([{ ...nur6, ziel_ip6: null }], b), /eines ist Pflicht/);
  assert.equal('oeffentlicher_port' in pfPruefen([nur6], b)[0], false);
});
