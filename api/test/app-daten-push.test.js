// node --test api/test/app-daten-push.test.js — Meldung mit Eintraegen, Stand je Geraet, Nachfassen
// (lib/app-daten-push.js) ohne Postgres und ohne FCM.
const test = require('node:test');
const assert = require('node:assert/strict');
const { erstelle, nutzlast, FCM_BYTES } = require('../lib/app-daten-push');

const UHR = 'ch.rosenweg4303.clock';
const zeile = (id, version, daten = { zeit: 420 }) =>
  ({ art: 'wecker', schluessel: id, daten, geloescht: false, geaendert: 1000 + version, version });

function aufbau({ geraete, zeilen, aktiv = true }) {
  const gesendet = [];
  const abfragen = [];
  const pool = {
    query: async (sql, p = []) => {
      const marke = (sql.match(/\/\* push:([\w-]+) \*\//) || [])[1];
      abfragen.push({ marke, p });
      if (marke === 'ziele-stand') return { rows: geraete.filter(g => g.token !== p[2]) };
      if (marke === 'faellig') return { rows: geraete.filter(g => g.faellig) };
      if (marke === 'stand') return { rowCount: geraete.some(g => g.token === p[0]) ? 1 : 0 };
      return { rows: [], rowCount: 0 };
    },
  };
  const fcm = {
    aktiv: () => aktiv,
    senden: async (app, ziel, daten) => { gesendet.push({ token: ziel.token, daten }); return { ok: true, tot: ziel.token === 'tot' }; },
  };
  const broker = [];
  const zustellung = { melden: (m) => { broker.push(m); return true; } };
  const p = erstelle({
    pool, fcm, zustellung, log: { warn() {} },
    lesen: async (u, a, seit) => zeilen.filter(z => z.version > seit),
  });
  return { p, gesendet, broker, abfragen };
}

test('Nutzlast: mit Eintraegen, ohne wenn leer oder zu gross', () => {
  const e = [{ art: 'wecker', id: 'a', version: 5 }];
  const n = nutzlast({ app: UHR, version: 5, vorher: 4, person: 7, eintraege: e }, FCM_BYTES);
  assert.deepEqual(JSON.parse(n.eintraege), e);
  assert.equal(n.vorher, 4);
  assert.equal(n.person, 7);
  assert.deepEqual(nutzlast({ app: UHR, version: 5, vorher: 4, person: 7, eintraege: [] }, FCM_BYTES),
    { art: 'app-daten', app: UHR, version: 5 });
  const gross = [{ art: 'wecker', id: 'a', daten: { name: 'x'.repeat(5000) } }];
  assert.equal(nutzlast({ app: UHR, version: 5, vorher: 4, person: 7, eintraege: gross }, FCM_BYTES).eintraege, undefined);
});

test('Melden: je Geraet ab seinem Stand, ausloesendes Geraet ausgelassen, Broker nur diese Aenderung', async () => {
  const { p, gesendet, broker, abfragen } = aufbau({
    geraete: [{ token: 'selbst', stand: 4 }, { token: 'hinten', stand: 2 }, { token: 'neu', stand: null }],
    zeilen: [zeile('a', 3), zeile('b', 4), zeile('c', 5)],
  });
  assert.equal(await p.melden({ userId: 7, app: UHR, version: 5, ausser: 'selbst' }), 2);
  const nach = Object.fromEntries(gesendet.map(g => [g.token, g.daten]));
  assert.equal(nach.selbst, undefined);
  assert.equal(nach.hinten.vorher, 2);
  assert.deepEqual(JSON.parse(nach.hinten.eintraege).map(e => e.id), ['a', 'b', 'c']);
  assert.equal(nach.neu.vorher, 4);   // Stand unbekannt: nur diese Aenderung
  assert.deepEqual(JSON.parse(nach.neu.eintraege).map(e => e.id), ['c']);
  assert.equal(nach.neu.person, 7);
  assert.equal(broker.length, 1);
  assert.deepEqual(JSON.parse(broker[0].daten.eintraege).map(e => e.id), ['c']);
  assert.equal(broker[0].daten.vorher, 4);
  assert.ok(abfragen.some(a => a.marke === 'gemeldet'));
});

test('Melden: totes Token wird geloescht; ohne FCM nur der Broker', async () => {
  const a = aufbau({ geraete: [{ token: 'tot', stand: 4 }], zeilen: [zeile('c', 5)] });
  await a.p.melden({ userId: 7, app: UHR, version: 5 });
  assert.ok(a.abfragen.some(q => q.marke === 'tot' && q.p[0] === 'tot'));
  const b = aufbau({ geraete: [{ token: 'x', stand: 4 }], zeilen: [zeile('c', 5)], aktiv: false });
  assert.equal(await b.p.melden({ userId: 7, app: UHR, version: 5 }), 0);
  assert.equal(b.gesendet.length, 0);
  assert.equal(b.broker.length, 1);
});

test('Stand merken: nur mit Token; Nachfassen sendet ab dem Stand und zaehlt', async () => {
  const { p, gesendet, abfragen } = aufbau({
    geraete: [{ token: 'schlaeft', user_id: 7, app: UHR, stand: 3, version: 5, faellig: true }, { token: 'wach', stand: 5 }],
    zeilen: [zeile('b', 4), zeile('c', 5)],
  });
  assert.equal(await p.standMerken({ userId: 7, app: UHR, token: null, version: 5 }), 0);
  assert.equal(await p.standMerken({ userId: 7, app: UHR, token: 'wach', version: 5 }), 1);
  assert.equal(await p.nachfassen(), 1);
  assert.equal(gesendet.length, 1);
  assert.equal(gesendet[0].token, 'schlaeft');
  assert.equal(gesendet[0].daten.vorher, 3);
  assert.deepEqual(JSON.parse(gesendet[0].daten.eintraege).map(e => e.id), ['b', 'c']);
  assert.ok(abfragen.some(a => a.marke === 'nachgefasst' && a.p[0] === 'schlaeft'));
});

test('Nachfassen: Parameter in CASE tragen einen Typ (sonst: make_interval(mins => text) does not exist)', async () => {
  let sql = '';
  const pool = { query: async (q) => { if (/push:faellig/.test(q)) sql = q; return { rows: [], rowCount: 0 }; } };
  await erstelle({ pool, fcm: { aktiv: () => true, senden: async () => ({ ok: true }) }, lesen: async () => [] }).nachfassen();
  assert.match(sql, /THEN \$3::int ELSE \$4::int END/);
});
