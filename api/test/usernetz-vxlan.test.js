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
  assert.deepEqual(g, [{ adresse: '100.64.99.92', bezeichnung: null, schluessel: null }, { adresse: '100.64.99.31', bezeichnung: 'pve4 b', schluessel: null }]);
  assert.throws(() => vx.gegenstellenPruefen(['100.64.99.90'], { quelle: '100.64.99.90' }), /Routers selbst/);
  assert.throws(() => vx.gegenstellenPruefen(['100.64.99.50'], { verboten }), /Routers selbst/);   // .n0 Einheit 5
  assert.throws(() => vx.gegenstellenPruefen(['100.64.99.95'], { verboten }), /Routers selbst/);   // Quelle eines anderen VXLANs
  assert.throws(() => vx.gegenstellenPruefen(['8.8.8.8'], {}), /nicht im Rosenweg/);
  assert.deepEqual(vx.gegenstellenPruefen(['8.8.8.8'], { nurHausnetz: false }), [{ adresse: '8.8.8.8', bezeichnung: null, schluessel: null }]);
  assert.throws(() => vx.gegenstellenPruefen(['100.127.3.2'], {}), /Transfernetz/);
  for (const f of ['100.64.99', '100.64.99.1; rm -rf /', '224.0.0.1', '127.0.0.1', '100.64.99.255']) {
    assert.throws(() => vx.gegenstellenPruefen([f], {}), vx.VxlanFehler, f);
  }
  assert.throws(() => vx.gegenstellenPruefen('100.64.99.92', {}), /Liste/);
  assert.throws(() => vx.gegenstellenPruefen(Array.from({ length: 33 }, (_, i) => `100.64.99.${100 + i}`), {}), /Höchstens/);
});

test('vxlanPruefen: Vorgaben, Grenzen, Änderung übernimmt Bestehendes', () => {
  const p = vx.vxlanPruefen({ vni: 900, unterlage: 'klar', gegenstellen: ['100.64.99.92'] }, { block: BLOCK57 });
  assert.deepEqual(p, { name: null, vni: 900, port: 4789, mtu: 1500, lernen: false, quelle: '100.64.99.90', unterlage: 'klar', gegenstellen: [{ adresse: '100.64.99.92', bezeichnung: null, schluessel: null }] });
  assert.throws(() => vx.vxlanPruefen({ vni: 0 }, { block: BLOCK57 }), /VNI/);
  assert.throws(() => vx.vxlanPruefen({ vni: 16777216 }, { block: BLOCK57 }), /VNI/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, mtu: 9000 }, { block: BLOCK57 }), /MTU/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, port: 0 }, { block: BLOCK57 }), /Port/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, lernen: 'vielleicht' }, { block: BLOCK57 }), /lernen/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, name: 'a;b' }, { block: BLOCK57 }), /Name/);
  const alt = { vni: 900, port: 4789, mtu: 1450, lernen: true, unterlage: 'klar', quelle: '100.64.99.90/32', gegenstellen: [{ adresse: '100.64.99.93' }] };
  const q = vx.vxlanPruefen({ mtu: 1400 }, { block: BLOCK57, alt });
  assert.equal(q.mtu, 1400);
  assert.equal(q.lernen, true);
  assert.equal(q.quelle, '100.64.99.90');
  assert.deepEqual(q.gegenstellen, [{ adresse: '100.64.99.93', bezeichnung: null, schluessel: null }]);
});

const S1 = `${'A'.repeat(42)}E=`, S2 = `${'B'.repeat(42)}I=`;

test('Unterlage: wireguard ist Vorgabe (Port 51820, MTU 1370), Schlüssel je Gegenstelle Pflicht', () => {
  const p = vx.vxlanPruefen({ vni: 900, gegenstellen: [{ adresse: '100.64.99.92', schluessel: S1 }] }, { block: BLOCK57 });
  assert.equal(p.unterlage, 'wireguard');
  assert.equal(p.port, 51820);
  assert.equal(p.mtu, 1370);
  assert.equal(p.gegenstellen[0].schluessel, S1);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, gegenstellen: ['100.64.99.92'] }, { block: BLOCK57 }), /öffentlichen Schlüssel/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, port: 4789, gegenstellen: [] }, { block: BLOCK57 }), /VXLAN-Port im Tunnel/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, unterlage: 'gre' }, { block: BLOCK57 }), /Unterlage/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, gegenstellen: [{ adresse: '100.64.99.92', schluessel: S1 }, { adresse: '100.64.99.93', schluessel: S1 }] }, { block: BLOCK57 }), /derselbe Schlüssel/);
  // Wechsel klar -> wireguard: Port/MTU auf der alten Vorgabe folgen der neuen, eigene Werte bleiben
  const alt = { vni: 900, port: 4789, mtu: 1500, unterlage: 'klar', quelle: '100.64.99.90', gegenstellen: [{ adresse: '100.64.99.92', schluessel: S1 }] };
  const w = vx.vxlanPruefen({ unterlage: 'wireguard' }, { block: BLOCK57, alt });
  assert.deepEqual([w.port, w.mtu], [51820, 1370]);
  const w2 = vx.vxlanPruefen({ unterlage: 'wireguard' }, { block: BLOCK57, alt: { ...alt, port: 5000, mtu: 1400 } });
  assert.deepEqual([w2.port, w2.mtu], [5000, 1400]);
});

test('Schlüssel: 44 Zeichen Base64 eines 32-Byte-Schlüssels', () => {
  assert.equal(vx.schluesselPruefen(` ${S1} `), S1);
  for (const f of ['', 'x', `${'A'.repeat(42)}Z=`, `${'A'.repeat(44)}=`, `${'A'.repeat(42)}B=`, `${'A'.repeat(42)}E==`, `${'A'.repeat(41)}-E=`, `${S1}x`]) {
    assert.throws(() => vx.schluesselPruefen(f), vx.VxlanFehler, f);
  }
  // echter Schlüssel (wg genkey | wg pubkey)
  assert.ok(vx.SCHLUESSEL_RE.test(Buffer.alloc(32, 7).toString('base64')));
});

test('VNI je Router eindeutig (ohne Quelle); belegt -> nächste freie vorschlagen', () => {
  const best = [{ id: 1, router_id: 7, quelle: '100.64.99.90', vni: 900 }, { id: 2, router_id: 7, quelle: '100.64.99.91', vni: 901 }];
  assert.equal(vx.vniKonflikt({ router_id: 7, vni: 900 }, best).id, 1);
  assert.equal(vx.vniKonflikt({ id: 1, router_id: 7, vni: 900 }, best), null);
  assert.equal(vx.vniKonflikt({ router_id: 7, quelle: '100.64.99.95', vni: 900 }, best).id, 1, 'andere Quelle hilft nicht');
  assert.equal(vx.vniKonflikt({ router_id: 8, vni: 900 }, best), null);
  assert.equal(vx.naechsteFreieVni(best.map(b => b.vni), 900), 902);
  assert.equal(vx.naechsteFreieVni([], 1000), 1000);
  assert.equal(vx.naechsteFreieVni([16777215], 16777215), 1);
});

test('Quelle und Port je Router eindeutig; WireGuard belegt den Port auf allen Adressen', () => {
  const best = [{ id: 1, router_id: 7, quelle: '100.64.99.90', port: 4789, unterlage: 'klar' }, { id: 2, router_id: 7, quelle: '100.64.99.91', port: 51820, unterlage: 'wireguard' }];
  assert.match(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.90', port: 4789, unterlage: 'klar' }, best).grund, /Quelle 100.64.99.90 und Port 4789/);
  assert.equal(vx.portKonflikt({ id: 1, router_id: 7, quelle: '100.64.99.90', port: 4789, unterlage: 'klar' }, best), null);
  assert.equal(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.95', port: 4789, unterlage: 'klar' }, best), null);
  assert.match(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.95', port: 51820, unterlage: 'klar' }, best).grund, /WireGuard/);
  assert.match(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.95', port: 4789, unterlage: 'wireguard' }, best).grund, /WireGuard/);
  assert.equal(vx.portKonflikt({ router_id: 8, quelle: '100.64.99.90', port: 4789, unterlage: 'klar' }, best), null);
  assert.equal(vx.naechsterFreierPort(best, { unterlage: 'wireguard', port: 51820 }), 51821);
  assert.equal(vx.naechsterFreierPort(best, { unterlage: 'klar', port: 4789, quelle: '100.64.99.90' }), 4790);
});

test('Transfernetz: /24 aus 100.127.0.0/16, Router .1, Gegenstellen fortlaufend und stabil', () => {
  assert.equal(vx.transfernetzVergeben([]), '100.127.0.0/24');
  assert.equal(vx.transfernetzVergeben(['100.127.0.0/24', null, '100.127.2.0/24']), '100.127.1.0/24');
  assert.throws(() => vx.transfernetzVergeben(Array.from({ length: 256 }, (_, i) => `100.127.${i}.0/24`)), /vergeben/);
  assert.equal(vx.transferRouter('100.127.3.0/24'), '100.127.3.1');
  assert.throws(() => vx.transferRouter('100.64.3.0/24'), /ungültig/);
  const g = vx.transferZuteilen('100.127.3.0/24', [{ adresse: '100.64.99.92' }, { adresse: '100.64.99.93' }]);
  assert.deepEqual(g.map(x => x.transfer_ip), ['100.127.3.2', '100.127.3.3']);
  // .92 fällt weg, .94 kommt dazu: .93 behält .3, .94 bekommt die freie .2
  const h = vx.transferZuteilen('100.127.3.0/24', [{ adresse: '100.64.99.93' }, { adresse: '100.64.99.94' }], g);
  assert.deepEqual(h.map(x => [x.adresse, x.transfer_ip]), [['100.64.99.93', '100.127.3.3'], ['100.64.99.94', '100.127.3.2']]);
});

test('Hausblock einer Adresse: Einheit oder ausserhalb aller Wohnungsblöcke', () => {
  assert.deepEqual(vx.blockVonAdresse('100.64.99.31'), { haus: 9, einheit_nr: 3 });
  assert.deepEqual(vx.blockVonAdresse('100.64.99.92/32'), { haus: 9, einheit_nr: 9 });
  for (const a of ['100.64.99.9', '100.64.99.1', '100.64.99.150', '100.64.99.201', '100.64.98.31', '100.64.3.109', '100.65.99.31', 'x']) {
    assert.equal(vx.blockVonAdresse(a), null, a);
  }
});

test('Zustimmung zu Gegenstellen: eigener Block frei, andere Wohnung wartet, ausserhalb die Technik', () => {
  // Juro: Besitzerin 57 (Block .90–.99), .31 im Block von 56, .2 ausserhalb (CRS309)
  const wohnungVon = a => ({ '100.64.99.92': 57, '100.64.99.93': 57, '100.64.99.31': 56 }[a] ?? null);
  const g = ['100.64.99.92', '100.64.99.31', '100.64.99.2'].map(adresse => ({ adresse }));
  const r = vx.zustimmungenBestimmen(g, { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon, handeltFuer: [57] });
  assert.deepEqual(r.gegenstellen.map(x => [x.adresse, x.freigabe, x.zustimmung_wohnung_id, x.zustimmung_technik]), [
    ['100.64.99.92', 'frei', null, false], ['100.64.99.31', 'wartet', 56, false], ['100.64.99.2', 'wartet', null, true]]);
  assert.equal(r.technikUebernimmt, false);
  // wer für beide Wohnungen spricht (Bewohner beider), stimmt gleich mit zu
  const beide = vx.zustimmungenBestimmen(g.slice(0, 2), { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon, handeltFuer: [57, 56] });
  assert.deepEqual(beide.gegenstellen.map(x => x.freigabe), ['frei', 'frei']);
  // Technik bewilligt die Adresse ausserhalb -> wird Besitzerin; Wohnungsblöcke brauchen trotzdem die Wohnung
  const t = vx.zustimmungenBestimmen(g, { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon, handeltFuer: [], technik: true });
  assert.deepEqual(t.gegenstellen.map(x => x.freigabe), ['frei', 'wartet', 'frei']);
  assert.equal(t.technikUebernimmt, true);
  // VXLAN der Technik: Block der früheren Besitzerin braucht nun deren Zustimmung, ausser sie war schon frei
  const tt = vx.zustimmungenBestimmen(g, { besitz: 'technik', wohnungVon, technik: true, alt: [{ adresse: '100.64.99.92', freigabe: 'frei' }] });
  assert.deepEqual(tt.gegenstellen.map(x => x.freigabe), ['frei', 'wartet', 'frei']);
  assert.equal(tt.technikUebernimmt, false);
  // Entscheide bleiben (abgelehnt bleibt abgelehnt), Wartendes wird neu bewertet
  const alt = [{ adresse: '100.64.99.31', freigabe: 'abgelehnt', zustimmung_wohnung_id: 56 }, { adresse: '100.64.99.2', freigabe: 'wartet', zustimmung_technik: true }];
  const n = vx.zustimmungenBestimmen(g, { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon, handeltFuer: [57, 56], alt });
  assert.deepEqual(n.gegenstellen.map(x => x.freigabe), ['frei', 'abgelehnt', 'wartet']);
});

test('Nur freigegebene Gegenstellen auf den Router; WireGuard nur mit Schlüssel und Transferadresse', () => {
  const v = { id: 5, vni: 900, port: 51820, quelle: '100.64.99.90', mtu: 1370, lernen: false, unterlage: 'wireguard', transfernetz: '100.127.3.0/24',
    gegenstellen: [
      { adresse: '100.64.99.92', schluessel: S1, transfer_ip: '100.127.3.2', freigabe: 'frei' },
      { adresse: '100.64.99.31', schluessel: S2, transfer_ip: '100.127.3.3', freigabe: 'wartet' },
      { adresse: '100.64.99.2', schluessel: S2, transfer_ip: '100.127.3.4', freigabe: 'abgelehnt' },
      { adresse: '100.64.99.93', schluessel: null, transfer_ip: '100.127.3.5', freigabe: 'frei' }] };
  assert.deepEqual(vx.routerApiEingabe(v, { vlan: 901, innen: 913 }), {
    vlan: 901, art: 'vxlan', vxlan_id: 5, vni: 900, port: 51820, quelle: '100.64.99.90', unterlage: 'wireguard', transfer: '100.127.3.1/24',
    gegenstellen: [{ adresse: '100.64.99.92', schluessel: S1, transfer: '100.127.3.2' }], mtu: 1370, lernen: false, innen: 913,
  });
  const klar = vx.routerosEingabe({ ...v, unterlage: 'klar', port: 4789 }, [], ROUTER);
  assert.deepEqual(klar.gegenstellen, ['100.64.99.92', '100.64.99.93']);
  // die Router-Eingabe passt zu router-api (eingabenPruefen)
  const routerApi = require('../../router-api/server.js');
  assert.equal(routerApi.eingabenPruefen(vx.routerApiEingabe(v, { vlan: 901, innen: 913 })).unterlage, 'wireguard');
});

test('Vorschläge nur aus Blöcken der Besitzerin und angenommener Wohnungen', () => {
  const x = { besitz: 'wohnung', besitzer_wohnung_id: 57, wohnungen: [{ wohnung_id: 56, angenommen_am: '2026-12-18' }, { wohnung_id: 12, angenommen_am: null }] };
  assert.deepEqual(vx.beteiligteWohnungen(x), [57, 56]);
  assert.deepEqual(vx.beteiligteWohnungen({ ...x, besitz: 'technik', besitzer_wohnung_id: null }), [56]);
  assert.deepEqual(vx.beteiligteWohnungen(null), []);
});

test('Quelle eines VXLANs der Technik: im Hausnetz, nicht Gateway, nicht der Router', () => {
  assert.equal(vx.quelleTechnikPruefen('100.64.99.5', 99, ['100.64.99.9']), '100.64.99.5');
  assert.equal(vx.quelleTechnikPruefen('100.64.99.90', 99, ['100.64.99.9']), '100.64.99.90');
  for (const f of ['100.64.99.1', '100.64.99.9', '100.64.98.5', '100.64.99.255', 'x']) assert.throws(() => vx.quelleTechnikPruefen(f, 99, ['100.64.99.9']), vx.VxlanFehler, f);
  const alt = { vni: 900, port: 51820, mtu: 1370, unterlage: 'wireguard', quelle: '100.64.99.90', gegenstellen: [] };
  assert.equal(vx.vxlanPruefen({ mtu: 1400 }, { besitz: 'technik', clientVlan: 99, alt }).quelle, '100.64.99.90');
  assert.equal(vx.vxlanPruefen({ quelle: '100.64.99.6' }, { besitz: 'technik', clientVlan: 99, alt }).quelle, '100.64.99.6');
});

test('Router-CT: überzählige VLANs eines VXLANs heraus, ausser Soll und gleich wieder geroutet', () => {
  assert.deepEqual(vx.ueberzaehligeVlans(new Set([901, 905, 906, 907]), new Set([901]), new Set([907])), [905, 906]);
  assert.deepEqual(vx.ueberzaehligeVlans(new Set([901]), new Set([901])), []);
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
  const v = { id: 5, vni: 900, port: 4789, quelle: '100.64.99.90/32', mtu: 1450, lernen: false, unterlage: 'klar', gegenstellen: [{ adresse: '100.64.99.92/32' }, { adresse: '100.64.99.31' }] };
  assert.deepEqual(vx.routerApiEingabe(v, { vlan: 901, innen: 913 }), {
    vlan: 901, art: 'vxlan', vxlan_id: 5, vni: 900, port: 4789, quelle: '100.64.99.90', unterlage: 'klar',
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
