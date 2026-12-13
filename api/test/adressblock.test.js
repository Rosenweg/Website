// node --test api/test/adressblock.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { geraetAmAnschluss, belegungBerechnen, blockBerechnen, hausVlan, ipImBlock, reservierungsFehler } = require('../lib/adressblock');

test('Beispiel aus der Doku: Haus 9, Einheit 9 = 100.64.99.90-99', () => {
  const b = blockBerechnen(9, 9);
  assert.equal(b.vlan, 99);
  assert.equal(b.netz, '100.64.99.0/24');
  assert.equal(b.von, 90);
  assert.equal(b.bis, 99);
  assert.equal(b.adressen.length, 10);
  assert.equal(b.adressen[0].ip, '100.64.99.90');
  assert.equal(b.adressen[9].ip, '100.64.99.99');
});

test('Rollen: nur .n0 Usernetz-Router (Technik), ab .n1 frei', () => {
  const a = blockBerechnen(1, 1).adressen;
  assert.equal(a[0].zweck, 'Usernetz-Router (Einheit) – von der Technik vorgegeben');
  assert.ok(a[0].technik);
  assert.ok(a.slice(1).every(x => x.zweck === null && !x.technik));
});

test('Grenzen: Einheit 1 und 14, Haus 0 und 24', () => {
  assert.equal(blockBerechnen(10, 1).von, 10);
  assert.equal(blockBerechnen(10, 14).bis, 149);
  assert.equal(blockBerechnen(0, 1).vlan, 9);
  assert.equal(blockBerechnen(24, 1).vlan, 249);
  assert.equal(hausVlan(25), null);   // 259 passt nicht ins Oktett
});

test('fehlende oder ungueltige Werte: null statt Raten', () => {
  for (const [h, e] of [[null, 3], [9, null], [9, ''], [9, 0], [9, 15], [-1, 1], [9, 1.5], ['x', 1], [undefined, undefined]]) {
    assert.equal(blockBerechnen(h, e), null, `${h}/${e}`);
  }
});

test('Zahlen als Text werden akzeptiert (aus der Datenbank/Formular)', () => {
  assert.equal(blockBerechnen('9', '2').praefix, '100.64.99');
});

test('ipImBlock prueft strikt', () => {
  const b = blockBerechnen(9, 9);
  assert.ok(ipImBlock(b, '100.64.99.90'));
  assert.ok(ipImBlock(b, '100.64.99.99'));
  assert.ok(!ipImBlock(b, '100.64.99.100'));
  assert.ok(!ipImBlock(b, '100.64.99.89'));
  assert.ok(!ipImBlock(b, '100.64.89.95'));
  assert.ok(!ipImBlock(b, '100.64.99.095'));
  assert.ok(!ipImBlock(b, '100.64.99.9'));
  assert.ok(!ipImBlock(b, '100.64.99.95/32'));
  assert.ok(!ipImBlock(b, '::1'));
  assert.ok(!ipImBlock(null, '100.64.99.95'));
});

test('reservierungsFehler: Technik-Adressen, fremde Bloecke, Kein-Block', () => {
  const b = blockBerechnen(9, 9);
  assert.match(reservierungsFehler(b, '100.64.99.90'), /Technik/);
  assert.equal(reservierungsFehler(b, '100.64.99.91'), null);   // .n1 frei (WireGuard laeuft ueber .n0)
  assert.equal(reservierungsFehler(b, '100.64.99.92'), null);
  assert.equal(reservierungsFehler(b, '100.64.99.93'), null);
  assert.equal(reservierungsFehler(b, '100.64.99.99'), null);
  assert.match(reservierungsFehler(b, '100.64.99.80'), /nicht in deinem/);
  assert.match(reservierungsFehler(null, '100.64.99.93'), /noch kein Adressblock/);
});

test('belegungBerechnen: Client, Reservierung, eigene Reservierung, frei', () => {
  const b = blockBerechnen(9, 9);
  const r = belegungBerechnen(b,
    [{ ip: '100.64.99.90', mac: 'AA:BB:CC:00:00:01', hostname: 'router' }, { ip: '100.64.89.95', mac: 'x' }],
    [{ mac: 'aa:bb:cc:00:00:02', use_fixedip: true, fixed_ip: '100.64.99.94', name: 'Drucker' },
     { mac: 'aa:bb:cc:00:00:03', use_fixedip: false, fixed_ip: '100.64.99.96' }],
    [{ id: 7, ip: '100.64.99.95', mac: 'aa:bb:cc:00:00:04', bezeichnung: 'NAS' }]);
  assert.equal(r.length, 10);
  assert.deepEqual([r[0].belegt, r[0].quelle, r[0].name, r[0].mac], [true, 'client', 'router', 'aa:bb:cc:00:00:01']);
  assert.deepEqual([r[4].belegt, r[4].quelle, r[4].name, r[4].eigene_reservierung_id], [true, 'reservierung', 'Drucker', null]);
  assert.deepEqual([r[5].belegt, r[5].name, r[5].eigene_reservierung_id], [true, 'NAS', 7]);
  assert.equal(r[6].belegt, false);   // use_fixedip false zaehlt nicht
  assert.equal(r[3].belegt, false);
  assert.deepEqual([r[1].belegt, r[1].quelle, r[2].quelle], [false, null, null]);   // .n1 ist frei
  assert.deepEqual(belegungBerechnen(null, [], [], []), []);
});

test('geraetAmAnschluss: Port ist das Kriterium, VLAN nur wenn es taugt', () => {
  const namen = new Map([['aa:aa:aa:aa:aa:01', 'sw-9'], ['aa:aa:aa:aa:aa:02', 'sw-andere']]);
  const sub = { vlan: 99, switch_name: 'SW-9', switch_port: 12 };
  const am = { mac: 'x', sw_mac: 'AA:AA:AA:AA:AA:01', sw_port: 12, vlan: 99 };
  assert.equal(geraetAmAnschluss(sub, am, namen, 99, true).ok, true);
  // Hausnetz-VLAN zaehlt nie: anderer Port, gleiches VLAN = abgelehnt
  const nachbar = { mac: 'y', sw_mac: 'AA:AA:AA:AA:AA:01', sw_port: 13, vlan: 99 };
  assert.equal(geraetAmAnschluss(sub, nachbar, namen, 99, true).code, 'nicht_am_anschluss');
  // gleicher Port, aber anderer Switch
  assert.equal(geraetAmAnschluss(sub, { ...am, sw_mac: 'aa:aa:aa:aa:aa:02' }, namen, 99, true).ok, false);
  // nicht verbunden
  assert.equal(geraetAmAnschluss(sub, undefined, namen, 99, true).code, 'nicht_verbunden');
  // eigenes VLAN, eindeutig: genuegt auch ohne Port-Treffer
  const eigen = { vlan: 150, switch_name: 'sw-9', switch_port: 12 };
  assert.equal(geraetAmAnschluss(eigen, { sw_mac: 'zz', sw_port: 1, vlan: 150 }, namen, 99, true).ok, true);
  // eigenes VLAN, aber geteilt: zaehlt nicht
  assert.equal(geraetAmAnschluss(eigen, { sw_mac: 'zz', sw_port: 1, vlan: 150 }, namen, 99, false).ok, false);
  // keine Port-Daten und VLAN taugt nicht
  const leer = { vlan: 99, switch_name: null, switch_port: null };
  assert.equal(geraetAmAnschluss(leer, am, namen, 99, true).code, 'ohne_port');
  assert.match(geraetAmAnschluss(leer, am, namen, 99, true).grund, /Technik melden/);
  // keine Port-Daten, aber taugliches VLAN
  assert.equal(geraetAmAnschluss({ vlan: 150 }, { vlan: 150 }, namen, 99, true).ok, true);
});

test('geraetAmAnschluss: WLAN-Uplink im Hausnetz ist erlaubt, kabelgebunden fremd nicht', () => {
  const sub = { vlan: null, switch_name: 'sw9', switch_port: '5' };
  const namen = new Map([['aa:aa:aa:aa:aa:aa', 'sw9']]);
  assert.equal(geraetAmAnschluss(sub, { is_wired: false, vlan: 99 }, namen, 99, false).ok, true);
  assert.equal(geraetAmAnschluss(sub, { is_wired: false, hausnetz: true }, namen, 99, false).ok, true);
  assert.equal(geraetAmAnschluss(sub, { is_wired: false, vlan: 914 }, namen, 99, false).ok, false);
  assert.equal(geraetAmAnschluss(sub, { is_wired: true, vlan: 99, sw_port: 6, sw_mac: 'aa:aa:aa:aa:aa:aa' }, namen, 99, false).ok, false);
});
