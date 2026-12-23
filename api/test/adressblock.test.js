// node --test api/test/adressblock.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { belegtDurchAnderes, apHaeuserAusGruppen, geraetAmAnschluss, belegungBerechnen, blockBerechnen, hausVlan, ipImBlock, reservierungsFehler, statusText, geraeteText } = require('../lib/adressblock');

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

test('apHaeuserAusGruppen: nur Gruppen «Rosenweg <Nr>»', () => {
  const m = apHaeuserAusGruppen([
    { name: 'All APs', device_macs: ['AA:00:00:00:00:01', 'aa:00:00:00:00:02'] },
    { name: 'Rosenweg 9', device_macs: ['AA:00:00:00:00:01'] },
    { name: 'Rosenweg 13', device_macs: ['aa:00:00:00:00:01'] },
  ]);
  assert.deepEqual([...m.get('aa:00:00:00:00:01')].sort(), [13, 9]);
  assert.equal(m.has('aa:00:00:00:00:02'), false);
  assert.equal(apHaeuserAusGruppen(null).size, 0);
});

test('geraetAmAnschluss: Kabel nur an eigener Dose, WLAN nur ueber AP im eigenen Haus', () => {
  const namen = new Map([['aa:aa:aa:aa:aa:01', 'sw-9']]);
  const aps = new Map([['bb:bb:bb:bb:bb:09', new Set([9])], ['bb:bb:bb:bb:bb:13', new Set([13])]]);
  const sub = { switch_name: 'SW-9', switch_port: 12 };
  // neu, noch nicht verbunden: schaltet frei
  assert.deepEqual(geraetAmAnschluss(sub, undefined, namen, aps, 9), { ok: true, weg: 'port' });
  // Kabel an eigener Dose / an fremder Dose
  assert.deepEqual(geraetAmAnschluss(sub, { sw_mac: 'AA:AA:AA:AA:AA:01', sw_port: 12 }, namen, aps, 9), { ok: true, weg: 'port' });
  assert.equal(geraetAmAnschluss(sub, { sw_mac: 'AA:AA:AA:AA:AA:01', sw_port: 13 }, namen, aps, 9).code, 'andere_dose');
  // WLAN ueber AP in R9 / in R13 / unbekannter AP
  assert.deepEqual(geraetAmAnschluss(sub, { is_wired: false, ap_mac: 'BB:BB:BB:BB:BB:09' }, namen, aps, 9), { ok: true, weg: 'port' });
  assert.equal(geraetAmAnschluss(sub, { is_wired: false, ap_mac: 'bb:bb:bb:bb:bb:13' }, namen, aps, 9).code, 'fremder_ap');
  assert.equal(geraetAmAnschluss(sub, { is_wired: false, ap_mac: 'cc:cc:cc:cc:cc:cc' }, namen, aps, 9).code, 'fremder_ap');
  // ohne Port-Zuordnung: nichts freizuschalten
  assert.deepEqual(geraetAmAnschluss({}, { is_wired: false, ap_mac: 'bb:bb:bb:bb:bb:09' }, namen, aps, 9), { ok: true, weg: 'keiner' });
});

test('belegtDurchAnderes: eigene Adresse des Geraets ist frei, fremde nicht', () => {
  const ip = '100.64.99.93', mac = 'e4:38:83:23:25:6f';
  // Geraet benutzt die Adresse selbst (fest eingestellt): darf reservieren
  assert.equal(belegtDurchAnderes([{ mac: 'E4:38:83:23:25:6F', ip }], [], ip, mac), null);
  // dieselbe Reservierung gibt es in UniFi schon fuer diese MAC: auch ok
  assert.equal(belegtDurchAnderes([], [{ mac, use_fixedip: true, fixed_ip: ip }], ip, mac), null);
  // anderes Geraet benutzt oder reserviert die Adresse
  assert.match(belegtDurchAnderes([{ mac: 'aa:bb:cc:dd:ee:ff', ip }], [], ip, mac), /anderen Gerät/);
  assert.match(belegtDurchAnderes([], [{ mac: 'aa:bb:cc:dd:ee:ff', use_fixedip: true, fixed_ip: ip }], ip, mac), /schon reserviert/);
  // MAC hat schon eine andere Adresse
  assert.match(belegtDurchAnderes([], [{ mac, use_fixedip: true, fixed_ip: '100.64.99.95' }], ip, mac), /100\.64\.99\.95/);
  assert.equal(belegtDurchAnderes(null, null, ip, mac), null);
});

test('fremdeReservierungen: UniFi-Eintraege im Block uebernehmen', () => {
  const { fremdeReservierungen, blockBerechnen } = require('../lib/adressblock');
  const block = blockBerechnen(9, 9);
  const users = [
    { mac: 'E4:38:83:23:25:6F', use_fixedip: true, fixed_ip: '100.64.99.91', name: 'Clientrouter' },
    { mac: '0c:ea:14:ea:09:3a', use_fixedip: true, fixed_ip: '100.64.99.94', name: 'UNAS Pro' },
    { mac: 'aa:aa:aa:aa:aa:aa', use_fixedip: true, fixed_ip: '100.64.99.90' }, // Technik
    { mac: 'bb:bb:bb:bb:bb:bb', use_fixedip: true, fixed_ip: '100.64.99.31' }, // fremder Block
    { mac: 'cc:cc:cc:cc:cc:cc', use_fixedip: false, fixed_ip: '100.64.99.95' },
    { mac: 'dd:dd:dd:dd:dd:dd', use_fixedip: true, fixed_ip: '100.64.99.96' }, // Haupt-MAC
  ];
  const r = fremdeReservierungen(block, users, [{ id: 1, ip: '100.64.99.94' }], 'DD:DD:DD:DD:DD:DD');
  assert.deepStrictEqual(r, [{ ip: '100.64.99.91', mac: 'e4:38:83:23:25:6f', bezeichnung: 'Clientrouter' }]);
});

test('statusText: laufendes reserviertes Geraet ist «belegt (reserviert)»', () => {
  const b = blockBerechnen(9, 9);
  const r = belegungBerechnen(b,
    [{ ip: '100.64.99.95', mac: 'aa:bb:cc:00:00:04', hostname: 'nas' }, { ip: '100.64.99.96', mac: 'aa:bb:cc:00:00:05' }],
    [], [{ id: 7, ip: '100.64.99.95', mac: 'aa:bb:cc:00:00:04', bezeichnung: 'NAS' }, { id: 8, ip: '100.64.99.97', mac: 'aa:bb:cc:00:00:06' }]);
  const von = ip => r.find(x => x.ip === ip);
  assert.deepEqual([von('100.64.99.95').quelle, von('100.64.99.95').reserviert], ['client', true]);
  assert.equal(statusText(von('100.64.99.95')), 'belegt (reserviert)');   // laeuft und ist reserviert
  assert.equal(statusText(von('100.64.99.97')), 'belegt (reserviert)');   // reserviert, laeuft nicht
  assert.equal(statusText(von('100.64.99.96')), 'belegt');                // laeuft ohne Reservierung
  assert.equal(statusText(von('100.64.99.98')), 'frei');
  assert.equal(statusText(r.find(x => x.technik)), 'reserviert');
  assert.equal(statusText(null), '');
});

test('geraeteText: Ein- und Mehrzahl', () => {
  assert.equal(geraeteText(1), '1 Gerät');
  assert.equal(geraeteText(4), '4 Geräte');
  assert.equal(geraeteText(0), '0 Geräte');
});

test('Seite «Mein Zugang» zeigt den Status nach derselben Regel; Server nutzt geraeteText', () => {
  const fs = require('node:fs'), path = require('node:path');
  const seite = fs.readFileSync(path.join(__dirname, '..', '..', 'isp-mein-zugang.html'), 'utf8');
  assert.match(seite, /belegt\$\{x\.reserviert \|\| x\.quelle === 'reservierung' \? ' \(reserviert\)' : ''\}/);
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(!server.includes("Gerät(e) im VLAN"));
  assert.match(server, /adressblock\.geraeteText\(amPort\.length\)/);
});
