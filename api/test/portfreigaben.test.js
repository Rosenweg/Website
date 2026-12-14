// node --test api/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const pf = require('../lib/portfreigaben');

test('Nummernvergabe: Haus als Praefix + 3 Stellen, naechste freie, Sperrliste', () => {
  assert.deepEqual(pf.portBereich(9), { von: 9001, bis: 9999 });
  assert.deepEqual(pf.portBereich(13), { von: 13001, bis: 13999 });
  assert.deepEqual(pf.portBereich(18), { von: 18001, bis: 18999 });
  assert.equal(pf.portBereich(0), null);
  assert.equal(pf.portBereich(19), null);
  assert.equal(pf.portBereich('x'), null);
  assert.equal(pf.naechsterFreierPort(9, []), 9001);
  assert.equal(pf.naechsterFreierPort(9, [9001, 9002, 9004]), 9003);
  assert.equal(pf.naechsterFreierPort(13, [13001]), 13002);
  // Haus 8: 8080 (router-api) wird uebersprungen; Haus 10: Asterisk-RTP 10000-10100
  const belegt8 = Array.from({ length: 79 }, (_, i) => 8001 + i);   // 8001..8079
  assert.equal(pf.naechsterFreierPort(8, belegt8), 8081);
  assert.equal(pf.naechsterFreierPort(10, []), 10101);
  assert.equal(pf.naechsterFreierPort(5, Array.from({ length: 59 }, (_, i) => 5001 + i)), 5062);
  // fremde Weiterleitung der UDM als zusaetzlicher Bereich
  assert.equal(pf.naechsterFreierPort(9, [], pf.portBereicheAusText('9001-9003,9005')), 9004);
  // voll
  assert.equal(pf.naechsterFreierPort(9, Array.from({ length: 999 }, (_, i) => 9001 + i)), null);
  assert.deepEqual(pf.portBereicheAusText('8880,8843'), [[8880, 8880], [8843, 8843]]);
  assert.deepEqual(pf.portBereicheAusText('10000-10100'), [[10000, 10100]]);
});

test('Eingaben: Port, Protokoll, Umfang, Bezeichnung, IPv6', () => {
  const ok = pf.eingabePruefen({ ziel_ip: '100.64.99.99', ziel_port: '443', protokoll: 'TCP', umfang: 'internet', bezeichnung: ' NAS ' });
  assert.deepEqual(ok, { ziel_ip: '100.64.99.99', ziel_ip6: null, ziel_port: 443, protokoll: 'tcp', umfang: 'internet', bezeichnung: 'NAS' });
  const basis = { ziel_ip: '100.64.99.99', ziel_port: 80, protokoll: 'tcp', umfang: 'gbt', bezeichnung: 'x' };
  for (const port of [0, 65536, -1, '80a', '8 0', 1.5, '', null, true]) {
    assert.throws(() => pf.eingabePruefen({ ...basis, ziel_port: port }), /1 bis 65535/, String(port));
  }
  assert.equal(pf.eingabePruefen({ ...basis, ziel_port: 65535 }).ziel_port, 65535);
  assert.throws(() => pf.eingabePruefen({ ...basis, protokoll: 'icmp' }), /Protokoll/);
  assert.throws(() => pf.eingabePruefen({ ...basis, umfang: 'alle' }), /Umfang/);
  assert.throws(() => pf.eingabePruefen({ ...basis, ziel_ip: '100.64.99.099' }), /IPv4/);
  assert.throws(() => pf.eingabePruefen({ ...basis, bezeichnung: '' }), /Bezeichnung/);
  assert.throws(() => pf.eingabePruefen({ ...basis, bezeichnung: 'a'.repeat(81) }), /Bezeichnung/);
  assert.throws(() => pf.eingabePruefen({ ...basis, bezeichnung: '<script>' }), /Bezeichnung/);
  assert.throws(() => pf.eingabePruefen({ ...basis, bezeichnung: 'a\nb' }), /Bezeichnung/);
  assert.equal(pf.eingabePruefen({ ...basis, bezeichnung: 'ä'.repeat(80) }).bezeichnung.length, 80);
  assert.equal(pf.eingabePruefen({ ...basis, ziel_ip6: '2A02:16A:1400:99:0:0:0:5' }).ziel_ip6, '2a02:16a:1400:99::5');
  assert.throws(() => pf.eingabePruefen({ ...basis, ziel_ip6: 'fe80::1%eth0' }), /IPv6/);
  assert.throws(() => pf.eingabePruefen({ ...basis, ziel_ip6: '::ffff:1.2.3.4' }), /IPv6/);
});

test('Ziel im Usernetz und IPv6 des Usernetzes', () => {
  assert.equal(pf.zielImUsernetzFehler('192.168.99.5', '192.168.99.0/29', '192.168.99.1'), null);
  assert.match(pf.zielImUsernetzFehler('192.168.99.9', '192.168.99.0/29', '192.168.99.1'), /nicht in deinem Usernetz/);
  assert.match(pf.zielImUsernetzFehler('192.168.99.1', '192.168.99.0/29', '192.168.99.1'), /Gateway/);
  assert.match(pf.zielImUsernetzFehler('192.168.99.7', '192.168.99.0/29', null), /Broadcast/);
  assert.equal(pf.ip6UsernetzFehler('2a02:16a:1400:f090::5', '2a02:16a:1400:f090::/64'), null);
  assert.match(pf.ip6UsernetzFehler('2a02:16a:1400:f091::5', '2a02:16a:1400:f090::/64'), /nicht in deinem Usernetz/);
  assert.match(pf.ip6UsernetzFehler('2a02:16a:1400:f090::1', '2a02:16a:1400:f090::/64'), /Gateway/);
  assert.match(pf.ip6UsernetzFehler('2a02:16a:1400:f090::5', null), /kein IPv6/);
});

test('IPv6 eines direkten Geraets: nur nachweislich dieses Geraet', () => {
  const mac = '94:2a:6f:1c:3b:af';
  const P64 = '2a02:16a:1400:99::/64';
  assert.deepEqual(pf.eui64Kennung(mac), [0x962a, 0x6fff, 0xfe1c, 0x3baf]);
  // EUI-64 aus der MAC im Hausnetz
  assert.equal(pf.ip6GeraetFehler('2a02:16a:1400:99:962a:6fff:fe1c:3baf', mac, { praefix64: P64 }), null);
  assert.equal(pf.ip6GeraetFehler('2a02:16a:1400:99:962a:6fff:fe1c:3baf', mac), null);
  // EUI-64, aber im /64 eines anderen Hauses
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:139:962a:6fff:fe1c:3baf', mac, { praefix64: P64 }), /Netz deines Hauses/);
  // von UniFi nur unter dieser MAC gesehen und im /64 des Hauses: ja
  const sicht = pf.v6Sichtungen([{ mac: mac.toUpperCase(), ipv6_addresses: ['2a02:16a:1400:99:0:0:0:abcd', 'fe80::1'] },
    { mac: 'aa:bb:cc:dd:ee:01', ipv6_addresses: ['2a02:16a:1400:99::77'] }]);
  assert.equal(pf.ip6GeraetFehler('2a02:16a:1400:99::abcd', mac, { sichtungen: sicht, praefix64: P64 }), null);
  // gemeldet allein genuegt nicht (Haus-/64 unbekannt)
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:99::abcd', mac, { sichtungen: sicht }), /nicht nachweislich/);
  // Adresse eines anderen Geraets: nie, auch nicht mit EUI-64-Ausrede
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:99::77', mac, { sichtungen: sicht, praefix64: P64 }), /anderen Gerät/);
  const doppelt = pf.v6Sichtungen([{ mac, ipv6_addresses: ['2a02:16a:1400:99::abcd'] }, { mac: 'aa:bb:cc:dd:ee:02', last_ipv6: ['2a02:16a:1400:99::abcd'] }]);
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:99::abcd', mac, { sichtungen: doppelt, praefix64: P64 }), /anderen Gerät/);
  // weder EUI-64 noch gesehen
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:99::abce', mac, { sichtungen: sicht, praefix64: P64 }), /nicht nachweislich/);
  assert.match(pf.ip6GeraetFehler('2001:db8::962a:6fff:fe1c:3baf', mac), /Rosenweg-Netz/);
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:f090:962a:6fff:fe1c:3baf', mac), /Usernetz/);
  // Haus-/64 aus den Sichtungen: haeufigstes, bei Gleichstand unbekannt
  assert.equal(pf.netzPraefix64([{ mac: 'a', ipv6_addresses: ['2a02:16a:1400:99::1'] }, { mac: 'b', ipv6_addresses: ['2a02:16a:1400:99::2'] },
    { mac: 'c', ipv6_addresses: ['2a02:16a:1400:98::2'] }]), P64);
  assert.equal(pf.netzPraefix64([{ mac: 'a', ipv6_addresses: ['2a02:16a:1400:99::1'] }, { mac: 'c', ipv6_addresses: ['2a02:16a:1400:98::2'] }]), null);
  assert.deepEqual(pf.ip6Vorschlaege(mac, { sichtungen: sicht, praefix64: P64 }), ['2a02:16a:1400:99::abcd']);
  assert.deepEqual(pf.ip6Vorschlaege(mac, { sichtungen: sicht }), []);
});

// UDM-Testdaten: Zonen wie auf der UDM Rosenweg (zonenbasiert)
const ZONEN = [
  { _id: 'z-ext', name: 'External', zone_key: 'external', network_ids: ['n-wan'] },
  { _id: 'z-int', name: 'Internal', zone_key: 'internal', network_ids: [] },
  { _id: 'z-rk', name: 'Rosenweg Kooperation', network_ids: ['n-9', 'n-2'] },
  { _id: 'z-9', name: 'Rosenweg 9', network_ids: ['n-99', 'n-90'] },
  { _id: 'z-13', name: 'Rosenweg 13', network_ids: ['n-139'] },
  { _id: 'z-vpn', name: 'Vpn', zone_key: 'vpn', network_ids: [] },
];
const NETZE = [{ _id: 'n-9', vlan: 9 }, { _id: 'n-2', vlan: 2 }, { _id: 'n-99', vlan: 99 }, { _id: 'n-90', vlan: 90 }, { _id: 'n-139', vlan: 139 }, { _id: 'n-wan' }];
const UN = { id: 1, art: 'usernetz', haus: 9, ziel_ip: '192.168.99.5', ziel_ip6: '2a02:16a:1400:f090::5', ziel_port: 80,
  protokoll: 'tcp', umfang: 'internet', oeffentlicher_port: 9001, ausgang: '100.64.99.90', lxc_id: 509, vlan: 901 };
const GE = { id: 2, art: 'geraet', haus: 13, ziel_ip: '100.64.139.99', ziel_ip6: null, ziel_port: 22,
  protokoll: 'beide', umfang: 'gbt', oeffentlicher_port: null, ausgang: null };

test('UDM-Zonen: Haus-Zone ueber das Client-VLAN, GBT-Quellen = Rosenweg-Zonen', () => {
  const z = pf.udmZonen(ZONEN, NETZE);
  assert.equal(z.hausZone.get(9)._id, 'z-9');
  assert.equal(z.hausZone.get(13)._id, 'z-13');
  assert.equal(z.hausZone.has(0), false);
  assert.deepEqual(z.gbt.map(x => x._id).sort(), ['z-13', 'z-9', 'z-rk']);
  assert.equal(z.extern._id, 'z-ext');
});

test('UDM-Soll: Portweiterleitung nur fuer internet; Usernetz auf .n0, Geraet direkt', () => {
  const soll = pf.udmPortforwardSoll([UN, GE, { ...GE, id: 3, umfang: 'internet', oeffentlicher_port: 13001 }]);
  assert.equal(soll.length, 2);
  const u = soll.find(s => s.name === 'Rosenweg Portfreigabe 9001 (#1)');
  assert.deepEqual([u.dst_port, u.fwd, u.fwd_port, u.proto], ['9001', '100.64.99.90', '9001', 'tcp']);
  const g = soll.find(s => s.name === 'Rosenweg Portfreigabe 13001 (#3)');
  assert.deepEqual([g.dst_port, g.fwd, g.fwd_port, g.proto], ['13001', '100.64.139.99', '22', 'tcp_udp']);
  assert.throws(() => pf.udmPortforwardSoll([{ ...UN, ausgang: null }]), /Ausgang/);
});

test('UDM-Soll: Policies je Quelle/Ziel/Protokoll/Ports, IPv6 aus dem Internet nur bei internet', () => {
  const pol = pf.udmPolicySoll([UN, GE], pf.udmZonen(ZONEN, NETZE));
  const von = (q, ziel) => pol.filter(p => p.source.zone_id === q && p.destination.zone_id === ziel);
  // Usernetz (Haus 9): .n0:9001 und [ip6]:80 aus allen drei Rosenweg-Zonen, [ip6]:80 auch aus External
  for (const q of ['z-9', 'z-13', 'z-rk']) {
    const p = von(q, 'z-9');
    assert.deepEqual(p.map(x => [x.protocol, x.destination.port, x.destination.ips]).sort(),
      [['tcp', '80', ['2a02:16a:1400:f090::5']], ['tcp', '9001', ['100.64.99.90']]]);
  }
  const ext = von('z-ext', 'z-9');
  assert.equal(ext.length, 1);
  assert.deepEqual([ext[0].ip_version, ext[0].destination.ips, ext[0].destination.port], ['IPV6', ['2a02:16a:1400:f090::5'], '80']);
  // Geraet (Haus 13, gbt, beide): tcp_udp :22, nie aus External
  const g = von('z-rk', 'z-13');
  assert.deepEqual(g.map(x => [x.protocol, x.destination.port, x.destination.ips, x.ip_version]), [['tcp_udp', '22', ['100.64.139.99'], 'IPV4']]);
  assert.equal(von('z-ext', 'z-13').length, 0);
  assert.ok(pol.every(p => p.name.startsWith('Rosenweg Portfreigabe: ') && p.action === 'ALLOW'));
  assert.ok(pol.every(p => p.destination.matching_target === 'IP' && p.destination.port_matching_type === 'SPECIFIC'));
  // unbekanntes Haus: lieber gar nichts als halb
  assert.throws(() => pf.udmPolicySoll([{ ...GE, haus: 4 }], pf.udmZonen(ZONEN, NETZE)), /Haus 4/);
  assert.deepEqual(pf.udmPolicySoll([], pf.udmZonen(ZONEN, NETZE)), []);
});

test('UDM-Soll: Adressen x Ports nie mehr als freigegeben', () => {
  // Zwei Geraete im selben Haus mit verschiedenen Ports: getrennte Policies
  const a = { ...GE, id: 4, ziel_ip: '100.64.139.98', protokoll: 'tcp', ziel_port: 80 };
  const b = { ...GE, id: 5, ziel_ip: '100.64.139.99', protokoll: 'tcp', ziel_port: 22 };
  const c = { ...GE, id: 6, ziel_ip: '100.64.139.97', protokoll: 'tcp', ziel_port: 80 };
  const pol = pf.udmPolicySoll([a, b, c], pf.udmZonen(ZONEN, NETZE)).filter(p => p.source.zone_id === 'z-13');
  assert.deepEqual(pol.map(p => [p.destination.port, p.destination.ips]).sort(),
    [['22', ['100.64.139.99']], ['80', ['100.64.139.97', '100.64.139.98']]]);
  // tcp und udp verschieden: getrennt
  const d = { ...GE, id: 7, protokoll: 'udp', ziel_port: 53 };
  const pol2 = pf.udmPolicySoll([b, d], pf.udmZonen(ZONEN, NETZE)).filter(p => p.source.zone_id === 'z-13');
  assert.deepEqual(pol2.map(p => [p.protocol, p.destination.port]).sort(), [['tcp', '22'], ['udp', '53']]);
});

test('UDM-Plan: nur eigene Eintraege, nie Juro oder fremde', () => {
  const soll = [{ name: 'Rosenweg Portfreigabe 9001 (#1)', enabled: true, dst_port: '9001', fwd: '100.64.99.90', fwd_port: '9001', proto: 'tcp', src: 'any' }];
  const ist = [
    { _id: 'a', name: 'Asterisk-RTP', dst_port: '10000-10100', fwd: '100.64.2.55', fwd_port: '10000-10100', proto: 'udp' },
    { _id: 'j', name: 'Juro VPN', dst_port: '9001', fwd: '1.2.3.4', fwd_port: '9001', proto: 'tcp' },
    { _id: 'b', name: 'Rosenweg Portfreigabe 9001 (#1)', enabled: true, dst_port: '9001', fwd: '100.64.99.90', fwd_port: '9001', proto: 'udp' },
    { _id: 'c', name: 'Rosenweg Portfreigabe 9002 (#2)', enabled: true, dst_port: '9002', fwd: '100.64.99.90', fwd_port: '9002', proto: 'tcp' },
    { _id: 'd', name: 'Rosenweg Portfreigabe Juro', enabled: true },
  ];
  const plan = pf.udmPlan(ist, soll, pf.portforwardGleich);
  assert.deepEqual(plan.loeschen, ['c']);
  assert.deepEqual(plan.aendern.map(x => x.id), ['b']);
  assert.deepEqual(plan.anlegen, []);
  assert.deepEqual(pf.udmPlan(ist.filter(x => x._id !== 'b'), soll, pf.portforwardGleich).anlegen, soll);
  assert.deepEqual(pf.fremdePortBereiche(ist), [[10000, 10100], [9001, 9001]]);
});

// Gemockte Network-API: zeichnet alle Aufrufe auf.
function udmAttrappe({ policies = [], portforwards = [], fehlerBei = null } = {}) {
  const aufrufe = [];
  const auf = (art) => async (...a) => {
    aufrufe.push([art, ...a]);
    if (fehlerBei === art) throw new Error(`${art} abgelehnt`);
    return {};
  };
  return {
    aufrufe,
    zonen: async () => ZONEN, netze: async () => NETZE,
    policies: async () => policies, portforwards: async () => portforwards,
    pfLoeschen: auf('pfLoeschen'), pfAendern: auf('pfAendern'), pfAnlegen: auf('pfAnlegen'),
    policyLoeschen: auf('policyLoeschen'), policyAendern: auf('policyAendern'), policyAnlegen: auf('policyAnlegen'),
  };
}

test('UDM-Abgleich: erst schliessen, dann oeffnen; fremde Weiterleitung auf dem Port bricht vorher ab', async () => {
  const alt = { _id: 'p-alt', name: 'Rosenweg Portfreigabe: Rosenweg 9 → Rosenweg 9 tcp 9999' };
  const udm = udmAttrappe({ policies: [alt, { _id: 'x', name: 'Internal All' }] });
  const r = await pf.udmAbgleichen([UN], udm);
  assert.equal(udm.aufrufe[0][0], 'policyLoeschen');
  assert.equal(udm.aufrufe[0][1], 'p-alt');
  assert.ok(!udm.aufrufe.some(a => a[1] === 'x'), 'fremde Policy unberuehrt');
  const arten = udm.aufrufe.map(a => a[0]);
  assert.ok(arten.lastIndexOf('policyLoeschen') < arten.indexOf('pfAnlegen'));
  assert.deepEqual(r.portweiterleitungen, { angelegt: 1, geaendert: 0, geloescht: 0 });
  assert.equal(r.policies.angelegt, 7);   // 3 GBT-Zonen x (v4 + v6) + External v6
  // Port schon von etwas anderem belegt: keine einzige Aenderung
  const besetzt = udmAttrappe({ portforwards: [{ _id: 'f', name: 'Spiel', dst_port: '9000-9010', fwd: '100.64.2.9', fwd_port: '9000-9010', proto: 'tcp' }] });
  await assert.rejects(pf.udmAbgleichen([UN], besetzt), /9001/);
  assert.deepEqual(besetzt.aufrufe, []);
  // Aendern behaelt Felder der UDM (z. B. index) und setzt die eigenen
  const geaendert = udmAttrappe({ portforwards: [{ _id: 'g', name: 'Rosenweg Portfreigabe 9001 (#1)', dst_port: '9001', fwd: '100.64.99.91', fwd_port: '9001', proto: 'tcp', site_id: 's' }] });
  await pf.udmAbgleichen([UN], geaendert);
  const put = geaendert.aufrufe.find(a => a[0] === 'pfAendern');
  assert.equal(put[1], 'g');
  assert.equal(put[2].site_id, 's');
  assert.equal(put[2].fwd, '100.64.99.90');
});

test('Einrichten fail-closed: scheitert die UDM, wird der Router zurueckgesetzt', async () => {
  const aufrufe = [];
  const anderer = { ...UN, id: 9, ziel_ip: '192.168.99.6', oeffentlicher_port: 9002 };
  const fremdesVlan = { ...UN, id: 10, vlan: 902, oeffentlicher_port: 9003 };
  const routerSetzen = async (f, liste) => { aufrufe.push(['router', f.vlan, liste.map(x => x.id)]); };
  let udmZaehler = 0;
  const udmAbgleich = async (liste) => {
    aufrufe.push(['udm', liste.map(x => x.id)]);
    if (udmZaehler++ === 0) throw new Error('UDM nicht erreichbar');
  };
  const r = await pf.einrichtenAblauf({ neu: UN, aktive: [anderer, fremdesVlan], routerSetzen, udmAbgleich });
  assert.equal(r.ok, false);
  assert.match(r.fehler, /UDM nicht erreichbar/);
  assert.deepEqual(aufrufe, [
    ['router', 901, [9, 1]],          // nur Freigaben desselben VLANs + neu
    ['udm', [9, 10, 1]],              // scheitert
    ['udm', [9, 10]],                 // zurueck auf die bisherigen
    ['router', 901, [9]],             // Router zurueck
  ]);
  // Router scheitert: UDM wird gar nicht geoeffnet
  const a2 = [];
  const r2 = await pf.einrichtenAblauf({ neu: UN, aktive: [],
    routerSetzen: async () => { a2.push('router'); throw new Error('router-api weg'); },
    udmAbgleich: async (l) => { a2.push(['udm', l.length]); } });
  assert.equal(r2.ok, false);
  assert.deepEqual(a2, ['router', ['udm', 0]]);
  // direktes Geraet: kein Router
  const a3 = [];
  const r3 = await pf.einrichtenAblauf({ neu: GE, aktive: [UN],
    routerSetzen: async () => { a3.push('router'); }, udmAbgleich: async (l) => { a3.push(l.map(x => x.id)); } });
  assert.equal(r3.ok, true);
  assert.deepEqual(a3, [[1, 2]]);
});

test('Abbau: UDM zuerst, Router danach, Fehler werden gesammelt', async () => {
  const a = [];
  const f = await pf.abbauAblauf({ alt: UN, aktive: [UN, { ...UN, id: 9 }],
    routerSetzen: async (x, l) => { a.push(['router', l.map(y => y.id)]); throw new Error('weg'); },
    udmAbgleich: async (l) => { a.push(['udm', l.map(y => y.id)]); } });
  assert.deepEqual(a, [['udm', [9]], ['router', [9]]]);
  assert.deepEqual(f, ['Router: weg']);
});

test('Router-Soll und Anzeige der erreichbaren Adressen', () => {
  assert.deepEqual(pf.routerSoll([UN, GE]), [{ id: 1, oeffentlicher_port: 9001, ziel_ip: '192.168.99.5', ziel_port: 80,
    protokoll: 'tcp', umfang: 'internet', ziel_ip6: '2a02:16a:1400:f090::5' }]);
  assert.deepEqual(pf.erreichbar(UN), [
    { wo: 'GBT', adresse: '100.64.99.90:9001' },
    { wo: 'Internet', adresse: 'public.rosenweg4303.ch:9001' },
    { wo: 'GBT', adresse: '[2a02:16a:1400:f090::5]:80' },
    { wo: 'Internet', adresse: '[2a02:16a:1400:f090::5]:80' },
  ]);
  assert.deepEqual(pf.erreichbar(GE), [{ wo: 'GBT', adresse: '100.64.139.99:22' }]);
});

// Quelltext-Pruefung der Routen (wie isp-nur-bewohner.test.js)
const fs = require('node:fs');
const path = require('node:path');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const route = (methode, pfad) => {
  const i = server.indexOf(`app.${methode}('${pfad}'`);
  assert.ok(i >= 0, `${methode} ${pfad} fehlt`);
  const j = server.indexOf('\napp.', i + 10);
  return server.slice(i, j < 0 ? undefined : j);
};

test('Routen: Bewohner nur eigene Anschluesse/Usernetze, Technik-Routen nur Technik/Praesident', () => {
  const me = route('post', '/api/isp/portfreigaben/me');
  assert.match(me, /pfMeineZiele\(email\)/);
  assert.match(me, /Das ist nicht dein Anschluss/);
  assert.match(me, /Das ist nicht dein Usernetz/);
  assert.doesNotMatch(me, /pfEinrichten/, 'Bewohner-Antrag richtet nichts ein');
  assert.match(me, /notifyTechnik/);
  assert.match(route('delete', '/api/isp/portfreigaben/me/:id'), /pfGehoertMir/);
  for (const [m, p] of [['get', '/api/isp/portfreigaben'], ['post', '/api/isp/portfreigaben'],
    ['post', '/api/isp/portfreigaben/:id/bewilligen'], ['post', '/api/isp/portfreigaben/:id/ablehnen'],
    ['delete', '/api/isp/portfreigaben/:id'], ['post', '/api/isp/portfreigaben/abgleich']]) {
    assert.match(route(m, p), /if \(!ispIsAdmin\(req\)\) return res\.status\(403\)/, `${m} ${p}`);
  }
  // Tabelle wie die anderen ISP-Tabellen
  assert.match(server, /CREATE TABLE IF NOT EXISTS isp_portfreigaben \(/);
  assert.match(server, /CREATE UNIQUE INDEX IF NOT EXISTS idx_isp_pf_port ON isp_portfreigaben\(oeffentlicher_port\)\s+WHERE oeffentlicher_port IS NOT NULL AND status <> 'abgelehnt'/);
});

test('Protokoll: Portweiterleitungen landen im ISP-Protokoll', () => {
  const p = require('../lib/isp-protokoll');
  assert.equal(p.eintrag('POST', '/portfreigaben/me', { bezeichnung: 'NAS' }, 200).ziel, 'Portweiterleitung · NAS');
  assert.equal(p.eintrag('POST', '/portfreigaben/5/bewilligen', {}, 200).aktion, 'bewilligt');
  assert.equal(p.eintrag('POST', '/portfreigaben/5/ablehnen', { grund: 'x' }, 200).aktion, 'abgelehnt');
  assert.equal(p.eintrag('DELETE', '/portfreigaben/me/5', {}, 200).ziel, 'Portweiterleitung #5');
});
