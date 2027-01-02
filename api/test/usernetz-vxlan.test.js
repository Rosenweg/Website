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

test('MTU-Vorgabe klar auf RouterOS 1450 (Hardware-Test #429), sonst 1500; wireguard überall 1370', () => {
  assert.deepEqual(vx.mtuVorschlag({ routeros: true }), { klar: 1450, wireguard: 1370 });
  assert.deepEqual(vx.mtuVorschlag({}), { klar: 1500, wireguard: 1370 });
  assert.equal(vx.vxlanPruefen({ vni: 900, unterlage: 'klar', gegenstellen: ['100.64.99.92'] }, { block: BLOCK57, routeros: true }).mtu, 1450);
  assert.equal(vx.vxlanPruefen({ vni: 900, unterlage: 'klar', gegenstellen: ['100.64.99.92'] }, { block: BLOCK57 }).mtu, 1500);
  // eigener Wert bleibt
  assert.equal(vx.vxlanPruefen({ vni: 900, unterlage: 'klar', mtu: 1500, gegenstellen: ['100.64.99.92'] }, { block: BLOCK57, routeros: true }).mtu, 1500);
  // Wechsel auf RouterOS: wireguard -> klar nimmt 1450; klar (1500 oder 1450) -> wireguard nimmt 1370
  const S = { adresse: '100.64.99.92', schluessel: `${'A'.repeat(42)}E=` };
  const altWg = { vni: 900, port: 51820, mtu: 1370, unterlage: 'wireguard', quelle: '100.64.99.90', gegenstellen: [S] };
  assert.deepEqual([vx.vxlanPruefen({ unterlage: 'klar' }, { block: BLOCK57, alt: altWg, routeros: true })].map(p => [p.port, p.mtu])[0], [4789, 1450]);
  for (const m of [1500, 1450]) {
    const altKlar = { vni: 900, port: 4789, mtu: m, unterlage: 'klar', quelle: '100.64.99.90', gegenstellen: [S] };
    assert.equal(vx.vxlanPruefen({ unterlage: 'wireguard' }, { block: BLOCK57, alt: altKlar, routeros: true }).mtu, 1370);
  }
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

test('B1 RouterOS: Port je Router eindeutig auch bei klar, 4789 nicht neben WireGuard', () => {
  const best = [{ id: 1, router_id: 7, quelle: '100.64.99.90', port: 4789, unterlage: 'klar' }];
  const ro = { routeros: true };
  assert.equal(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.95', port: 4789, unterlage: 'klar' }, best), null, 'Linux trennt nach VNI');
  assert.match(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.95', port: 4789, unterlage: 'klar' }, best, ro).grund, /nur nach dem Port/);
  assert.match(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.95', port: 51820, unterlage: 'wireguard' }, best, ro).grund, /4789/);
  const wg = [{ id: 2, router_id: 7, quelle: '100.64.99.91', port: 51820, unterlage: 'wireguard' }];
  assert.match(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.95', port: 4789, unterlage: 'klar' }, wg, ro).grund, /4789/);
  // R1: höchstens ein WireGuard-VXLAN je RouterOS-Router (bis zum Hardware-Test)
  assert.match(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.95', port: 51821, unterlage: 'wireguard' }, wg, ro).grund, /vorerst nur eines je Router/);
  assert.equal(vx.portKonflikt({ router_id: 7, quelle: '100.64.99.95', port: 51821, unterlage: 'wireguard' }, wg), null, 'im CT trennt die VNI');
  assert.equal(vx.naechsterFreierPort(wg, { unterlage: 'klar', port: 4789, quelle: '100.64.99.95' }, ro), 4790);
  assert.equal(vx.naechsterFreierPort(best, { unterlage: 'klar', port: 4789, quelle: '100.64.99.95' }, ro), 4790);
  assert.equal(vx.naechsterFreierPort(best, { unterlage: 'klar', port: 4789, quelle: '100.64.99.95' }), 4789);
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
  // Technik (ausdrücklich im ISP-Admin) bewilligt die Adresse ausserhalb -> wird Besitzerin;
  // im Block einer Wohnung gibt sie für die Wohnung frei, mit Vermerk (widerrufbar)
  const t = vx.zustimmungenBestimmen(g, { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon, handeltFuer: [], technik: true });
  assert.deepEqual(t.gegenstellen.map(x => [x.freigabe, x.zustimmung_wohnung_id, !!x.durch_technik]), [['frei', null, false], ['frei', 56, true], ['frei', null, false]]);
  assert.equal(t.technikUebernimmt, true);
  // ohne Technik-Weg (z. B. Admin in «Mein Zugang») wartet der fremde Block
  const ohne = vx.zustimmungenBestimmen(g, { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon, handeltFuer: [57], technik: false });
  assert.deepEqual(ohne.gegenstellen.map(x => x.freigabe), ['frei', 'wartet', 'wartet']);
  assert.equal(ohne.technikUebernimmt, false);
  // VXLAN der Technik: Block der früheren Besitzerin bleibt frei, wenn er es war
  const tt = vx.zustimmungenBestimmen(g, { besitz: 'technik', wohnungVon, technik: true, alt: [{ adresse: '100.64.99.92', freigabe: 'frei' }] });
  assert.deepEqual(tt.gegenstellen.map(x => x.freigabe), ['frei', 'frei', 'frei']);
  assert.equal(tt.technikUebernimmt, false);
  // Entscheide bleiben (abgelehnt bleibt abgelehnt), Wartendes wird neu bewertet
  const alt = [{ adresse: '100.64.99.31', freigabe: 'abgelehnt', zustimmung_wohnung_id: 56 }, { adresse: '100.64.99.2', freigabe: 'wartet', zustimmung_technik: true }];
  const n = vx.zustimmungenBestimmen(g, { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon, handeltFuer: [57, 56], alt });
  assert.deepEqual(n.gegenstellen.map(x => x.freigabe), ['frei', 'abgelehnt', 'wartet']);
});

test('Punkt 2: Schlüsselwechsel einer Gegenstelle mit fremder Zustimmung -> wartet', () => {
  const wohnungVon = a => ({ '100.64.99.92': 57, '100.64.99.31': 56 }[a] ?? null);
  const alt = [{ adresse: '100.64.99.31', schluessel: S1, freigabe: 'frei', zustimmung_wohnung_id: 56 },
    { adresse: '100.64.99.92', schluessel: S1, freigabe: 'frei', zustimmung_wohnung_id: null }];
  const ctx = { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon, handeltFuer: [57], alt };
  const gleich = vx.zustimmungenBestimmen([{ adresse: '100.64.99.31', schluessel: S1 }, { adresse: '100.64.99.92', schluessel: S1 }], ctx);
  assert.deepEqual(gleich.gegenstellen.map(x => x.freigabe), ['frei', 'frei']);
  const neu = vx.zustimmungenBestimmen([{ adresse: '100.64.99.31', schluessel: S2 }, { adresse: '100.64.99.92', schluessel: S2 }], ctx);
  assert.deepEqual(neu.gegenstellen.map(x => [x.freigabe, x.zustimmung_wohnung_id]), [['wartet', 56], ['frei', null]], 'eigener Block bleibt frei');
});

test('Punkt 2: Besitzwechsel - Block der bisherigen Besitzerin braucht danach ihre Zustimmung; Austritt -> wartet', () => {
  const g = [
    { adresse: '100.64.99.92', freigabe: 'frei', zustimmung_wohnung_id: null, zustimmung_technik: false },   // Block 57 (bisher Besitzerin)
    { adresse: '100.64.99.31', freigabe: 'frei', zustimmung_wohnung_id: 56, zustimmung_technik: false },     // Block 56 (neue Besitzerin)
    { adresse: '100.64.99.2', freigabe: 'frei', zustimmung_wohnung_id: null, zustimmung_technik: true },     // ausserhalb
  ];
  const w = vx.besitzwechselGegenstellen(g, { alteWohnungId: 57, neueWohnungId: 56 });
  assert.deepEqual(w.map(x => [x.adresse, x.freigabe, x.zustimmung_wohnung_id]), [['100.64.99.92', 'frei', 57], ['100.64.99.31', 'frei', null]]);
  // an die Technik: nur der Block der bisherigen Besitzerin
  assert.deepEqual(vx.besitzwechselGegenstellen(g, { alteWohnungId: 57 }).map(x => x.adresse), ['100.64.99.92']);
  // 57 tritt aus (oder zieht zurück): ihre Zustimmungen fallen weg
  const nach = g.map(x => (w.find(y => y.adresse === x.adresse) || x));
  assert.deepEqual(vx.austrittGegenstellen(nach, 57).map(x => [x.adresse, x.freigabe]), [['100.64.99.92', 'wartet']]);
  assert.deepEqual(vx.austrittGegenstellen(nach, 99), []);
});

test('Entscheid über eine Gegenstelle: nur Bewohner des Blocks; Technik nur ausdrücklich im ISP-Admin', () => {
  const g56 = { zustimmung_wohnung_id: 56 }, gT = { zustimmung_wohnung_id: null, zustimmung_technik: true };
  assert.equal(vx.entscheidFehler(g56, { meine: [56] }), null);
  assert.match(vx.entscheidFehler(g56, { meine: [57] }), /wohnt/);
  assert.equal(vx.entscheidFehler(g56, { meine: [], admin: true, alsTechnik: true }), null, 'Technik im ISP-Admin darf für die Wohnung (mit Vermerk)');
  assert.match(vx.entscheidFehler(g56, { meine: [], admin: true, alsTechnik: false }), /wohnt/, 'Admin in «Mein Zugang» ist nicht die Technik');
  assert.equal(vx.entscheidFehler(gT, { admin: true, alsTechnik: true }), null);
  assert.match(vx.entscheidFehler(gT, { admin: true, alsTechnik: false, meine: [56] }), /ISP-Admin/, 'Admin in «Mein Zugang» ist Bewohner, nicht Technik');
  assert.match(vx.entscheidFehler({ zustimmung_wohnung_id: null, zustimmung_technik: false }, { meine: [56] }), /Keine Gegenstelle/);
});

test('Router-Meldungen für Bewohner gefiltert, 23505 mit passender Meldung', () => {
  const ab = { ok: false, errors: [{ vlan: 905, error: 'VLAN 905: fremdes Interface …' }], steps: ['vx-77'] };
  assert.deepEqual(vx.abgleichSicht(ab, false), { ok: false, errors: [{ error: 'Der Router meldet einen Fehler — die Technik sieht die Einzelheiten' }] });
  assert.ok(!JSON.stringify(vx.abgleichSicht(ab, false)).includes('905'));
  assert.equal(vx.abgleichSicht(ab, true), ab);
  assert.deepEqual(vx.abgleichSicht({ ok: true, steps: [1] }, false), { ok: true });
  assert.equal(vx.eindeutigMeldung('idx_isp_vxlans_router_vni'), 'VNI auf diesem Router belegt');
  assert.match(vx.eindeutigMeldung('idx_isp_vlanreq_vxlan_innen'), /innere ID/);
  assert.match(vx.eindeutigMeldung('idx_isp_vxlans_router_transfer'), /Transfernetz/);
  assert.match(vx.eindeutigMeldung('xyz'), /gleichzeitig/);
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
  // belegte Adressen im Hausnetz (Gerät, Reservierung) nie als Quelle
  assert.throws(() => vx.quelleTechnikPruefen('100.64.99.5', 99, [], ['100.64.99.5/32']), /schon belegt/);
  assert.throws(() => vx.vxlanPruefen({ vni: 900, quelle: '100.64.99.7' }, { besitz: 'technik', clientVlan: 99, belegtImHaus: ['100.64.99.7'] }), /schon belegt/);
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

// Attrappe eines pg-Pools: schreibt die Befehle mit, die Zeile sperrt wirklich
// (ein zweiter Client wartet, bis der erste COMMIT/ROLLBACK schickt).
function poolAttrappe(zeilen = { 5: { id: 5, stand: 1 } }) {
  const log = [];
  let gesperrt = null, warten = [], clients = 0;
  const freigeben = () => { gesperrt = null; const w = warten; warten = []; w.forEach(f => f()); };
  return {
    log, zeilen,
    async connect() {
      const nr = clients++;
      const client = {
        async query(sql, p = []) {
          log.push([nr, sql.split('\n')[0].trim()]);
          if (/FOR UPDATE/.test(sql)) {
            while (gesperrt !== null && gesperrt !== client) await new Promise(r => warten.push(r));
            if (!zeilen[p[0]]) return { rows: [] };
            gesperrt = client;
            return { rows: [{ id: p[0] }] };
          }
          if (sql === 'COMMIT' || sql === 'ROLLBACK') { if (gesperrt === client) freigeben(); }
          return { rows: [] };
        },
        release() {},
      };
      return client;
    },
  };
}

test('Punkt 1: sperren - FOR UPDATE, Stand in der Transaktion, zwei gleichzeitige Wege nacheinander', async () => {
  const pool = poolAttrappe();
  const laden = async id => ({ ...pool.zeilen[id] });
  const reihenfolge = [];
  // zwei gleichzeitige Entscheide: der zweite sieht den Stand des ersten (nie den alten)
  const weg = name => vx.sperren(pool, 5, laden, async (c, x) => {
    reihenfolge.push(`${name} sieht ${x.stand}`);
    await new Promise(r => setTimeout(r, 5));
    pool.zeilen[5].stand = x.stand + 1;
    await c.query('UPDATE isp_vxlans SET …');
    return name;
  });
  assert.deepEqual(await Promise.all([weg('A'), weg('B')]), ['A', 'B']);
  assert.deepEqual(reihenfolge, ['A sieht 1', 'B sieht 2']);
  assert.equal(pool.zeilen[5].stand, 3);
  assert.deepEqual(pool.log.filter(([n]) => n === 0).map(([, q]) => q), ['BEGIN', 'SELECT id FROM isp_vxlans WHERE id = $1 FOR UPDATE', 'UPDATE isp_vxlans SET …', 'COMMIT']);
  // Fehler im Weg: ROLLBACK, Sperre frei, Fehler weiter
  await assert.rejects(vx.sperren(pool, 5, laden, async () => { throw Object.assign(new vx.VxlanFehler('Nicht erlaubt'), { status: 403 }); }), /Nicht erlaubt/);
  assert.equal(pool.log.at(-1)[1], 'ROLLBACK');
  assert.equal(await vx.sperren(pool, 5, laden, async () => 'danach'), 'danach');
  // unbekannt oder keine Zahl: 404
  await assert.rejects(vx.sperren(pool, 9, laden, async () => 1), e => e.status === 404);
  await assert.rejects(vx.sperren(pool, NaN, laden, async () => 1), e => e.status === 404);
});

test('Ohne Wohnung: nur die Technik (ausdrücklich) und nur ein VXLAN der Technik', () => {
  assert.equal(vx.ohneWohnungErlaubt(true, { besitz: 'technik' }), true);
  assert.equal(vx.ohneWohnungErlaubt(true, { besitz: 'wohnung', besitzer_wohnung_id: 56 }), false, 'VXLAN einer Wohnung: immer mit Wohnung');
  assert.equal(vx.ohneWohnungErlaubt(true, { besitz: 'wohnung', besitzer_wohnung_id: null }), false, 'verwaist: zuerst übernimmt jemand');
  assert.equal(vx.ohneWohnungErlaubt(true, null), false, 'neues VXLAN braucht die Wohnung (Block, Router)');
  assert.equal(vx.ohneWohnungErlaubt(false, { besitz: 'technik' }), false);
  assert.equal(vx.ohneWohnungErlaubt(undefined, { besitz: 'technik' }), false);
  assert.equal(vx.ohneWohnungErlaubt('1', { besitz: 'technik' }), false, 'nur echtes true');
});

test('Punkt 3: Technik nur ausdrücklich (als_technik) und nur für Admins', () => {
  assert.equal(vx.alsTechnik(true, { als_technik: true }, {}), true);
  assert.equal(vx.alsTechnik(true, {}, { als_technik: '1' }), true);
  assert.equal(vx.alsTechnik(true, {}, {}), false, 'Admin in «Mein Zugang» handelt als Bewohner');
  assert.equal(vx.alsTechnik(true, { als_technik: 'true' }, {}), false, 'nur echtes true im Body');
  assert.equal(vx.alsTechnik(false, { als_technik: true }, { als_technik: '1' }), false);
});

test('N1: Ports von Router-Diensten nie als VXLAN- oder WireGuard-Port', () => {
  for (const p of [53, 67, 68, 123, 546, 547, 5678]) {
    assert.ok(vx.portGesperrt(p), p);
    assert.throws(() => vx.vxlanPruefen({ vni: 900, port: p, unterlage: 'klar', quelle: '100.64.99.5' }, { besitz: 'technik', clientVlan: 99 }), /Dienst des Routers/, String(p));
  }
  for (const p of [4789, 51820, 4790, 1024]) assert.equal(vx.portGesperrt(p), null, p);
  assert.equal(vx.naechsterFreierPort([], { unterlage: 'klar', port: 67 }), 69 + 1, '67, 68, 69 übersprungen');
});

test('Rest 2: gelöschte Wohnung - Gegenstellen in ihrem Block warten auf die Technik', () => {
  const g = [{ adresse: '100.64.99.92', freigabe: 'frei', zustimmung_wohnung_id: null, zustimmung_technik: false },
    { adresse: '100.64.99.31', freigabe: 'frei', zustimmung_wohnung_id: 56, zustimmung_technik: false },
    { adresse: '100.64.99.2', freigabe: 'frei', zustimmung_wohnung_id: null, zustimmung_technik: true }];
  assert.deepEqual(vx.gegenstellenImBlock(g, 9, 9).map(x => x.adresse), ['100.64.99.92']);
  assert.deepEqual(vx.wohnungWegGegenstellen(g, 9, 9).map(x => [x.adresse, x.freigabe, x.zustimmung_technik]), [['100.64.99.92', 'wartet', true]]);
  assert.deepEqual(vx.wohnungWegGegenstellen(g, 9, 4), []);
});

test('Hausblock geändert: Zuständigkeit je Gegenstelle neu, falsche Zustimmung wartet', () => {
  const g = [{ adresse: '100.64.99.92', freigabe: 'frei', zustimmung_wohnung_id: null, zustimmung_technik: false },
    { adresse: '100.64.99.31', freigabe: 'frei', zustimmung_wohnung_id: 56, zustimmung_technik: false }];
  // 57 hat jetzt Block .31 (Einheit 3), 56 den Block .92
  const neu = vx.zustimmungenNeuBewerten(g, { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon: a => ({ '100.64.99.92': 56, '100.64.99.31': 57 }[a] ?? null) });
  assert.deepEqual(neu.map(x => [x.adresse, x.freigabe, x.zustimmung_wohnung_id]), [['100.64.99.92', 'wartet', 56], ['100.64.99.31', 'frei', null]]);
  assert.deepEqual(vx.zustimmungenNeuBewerten(g, { besitz: 'wohnung', besitzerWohnungId: 57, wohnungVon: a => ({ '100.64.99.92': 57, '100.64.99.31': 56 }[a] ?? null) }), [], 'unverändert');
});

test('N4: Freigabe durch die Technik bleibt gekennzeichnet, Vermerk nur beim ersten Mal', () => {
  const wohnungVon = a => ({ '100.64.99.31': 56 }[a] ?? null);
  const t = vx.zustimmungenBestimmen([{ adresse: '100.64.99.31' }], { besitz: 'technik', wohnungVon, technik: true });
  assert.deepEqual([t.gegenstellen[0].durch_technik, t.gegenstellen[0].vermerken], [true, true]);
  const n = vx.zustimmungenBestimmen([{ adresse: '100.64.99.31' }], { besitz: 'technik', wohnungVon, technik: true, alt: t.gegenstellen });
  assert.deepEqual([n.gegenstellen[0].durch_technik, !!n.gegenstellen[0].vermerken], [true, false]);
});

test('N3: Abgleich je VXLAN nacheinander (Kette im Prozess und pg_advisory_lock), andere VXLANs parallel', async () => {
  const log = [];
  let verbindungen = 0;
  const pool = { async connect() { verbindungen++; return { async query(sql, p) { log.push(`${sql.split('(')[0]} ${p.join(',')}`); return { rows: [] }; }, release() { verbindungen--; } }; } };
  const reihe = [];
  const lauf = (id, name, ms) => vx.serialisiert(pool, id, async () => { reihe.push(`${name}+`); await new Promise(r => setTimeout(r, ms)); reihe.push(`${name}-`); return name; });
  const r = await Promise.all([lauf(5, 'A', 15), lauf(5, 'B', 1), lauf(6, 'C', 1)]);
  assert.deepEqual(r, ['A', 'B', 'C']);
  assert.ok(reihe.indexOf('A-') < reihe.indexOf('B+'), reihe.join(' '));
  assert.ok(reihe.indexOf('C-') < reihe.indexOf('A-'), 'anderes VXLAN wartet nicht');
  assert.ok(log.includes('SELECT pg_advisory_lock 4789,5') && log.includes('SELECT pg_advisory_unlock 4789,5'));
  // Fehler gibt Sperre und Verbindung frei
  await assert.rejects(vx.serialisiert(pool, 5, async () => { throw new Error('Router weg'); }), /Router weg/);
  assert.equal(await lauf(5, 'D', 1), 'D');
  assert.equal(verbindungen, 0);
});

test('Nachtrag 2: mehrere VXLANs sperren - aufsteigend, ohne Doppel, eine Abfrage', async () => {
  const log = [];
  const client = { async query(sql, p) { log.push([sql, p]); return { rows: p[0].map(id => ({ id })) }; } };
  assert.deepEqual(await vx.mehrereSperren(client, [7, '3', 7, 12, 'x']), [3, 7, 12]);
  assert.equal(log.length, 1);
  assert.match(log[0][0], /WHERE id = ANY\(\$1::int\[\]\) ORDER BY id FOR UPDATE/);
  assert.deepEqual(log[0][1], [[3, 7, 12]]);
  assert.deepEqual(await vx.mehrereSperren(client, []), []);
  assert.equal(log.length, 1, 'ohne IDs keine Abfrage');
});

test('Nachtrag 3: Quelle nach Blockwechsel - .n0 wenn frei, sonst angehalten', () => {
  const x = { id: 5, besitz: 'wohnung', besitzer_wohnung_id: 57, router_id: 7, quelle: '100.64.99.95', port: 51820, unterlage: 'wireguard' };
  assert.equal(vx.quelleNachBlockwechsel(x, BLOCK57), null, 'Quelle liegt im Block');
  assert.deepEqual(vx.quelleNachBlockwechsel(x, BLOCK56), { quelle: BLOCK56.adressen[0].ip });
  const belegt = [{ ip: BLOCK56.adressen[0].ip, belegt: true, name: 'Shelly' }];
  assert.match(vx.quelleNachBlockwechsel(x, BLOCK56, { belegung: belegt }).angehalten, /nicht frei/);
  const best = [{ id: 6, router_id: 7, quelle: BLOCK56.adressen[0].ip, port: 51820, unterlage: 'wireguard' }];
  assert.match(vx.quelleNachBlockwechsel(x, BLOCK56, { bestehende: best }).angehalten, /Port 51820/);
  assert.match(vx.quelleNachBlockwechsel(x, null).angehalten, /keinen Hausblock/);
  assert.equal(vx.quelleNachBlockwechsel({ ...x, besitz: 'technik', besitzer_wohnung_id: null }, BLOCK56), null);
  // angehalten: nichts auf den Router
  const netz = { id: 1, art: 'vxlan', vxlan_id: 5, vlan_id: 901, status: 'deployed', wohnung_id: 57, vxlan_innen: '13' };
  assert.equal(vx.aktiveNetze({ ...x, wohnungen: [] }, [netz]).length, 1);
  assert.deepEqual(vx.aktiveNetze({ ...x, angehalten: 'Quelle belegt' }, [netz]), []);
});

test('Nachtrag 4: Sperrliste mit Bandbreitentest, RADIUS-CoA und OpenVPN', () => {
  for (const p of [2000, 3799, 1194]) assert.ok(vx.portGesperrt(p), p);
});

test('Technik übernimmt ein angehaltenes VXLAN: Anhalten fällt nur weg, wenn die Quelle gültig ist', () => {
  // Besitzerin 57 hatte nach einem Blockwechsel die Quelle .31 (jetzt Block von 56)
  const x = { id: 5, besitzer_wohnung_id: 57, router_id: 7, quelle: '100.64.99.31', port: 51820, unterlage: 'wireguard', angehalten: 'x' };
  const wohnungVon = a => ({ '100.64.99.31': 56, '100.64.99.92': 57 }[a] ?? null);
  const ctx = { clientVlan: 99, routerEigene: ['100.64.99.9'], wohnungVon };
  assert.match(vx.anhaltenNachUebernahme(x, ctx).grund, /Hausblock einer anderen Wohnung/, 'nie eine Adresse von 56 wieder einschalten');
  // im Block der bisherigen Besitzerin (sie bleibt Teilnehmerin): gültig
  assert.deepEqual(vx.anhaltenNachUebernahme({ ...x, quelle: '100.64.99.92' }, ctx), { aufheben: true });
  // ausserhalb aller Blöcke, frei: gültig; reserviert, Router, Gateway oder Port belegt: nicht
  assert.deepEqual(vx.anhaltenNachUebernahme({ ...x, quelle: '100.64.99.5' }, ctx), { aufheben: true });
  assert.match(vx.anhaltenNachUebernahme({ ...x, quelle: '100.64.99.5' }, { ...ctx, belegtImHaus: ['100.64.99.5'] }).grund, /schon belegt/);
  assert.match(vx.anhaltenNachUebernahme({ ...x, quelle: '100.64.99.9' }, ctx).grund, /Adresse des Routers/);
  assert.match(vx.anhaltenNachUebernahme({ ...x, quelle: '100.64.99.1' }, ctx).grund, /keine Geräteadresse|nicht/);
  const best = [{ id: 6, router_id: 7, quelle: '100.64.99.6', port: 51820, unterlage: 'wireguard' }];
  assert.match(vx.anhaltenNachUebernahme({ ...x, quelle: '100.64.99.5' }, { ...ctx, bestehende: best }).grund, /WireGuard/);
});
