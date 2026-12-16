// node --test api/test/client-router-ipv6.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../lib/client-router-ipv6');
const u6 = require('../lib/usernetz-ipv6');

test('Block je Haus aufsteigend: Haus 1 -> f2, 13 -> fb, 18 -> ff', () => {
  assert.deepEqual(c.hausBlock(1), { von: 0xf200, bis: 0xf2f0 });
  assert.deepEqual(c.hausBlock(4), { von: 0xf400, bis: 0xf4f0 });
  assert.deepEqual(c.hausBlock(8), { von: 0xf700, bis: 0xf7f0 });
  assert.deepEqual(c.hausBlock('13'), { von: 0xfb00, bis: 0xfbf0 });
  assert.deepEqual(c.hausBlock(18), { von: 0xff00, bis: 0xfff0 });
  assert.equal(c.hausBlock(3), null);
  assert.equal(c.hausBlock(null), null);
  assert.equal(c.naechsterFreierPraefix([], 3), null);
  assert.equal(c.naechsterFreierPraefix([]), null);
});

test('Nächstes freies /60 im Haus, Usernetz-Router und andere Häuser zählen nicht', () => {
  assert.equal(c.naechsterFreierPraefix([], 13), '2a02:16a:1400:fb00::/60');
  const bestand = [
    { praefix: '2a02:16a:1400:f000::/60' }, { praefix: '2a02:16a:1400:f130::/60' },
    { praefix: '2a02:16a:1400:fb00::/60' }, { praefix: '2a02:16a:1400:fb10::/60' },
    { praefix: '2a02:16a:1400:f200::/60' },
  ];
  assert.equal(c.naechsterFreierPraefix(bestand, 13), '2a02:16a:1400:fb20::/60');
  assert.equal(c.naechsterFreierPraefix(bestand, 1), '2a02:16a:1400:f210::/60');
  // Luecke wird wieder vergeben
  assert.equal(c.naechsterFreierPraefix([{ praefix: '2a02:16a:1400:fb10::/60' }], 13), '2a02:16a:1400:fb00::/60');
  // einzelnes /64 belegt das ganze /60
  assert.equal(c.naechsterFreierPraefix([{ praefix: '2a02:16a:1400:fb05::/64' }], 13), '2a02:16a:1400:fb10::/60');
  // Unsinn im Bestand stoert nicht
  assert.equal(c.naechsterFreierPraefix([{ praefix: 'kaputt' }, null, { praefix: '2001:db8::/60' }], 13), '2a02:16a:1400:fb00::/60');
});

test('Vergebenes /60 passt immer durch verzeichnisPruefen', () => {
  const bestand = [];
  for (let i = 0; i < 5; i++) {
    const p = c.naechsterFreierPraefix(bestand, 9);
    assert.equal(u6.verzeichnisPruefen({ praefix: p, zweck: 'client-router' }, bestand), p);
    bestand.push({ praefix: p, zweck: 'client-router' });
  }
  assert.equal(bestand[4].praefix, '2a02:16a:1400:f840::/60');
});

test('Haus-Block voll -> null, andere Häuser unberührt; letztes /60 ist fff0', () => {
  assert.equal(c.naechsterFreierPraefix([{ praefix: '2a02:16a:1400:fb00::/56' }], 13), null);
  assert.equal(c.naechsterFreierPraefix([{ praefix: '2a02:16a:1400:fb00::/56' }], 14), '2a02:16a:1400:fc00::/60');
  const fast = [];
  for (let h = 0xff00; h < 0xfff0; h += 0x10) fast.push({ praefix: `2a02:16a:1400:${h.toString(16)}::/60` });
  assert.equal(c.naechsterFreierPraefix(fast, 18), '2a02:16a:1400:fff0::/60');
});

test('Client-Präfix nur aus f200–fff0', () => {
  assert.equal(c.clientPraefixPruefen('2a02:16a:1400:F200::/60'), '2a02:16a:1400:f200::/60');
  assert.throws(() => c.clientPraefixPruefen('2a02:16a:1400:f090::/60'), /Client-Router/);
  assert.throws(() => c.clientPraefixPruefen('2a02:16a:1400:f190::/60'), /Client-Router/);
  assert.throws(() => c.clientPraefixPruefen('2a02:16a:1400:f201::/60'), /\/60/);
});

test('16 /64 aus dem /60', () => {
  const l = c.praefixe64('2a02:16a:1400:f230::/60');
  assert.equal(l.length, 16);
  assert.equal(l[0], '2a02:16a:1400:f230::/64');
  assert.equal(l[15], '2a02:16a:1400:f23f::/64');
});

test('Next Hop: global im Rosenweg-/48, nicht aus f000::/52', () => {
  assert.equal(c.nextHopPruefen(' 2A02:16A:1400:9:0:0:0:5 '), '2a02:16a:1400:9::5');
  assert.throws(() => c.nextHopPruefen('fe80::1'), /Rosenweg/);
  assert.throws(() => c.nextHopPruefen('2001:db8::1'), /Rosenweg/);
  assert.throws(() => c.nextHopPruefen('2a02:16a:1400:f200::1'), /f000::\/52/);
  assert.throws(() => c.nextHopPruefen('2a02:16a:1400:9::'), /Netzadresse/);
  assert.throws(() => c.nextHopPruefen(''), /keine IPv6/);
  assert.throws(() => c.nextHopPruefen('2a02:16a:1400:9::1; rm'), /keine IPv6/);
});

// MAC 24:5a:4c:11:22:33 -> EUI-64 265a:4cff:fe11:2233
const MAC = '24:5A:4C:11:22:33';
const NETZ = '2a02:16a:1400:9::/64';
const EUI = '2a02:16a:1400:9:265a:4cff:fe11:2233';

test('EUI-64 aus MAC im Hausnetz', () => {
  assert.equal(c.eui64Adresse(MAC, NETZ), EUI);
  assert.equal(c.eui64Adresse('kaputt', NETZ), null);
  assert.equal(c.eui64Adresse(MAC, null), null);
});

test('Next-Hop-Vorschlag: gesehene EUI-64 vor anderen Adressen', () => {
  const clients = [
    { mac: '24:5a:4c:11:22:33', ipv6_addresses: ['2a02:16a:1400:9:aaaa:bbbb:cccc:dddd', EUI, 'fe80::1'] },
    { mac: 'aa:aa:aa:aa:aa:aa', ipv6_addresses: ['2a02:16a:1400:9::99'] },
  ];
  const v = c.nextHopVorschlag({ mac: MAC, clients, praefix64: NETZ });
  assert.equal(v.nexthop, EUI);
  assert.equal(v.quelle, 'gesehen-eui64');
  assert.deepEqual(v.gesehen.sort(), ['2a02:16a:1400:9:aaaa:bbbb:cccc:dddd', EUI].sort());
});

test('Next-Hop-Vorschlag: eine gesehene Adresse (nicht EUI-64)', () => {
  const clients = [{ mac: MAC.toLowerCase(), ipv6_addresses: ['2a02:16a:1400:9::1234'] }];
  const v = c.nextHopVorschlag({ mac: MAC, clients, praefix64: NETZ });
  assert.equal(v.nexthop, '2a02:16a:1400:9::1234');
  assert.equal(v.quelle, 'gesehen');
});

test('Next-Hop-Vorschlag: mehrere ohne EUI-64 -> mehrdeutig', () => {
  const clients = [{ mac: MAC, ipv6_addresses: ['2a02:16a:1400:9::1', '2a02:16a:1400:9::2'] }];
  const v = c.nextHopVorschlag({ mac: MAC, clients, praefix64: NETZ });
  assert.equal(v.quelle, 'gesehen-mehrdeutig');
  assert.match(v.hinweis, /2 Adressen/);
});

test('Next-Hop-Vorschlag: nicht gesehen -> EUI-64 berechnet, deutlich markiert', () => {
  const v = c.nextHopVorschlag({ mac: MAC, clients: [], praefix64: NETZ });
  assert.equal(v.nexthop, EUI);
  assert.equal(v.quelle, 'berechnet-eui64');
  assert.match(v.hinweis, /NICHT gesehen/);
});

test('Next-Hop-Vorschlag: Adressen ausserhalb Hausnetz, aus Usernetz-Bereich oder fremde MAC zählen nicht', () => {
  const clients = [
    { mac: MAC, ipv6_addresses: ['2a02:16a:1400:5::7', '2a02:16a:1400:f200::1', '2001:db8::1'] },
    { mac: '00:11:22:33:44:55', ipv6_addresses: ['2a02:16a:1400:9::55'] },
  ];
  const v = c.nextHopVorschlag({ mac: MAC, clients, praefix64: NETZ });
  assert.equal(v.quelle, 'berechnet-eui64');
  // ohne bekanntes Hausnetz: jede Rosenweg-Adresse ausser f000::/52 zaehlt
  const w = c.nextHopVorschlag({ mac: MAC, clients, praefix64: null });
  assert.equal(w.nexthop, '2a02:16a:1400:5::7');
  assert.equal(w.quelle, 'gesehen');
  const leer = c.nextHopVorschlag({ mac: MAC, clients: [], praefix64: null });
  assert.equal(leer.nexthop, null);
  assert.match(leer.hinweis, /von Hand/);
});

test('UDM-Route: Soll, Name eindeutig, idempotenter Plan', () => {
  const soll = c.routeSoll('2a02:16a:1400:f200::/60', EUI, 'Rosenweg 9 / 2.OG links <x>');
  assert.equal(soll.name, 'Client-Router 2a02:16a:1400:f200::/60 (Rosenweg 9 / 2.OG links x)');
  assert.equal(soll['static-route_network'], '2a02:16a:1400:f200::/60');
  assert.equal(soll['static-route_nexthop'], EUI);
  assert.equal(soll.type, 'static-route');
  assert.equal(c.routePlan([], soll).aktion, 'anlegen');
  assert.deepEqual(c.routePlan([{ _id: 'a', ...soll }], soll), { aktion: 'keine', id: 'a', soll });
  assert.equal(c.routePlan([{ _id: 'a', ...soll, 'static-route_nexthop': '2a02:16a:1400:9::1' }], soll).aktion, 'aendern');
  // Next Hop pruefen greift auch hier
  assert.throws(() => c.routeSoll('2a02:16a:1400:f200::/60', 'fe80::1', 'x'), /Rosenweg/);
  assert.throws(() => c.routeSoll('2a02:16a:1400:f090::/60', EUI, 'x'), /Client-Router/);
});

test('Routen zum Löschen: nur genau dieses /60', () => {
  const ist = [
    { _id: '1', type: 'static-route', 'static-route_network': '2a02:16a:1400:f200::/60' },
    { _id: '2', type: 'static-route', 'static-route_network': '2a02:16a:1400:f210::/60' },
    { _id: '3', type: 'interface-route', 'static-route_network': '2a02:16a:1400:f200::/60' },
  ];
  assert.deepEqual(c.routenZumLoeschen(ist, '2a02:16a:1400:f200::/60'), ['1']);
  assert.deepEqual(c.routenZumLoeschen([], '2a02:16a:1400:f200::/60'), []);
});

test('Einrichtungshinweis für den Bewohner', () => {
  const e = c.einrichtungsHinweis('2a02:16a:1400:f200::/60');
  assert.equal(e.praefixe64.length, 16);
  assert.ok(e.hinweise.some(h => /kein NAT/.test(h)));
  assert.ok(e.hinweise.some(h => /Link-Local/.test(h)));
});

test('Router am Anschluss ist waehlbar und gegen stilles Aendern geschuetzt', () => {
  const fs = require('fs'); const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /async function v6cGeraete\(sid\)[\s\S]{0,800}mac_dot1x[\s\S]{0,400}anschluss_router: true/);
  const get = src.slice(src.indexOf("app.get('/api/isp/ipv6-client/me'"), src.indexOf("app.post('/api/isp/ipv6-client/me'"));
  assert.match(get, /await v6cGeraete\(s\.id\)/);
  const post = src.slice(src.indexOf("app.post('/api/isp/ipv6-client/me'"));
  assert.match(post.slice(0, 1500), /\(await v6cGeraete\(sid\)\)\.find\(g => g\.mac === mac\)/);
  const put = src.slice(src.indexOf("app.put('/api/isp/subscribers/:id'"));
  assert.match(put.slice(0, 2000), /Router am Anschluss hat ein aktives IPv6-Präfix/);
});

test('Direkt anlegen: nur Technik, gleicher Vergabe-Kern wie Bestaetigen, Aufraeumen bei Fehler', () => {
  const fs = require('fs'); const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const best = src.slice(src.indexOf("app.post('/api/isp/ipv6-client/:id/bestaetigen'"));
  assert.match(best.slice(0, 900), /await v6cVergeben\(id, nexthop, req\.user\.email\)/);
  const geraete = src.slice(src.indexOf("app.get('/api/isp/ipv6-client/geraete/:sid'"));
  assert.match(geraete.slice(0, 300), /if \(!ispIsAdmin\(req\)\) return res\.status\(403\)/);
  const direkt = src.slice(src.indexOf("app.post('/api/isp/ipv6-client', authMiddleware"));
  assert.match(direkt.slice(0, 300), /if \(!ispIsAdmin\(req\)\) return res\.status\(403\)/);
  assert.match(direkt.slice(0, 2500), /\(await v6cGeraete\(sid\)\)\.find\(x => x\.mac === mac\)/);
  assert.match(direkt.slice(0, 2500), /await v6cVergeben\(neu\.id, nexthop, req\.user\.email\)/);
  assert.match(direkt.slice(0, 2500), /if \(status !== 200\) await pool\.query\("DELETE FROM isp_ipv6_client_antraege WHERE id = \$1 AND status = 'beantragt'"/);
});
