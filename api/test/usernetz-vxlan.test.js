// node --test api/test/usernetz-vxlan.test.js
// Prüfungen der Kern-API für Usernetze mit VXLAN (lib/usernetz-vxlan.js)
const test = require('node:test');
const assert = require('node:assert/strict');
const vx = require('../lib/usernetz-vxlan');
const adressblock = require('../lib/adressblock');

// Juro: Wohnung 57 = Haus 9, Einheit 9 -> 100.64.99.90-.99
const BLOCK57 = adressblock.blockBerechnen(9, 9);
const BLOCK56 = adressblock.blockBerechnen(9, 3);
const ROUTER = { id: 7, client_vlan_id: 99, mgmt_ip: '100.64.3.109', adresse: '100.64.99.9' };

test('Lage innen: untagged oder 1–4094', () => {
  assert.equal(vx.innenPruefen('untagged'), 'untagged');
  assert.equal(vx.innenPruefen('ungetaggt'), 'untagged');
  assert.equal(vx.innenPruefen(913), 913);
  assert.equal(vx.innenPruefen('tag 914'), 914);
  for (const f of [0, 4095, 'x', '', null, '12; rm', 1.5]) assert.throws(() => vx.innenPruefen(f), vx.VxlanFehler, String(f));
  assert.equal(vx.innenText(913), '913');
  assert.equal(vx.innenText('untagged'), 'untagged');
});

test('Quelle nur aus dem Hausblock der Besitzer-Wohnung, Vorgabe .n0', () => {
  assert.equal(vx.quellePruefen(undefined, BLOCK57), '100.64.99.90');
  assert.equal(vx.quellePruefen('100.64.99.95', BLOCK57), '100.64.99.95');
  assert.throws(() => vx.quellePruefen('100.64.99.30', BLOCK57), /nicht im Hausblock/);
  assert.throws(() => vx.quellePruefen('100.64.99.090', BLOCK57), /nicht im Hausblock/);
  assert.throws(() => vx.quellePruefen('100.64.99.90', null), /keinen Hausblock/);
  const bel = adressblock.belegungBerechnen(BLOCK57, [{ ip: '100.64.99.92', mac: 'aa:bb:cc:00:00:01', hostname: 'MTRR9Core1' }], [], []);
  assert.throws(() => vx.quellePruefen('100.64.99.92', BLOCK57, bel), /belegt \(MTRR9Core1\)/);
  // .n0 ist technik-reserviert, als Quelle aber erlaubt
  assert.equal(vx.quellePruefen('100.64.99.90', BLOCK57, bel), '100.64.99.90');
  const opt = vx.quellenOptionen(BLOCK57, bel);
  assert.equal(opt[0].ip, '100.64.99.90');
  assert.equal(opt[0].vorgabe, true);
  assert.ok(!opt.some(o => o.ip === '100.64.99.92'));
  assert.equal(opt.length, 9);
});

test('Gegenstellen: IPv4, im Hausnetz, nie der Router selbst, ohne Doppel', () => {
  const verboten = vx.routerAdressen(ROUTER, ['100.64.99.95']);
  assert.ok(verboten.includes('100.64.99.30') && verboten.includes('100.64.99.9') && verboten.includes('100.64.3.109'));
  const g = vx.gegenstellenPruefen(['100.64.99.92', { adresse: '100.64.99.31', bezeichnung: 'pve4 <b>' }, '100.64.99.92'], { quelle: '100.64.99.90', verboten });
  assert.deepEqual(g, [{ adresse: '100.64.99.92', bezeichnung: null }, { adresse: '100.64.99.31', bezeichnung: 'pve4 b' }]);
  assert.throws(() => vx.gegenstellenPruefen(['100.64.99.90'], { quelle: '100.64.99.90' }), /Routers selbst/);
  assert.throws(() => vx.gegenstellenPruefen(['100.64.99.50'], { verboten }), /Routers selbst/);   // .n0 Einheit 5
  assert.throws(() => vx.gegenstellenPruefen(['100.64.99.95'], { verboten }), /Routers selbst/);   // Quelle eines anderen VXLANs
  assert.throws(() => vx.gegenstellenPruefen(['8.8.8.8'], {}), /nicht im Hausnetz/);
  assert.deepEqual(vx.gegenstellenPruefen(['8.8.8.8'], { nurHausnetz: false }), [{ adresse: '8.8.8.8', bezeichnung: null }]);
  for (const f of ['100.64.99', '100.64.99.1; rm -rf /', '224.0.0.1', '127.0.0.1', '100.64.99.255']) {
    assert.throws(() => vx.gegenstellenPruefen([f], {}), vx.VxlanFehler, f);
  }
  assert.throws(() => vx.gegenstellenPruefen('100.64.99.92', {}), /Liste/);
  assert.throws(() => vx.gegenstellenPruefen(Array.from({ length: 33 }, (_, i) => `100.64.99.${100 + i}`), {}), /Höchstens/);
});

test('vxlanPruefen: Vorgaben, Grenzen, Änderung übernimmt Bestehendes', () => {
  const p = vx.vxlanPruefen({ vni: 900, gegenstellen: ['100.64.99.92'] }, { block: BLOCK57 });
  assert.deepEqual(p, { name: null, vni: 900, port: 4789, mtu: 1500, lernen: false, quelle: '100.64.99.90', gegenstellen: [{ adresse: '100.64.99.92', bezeichnung: null }] });
  assert.throws(() => vx.vxlanPruefen({ vni: 0 }, { block: BLOCK57 }), /VNI/);
  assert.throws(() => vx.vxlanPruefen({ vni: 16777216 }, { block: BLOCK57 }), /VNI/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, mtu: 9000 }, { block: BLOCK57 }), /MTU/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, port: 0 }, { block: BLOCK57 }), /Port/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, lernen: 'vielleicht' }, { block: BLOCK57 }), /lernen/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, name: 'a;b' }, { block: BLOCK57 }), /Name/);
  const alt = { vni: 900, port: 4789, mtu: 1450, lernen: true, quelle: '100.64.99.90/32', gegenstellen: [{ adresse: '100.64.99.93' }] };
  const q = vx.vxlanPruefen({ mtu: 1400 }, { block: BLOCK57, alt });
  assert.equal(q.mtu, 1400);
  assert.equal(q.lernen, true);
  assert.equal(q.quelle, '100.64.99.90');
  assert.deepEqual(q.gegenstellen, [{ adresse: '100.64.99.93', bezeichnung: null }]);
});

test('VNI je Router und Quelle eindeutig', () => {
  const best = [{ id: 1, router_id: 7, quelle: '100.64.99.90', vni: 900 }];
  assert.equal(vx.vniKonflikt({ router_id: 7, quelle: '100.64.99.90', vni: 900 }, best).id, 1);
  assert.equal(vx.vniKonflikt({ id: 1, router_id: 7, quelle: '100.64.99.90', vni: 900 }, best), null);
  assert.equal(vx.vniKonflikt({ router_id: 7, quelle: '100.64.99.91', vni: 900 }, best), null);
  assert.equal(vx.vniKonflikt({ router_id: 8, quelle: '100.64.99.90', vni: 900 }, best), null);
});

test('Zuordnung: nur eigene Netze, nicht an zwei VXLANs, innere IDs eindeutig, höchstens ein untagged', () => {
  const eigene = [
    { id: 3, vlan_id: 901, vxlan_id: null, status: 'deployed' },
    { id: 4, vlan_id: 902, vxlan_id: 5, status: 'deployed' },
    { id: 5, vlan_id: 903, vxlan_id: 9, status: 'deployed' },
    { id: 6, vlan_id: null, vxlan_id: null, status: 'rejected' },
  ];
  const andere = [{ id: 8, vxlan_innen: '914' }];
  const ok = vx.zuordnungPruefen([{ antrag_id: 3, innen: '913' }, { antrag_id: 4, innen: 'untagged' }], { vxlanId: 5, eigeneNetze: eigene, andereImVxlan: andere });
  assert.deepEqual(ok, [{ antrag_id: 3, innen: 913 }, { antrag_id: 4, innen: 'untagged' }]);
  assert.throws(() => vx.zuordnungPruefen([{ antrag_id: 99, innen: 1 }], { vxlanId: 5, eigeneNetze: eigene }), /gehört nicht/);
  assert.throws(() => vx.zuordnungPruefen([{ antrag_id: 5, innen: 1 }], { vxlanId: 5, eigeneNetze: eigene }), /anderen VXLAN/);
  assert.throws(() => vx.zuordnungPruefen([{ antrag_id: 6, innen: 1 }], { vxlanId: 5, eigeneNetze: eigene }), /nicht aktiv/);
  assert.throws(() => vx.zuordnungPruefen([{ antrag_id: 3, innen: 914 }], { vxlanId: 5, eigeneNetze: eigene, andereImVxlan: andere }), /914 ist im VXLAN schon vergeben/);
  assert.throws(() => vx.zuordnungPruefen([{ antrag_id: 3, innen: 'untagged' }, { antrag_id: 4, innen: 'untagged' }], { vxlanId: 5, eigeneNetze: eigene }), /Ungetaggt/);
  assert.throws(() => vx.zuordnungPruefen([{ antrag_id: 3, innen: 7 }, { antrag_id: 4, innen: 7 }], { vxlanId: 5, eigeneNetze: eigene }), /7 ist im VXLAN/);
  assert.throws(() => vx.zuordnungPruefen([{ antrag_id: 3, innen: 7 }, { antrag_id: 3, innen: 8 }], { vxlanId: 5, eigeneNetze: eigene }), /doppelt/);
});

test('aktive Netze: nur Besitzerin und angenommene Wohnungen, nur mit VLAN', () => {
  const v = { id: 5, besitzer_wohnung_id: 57 };
  const netze = [
    { id: 3, vlan_id: 901, status: 'deployed', art: 'vxlan', vxlan_id: 5, vxlan_innen: '913', wohnung_id: 57 },
    { id: 8, vlan_id: 905, status: 'deployed', art: 'vxlan', vxlan_id: 5, vxlan_innen: '914', wohnung_id: 56 },
    { id: 9, vlan_id: 906, status: 'deployed', art: 'vxlan', vxlan_id: 5, vxlan_innen: '915', wohnung_id: 12 },
    { id: 10, vlan_id: null, status: 'pending', art: 'vxlan', vxlan_id: 5, vxlan_innen: '916', wohnung_id: 57 },
  ];
  assert.deepEqual(vx.aktiveNetze(v, netze, [{ wohnung_id: 56, angenommen_am: null }]).map(n => n.vlan), [901]);
  assert.deepEqual(vx.aktiveNetze(v, netze, [{ wohnung_id: 56, angenommen_am: '2026-12-18' }]),
    [{ antrag_id: 3, vlan: 901, innen: 913 }, { antrag_id: 8, vlan: 905, innen: 914 }]);
});

test('Soll-Zustände für router-api und RouterOS', () => {
  const v = { id: 5, vni: 900, port: 4789, quelle: '100.64.99.90/32', mtu: 1450, lernen: false, gegenstellen: [{ adresse: '100.64.99.92/32' }, { adresse: '100.64.99.31' }] };
  assert.deepEqual(vx.routerApiEingabe(v, { vlan: 901, innen: 913 }), {
    vlan: 901, art: 'vxlan', vxlan_id: 5, vni: 900, port: 4789, quelle: '100.64.99.90',
    gegenstellen: ['100.64.99.92', '100.64.99.31'], mtu: 1450, lernen: false, innen: 913,
  });
  const r = vx.routerosEingabe(v, [{ vlan: 901, innen: 913 }, { vlan: 905, innen: 'untagged' }], ROUTER);
  assert.deepEqual(r.netze, [{ vlan: 901, innen: 913 }, { vlan: 905, innen: 'untagged' }]);
  assert.equal(r.client_vlan, 99);
});

test('Vorschläge aus belegten, reservierten Adressen aller Blöcke', () => {
  const b57 = adressblock.belegungBerechnen(BLOCK57, [], [{ use_fixedip: true, fixed_ip: '100.64.99.92', mac: 'aa:bb:cc:00:00:01', name: 'MTRR9Core1' }], []);
  const b56 = adressblock.belegungBerechnen(BLOCK56, [{ ip: '100.64.99.33', mac: 'aa:bb:cc:00:00:02' }], [], [{ id: 1, ip: '100.64.99.31', mac: 'aa:bb:cc:00:00:03', bezeichnung: 'pve4' }]);
  assert.deepEqual(vx.gegenstellenVorschlaege([b57, b56]), [
    { adresse: '100.64.99.92', bezeichnung: 'MTRR9Core1' }, { adresse: '100.64.99.31', bezeichnung: 'pve4' }]);
});

test('Offene Fragen stehen an einer Stelle (Vorschläge des Entwurfs)', () => {
  assert.equal(vx.OFFENE_FRAGEN.gegenstellenNurHausnetz, true);
  assert.equal(vx.OFFENE_FRAGEN.flutGrenzePps, null);
  assert.equal(vx.OFFENE_FRAGEN.nurMitEinheit, true);
  assert.ok(Object.isFrozen(vx.OFFENE_FRAGEN));
});
