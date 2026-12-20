// node --test api/test/routeros-apissl.test.js
// RouterOS-API über TLS (lib/routeros-apissl.js): Protokoll, Fingerabdruck-
// Prüfung vor dem Login, Zeitlimit, Pool und die Abbildung der REST-Aufrufe.
// Gegen die TLS-Attrappe (test/routeros-attrappe.js), keine echten Geräte.
const test = require('node:test');
const assert = require('node:assert/strict');
const ros = require('../lib/routeros-apissl');
const konten = require('../lib/routeros-konten');
const { starteAttrappe, ohneOpenssl } = require('./routeros-attrappe');

const testA = (name, fn) => test(name, { skip: ohneOpenssl() }, fn);

async function mit(fn, opts = {}) {
  const a = await starteAttrappe({
    menues: {
      '/interface/vlan': [
        { '.id': '*1', name: 'v99', 'vlan-id': '99', interface: 'sfp8', disabled: 'false', comment: 'rosenweg: VLAN 99' },
        { '.id': '*2', name: 'v8', 'vlan-id': '8', interface: 'sfp8', disabled: 'true' },
        { '.id': '*3', name: 'v9', 'vlan-id': '9', interface: 'sfp1', disabled: 'false' },
      ],
      '/interface/wireguard': [{ '.id': '*A', name: 'wg1', 'private-key': 'GEHEIM', 'public-key': 'oeffentlich', 'listen-port': '13231' }],
      '/ip/service': [{ '.id': '*S1', name: 'api-ssl', port: '8729', disabled: 'false', certificate: 'api-ssl' }],
      '/interface/bridge/filter': [{ '.id': '*F1', chain: 'forward', action: 'drop' }],
      '/user': [{ '.id': '*U1', name: 'admin', group: 'full', comment: 'system default user', disabled: 'false' }],
      '/user/ssh-keys': [],
      '/system/script': [],
    },
    einzel: { '/system/resource': { 'board-name': 'CRS309-1G-8S+', version: '7.22 (stable)' } },
    konten: { 'rosenweg-api': 'geheim', 'rosenweg-konten': 'k-geheim' },
    ...opts,
  });
  const pool = ros.erstellePool({ leerlaufMs: 50 });
  const ziel = { host: '127.0.0.1', port: a.port, fingerabdruck: a.fingerabdruck, user: 'rosenweg-api', passwort: 'geheim' };
  try { await fn({ a, z: a.z, pool, ziel, rest: (m, p, b, o = {}) => ros.restAnfrage({ ...ziel, ...o.ziel }, m, p, b, { pool, timeoutMs: o.timeoutMs || 2000 }) }); }
  finally { pool.leeren(); await a.schliessen(); }
}

// ---- Protokoll ----

test('Wortlängen: alle Grenzen laut Doku, hin und zurück', () => {
  const faelle = [[0, 1], [0x7F, 1], [0x80, 2], [0x3FFF, 2], [0x4000, 3], [0x1FFFFF, 3], [0x200000, 4], [0xFFFFFFF, 4], [0x10000000, 5], [0xFFFFFFFF, 5]];
  for (const [n, bytes] of faelle) {
    const k = ros.laengeKodieren(n);
    assert.equal(k.length, bytes, `Länge ${n}`);
    assert.deepEqual(ros.laengeLesen(k), { laenge: n, kopf: bytes });
  }
  assert.deepEqual([...ros.laengeKodieren(0x80)], [0x80, 0x80]);
  assert.deepEqual([...ros.laengeKodieren(0x4000)], [0xC0, 0x40, 0x00]);
  assert.deepEqual([...ros.laengeKodieren(0x10000000)], [0xF0, 0x10, 0, 0, 0]);
  assert.equal(ros.laengeLesen(Buffer.from([0x80])), null, 'unvollständig');
  assert.throws(() => ros.laengeLesen(Buffer.from([0xF8])), /Steuerbyte/);
});

test('Sätze: auch Byte für Byte und mit langen Wörtern (UTF-8)', () => {
  const lang = 'ä'.repeat(300);
  const roh = Buffer.concat([ros.satzKodieren(['!re', '=name=v99', `=comment=${lang}`, '.tag=7']), ros.satzKodieren(['!done', '.tag=7'])]);
  const leser = new ros.SatzLeser();
  const saetze = [];
  for (const b of roh) saetze.push(...leser.futtern(Buffer.from([b])));
  assert.equal(saetze.length, 2);
  const r = ros.antwortLesen(saetze[0]);
  assert.deepEqual(r, { typ: '!re', attr: { name: 'v99', comment: lang }, tag: '7', text: [] });
  // Wert mit Gleichheitszeichen und leerer Wert
  assert.deepEqual(ros.antwortLesen(['!re', '=name=a=b', '=comment=']).attr, { name: 'a=b', comment: '' });
});

test('Fingerabdruck: Schreibweisen normalisiert, Ungültiges null', () => {
  const hex = 'ab'.repeat(32);
  assert.equal(ros.fingerabdruckNorm(hex.toUpperCase()), hex);
  assert.equal(ros.fingerabdruckNorm('AB:'.repeat(31) + 'AB'), hex);
  assert.equal(ros.fingerabdruckNorm(`sha256:${hex}`), hex);
  assert.equal(ros.fingerabdruckNorm('abc'), null);
  assert.equal(ros.fingerabdruckNorm(''), null);
  assert.equal(ros.fingerabdruckNorm(null), null);
  assert.equal(ros.fingerabdruckPruefen(hex, { fingerprint256: 'AB:'.repeat(31) + 'AB' }), undefined);
  assert.match(ros.fingerabdruckPruefen(hex, { fingerprint256: 'CD:'.repeat(31) + 'CD' }).message, /stimmt nicht/);
});

// ---- TLS und Anmeldung ----

testA('richtiger Fingerabdruck (auch klein ohne Doppelpunkte): Login, print mit mehreren !re', async () => {
  await mit(async ({ z, rest, a }) => {
    const fpKlein = a.fingerabdruck.replace(/:/g, '').toLowerCase();
    const l = await rest('GET', '/interface/vlan', undefined, { ziel: { fingerabdruck: fpKlein } });
    assert.equal(l.length, 3);
    assert.deepEqual(l[0], { '.id': '*1', name: 'v99', 'vlan-id': '99', interface: 'sfp8', disabled: 'false', comment: 'rosenweg: VLAN 99' });
    assert.deepEqual(z.logins, [{ name: 'rosenweg-api', password: 'geheim' }]);
  });
});

testA('falscher Fingerabdruck: Abbruch vor dem Login, kein Byte (und kein Passwort) gesendet', async () => {
  await mit(async ({ z, rest }) => {
    await assert.rejects(rest('GET', '/interface/vlan', undefined, { ziel: { fingerabdruck: 'cd'.repeat(32) } }), /Fingerabdruck stimmt nicht/);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(z.bytes, 0, 'nach dem Handshake darf nichts gesendet worden sein');
    assert.deepEqual(z.logins, []);
    assert.deepEqual(z.log, []);
  });
});

testA('fehlender oder kaputter Fingerabdruck: gar keine Verbindung', async () => {
  await mit(async ({ z, rest }) => {
    for (const fp of [null, '', 'abc']) {
      await assert.rejects(rest('GET', '/interface/vlan', undefined, { ziel: { fingerabdruck: fp } }), /kein gültiger Zertifikats-Fingerabdruck/);
    }
    assert.equal(z.verbindungen, 0);
  });
});

testA('falsches Passwort: Anmeldung abgelehnt, Verbindung verworfen', async () => {
  await mit(async ({ rest, pool }) => {
    await assert.rejects(rest('GET', '/interface/vlan', undefined, { ziel: { passwort: 'falsch' } }), /Anmeldung abgelehnt: invalid user name or password/);
    assert.equal(pool.groesse(), 0);
  });
});

testA('Zeitlimit: Fehler, Verbindung verworfen, nächste Anfrage verbindet neu', async () => {
  await mit(async ({ z, rest, pool }) => {
    await assert.rejects(rest('GET', '/langsam', undefined, { timeoutMs: 150 }), /Zeitlimit 150 ms überschritten/);
    assert.equal(pool.groesse(), 0);
    assert.equal((await rest('GET', '/system/resource')).version, '7.22 (stable)');
    assert.equal(z.verbindungen, 2);
  });
});

testA('Pool: gleichzeitige Befehle über eine Verbindung, nach Ruhe geschlossen', async () => {
  await mit(async ({ z, rest, pool }) => {
    await Promise.all([rest('GET', '/interface/vlan'), rest('GET', '/ip/service'), rest('GET', '/system/resource')]);
    assert.equal(z.verbindungen, 1);
    assert.equal(z.logins.length, 1);
    await new Promise(r => setTimeout(r, 120)); // leerlaufMs 50
    assert.equal(pool.groesse(), 0);
    await rest('GET', '/interface/vlan');
    assert.equal(z.verbindungen, 2);
  });
});

testA('Gerät schliesst die Verbindung: nächste Anfrage verbindet neu', async () => {
  await mit(async ({ z, rest, a }) => {
    await rest('GET', '/interface/vlan');
    await a.schliessenVerbindungen();
    await new Promise(r => setTimeout(r, 30));
    await rest('GET', '/interface/vlan');
    assert.equal(z.verbindungen, 2);
  });
});

// ---- Abbildung REST -> API ----

test('restZuApi: jede genutzte REST-Form', () => {
  const f = (m, p, b) => ros.restZuApi(m, p, b);
  assert.deepEqual(f('GET', '/interface/vlan'), { woerter: ['/interface/vlan/print'], form: 'liste' });
  assert.deepEqual(f('GET', '/system/resource'), { woerter: ['/system/resource/print'], form: 'eins' });
  assert.deepEqual(f('GET', '/system/routerboard'), { woerter: ['/system/routerboard/print'], form: 'eins' });
  assert.deepEqual(f('GET', '/interface/vlan/*1A'), { woerter: ['/interface/vlan/print', '?.id=*1A'], form: 'einsMitId' });
  assert.deepEqual(f('GET', '/ip/service?.proplist=name,port,disabled'), { woerter: ['/ip/service/print', '=.proplist=name,port,disabled'], form: 'liste' });
  assert.deepEqual(f('GET', '/interface/wireguard?.proplist=.id,name,comment,listen-port,mtu,public-key').woerter,
    ['/interface/wireguard/print', '=.proplist=.id,name,comment,listen-port,mtu,public-key']);
  assert.deepEqual(f('GET', '/interface/vlan?interface=sfp8&disabled=false').woerter, ['/interface/vlan/print', '?interface=sfp8', '?disabled=false']);
  assert.deepEqual(f('PUT', '/interface/bridge/filter', { chain: 'forward', action: 'accept', 'place-before': '*5', disabled: false, 'vlan-id': 99 }),
    { woerter: ['/interface/bridge/filter/add', '=chain=forward', '=action=accept', '=place-before=*5', '=disabled=false', '=vlan-id=99'], form: 'neu' });
  // encodeURIComponent der Aufrufer wird zurückgenommen
  assert.deepEqual(f('PATCH', `/interface/bridge/port/${encodeURIComponent('*C1')}`, { bridge: 'RW9-Clients', comment: '' }),
    { woerter: ['/interface/bridge/port/set', '=.id=*C1', '=bridge=RW9-Clients', '=comment='], form: 'leer' });
  assert.deepEqual(f('DELETE', '/user/ssh-keys/*9'), { woerter: ['/user/ssh-keys/remove', '=.id=*9'], form: 'leer' });
  assert.deepEqual(f('POST', '/system/script/run', { '.id': '*1' }), { woerter: ['/system/script/run', '=.id=*1'], form: 'befehl' });
  assert.throws(() => f('PATCH', '/user', {}), /ID fehlt/);
  assert.throws(() => f('HEAD', '/user'), /nicht unterstützt/);
  assert.throws(() => f('PUT', '/x', { a: { b: 1 } }), /verschachtelt/);
  assert.throws(() => f('GET', '/'), /ungültig/);
});

testA('Adapter gegen die Attrappe: Antworten in REST-Form', async () => {
  await mit(async ({ z, rest }) => {
    // GET Einzelmenü -> Objekt
    assert.deepEqual(await rest('GET', '/system/resource'), { 'board-name': 'CRS309-1G-8S+', version: '7.22 (stable)' });
    // GET mit .proplist: privater Schlüssel kommt nicht mit
    const wg = await rest('GET', '/interface/wireguard?.proplist=.id,name,comment,listen-port,mtu,public-key');
    assert.deepEqual(wg, [{ '.id': '*A', name: 'wg1', 'public-key': 'oeffentlich', 'listen-port': '13231' }]);
    assert.deepEqual(await rest('GET', '/ip/service?.proplist=name,port,disabled'), [{ name: 'api-ssl', port: '8729', disabled: 'false' }]);
    // GET mit Abfrage, GET leer (!empty), GET je ID
    assert.deepEqual((await rest('GET', '/interface/vlan?interface=sfp8')).map(v => v.name), ['v99', 'v8']);
    assert.deepEqual(await rest('GET', '/user/ssh-keys'), []);
    assert.equal((await rest('GET', '/interface/vlan/*2')).name, 'v8');
    await assert.rejects(rest('GET', '/interface/vlan/*99'), /no such item/);
    // PUT -> {.id}, mit place-before
    const neu = await rest('PUT', '/interface/bridge/filter', { chain: 'forward', action: 'accept', 'place-before': '*F1' });
    assert.match(neu['.id'], /^\*[0-9A-F]+$/);
    assert.equal(z.menues['/interface/bridge/filter'][0]['.id'], neu['.id']);
    // PATCH, DELETE -> null
    assert.equal(await rest('PATCH', `/interface/vlan/${encodeURIComponent('*2')}`, { disabled: 'false' }), null);
    assert.equal(z.menues['/interface/vlan'][1].disabled, 'false');
    assert.equal(await rest('DELETE', '/interface/vlan/*3'), null);
    assert.equal(z.menues['/interface/vlan'].length, 2);
    // !trap -> Fehler mit Meldung
    await assert.rejects(rest('DELETE', '/interface/vlan/*3'), e => e.art === 'trap' && /no such item/.test(e.message) && e.kategorie === 1);
    await assert.rejects(rest('GET', '/gibts/nicht'), e => e.art === 'trap' && e.kategorie === 0);
    // nach einem !trap bleibt die Verbindung nutzbar
    assert.equal((await rest('GET', '/interface/vlan')).length, 2);
    assert.equal(z.verbindungen, 1);
  });
});

testA('Adapter: Antwort ohne !empty (ältere RouterOS) ergibt auch eine leere Liste', async () => {
  await mit(async ({ rest }) => {
    assert.deepEqual(await rest('GET', '/user/ssh-keys'), []);
  }, { leerAntwort: false });
});

// ---- Konten-Abgleich (routeros-konten.restClient) ----

testA('routeros-konten: restClient mit eigenem Konto, alle Aufrufe des Abgleichs', async () => {
  await mit(async ({ z, a, pool }) => {
    const sw = { name: 'r9-wohnungen', host: '127.0.0.1', port: a.port, fingerabdruck: a.fingerabdruck };
    const rest = konten.restClient(sw, { user: 'rosenweg-konten', passwort: 'k-geheim', pool });
    const ED = 'AAAAC3NzaC1lZDI1NTE5AAAAIB7m5l0J0p8c2mA5xNqVb7o1o0vS3Zq3bq6eGg3r8Y2a';
    const erg = await konten.ausfuehren(rest, [
      { art: 'benutzer-anlegen', login: 'a.b' },
      { art: 'schluessel-dazu', login: 'a.b', zeile: `ssh-ed25519 ${ED}` },
    ], { zufall: () => 'pw' });
    assert.ok(erg.every(x => x.ok), JSON.stringify(erg));
    const benutzer = await rest('GET', '/user');
    const ab = benutzer.find(u => u.name === 'a.b');
    assert.deepEqual([ab.group, ab.password, ab.comment], ['full', 'pw', 'rw-verwaltet: aus der Zugriffsmatrix (Kern-API)']);
    const keys = await rest('GET', '/user/ssh-keys');
    assert.equal(keys[0].key, `ssh-ed25519 ${ED}`);
    const erg2 = await konten.ausfuehren(rest, [
      { art: 'benutzer-sperren', login: 'a.b', id: ab['.id'] },
      { art: 'schluessel-weg', login: 'a.b', id: keys[0]['.id'] },
      { art: 'benutzer-aktivieren', login: 'x', id: '*FFFF' },
    ]);
    assert.deepEqual(erg2.map(x => x.ok), [true, true, false]);
    assert.match(erg2[2].fehler, /^PATCH \/user\/\*FFFF -> no such item/);
    assert.equal(z.menues['/user'].find(u => u.name === 'a.b').disabled, 'true');
    assert.deepEqual(z.menues['/user/ssh-keys'], []);
    assert.deepEqual(z.logins.map(l => l.name), ['rosenweg-konten']);
    // ohne Fingerabdruck: nicht angesprochen
    const ohne = konten.restClient({ ...sw, fingerabdruck: null }, { user: 'rosenweg-konten', passwort: 'k-geheim', pool });
    await assert.rejects(ohne('GET', '/user'), /kein gültiger Zertifikats-Fingerabdruck/);
    assert.equal(z.verbindungen, 1);
  });
});
