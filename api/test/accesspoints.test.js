// node --test api/test/accesspoints.test.js
// Rosenweg-Access-Points (lib/accesspoints.js, routes/accesspoints.js): Einmal-Code, Geräte-Token,
// Vorgabe für beide Betriebsarten, Sperren. Ohne Netz und ohne Datenbank: Speicher, wg-control,
// UniFi und Anmeldung sind Attrappen.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const ap = require('../lib/accesspoints');
const { accesspointsRouter } = require('../routes/accesspoints');

const PERSONEN = {
  technik: { email: 'tina@example.ch', name: 'Tina', groups: ['Technik'] },
  bewohner: { email: 'bea@example.ch', name: 'Bea', groups: ['r9-bewohner'] },
  praesident: { email: 'paul@example.ch', name: 'Paul', groups: ['praesident'], isAdmin: true },
};
function authAttrappe(req, res, next) {
  const t = String(req.headers.authorization || '').replace('Bearer ', '');
  if (!PERSONEN[t]) return res.status(401).json({ error: 'Nicht authentifiziert' });
  req.user = PERSONEN[t];
  next();
}

const SERVER_KEY = 'c2VydmVyc2VydmVyc2VydmVyc2VydmVyc2VydmVyc2U=';
const GERAET_KEY = 'Z2VyYWV0Z2VyYWV0Z2VyYWV0Z2VyYWV0Z2VyYWV0Z2U=';
const VORAB = 'dm9yYWJ2b3JhYnZvcmFidm9yYWJ2b3JhYnZvcmFidm8=';
const CONF = ['[Interface]', 'PrivateKey = <PRIVATER_SCHLUESSEL>', 'Address = 192.168.2.16/32, 192.168.2.17/32', 'DNS = 100.64.2.1', '',
  '[Peer]', `PublicKey = ${SERVER_KEY}`, `PresharedKey = ${VORAB}`, 'AllowedIPs = 192.168.2.0/24',
  'Endpoint = kooperation.example.ch:51830', 'PersistentKeepalive = 25', ''].join('\n');
const PPSK = [
  { vlan: 9, passwort: 'rk-clients-geheim', netz: 'RK-Clients' },
  { vlan: 19, passwort: 'rw9-clients-geheim', netz: 'RW9-Clients' },
  { vlan: 19, passwort: 'rw9-zweites-geheim', netz: 'RW9-Clients' },
  { vlan: 901, passwort: 'privates-netz-geheim', netz: 'Privat' },
];

function speicherAttrappe() {
  const zeilen = [];
  let naechste = 1;
  const kopie = (z) => (z ? JSON.parse(JSON.stringify(z)) : null);
  return {
    zeilen,
    async alle() { return zeilen.map(kopie); },
    async nachId(id) { return kopie(zeilen.find((z) => z.id === id)); },
    async nachToken(h) { return kopie(zeilen.find((z) => z.token_hash === h)); },
    async anlegen(z) { const neu = { id: naechste++, netze: [], ...z }; zeilen.push(neu); return kopie(neu); },
    async aendern(id, z) { const alt = zeilen.find((x) => x.id === id); if (!alt) return null; Object.assign(alt, z); return kopie(alt); },
    async codeEinloesen(h, jetzt) {
      const z = zeilen.find((x) => x.code_hash === h && new Date(x.code_ablauf) > jetzt && x.status !== 'gesperrt');
      if (!z) return null;
      z.code_hash = null;
      return kopie(z);
    },
    async entfernen(id) { const i = zeilen.findIndex((x) => x.id === id); if (i >= 0) zeilen.splice(i, 1); },
  };
}

/** Kleiner Server mit Attrappen; `opt` überschreibt einzelne davon. */
async function aufbau(opt = {}) {
  const speicher = speicherAttrappe();
  const protokoll = [];
  const wgRufe = [];
  const uhr = { jetzt: Date.parse('2026-12-13T12:00:00Z') };
  const app = express();
  app.use(express.json());
  app.use('/api/accesspoints', accesspointsRouter({
    speicher,
    authMiddleware: authAttrappe,
    absenderIp: () => '203.0.113.7',
    jetzt: () => uhr.jetzt,
    protokoll: async (req, e) => { protokoll.push({ ...e, wer: req.user?.email || null }); },
    ppskLaden: opt.ppskLaden || (async () => PPSK),
    wgControl: opt.wgControl || (async (methode, pfad, body) => {
      wgRufe.push({ methode, pfad, body });
      if (methode === 'POST') {
        return { id: 'peer-1', vlan: 9, assigned_ip: '192.168.2.16', netze: [{ ip: '192.168.2.17', vlan: 19 }], config: CONF };
      }
      return {};
    }),
    rateLimitGuard: opt.rateLimitGuard,
    vlansDynamisch: opt.vlansDynamisch,
    zertifikatFuer: opt.zertifikatFuer,
    zertifikatWiderrufen: opt.zertifikatWiderrufen,
  }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const basis = `http://127.0.0.1:${server.address().port}/api/accesspoints`;
  const ruf = async (methode, pfad, { als, body, token } = {}) => {
    const r = await fetch(basis + pfad, {
      method: methode,
      headers: { ...(als ? { Authorization: `Bearer ${als}` } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let daten = null;
    try { daten = await r.json(); } catch { daten = null; }
    return { status: r.status, daten };
  };
  return { speicher, protokoll, wgRufe, uhr, ruf, zu: () => new Promise((r) => server.close(r)) };
}

test('Code: Form, Hash unabhängig von Schreibweise, keine verwechselbaren Zeichen', () => {
  for (let i = 0; i < 200; i++) {
    const c = ap.neuerCode();
    assert.match(c, /^[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}$/);
    assert.ok(ap.codeOk(c));
  }
  assert.equal(ap.codeHash('abcd-efgh-jkmn'), ap.codeHash(' ABCD EFGH JKMN '));
  assert.notEqual(ap.codeHash('ABCD-EFGH-JKMN'), ap.codeHash('ABCD-EFGH-JKMP'));
  assert.equal(ap.codeOk('ABCD-EFGH'), false);
  assert.equal(ap.codeOk(null), false);
});

test('Token und Schlüssel: Form', () => {
  const t = ap.neuesToken();
  assert.ok(ap.istToken(t));
  assert.equal(ap.istToken('rw_app_' + 'x'.repeat(40)), false);
  assert.equal(ap.istToken('rw_ap_kurz'), false);
  assert.notEqual(ap.tokenHash(t), ap.tokenHash(ap.neuesToken()));
  assert.ok(ap.wgSchluesselOk(GERAET_KEY));
  assert.equal(ap.wgSchluesselOk('zu-kurz='), false);
  assert.equal(ap.wgSchluesselOk(`${GERAET_KEY}\nPostUp = boese`), false);
  assert.ok(ap.gleich('abc', 'abc'));
  assert.equal(ap.gleich('abc', 'abd'), false);
  assert.equal(ap.gleich('', ''), false);
});

test('Peer-Name: nur unbedenkliche Zeichen (steht bei wg-control in der wg0.conf)', () => {
  assert.equal(ap.peerName({ id: 7, name: 'Küche (Haus 9)\nPostUp = x' }), 'Access-Point 7 Kuche Haus 9PostUp  x');
  assert.doesNotMatch(ap.peerName({ id: 7, name: 'a\nb=c[d]' }), /[\n=\[\]]/);
});

test('tunnelAusConf: liest die Konfiguration von wg-control, nie «alles» in den Tunnel', () => {
  const t = ap.tunnelAusConf(CONF);
  assert.deepEqual(t, { server_schluessel: SERVER_KEY, vorab_schluessel: VORAB, endpunkt: 'kooperation.example.ch', port: 51830,
    erlaubt: ['192.168.2.0/24'], dns: '100.64.2.1' });
  assert.deepEqual(ap.tunnelAusConf(CONF.replace('AllowedIPs = 192.168.2.0/24', 'AllowedIPs = 0.0.0.0/0, ::/0, 100.64.0.0/16')).erlaubt, ['100.64.0.0/16']);
  // So antwortet wg-control ohne allowed_ips (Fehler 15.12.2026): nichts bleibt übrig -> Anmeldung muss scheitern
  assert.deepEqual(ap.tunnelAusConf(CONF.replace('AllowedIPs = 192.168.2.0/24', 'AllowedIPs = 0.0.0.0/0, ::/0')).erlaubt, []);
  assert.equal(ap.tunnelAusConf('Unsinn'), null);
  assert.equal(ap.tunnelAusConf(CONF.replace(SERVER_KEY, 'kaputt')), null);
});

test('ppskAusUnifi: nur «Rosenweg», nur gültige VLANs und Längen, mehrere je VLAN bleiben', () => {
  const netze = [{ _id: 'a', name: 'RK-Clients', vlan: 9 }, { _id: 'b', name: 'RW9-Clients', vlan: 19 }, { _id: 'c', name: 'Ohne VLAN' }];
  const wlan = [
    { name: 'Rosenweg-Guest', enabled: true, private_preshared_keys: [{ networkconf_id: 'a', password: 'gast-gast-gast' }] },
    { name: 'Rosenweg', enabled: true, private_preshared_keys: [
      { networkconf_id: 'b', password: 'rw9-clients-geheim' }, { networkconf_id: 'a', password: 'rk-clients-geheim' },
      { networkconf_id: 'b', password: 'rw9-zweites-geheim' }, { networkconf_id: 'c', password: 'ohne-vlan-geheim' },
      { networkconf_id: 'a', password: 'kurz' }, { networkconf_id: 'x', password: 'unbekanntes-netz' },
    ] },
  ];
  assert.deepEqual(ap.ppskAusUnifi(netze, wlan).map((p) => `${p.vlan}:${p.passwort}`),
    ['9:rk-clients-geheim', '19:rw9-clients-geheim', '19:rw9-zweites-geheim']);
  assert.deepEqual(ap.ppskAusUnifi(netze, [{ name: 'Rosenweg', enabled: false, private_preshared_keys: wlan[1].private_preshared_keys }]), []);
});

test('netzeAusPeer: VXLAN-Zugang (l2_vlans) hat eine Adresse für alle VLANs, alte Zugänge je VLAN eine', () => {
  assert.deepEqual(ap.netzeAusPeer({ vlan: 9, assigned_ip: '192.168.2.16', l2_vlans: [901, 9, 19] }),
    [{ vlan: 9, tunnel_ip: '192.168.2.16' }, { vlan: 19, tunnel_ip: '192.168.2.16' }, { vlan: 901, tunnel_ip: '192.168.2.16' }]);
  assert.deepEqual(ap.netzeAusPeer({ vlan: 9, assigned_ip: '192.168.2.16', netze: [{ ip: '192.168.2.17', vlan: 19 }] }),
    [{ vlan: 9, tunnel_ip: '192.168.2.16' }, { vlan: 19, tunnel_ip: '192.168.2.17' }]);
  assert.deepEqual(ap.netzeAusPeer({ vlan: 9, assigned_ip: 'kaputt', l2_vlans: [9] }), []);
});

test('Fester Name und Adresse: Label, Eindeutigkeit, freier Platz, Vorgabe', () => {
  assert.equal(ap.dnsLabel('Keller Haus 9 (Süd)'), 'keller-haus-9-sued');
  assert.equal(ap.dnsNameFuer({ id: 7, name: 'Testrouter' }, [{ id: 3, dns_name: 'testrouter.ap.rosenweg4303.ch' }]), 'testrouter-7.ap.rosenweg4303.ch');
  assert.equal(ap.freieEndziffer(['100.64.9.150', '100.64.9.174', '100.64.19.151'], [{ verwaltung_ip: 151 }]), 152);
  assert.equal(ap.freieEndziffer(Array.from({ length: 50 }, (_, i) => `100.64.9.${150 + i}`), []), null);
  assert.deepEqual(ap.verwaltungBauen({ verwaltung_ip: 151, dns_name: 'testrouter.ap.rosenweg4303.ch' }),
    { vlan: 9, adresse: '100.64.9.151/24', gateway: '100.64.9.1', adresse6: '2a02:16a:1400:12::151/64', name: 'testrouter.ap.rosenweg4303.ch' });
  assert.equal(ap.verwaltungBauen({ verwaltung_ip: 12, dns_name: 'x' }), null);
  const v = ap.vorgabeBauen({ name: 'T', modus: 'siedlung', anschluss: 'eth0', verwaltung_ip: 151, dns_name: 't.ap.rosenweg4303.ch' }, PPSK);
  assert.equal(v.verwaltung.adresse, '100.64.9.151/24');
});

test('abbildWahl: nur passendes Board, Vorkoster neuestes, andere freigegebenes, halten, jetzt', () => {
  const r = (k, s) => ({ kennung: k, sha256: s.repeat(64), groesse: 6160665, url: `https://github.com/Rosenweg/Website/releases/download/${k}/${k}-sysupgrade.bin` });
  const releases = [r('testrouter-20261215-bbbbbbb', 'b'), r('testrouter-20261214-aaaaaaa', 'a')];
  const frei = new Set(['testrouter-20261214-aaaaaaa']);
  const board = 'tplink,tl-wr902ac-v3';
  assert.equal(ap.abbildWahl({ board: 'anderes,geraet' }, releases, frei), null);
  assert.equal(ap.abbildWahl({ board, vorkoster: true }, releases, frei).kennung, 'testrouter-20261215-bbbbbbb');
  const normal = ap.abbildWahl({ board }, releases, frei);
  assert.equal(normal.kennung, 'testrouter-20261214-aaaaaaa');
  assert.equal(normal.nachts, true);
  assert.equal(ap.abbildWahl({ board, update_modus: 'halten' }, releases, frei), null);
  assert.equal(ap.abbildWahl({ board, update_modus: 'halten', update_jetzt: true }, releases, frei).nachts, false);
  assert.equal(ap.abbildWahl({ board }, releases, new Set()), null);
  assert.equal(ap.abbildWahl({ board, vorkoster: true }, [{ ...releases[0], sha256: 'kaputt' }], frei), null);
});

test('vorgabeBauen: Tunnel führt nur VLANs mit Tunnel-Adresse, Siedlung alle mit Passwort', () => {
  const tunnel = ap.vorgabeBauen({ name: 'Testrouter', modus: 'tunnel', netze: [{ vlan: 9, tunnel_ip: '192.168.2.16' }, { vlan: 19, tunnel_ip: '192.168.2.17' }],
    tunnel: { server_schluessel: SERVER_KEY, endpunkt: 'k.example.ch', port: 51830, erlaubt: ['100.64.0.0/16'], dns: '100.64.2.1' } }, PPSK);
  assert.deepEqual(tunnel.netze, [{ vlan: 9, tunnel_ip: '192.168.2.16' }, { vlan: 19, tunnel_ip: '192.168.2.17' }]);
  assert.deepEqual(tunnel.ppsk.map((p) => p.vlan), [9, 19, 19]);
  assert.equal(tunnel.tunnel.schluessel_datei, '/etc/rosenweg/tunnel.key');
  assert.equal('vorab_schluessel' in tunnel.tunnel, false, 'ohne ausdrückliche Angabe kein Vorab-Schlüssel');
  assert.equal('siedlung' in tunnel, false);
  assert.equal(JSON.stringify(tunnel).includes('RK-Clients'), false, 'Netznamen gehören nicht in die Vorgabe');

  const siedlung = ap.vorgabeBauen({ name: 'Keller 9', modus: 'siedlung', anschluss: 'eth0', netze: [] }, PPSK);
  assert.deepEqual(siedlung.netze, [{ vlan: 9 }, { vlan: 19 }, { vlan: 901 }]);
  assert.equal(siedlung.ppsk.length, 4);
  assert.deepEqual(siedlung.siedlung, { anschluss: 'eth0' });
  assert.equal('tunnel' in siedlung, false);
  assert.notEqual(ap.vorgabeHash(siedlung), ap.vorgabeHash(tunnel));
});

test('Technik-Routen: nur Gruppe technik, Eingaben werden geprüft', async () => {
  const a = await aufbau();
  try {
    assert.equal((await a.ruf('GET', '/')).status, 401);
    assert.equal((await a.ruf('GET', '/', { als: 'bewohner' })).status, 403);
    assert.equal((await a.ruf('POST', '/', { als: 'praesident', body: { name: 'Testrouter', modus: 'tunnel' } })).status, 403);
    assert.equal((await a.ruf('POST', '/', { als: 'technik', body: { name: 'x', modus: 'tunnel' } })).status, 400);
    assert.equal((await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'bruecke' } })).status, 400);
    assert.equal((await a.ruf('POST', '/', { als: 'technik', body: { name: 'Keller 9', modus: 'siedlung' } })).status, 400);
    assert.equal((await a.ruf('POST', '/', { als: 'technik', body: { name: 'Keller 9', modus: 'siedlung', anschluss: 'eth0; reboot' } })).status, 400);
    assert.equal(a.speicher.zeilen.length, 0);

    const r = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter Stefan', modus: 'tunnel' } });
    assert.equal(r.status, 201);
    assert.ok(ap.codeOk(r.daten.code));
    assert.equal(r.daten.accesspoint.status, 'wartet');
    assert.ok(r.daten.accesspoint.code_offen_bis);
    const zeile = a.speicher.zeilen[0];
    assert.equal(zeile.code_hash, ap.codeHash(r.daten.code));
    assert.equal(JSON.stringify(zeile).includes(ap.codeNormal(r.daten.code)), false, 'der Code selbst wird nicht gespeichert');
    assert.equal(a.protokoll[0].aktion, 'accesspoint-angelegt');
    assert.equal(a.protokoll[0].wer, 'tina@example.ch');

    const liste = await a.ruf('GET', '/', { als: 'technik' });
    assert.equal(liste.daten.accesspoints.length, 1);
    assert.equal(JSON.stringify(liste.daten).includes('hash'), false, 'die Liste zeigt keine Hashes');
  } finally { await a.zu(); }
});

test('Anmelden im Tunnelbetrieb: Code nur einmal, Tunnel als Sondergerät, Token nur als Hash', async () => {
  const a = await aufbau();
  try {
    const { daten: { code } } = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter Stefan', modus: 'tunnel' } });

    assert.equal((await a.ruf('POST', '/anmelden', { body: { code: 'ABCD-EFGH-JKMN', public_key: GERAET_KEY } })).status, 403);
    assert.equal((await a.ruf('POST', '/anmelden', { body: { code: 'zu kurz' } })).status, 400);

    const r = await a.ruf('POST', '/anmelden', { body: { code: code.toLowerCase().replace(/-/g, ' '), public_key: GERAET_KEY } });
    assert.equal(r.status, 200);
    assert.ok(ap.istToken(r.daten.token));
    assert.equal(r.daten.vorgabe.modus, 'tunnel');
    assert.deepEqual(r.daten.vorgabe.netze, [{ vlan: 9, tunnel_ip: '192.168.2.16' }, { vlan: 19, tunnel_ip: '192.168.2.17' }]);
    assert.deepEqual(r.daten.vorgabe.ppsk.map((p) => p.vlan), [9, 19, 19]);
    assert.equal(r.daten.vorgabe.tunnel.vorab_schluessel, VORAB, 'bei der Anmeldung kommt der Vorab-Schlüssel mit');
    assert.equal(r.daten.vorgabe.tunnel.server_schluessel, SERVER_KEY);

    assert.deepEqual(a.wgRufe, [{ methode: 'POST', pfad: '/peers', body: { name: 'Access-Point 1 Testrouter Stefan', public_key: GERAET_KEY, vlans: 'alle', allowed_ips: '192.168.2.0/24' } }]);
    const zeile = a.speicher.zeilen[0];
    assert.equal(zeile.status, 'aktiv');
    assert.equal(zeile.token_hash, ap.tokenHash(r.daten.token));
    assert.equal(zeile.wg_peer_id, 'peer-1');
    const gespeichert = JSON.stringify(zeile);
    assert.equal(gespeichert.includes(r.daten.token), false, 'das Token selbst wird nicht gespeichert');
    assert.equal(gespeichert.includes(VORAB), false, 'der Vorab-Schlüssel wird nicht gespeichert');
    assert.equal(gespeichert.includes('geheim'), false, 'WLAN-Passwörter werden nicht gespeichert');
    assert.equal(a.protokoll.at(-1).aktion, 'accesspoint-angemeldet');

    assert.equal((await a.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } })).status, 403, 'der Code gilt nur einmal');
  } finally { await a.zu(); }
});

test('Anmelden: abgelaufener Code, fehlender Schlüssel, Störung bei wg-control oder UniFi', async () => {
  const a = await aufbau();
  try {
    const neu = async () => (await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } })).daten.code;

    const alt = await neu();
    a.uhr.jetzt += ap.CODE_GUELTIG_MS + 1000;
    assert.equal((await a.ruf('POST', '/anmelden', { body: { code: alt, public_key: GERAET_KEY } })).status, 403);

    const ohne = await neu();
    assert.equal((await a.ruf('POST', '/anmelden', { body: { code: ohne } })).status, 400);
    assert.equal(a.wgRufe.length, 0, 'ohne gültigen Schlüssel entsteht kein Tunnel');
  } finally { await a.zu(); }

  const b = await aufbau({ wgControl: async () => { throw new Error('wg-control POST /peers -> 500'); } });
  try {
    const { daten: { code } } = await b.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } });
    const r = await b.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } });
    assert.equal(r.status, 502);
    assert.equal(JSON.stringify(r.daten).includes('500'), false, 'der Fehlertext von wg-control geht nicht nach aussen');
    assert.equal(b.speicher.zeilen[0].status, 'wartet');
  } finally { await b.zu(); }

  const rufe = [];
  const c = await aufbau({
    ppskLaden: async () => { throw new Error('unifi 503'); },
    wgControl: async (m, p) => { rufe.push(`${m} ${p}`); return m === 'POST' ? { id: 'peer-9', vlan: 9, assigned_ip: '192.168.2.16', config: CONF } : {}; },
  });
  try {
    const { daten: { code } } = await c.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } });
    assert.equal((await c.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } })).status, 503);
    assert.deepEqual(rufe, ['POST /peers', 'DELETE /peers/peer-9'], 'ohne Passwörter bleibt kein Tunnel zurück');
    assert.equal(c.speicher.zeilen[0].token_hash ?? null, null);
  } finally { await c.zu(); }
});

test('Siedlung: Anmeldung ohne Tunnel, alle VLANs mit Passwort', async () => {
  const a = await aufbau();
  try {
    const { daten: { code } } = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Keller Haus 9', modus: 'siedlung', anschluss: 'eth0' } });
    const r = await a.ruf('POST', '/anmelden', { body: { code } });
    assert.equal(r.status, 200);
    assert.equal(a.wgRufe.length, 0);
    assert.deepEqual(r.daten.vorgabe.netze, [{ vlan: 9 }, { vlan: 19 }, { vlan: 901 }]);
    assert.deepEqual(r.daten.vorgabe.siedlung, { anschluss: 'eth0' });
    assert.equal('tunnel' in r.daten.vorgabe, false);
  } finally { await a.zu(); }
});

test('Vorgabe abgleichen: nur mit gültigem Token, Protokoll nur bei Änderung, nie eine leere Liste', async () => {
  let ppsk = PPSK;
  let stoerung = false;
  const a = await aufbau({ ppskLaden: async () => { if (stoerung) throw new Error('unifi weg'); return ppsk; } });
  try {
    const { daten: { code } } = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } });
    const { daten: { token } } = await a.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } });

    assert.equal((await a.ruf('GET', '/vorgabe')).status, 401);
    assert.equal((await a.ruf('GET', '/vorgabe', { token: ap.neuesToken() })).status, 401);
    assert.equal((await a.ruf('GET', '/vorgabe', { als: 'technik' })).status, 401, 'ein Personen-Token ist kein Geräte-Token');

    const vorher = a.protokoll.length;
    const r1 = await a.ruf('GET', '/vorgabe', { token });
    assert.equal(r1.status, 200);
    assert.equal(r1.daten.geaendert, false);
    assert.equal('vorab_schluessel' in r1.daten.vorgabe.tunnel, false, 'beim Abgleich kommt der Vorab-Schlüssel nicht mehr mit');
    assert.equal(a.protokoll.length, vorher, 'unveränderte Auslieferung steht nicht im Protokoll');

    ppsk = PPSK.map((p) => (p.vlan === 9 ? { ...p, passwort: 'rk-clients-neu-geheim' } : p));
    const r2 = await a.ruf('GET', '/vorgabe', { token });
    assert.equal(r2.daten.geaendert, true);
    assert.equal(r2.daten.vorgabe.ppsk[0].passwort, 'rk-clients-neu-geheim');
    assert.equal(a.protokoll.at(-1).aktion, 'accesspoint-vorgabe-geaendert');
    assert.equal(a.protokoll.at(-1).detail.includes('geheim'), false, 'Passwörter stehen nie im Protokoll');

    stoerung = true;
    assert.equal((await a.ruf('GET', '/vorgabe', { token })).status, 503);
    stoerung = false;
    ppsk = [{ vlan: 901, passwort: 'privates-netz-geheim' }];
    assert.equal((await a.ruf('GET', '/vorgabe', { token })).status, 503, 'kein Passwort für die geführten Netze: lieber Fehler als leere Liste');
  } finally { await a.zu(); }
});

test('Sperren und Entfernen: Token sofort ungültig, Tunnel weg, Zeile bleibt bei Störung', async () => {
  const a = await aufbau();
  try {
    const { daten: { code, accesspoint } } = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } });
    const { daten: { token } } = await a.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } });
    assert.equal((await a.ruf('POST', `/${accesspoint.id}/sperren`, { als: 'bewohner' })).status, 403);

    const r = await a.ruf('POST', `/${accesspoint.id}/sperren`, { als: 'technik' });
    assert.equal(r.status, 200);
    assert.equal(r.daten.tunnel_entfernt, true);
    assert.match(r.daten.hinweis, /bleiben gültig/);
    assert.deepEqual(a.wgRufe.at(-1), { methode: 'DELETE', pfad: '/peers/peer-1', body: undefined });
    assert.equal((await a.ruf('GET', '/vorgabe', { token })).status, 401);
    assert.equal((await a.ruf('POST', `/${accesspoint.id}/code`, { als: 'technik' })).status, 409, 'gesperrt bleibt gesperrt');
    assert.equal((await a.ruf('POST', '/999/sperren', { als: 'technik' })).status, 404);
    assert.equal((await a.ruf('POST', '/abc/sperren', { als: 'technik' })).status, 404);

    assert.equal((await a.ruf('DELETE', `/${accesspoint.id}`, { als: 'technik' })).status, 200);
    assert.equal(a.speicher.zeilen.length, 0);
  } finally { await a.zu(); }

  const b = await aufbau({ wgControl: async (m) => { if (m === 'DELETE') throw new Error('weg'); return { id: 'peer-2', vlan: 9, assigned_ip: '192.168.2.16', config: CONF }; } });
  try {
    const { daten: { code, accesspoint } } = await b.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } });
    const { daten: { token } } = await b.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } });
    assert.equal((await b.ruf('DELETE', `/${accesspoint.id}`, { als: 'technik' })).status, 502);
    assert.equal(b.speicher.zeilen.length, 1, 'ohne entfernten Tunnel bleibt die Zeile');
    assert.equal(b.speicher.zeilen[0].wg_peer_id, 'peer-2');
    assert.equal((await b.ruf('GET', '/vorgabe', { token })).status, 401, 'das Token ist trotzdem sofort ungültig');
  } finally { await b.zu(); }
});

test('Neuer Code für ein angemeldetes Gerät: alter Tunnel wird ersetzt, altes Token gilt nicht mehr', async () => {
  const a = await aufbau();
  try {
    const { daten: { code, accesspoint } } = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } });
    const erst = (await a.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } })).daten.token;
    const { daten: { code: code2 } } = await a.ruf('POST', `/${accesspoint.id}/code`, { als: 'technik' });
    const zweit = (await a.ruf('POST', '/anmelden', { body: { code: code2, public_key: GERAET_KEY } })).daten.token;
    assert.deepEqual(a.wgRufe.map((r) => `${r.methode} ${r.pfad}`), ['POST /peers', 'DELETE /peers/peer-1', 'POST /peers']);
    assert.equal((await a.ruf('GET', '/vorgabe', { token: erst })).status, 401);
    assert.equal((await a.ruf('GET', '/vorgabe', { token: zweit })).status, 200);
  } finally { await a.zu(); }
});

test('Grenzen: Anmeldeversuche je Absender sind begrenzt', async () => {
  const zaehler = new Map();
  const a = await aufbau({ rateLimitGuard: (name, key, max) => {
    const k = `${name}:${key}`; const n = (zaehler.get(k) || 0) + 1; zaehler.set(k, n);
    return n > max ? { ok: false, retryAfter: 60 } : { ok: true };
  } });
  try {
    let letzter = null;
    for (let i = 0; i < 11; i++) letzter = await a.ruf('POST', '/anmelden', { body: { code: 'ABCD-EFGH-JKMN', public_key: GERAET_KEY } });
    assert.equal(letzter.status, 429);
  } finally { await a.zu(); }
});

test('IPv6-Präfix von VLAN 9 vom Gateway und Reservierungs-MAC', () => {
  assert.equal(ap.praefix64('2a02:16a:1400:12:abcd::5'), '2a02:16a:1400:12::');
  assert.equal(ap.praefix64('2A02:016a:1400:0012:1:2:3:4'), '2a02:16a:1400:12::');
  assert.equal(ap.praefix64('2a02:16a::1'), '2a02:16a:0:0::');
  assert.equal(ap.praefix64('fe80::1'), null);
  assert.equal(ap.praefix64('fd00::1'), null);
  assert.equal(ap.praefix64('kaputt'), null);
  const geraete = [
    { model: 'USW', network_table: undefined },
    { model: 'UDMPRO', network_table: [
      { vlan: 10, ip_subnet: '100.64.10.1/24', ipv6_subnets: ['2a02:16a:1400:13::1/64'] },
      { vlan: 9, ip_subnet: '100.64.9.1/24', ipv6_subnets: ['fd00::1/64', '2a02:16a:1400:12::1/56', '2a02:16a:1400:12::1/64'] },
    ] },
  ];
  assert.equal(ap.praefix6AusGateway(geraete), '2a02:16a:1400:12::');
  assert.equal(ap.praefix6AusGateway([]), null);
  assert.equal(ap.praefix6AusGateway([{ network_table: [{ vlan: 9, ip_subnet: '100.64.9.1/24', ipv6_subnets: [] }] }]), null);
  const sta = [
    { ip: '100.64.9.20', mac: 'aa:aa:aa:aa:aa:01' },
    { ip: '100.64.9.150', mac: 'bb:bb:bb:bb:bb:01' },
  ];
  const zeile = { id: 1, name: 'Testrouter', dns_name: 'testrouter', verwaltung_ip: 150, wg_peer_id: 'p1' };
  assert.equal(ap.verwaltungBauen(zeile, '2a02:16a:1400:77::').adresse6, '2a02:16a:1400:77::150/64');
  const l2 = [{ mac: 'bb:bb:bb:bb:bb:01', vlan: 9, peer_id: 'p1' }];
  assert.equal(ap.reservierungsMac(zeile, sta, l2), 'bb:bb:bb:bb:bb:01');
  // fremder Tunnel, falsches VLAN, nicht im Tunnel, zwei Geräte auf der Adresse, kein Peer: nie reservieren
  assert.equal(ap.reservierungsMac(zeile, sta, [{ ...l2[0], peer_id: 'p2' }]), null);
  assert.equal(ap.reservierungsMac(zeile, sta, [{ ...l2[0], vlan: 10 }]), null);
  assert.equal(ap.reservierungsMac(zeile, sta, []), null);
  assert.equal(ap.reservierungsMac(zeile, [...sta, { ip: '100.64.9.150', mac: 'cc:cc:cc:cc:cc:01' }], l2), null);
  assert.equal(ap.reservierungsMac({ ...zeile, wg_peer_id: null }, sta, l2), null);
});

test('Neue VLANs ohne neue Anmeldung: freigegebener Tunnel-AP folgt wg-control, Störung behält den Stand', async () => {
  let peer = { id: 'peer-1', vlan: 9, assigned_ip: '192.168.2.16', l2_vlans: [9, 19], config: CONF };
  let stoerung = false;
  const rufe = [];
  const a = await aufbau({
    vlansDynamisch: (z) => z.name === 'Testrouter',
    wgControl: async (methode, pfad, body) => {
      rufe.push(`${methode} ${pfad}${body && body.l2_alle !== undefined ? ' l2_alle=' + body.l2_alle : ''}`);
      if (stoerung && methode === 'GET') throw new Error('wg-control weg');
      if (methode === 'POST') return peer;
      if (methode === 'PATCH') { peer = { ...peer, l2_alle: true, l2_vlans: [9, 19, 29] }; return peer; }
      return peer;
    },
  });
  try {
    const { daten: { code } } = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } });
    const { daten: { token } } = await a.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } });
    assert.ok(rufe.includes('POST /peers l2_alle=true'), 'neue Anmeldung: Peer folgt der VLAN-Liste');

    const r = await a.ruf('GET', '/vorgabe', { token });
    assert.equal(r.status, 200);
    assert.ok(rufe.includes('PATCH /peers/peer-1 l2_alle=true'), 'alter Peer wird umgestellt');
    assert.deepEqual(a.speicher.zeilen[0].netze.map((n) => n.vlan), [9, 19, 29]);
    assert.deepEqual(r.daten.vorgabe.netze.map((n) => n.vlan), [9, 19, 29]);

    stoerung = true;
    const r2 = await a.ruf('GET', '/vorgabe', { token });
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.daten.vorgabe.netze.map((n) => n.vlan), [9, 19, 29], 'bei Störung bleibt der gespeicherte Stand');
  } finally { await a.zu(); }
});

test('Neue VLANs: nicht freigegebene APs bleiben bei ihrer Momentaufnahme', async () => {
  const rufe = [];
  const a = await aufbau({
    wgControl: async (methode, pfad, body) => {
      rufe.push(`${methode} ${pfad}`);
      return { id: 'peer-1', vlan: 9, assigned_ip: '192.168.2.16', l2_vlans: [9, 19], config: CONF, ...(body || {}) };
    },
  });
  try {
    const { daten: { code } } = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Haus 9', modus: 'tunnel' } });
    const { daten: { token } } = await a.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } });
    await a.ruf('GET', '/vorgabe', { token });
    assert.deepEqual(rufe, ['POST /peers'], 'kein GET/PATCH bei wg-control');
  } finally { await a.zu(); }
});

// ─── Zertifikat je Access Point (17.12.2026) ───
const apz = require('../lib/ap-zertifikat');

test('Zertifikat: neben der Vorgabe, ändert die Vorgabe nicht', async () => {
  let https = null;
  const a = await aufbau({ zertifikatFuer: async () => https });
  try {
    const { daten: { code } } = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } });
    const an = await a.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } });
    assert.equal(an.daten.https, null);
    const r1 = await a.ruf('GET', '/vorgabe', { token: an.daten.token });
    assert.equal(r1.daten.https, null);
    https = { name: 'testrouter.ap.rosenweg4303.ch', cert: '-----BEGIN CERTIFICATE-----x', key: '-----BEGIN PRIVATE KEY-----y' };
    const r2 = await a.ruf('GET', '/vorgabe', { token: an.daten.token });
    assert.deepEqual(r2.daten.https, https);
    assert.equal(r2.daten.geaendert, false, 'ein neues Zertifikat ist keine geänderte Vorgabe');
    assert.equal(JSON.stringify(r2.daten.vorgabe).includes('PRIVATE KEY'), false);
  } finally { await a.zu(); }
});

test('Zertifikat: wann erneuern, was das Gerät bekommt', () => {
  const jetzt = Date.parse('2026-12-17T12:00:00Z');
  const tag = 86400000;
  const name = 'testrouter1.ap.rosenweg4303.ch';
  const gut = { dns_name: name, cert_pem: 'C', key_pem: 'K', gueltig_bis: new Date(jetzt + 60 * tag) };
  assert.equal(apz.erneuernNoetig(null, name, jetzt), true);
  assert.equal(apz.erneuernNoetig(gut, name, jetzt), false);
  assert.equal(apz.erneuernNoetig({ ...gut, gueltig_bis: new Date(jetzt + 29 * tag) }, name, jetzt), true);
  assert.equal(apz.erneuernNoetig(gut, 'neu.ap.rosenweg4303.ch', jetzt), true, 'Name geändert');
  assert.equal(apz.erneuernNoetig(null, 'fremd.example.com', jetzt), false, 'nur *.ap.rosenweg4303.ch');
  assert.equal(apz.erneuernNoetig({ dns_name: name, fehler_am: new Date(jetzt - 3600000) }, name, jetzt), false, 'nach Fehler warten');
  assert.equal(apz.erneuernNoetig({ dns_name: name, fehler_am: new Date(jetzt - 7 * 3600000) }, name, jetzt), true);
  assert.deepEqual(apz.fuerGeraet(gut, name, jetzt), { name, cert: 'C', key: 'K' });
  assert.equal(apz.fuerGeraet(gut, 'anderer.ap.rosenweg4303.ch', jetzt), null);
  assert.equal(apz.fuerGeraet({ ...gut, gueltig_bis: new Date(jetzt - 1) }, name, jetzt), null, 'abgelaufen');
});

test('Zertifikat: Sperren und Entfernen widerrufen es, ein Fehler dabei hält nichts auf', async () => {
  const widerrufen = [];
  let fehlschlag = false;
  const a = await aufbau({ zertifikatWiderrufen: async (z) => { widerrufen.push(z.id); if (fehlschlag) throw new Error('LE weg'); } });
  try {
    const { daten: { accesspoint: { id }, code } } = await a.ruf('POST', '/', { als: 'technik', body: { name: 'Testrouter', modus: 'tunnel' } });
    await a.ruf('POST', '/anmelden', { body: { code, public_key: GERAET_KEY } });
    assert.equal((await a.ruf('POST', `/${id}/sperren`, { als: 'technik' })).status, 200);
    assert.deepEqual(widerrufen, [id]);
    fehlschlag = true;
    assert.equal((await a.ruf('DELETE', `/${id}`, { als: 'technik' })).status, 200);
    assert.deepEqual(widerrufen, [id, id]);
  } finally { await a.zu(); }
});

test('Zertifikat: widerrufen löscht den Eintrag, auch wenn Let\'s Encrypt scheitert', async () => {
  const abfragen = [];
  const pool = { query: async (sql, p) => {
    abfragen.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
    if (/SELECT \* FROM accesspoint_zertifikate/.test(sql)) return { rows: [{ ap_id: 5, cert_pem: 'C', key_pem: 'K', gueltig_bis: new Date(Date.now() + 86400000) }] };
    if (/SELECT key_pem, url FROM acme_konto/.test(sql)) return { rows: [{ key_pem: 'K', url: 'u' }] };
    return { rows: [] };
  } };
  let widerrufenMit = null;
  const acmeAttrappe = { directory: { letsencrypt: { production: 'x' } }, crypto: {},
    Client: class { async revokeCertificate(c, o) { widerrufenMit = [c, o]; throw new Error('LE weg'); } } };
  const z = apz.erstelleApZertifikate({ pool, acme: acmeAttrappe, txtSetzen: async () => {}, txtLoeschen: async () => {} });
  await assert.rejects(z.widerrufen(5), /LE weg/);
  assert.deepEqual(widerrufenMit, ['C', { reason: 1 }]);
  assert.ok(abfragen.some((q) => q.startsWith('DELETE FROM accesspoint_zertifikate')));
});
