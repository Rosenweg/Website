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
  assert.deepEqual(ok, { ziel_ip: '100.64.99.99', ziel_ip6: null, nur_ipv6: false, ziel_port: 443, protokoll: 'tcp', umfang: 'internet', bezeichnung: 'NAS',
    quell_haeuser: pf.QUELL_HAEUSER });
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
  assert.match(pf.zielImUsernetzFehler('192.168.99.9', '192.168.99.0/29', '192.168.99.1'), /nicht in Ihrem Usernetz/);
  assert.match(pf.zielImUsernetzFehler('192.168.99.1', '192.168.99.0/29', '192.168.99.1'), /Gateway/);
  assert.match(pf.zielImUsernetzFehler('192.168.99.7', '192.168.99.0/29', null), /Broadcast/);
  assert.equal(pf.ip6UsernetzFehler('2a02:16a:1400:f090::5', '2a02:16a:1400:f090::/64'), null);
  assert.match(pf.ip6UsernetzFehler('2a02:16a:1400:f091::5', '2a02:16a:1400:f090::/64'), /nicht in Ihrem Usernetz/);
  assert.match(pf.ip6UsernetzFehler('2a02:16a:1400:f090::1', '2a02:16a:1400:f090::/64'), /Gateway/);
  assert.match(pf.ip6UsernetzFehler('2a02:16a:1400:f090::5', null), /kein IPv6/);
});

test('IPv6 eines direkten Geraets: nur EUI-64 aus der MAC im Haus-/64', () => {
  const mac = '94:2a:6f:1c:3b:af';
  const P64 = '2a02:16a:1400:99::/64';
  assert.deepEqual(pf.eui64Kennung(mac), [0x962a, 0x6fff, 0xfe1c, 0x3baf]);
  assert.equal(pf.ip6GeraetFehler('2a02:16a:1400:99:962a:6fff:fe1c:3baf', mac, { praefix64: P64 }), null);
  // Privacy-/zufaellige Adresse: nie, auch wenn UniFi sie gerade beim Geraet sieht
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:99::abcd', mac, { praefix64: P64 }), /EUI-64/);
  // EUI-64 eines anderen Geraets
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:99:a8bb:ccff:fedd:ee01', mac, { praefix64: P64 }), /EUI-64/);
  // richtige Kennung, falsches /64
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:139:962a:6fff:fe1c:3baf', mac, { praefix64: P64 }), /Netz Ihres Hauses/);
  // /64 unbekannt: beim Antrag ablehnen, beim Nachpruefen nur die Kennung zaehlt
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:99:962a:6fff:fe1c:3baf', mac), /nicht bekannt/);
  assert.equal(pf.ip6GeraetFehler('2a02:16a:1400:99:962a:6fff:fe1c:3baf', mac, { praefixPflicht: false }), null);
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:99::abcd', mac, { praefixPflicht: false }), /EUI-64/);
  assert.match(pf.ip6GeraetFehler('2001:db8::962a:6fff:fe1c:3baf', mac, { praefix64: P64 }), /Rosenweg-Netz/);
  assert.match(pf.ip6GeraetFehler('2a02:16a:1400:f090:962a:6fff:fe1c:3baf', mac, { praefix64: P64 }), /Usernetz/);
  // Haus-/64 aus den Sichtungen: haeufigstes, bei Gleichstand unbekannt
  assert.equal(pf.netzPraefix64([{ mac: 'a', ipv6_addresses: ['2a02:16a:1400:99::1'] }, { mac: 'b', ipv6_addresses: ['2a02:16a:1400:99::2'] },
    { mac: 'c', ipv6_addresses: ['2a02:16a:1400:98::2'] }]), P64);
  assert.equal(pf.netzPraefix64([{ mac: 'a', ipv6_addresses: ['2a02:16a:1400:99::1'] }, { mac: 'c', ipv6_addresses: ['2a02:16a:1400:98::2'] }]), null);
  assert.deepEqual(pf.ip6Vorschlaege(mac, { praefix64: P64 }), ['2a02:16a:1400:99:962a:6fff:fe1c:3baf']);
  assert.deepEqual(pf.ip6Vorschlaege(mac, {}), []);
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
  assert.equal(z.hausZone.get(0)._id, 'z-rk', 'RK-Clients (VLAN 9) = Kooperation = Haus 0');
  assert.equal(z.hausZone.has(4), false);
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

test('UDM-Plan: Antwortregeln (Return) der UDM nie loeschen oder aendern', () => {
  const ist = [
    { _id: 'h', name: 'Rosenweg Portfreigabe: Rosenweg 1 → Rosenweg 9 tcp 443', predefined: false, action: 'ALLOW' },
    { _id: 'hr', name: 'Rosenweg Portfreigabe: Rosenweg 1 → Rosenweg 9 tcp 443 (Return)', predefined: true, origin_id: 'h', action: 'ALLOW' },
  ];
  assert.equal(pf.istEigen(ist[0]), true);
  assert.equal(pf.istEigen(ist[1]), false);
  const plan = pf.udmPlan(ist, [], () => false);
  assert.deepEqual(plan.loeschen, ['h']);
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
  const p64 = (h) => ({ 9: '2a02:16a:1400:99::/64', 13: '2a02:16a:1400:139::/64' })[h] || null;
  assert.deepEqual(pf.routerSoll([{ ...UN, quell_haeuser: [13, 0] }, GE], p64), [{ id: 1, oeffentlicher_port: 9001, ziel_ip: '192.168.99.5', ziel_port: 80,
    protokoll: 'tcp', umfang: 'internet', ziel_ip6: '2a02:16a:1400:f090::5',
    quellen_v4: ['100.64.139.0/24', '100.64.9.0/24'],
    quellen_v6: ['2a02:16a:1400:139::/64', '2a02:16a:1400:f130::/60', '2a02:16a:1400:f000::/60'] }]);
  // ohne Haeuserwahl (Bestand): alle Haeuser + RK
  const alle = pf.routerSoll([UN], p64)[0];
  assert.equal(alle.quellen_v4.length, pf.QUELL_HAEUSER.length);
  assert.ok(alle.quellen_v4.includes('100.64.99.0/24') && alle.quellen_v4.includes('100.64.189.0/24'));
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
  assert.match(me, /Das ist nicht Ihr Anschluss/);
  assert.match(me, /Das ist nicht Ihr Usernetz/);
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

test('Quell-Haeuser: Eingabe, Vorgabe alle, mindestens eines bei gbt', () => {
  const basis = { ziel_ip: '100.64.99.99', ziel_port: 80, protokoll: 'tcp', umfang: 'gbt', bezeichnung: 'x' };
  assert.deepEqual(pf.QUELL_HAEUSER, [1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14, 16, 17, 18, 0]);
  assert.deepEqual(pf.eingabePruefen(basis).quell_haeuser, pf.QUELL_HAEUSER, 'ohne Angabe: alle');
  assert.deepEqual(pf.eingabePruefen({ ...basis, quell_haeuser: ['RK', '13', 9, 13] }).quell_haeuser, [9, 13, 0]);
  assert.deepEqual(pf.eingabePruefen({ ...basis, quell_haeuser: [0] }).quell_haeuser, [0]);
  for (const x of [3, 7, 11, 15, 19, -1, 'x', '9; drop', 1.5, null]) {
    assert.throws(() => pf.eingabePruefen({ ...basis, quell_haeuser: [x] }), /gibt es im GBT nicht/, String(x));
  }
  assert.throws(() => pf.eingabePruefen({ ...basis, quell_haeuser: '9' }), /Liste/);
  assert.throws(() => pf.eingabePruefen({ ...basis, quell_haeuser: [] }), /Mindestens ein Haus/);
  // internet: leer erlaubt (nur aus dem Internet)
  assert.deepEqual(pf.eingabePruefen({ ...basis, umfang: 'internet', quell_haeuser: [] }).quell_haeuser, []);
  // DB: NULL = alle, Unsinn faellt weg
  assert.deepEqual(pf.quellHaeuserNormal(null), pf.QUELL_HAEUSER);
  assert.deepEqual(pf.quellHaeuserNormal([0, 13, 3, 9]), [9, 13, 0]);
  assert.equal(pf.quellText(pf.QUELL_HAEUSER), 'alle Häuser');
  assert.equal(pf.quellText([9, 0]), 'Häuser 9, RK');
  assert.equal(pf.quellText([13]), 'Haus 13');
  assert.equal(pf.quellText([]), 'keine Häuser');
});

test('Quellnetze im Router-CT: Client-/24, Haus-/64 (fail-closed) und Usernetz-/60', () => {
  const p64 = (h) => (h === 9 ? '2a02:16a:1400:99::/64' : null);
  assert.deepEqual(pf.quellNetze([9, 13, 0], p64), {
    v4: ['100.64.99.0/24', '100.64.139.0/24', '100.64.9.0/24'],
    v6: ['2a02:16a:1400:99::/64', '2a02:16a:1400:f090::/60', '2a02:16a:1400:f130::/60', '2a02:16a:1400:f000::/60'],
    v6_fehlt: [13, 0],
  });
  // Unsinn als /64 zaehlt als unbekannt
  assert.deepEqual(pf.quellNetze([9], () => 'kaputt').v6_fehlt, [9]);
  // Hinweis nur bei Usernetz mit IPv6
  assert.match(pf.quellHinweis({ ...UN, quell_haeuser: [9, 13, 0] }, p64), /IPv6 aus Häusern 13, RK noch zu/);
  assert.equal(pf.quellHinweis({ ...UN, quell_haeuser: [9] }, p64), null);
  assert.equal(pf.quellHinweis({ ...UN, ziel_ip6: null, quell_haeuser: [13] }, p64), null);
  assert.equal(pf.quellHinweis({ ...GE, quell_haeuser: [13] }, p64), null);
});

test('UDM-Soll: nur Zonen der gewaehlten Haeuser, nie mehr offen als gewaehlt', () => {
  const zonen = pf.udmZonen(ZONEN, NETZE);
  const quellen = (pol) => [...new Set(pol.map(p => p.source.zone_id))].sort();
  // Usernetz Haus 9, nur aus Haus 13: v4 + v6 nur aus z-13, v6 zusaetzlich External (internet)
  const pol = pf.udmPolicySoll([{ ...UN, quell_haeuser: [13] }], zonen);
  assert.deepEqual(quellen(pol), ['z-13', 'z-ext']);
  assert.deepEqual(pol.filter(p => p.source.zone_id === 'z-ext').map(p => p.ip_version), ['IPV6']);
  // nur RK
  assert.deepEqual(quellen(pf.udmPolicySoll([{ ...GE, quell_haeuser: [0] }], zonen)), ['z-rk']);
  // internet ohne Haeuser: keine GBT-Policy, IPv6 nur aus External
  assert.deepEqual(quellen(pf.udmPolicySoll([{ ...UN, quell_haeuser: [] }], zonen)), ['z-ext']);
  // Haus ohne Zone (hier 4) faellt weg statt alles zu blockieren
  assert.deepEqual(quellen(pf.udmPolicySoll([{ ...GE, quell_haeuser: [4, 9] }], zonen)), ['z-9']);
  // Zwei Freigaben auf dasselbe Geraet, verschiedene Haeuser: je Quelle nur die eigenen Ports
  const a = { ...GE, id: 11, protokoll: 'tcp', ziel_port: 80, quell_haeuser: [13] };
  const b = { ...GE, id: 12, protokoll: 'tcp', ziel_port: 22, quell_haeuser: [9, 13] };
  const pol2 = pf.udmPolicySoll([a, b], zonen);
  const ports = (q) => pol2.filter(p => p.source.zone_id === q).map(p => p.destination.port).sort();
  assert.deepEqual(ports('z-13'), ['22,80']);
  assert.deepEqual(ports('z-9'), ['22']);
  assert.deepEqual(ports('z-rk'), []);
});

test('Router-Soll-Vergleich: Schreibweise und Reihenfolge egal', () => {
  const soll = pf.routerSoll([{ ...UN, quell_haeuser: [9] }], () => '2a02:16a:1400:99::/64');
  const ist = [{ ...soll[0], ziel_ip6: '2a02:16a:1400:f090:0:0:0:5',
    quellen_v6: ['2a02:16a:1400:f090:0:0:0:0/60', '2a02:16a:1400:99:0:0:0:0/64'] }];
  assert.equal(pf.routerSollGleich(ist, soll), true);
  assert.equal(pf.routerSollGleich([{ ...ist[0], quellen_v4: [] }], soll), false);
  assert.equal(pf.routerSollGleich([{ ...ist[0], quellen_v4: undefined, quellen_v6: undefined }], soll), false, 'alter Zustand ohne Quellen');
  assert.equal(pf.routerSollGleich([], soll), false);
  assert.equal(pf.routerSollGleich([], []), true);
});

test('Routen: Haeuserwahl in DB, Antrag, Bewilligung, Abgleich und Router-Versionspruefung', () => {
  assert.match(server, /ALTER TABLE isp_portfreigaben ADD COLUMN IF NOT EXISTS quell_haeuser INTEGER\[\]/);
  assert.match(server, /UPDATE isp_portfreigaben SET quell_haeuser = ARRAY\[\$\{portfreigaben\.QUELL_HAEUSER\.join\(','\)\}\]::int\[\] WHERE quell_haeuser IS NULL/);
  assert.match(server, /oeffentlicher_port, umfang, bezeichnung, quell_haeuser, status, erstellt_von/);
  assert.match(route('post', '/api/isp/portfreigaben/:id/bewilligen'), /quellHaeuserPruefen/);
  assert.match(route('post', '/api/isp/portfreigaben/abgleich'), /pfAllesAbgleichen\(\)/);
  assert.match(server, /ist\.quellen !== true\) throw new Error\('router-api im CT ist zu alt/);
});

// IPv4 oder IPv6, eines ist Pflicht (Entscheid Stefan 1.1.2027, Variante A)
test('Nur IPv6: Eingabe, Router-Soll, UDM ohne IPv4, Anzeige', () => {
  const basis = { ziel_port: 80, protokoll: 'tcp', umfang: 'internet', bezeichnung: 'x' };
  assert.throws(() => pf.eingabePruefen(basis), /IPv4- oder IPv6/);
  const v6 = pf.eingabePruefen({ ...basis, ziel_ip6: '2a02:16a:1400:f090::5' });
  assert.equal(v6.ziel_ip, null);
  assert.equal(v6.nur_ipv6, true, 'nur IPv6-Adresse = nur IPv6');
  const beide = pf.eingabePruefen({ ...basis, ziel_ip: '192.168.99.5', ziel_ip6: '2a02:16a:1400:f090::5' });
  assert.equal(beide.nur_ipv6, false);
  // Geraet: Reservierung bleibt, IPv4 wird aber nicht freigegeben
  const ge = pf.eingabePruefen({ ...basis, ziel_ip: '100.64.99.99', ziel_ip6: '2a02:16a:1400:99::5', nur_ipv6: true });
  assert.deepEqual([ge.ziel_ip, ge.nur_ipv6], ['100.64.99.99', true]);
  assert.throws(() => pf.eingabePruefen({ ...basis, ziel_ip: '100.64.99.99', nur_ipv6: true }), /nur mit einer IPv6/);

  const UN6 = { ...UN, id: 5, ziel_ip: null, oeffentlicher_port: null };
  const GE6 = { ...GE, id: 6, ziel_ip: null, ziel_ip6: '2a02:16a:1400:139::5', umfang: 'internet' };
  const p64 = () => '2a02:16a:1400:99::/64';
  const rs = pf.routerSoll([UN6], p64)[0];
  assert.equal('ziel_ip' in rs, false);
  assert.equal('oeffentlicher_port' in rs, false);
  assert.equal(rs.ziel_ip6, '2a02:16a:1400:f090::5');
  assert.ok(pf.routerSollGleich([{ ...rs }], [rs]));
  assert.ok(!pf.routerSollGleich([{ ...rs, ziel_ip: '192.168.99.5', oeffentlicher_port: 9001 }], [rs]));
  // keine UDM-Portweiterleitung (IPv4) und keine IPv4-Policy
  assert.deepEqual(pf.udmPortforwardSoll([UN6, GE6]), []);
  const pol = pf.udmPolicySoll([UN6, GE6], pf.udmZonen(ZONEN, NETZE));
  assert.ok(pol.length > 0);
  assert.ok(pol.every(p => p.ip_version === 'IPV6' && p.destination.ips.every(i => i.includes(':'))), 'nur IPv6-Ziele');
  assert.ok(pol.every(p => p.destination.port === '80' || p.destination.port === '22'), 'echter Port, keine oeffentliche Nummer');
  assert.deepEqual(pf.erreichbar(UN6), [
    { wo: 'GBT', adresse: '[2a02:16a:1400:f090::5]:80' },
    { wo: 'Internet', adresse: '[2a02:16a:1400:f090::5]:80' },
  ]);
  assert.throws(() => pf.udmPolicySoll([{ ...UN6, ziel_ip6: null }], pf.udmZonen(ZONEN, NETZE)), /weder IPv4 noch IPv6/);
});

test('Nur IPv6 in server.js: keine Portnummer, Geraet mit Reservierung, DB-Pruefung', () => {
  assert.match(server, /const mitPort = !e\.nur_ipv6 && /);
  assert.match(server, /ADD COLUMN IF NOT EXISTS nur_ipv6 BOOLEAN NOT NULL DEFAULT FALSE/);
  assert.match(server, /ALTER COLUMN ziel_ip DROP NOT NULL/);
  assert.match(server, /ziel_ip: z\.nur_ipv6 \? null : z\.ziel_ip/);
  assert.match(server, /if \(!e\.ziel_ip\) return 'Für ein Gerät am Anschluss die reservierte IPv4-Adresse/);
  assert.match(server, /ist\.nur_ipv6 !== true/);
});
