// node --test api/test/technik-freigabe.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const t = require('../lib/technik-freigabe');

const zeilen = [
  { fix: null, ip: '100.64.99.91', mac: 'E4:38:83:23:25:6F', vlan: 99, praefix6: null },
  { fix: null, ip: '100.64.99.99', mac: 'aa:bb:cc:00:00:01', vlan: 99, praefix6: null },
  { fix: null, ip: '100.64.99.97', mac: 'aa:bb:cc:00:00:02', vlan: 99, praefix6: null },
  { fix: '100.64.139.100', ip: null, mac: null, praefix6: '2a02:16a:1400:f200::/60' },
  { fix: '100.64.139.100', ip: null, mac: null, praefix6: '2a02:16a:1400:f200::/60' },
];
const clients = [
  { mac: 'e4:38:83:23:25:6f', ip: '100.64.99.91', vlan: 99, ipv6_addresses: ['2a02:16a:1400:15:e638:83ff:fe23:256f', 'fe80::1', 'fd00::5'] },
  { mac: '11:22:33:44:55:66', ip: '100.64.99.50', vlan: 99, ipv6_addresses: ['2a02:16a:1400:15::99'] },   // fremdes Gerät
  { mac: 'aa:bb:cc:00:00:01', ip: '100.64.99.98', vlan: 99, ipv6_addresses: ['2a02:16a:1400:15::66'] },  // reservierte MAC, andere IPv4: zählt
  { mac: 'aa:bb:cc:00:00:02', ip: '100.64.12.7', vlan: 12, ipv6_addresses: ['2a02:16a:1400:17::77'] },   // reservierte MAC in fremdem Haus: zählt nicht
];

test('Soll-Adressen: IPv4 aus Reservierung + fester IP, IPv6 global über die reservierte MAC (ohne IPv4-Pflicht, nur im VLAN des Anschlusses)', () => {
  const s = t.sollAdressen(zeilen, clients);
  assert.deepEqual(s.v4, ['100.64.139.100', '100.64.99.91', '100.64.99.97', '100.64.99.99']);
  assert.deepEqual(s.v6, ['2a02:16a:1400:15::66', '2a02:16a:1400:15:e638:83ff:fe23:256f', '2a02:16a:1400:f200::/60']);
});

test('Geräte an allgemeinen Ports bringen weder Adresse noch MAC/IPv6 in die Technik-Gruppen (H2)', () => {
  const z = [
    { fix: null, ip: '100.64.99.91', mac: 'e4:38:83:23:25:6f', allgemein: false, vlan: 99, praefix6: null },
    { fix: null, ip: '100.64.99.95', mac: 'aa:bb:cc:00:00:09', allgemein: true, vlan: 99, praefix6: null },   // Access Point im Keller
  ];
  const c = [
    { mac: 'e4:38:83:23:25:6f', vlan: 99, ipv6_addresses: ['2a02:16a:1400:15::1'] },
    { mac: 'aa:bb:cc:00:00:09', vlan: 99, ipv6_addresses: ['2a02:16a:1400:15::9'] },   // nachgeahmte MAC an der offenen Dose
  ];
  const s = t.sollAdressen(z, c);
  assert.deepEqual(s.v4, ['100.64.99.91']);
  assert.deepEqual(s.v6, ['2a02:16a:1400:15::1']);
  // und schon die Abfrage laesst sie weg
  assert.match(t.SQL_TECHNIK, /LEFT JOIN isp_adress_reservierungen a ON a\.subscriber_id = s\.id AND a\.allgemein IS NOT TRUE/);
});

test('SQL: nur aktive Konten, exakte Gruppe, keine archivierten Kontakte, keine Verwalter', () => {
  assert.match(t.SQL_TECHNIK, /u\.active IS TRUE/);
  assert.match(t.SQL_TECHNIK, /LOWER\(g\) = 'technik'/);
  assert.doesNotMatch(t.SQL_TECHNIK, /ILIKE/);
  assert.match(t.SQL_TECHNIK, /archiviert_am IS NULL/);
  assert.doesNotMatch(t.SQL_TECHNIK, /'verwalter'/);
  assert.match(t.SQL_TECHNIK, /k\.deleted_at IS NULL/);
  assert.match(t.SQL_TECHNIK, /w\.deleted_at IS NULL/);
  assert.match(t.SQL_TECHNIK, /w\.bewohnt_von = 'eigentuemer'/);
  assert.match(t.SQL_TECHNIK, /m\.deleted_at IS NULL/);
});

test('Schrumpf-Schutz', () => {
  assert.equal(t.schrumpfOk(['a', 'b'], []).ok, false);
  assert.equal(t.schrumpfOk(['a', 'b', 'c', 'd', 'e'], ['a', 'b']).ok, false);
  assert.equal(t.schrumpfOk(['a', 'b', 'c', 'd'], ['a', 'b']).ok, true);
  assert.equal(t.schrumpfOk([], ['a']).ok, true);
});

function deps({ gruppen = [], zeilenDb = zeilen } = {}) {
  const aufrufe = [];
  const meldungen = [];
  return {
    aufrufe, meldungen,
    pool: { query: async () => ({ rows: zeilenDb }) },
    unifiGet: async (p) => ({ data: p === 'stat/sta' ? clients : gruppen }),
    unifiCall: async (m, p, b) => { aufrufe.push([m, p, b]); return {}; },
    melden: async (x) => { meldungen.push(x); },
    log: { log() {}, warn() {} },
  };
}

test('legt fehlende Gruppen an', async () => {
  const d = deps();
  const r = await t.abgleichen(d);
  assert.deepEqual(r.angelegt, ['Technik IPv4', 'Technik IPv6']);
  assert.equal(d.aufrufe[0][2].group_type, 'address-group');
  assert.equal(d.aufrufe[1][2].group_type, 'ipv6-address-group');
});

test('ändert nur Abweichendes', async () => {
  const s = t.sollAdressen(zeilen, clients);
  const d = deps({ gruppen: [
    { _id: '1', name: 'Technik IPv4', group_type: 'address-group', group_members: [...s.v4].reverse() },
    { _id: '2', name: 'Technik IPv6', group_type: 'ipv6-address-group', group_members: [] },
  ] });
  const r = await t.abgleichen(d);
  assert.deepEqual(r.geaendert, ['Technik IPv6']);
  assert.equal(d.aufrufe.length, 1);
  assert.equal(d.aufrufe[0][1], 'rest/firewallgroup/2');
});

test('stoppt und meldet, wenn die Technik plötzlich leer ist', async () => {
  const d = deps({ zeilenDb: [], gruppen: [
    { _id: '1', name: 'Technik IPv4', group_type: 'address-group', group_members: ['100.64.99.91', '100.64.99.99'] },
  ] });
  const r = await t.abgleichen(d);
  assert.match(r.gestoppt, /keine einzige/);
  assert.equal(d.aufrufe.length, 0);
  assert.equal(d.meldungen.length, 1);
});
