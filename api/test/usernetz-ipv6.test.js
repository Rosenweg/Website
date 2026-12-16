// node --test api/test/usernetz-ipv6.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../lib/usernetz-ipv6');

test('Präfix je Haus: Hausnummer lesbar im 4. Hextet', () => {
  assert.equal(u.routerPraefix60(1), '2a02:16a:1400:f010::/60');
  assert.equal(u.routerPraefix60(9), '2a02:16a:1400:f090::/60');
  assert.equal(u.routerPraefix60(13), '2a02:16a:1400:f130::/60');   // nicht f0d0
  assert.equal(u.routerPraefix60(18), '2a02:16a:1400:f180::/60');   // nicht f120
  for (const h of [0, 19, -1, 1.5, '9; ls', null]) assert.throws(() => u.routerPraefix60(h), /Hausnummer/);
});

test('Haus aus dem Client-VLAN, RK = f000, Override', () => {
  assert.equal(u.hausAusClientVlan(99), 9);
  assert.equal(u.hausAusClientVlan(139), 13);
  assert.equal(u.hausAusClientVlan(9), 0);
  assert.equal(u.hausAusClientVlan(199), null);
  assert.equal(u.hausAusClientVlan(100), null);
  assert.equal(u.routerPraefix({ client_vlan_id: 99 }), '2a02:16a:1400:f090::/60');
  assert.equal(u.routerPraefix({ client_vlan_id: 9 }), '2a02:16a:1400:f000::/60');
  assert.equal(u.routerPraefix({ client_vlan_id: 99, ipv6_praefix: '2a02:16a:1400:f090::/60' }), '2a02:16a:1400:f090::/60');
  assert.throws(() => u.routerPraefix({ client_vlan_id: 199 }), /ipv6_praefix/);
  assert.throws(() => u.routerPraefix({ client_vlan_id: 99, ipv6_praefix: '2a02:16a:1400:f200::/60' }), /Usernetz-Router/);
});

test('Usernetz-/64: f<HH><i>, Index 0–15', () => {
  const p = '2a02:16a:1400:f090::/60';
  assert.equal(u.usernetzPraefix64(p, 0), '2a02:16a:1400:f090::/64');
  assert.equal(u.usernetzPraefix64(p, 10), '2a02:16a:1400:f09a::/64');
  assert.equal(u.usernetzPraefix64('2a02:16a:1400:f130::/60', 15), '2a02:16a:1400:f13f::/64');
  assert.throws(() => u.usernetzPraefix64(p, 16), /0–15/);
  assert.equal(u.usernetzIndex('2a02:16a:1400:f09a::/64', p), 10);
  assert.equal(u.usernetzIndex('2a02:16a:1400:f130::/64', p), null);
  assert.equal(u.gateway64('2a02:16a:1400:f090::/64'), '2a02:16a:1400:f090::1');
});

test('Vergabe: kleinster freier Index des Routers', () => {
  const p = '2a02:16a:1400:f090::/60';
  assert.equal(u.freierIndex([], p), 0);
  assert.equal(u.freierIndex(['2a02:16a:1400:f090::/64', '2a02:16a:1400:f092::/64'], p), 1);
  assert.equal(u.freierIndex(['2a02:16a:1400:f130::/64'], p), 0, 'fremdes /60 zaehlt nicht');
  const voll = Array.from({ length: 16 }, (_, i) => u.usernetzPraefix64(p, i));
  assert.equal(u.freierIndex(voll, p), null);
});

test('Validierung /64 streng (landet in Shell-Befehlen)', () => {
  assert.equal(u.praefix64Pruefen('2A02:016A:1400:F090:0:0:0:0/64'), '2a02:16a:1400:f090::/64');
  for (const x of ['2a02:16a:1400:f090::/60', '2a02:16a:1400:e090::/64', '2a02:16a:1401:f090::/64',
    '2a02:16a:1400:f090::1/64', '2a02:16a:1400:f090::/64; reboot', '::/64', '', null, '1.2.3.4/64']) {
    assert.throws(() => u.praefix64Pruefen(x), undefined, String(x));
  }
});

test('router-api prueft prefix6 nach derselben Regel', () => {
  const r = require('../../router-api/server.js');
  for (const x of ['2a02:16a:1400:f090::/64', '2a02:16a:1400:ffff::/64', '2a02:016a:1400:f13f:0::/64']) {
    assert.equal(r.prefix6Pruefen(x), u.praefix64Pruefen(x));
  }
  for (const x of ['2a02:16a:1400:f090::/60', '2a02:16a:1400:e090::/64', '2a02:16a:1400:f090::1/64', '2a02:16a:1400:f090::/64 dev lo']) {
    assert.throws(() => r.prefix6Pruefen(x), undefined, x);
    assert.throws(() => u.praefix64Pruefen(x), undefined, x);
  }
});

test('Verzeichnis: Bereiche', () => {
  assert.equal(u.bereichVon('2a02:16a:1400:f000::/60'), 'rk');
  assert.equal(u.bereichVon('2a02:16a:1400:f090::/60'), 'usernetz-router');
  assert.equal(u.bereichVon('2a02:16a:1400:f180::/60'), 'usernetz-router');
  assert.equal(u.bereichVon('2a02:16a:1400:f190::/60'), 'reserve');
  assert.equal(u.bereichVon('2a02:16a:1400:f200::/60'), 'client-router');
  assert.equal(u.bereichVon('2a02:16a:1400:f100::/56'), null, 'f100-f1ff ueberschreitet Grenze');
  assert.equal(u.bereichVon('2a02:16a:1400:f000::/52'), null);
});

test('Verzeichnis: Vergabe prueft Bereich, Form und Ueberschneidung', () => {
  const bestand = [{ praefix: '2a02:16a:1400:f090::/60', zweck: 'usernetz-router' }];
  assert.equal(u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f130::/60', zweck: 'usernetz-router' }, bestand), '2a02:16a:1400:f130::/60');
  assert.equal(u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f000::/60', zweck: 'usernetz-router' }, bestand), '2a02:16a:1400:f000::/60');
  assert.throws(() => u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f090::/60', zweck: 'usernetz-router' }, bestand), /überschneidet/);
  assert.throws(() => u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f094::/64', zweck: 'usernetz-router' }, bestand), /\/60/);
  assert.throws(() => u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f0a0::/60', zweck: 'usernetz-router' }, []), /Hausnummer/);
  assert.throws(() => u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f190::/60', zweck: 'usernetz-router' }, []), /Reserve/);
  assert.throws(() => u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f200::/60', zweck: 'usernetz-router' }, []), /Client-Router/);
  assert.equal(u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f200::/56', zweck: 'client-router' }, bestand), '2a02:16a:1400:f200::/56');
  assert.throws(() => u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f210::/60', zweck: 'client-router' },
    [{ praefix: '2a02:16a:1400:f200::/56', zweck: 'client-router' }]), /überschneidet/);
  assert.throws(() => u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f201::/60', zweck: 'client-router' }, []), /Host-Teil/);
  assert.throws(() => u.verzeichnisPruefen({ praefix: '2a02:16a:1400:f200::/60', zweck: 'x' }, []), /zweck/);
});

test('UDM-Route: anlegen, nichts tun, aendern; Name je CT', () => {
  const router = { lxc_id: 509 };
  const soll = u.udmRouteSoll(router, '2a02:16a:1400:f090::/60', '2a02:16a:1400:15:be24:11ff:fe00:509');
  assert.equal(soll.name, 'rosenweg: usernetze CT 509');
  assert.equal(soll['static-route_type'], 'nexthop-route');
  assert.deepEqual(u.udmRoutePlan([], soll), { aktion: 'anlegen', soll });
  const da = { _id: 'a1', ...soll };
  assert.equal(u.udmRoutePlan([da], soll).aktion, 'keine');
  assert.deepEqual(u.udmRoutePlan([{ ...da, 'static-route_nexthop': '2a02:16a:1400:15::99' }], soll), { aktion: 'aendern', id: 'a1', soll });
  // von Hand angelegt, anderer Name, gleiches Netz -> uebernehmen
  assert.equal(u.udmRoutePlan([{ ...da, name: 'hand' }], soll).aktion, 'aendern');
  assert.throws(() => u.udmRouteSoll(router, '2a02:16a:1400:f090::/60', 'fe80::1'), /globale/);
  // Adresse aus dem RA eines fremden Geraets (anderes Praefix) nie als Next Hop
  assert.throws(() => u.udmRouteSoll(router, '2a02:16a:1400:f090::/60', '2001:db8:66::be24:11ff:fe00:509'), /Rosenweg-\/48/);
  assert.throws(() => u.udmRouteSoll(router, '2a02:16a:1400:f090::/60', '2a02:16a:1401:15::9'), /Rosenweg-\/48/);
  assert.throws(() => u.udmRouteSoll(router, '2a02:16a:1400:f090::/60', '2a02:16a:1400:f090::1'), /Usernetz-Bereich/);
});

test('UDM-Route: RouterOS-Router heisst nach dem Gerät, Umzug übernimmt die CT-Route', () => {
  const ros = { art: 'routeros', routeros_switch: 'r9-wohnungen' };
  const soll = u.udmRouteSoll(ros, '2a02:16a:1400:f090::/60', '2a02:16a:1400:15::2');
  assert.equal(soll.name, 'rosenweg: usernetze r9-wohnungen');
  // bisherige Route von CT 509 fuer dasselbe /60 wird geaendert, nicht verdoppelt
  const alt = { _id: 'c509', ...u.udmRouteSoll({ lxc_id: 509 }, '2a02:16a:1400:f090::/60', '2a02:16a:1400:15:be24:11ff:fe00:509') };
  assert.deepEqual(u.udmRoutePlan([alt], soll), { aktion: 'aendern', id: 'c509', soll });
});
