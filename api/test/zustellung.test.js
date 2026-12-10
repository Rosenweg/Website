// node --test api/test/zustellung.test.js — Zustellung ohne FCM (lib/zustellung.js), ohne Broker/Postgres
const test = require('node:test');
const assert = require('node:assert/strict');
const z = require('../lib/zustellung');

const UHR = 'ch.rosenweg4303.clock';

test('thema: je Person und App', () => {
  assert.equal(z.thema(42, UHR), 'zustellung/42/ch.rosenweg4303.clock');
});

test('zugriff: nur lesen, nur eigenes Thema und Krise', () => {
  const zeile = { zustellung: 'zustellung/42/ch.rosenweg4303.clock' };
  assert.equal(z.zugriff(zeile, 'zustellung/42/ch.rosenweg4303.clock', 4), true);
  assert.equal(z.zugriff(zeile, 'zustellung/42/ch.rosenweg4303.clock', 1), true);
  assert.equal(z.zugriff(zeile, 'sys/crisis', 1), true);
  assert.equal(z.zugriff(zeile, 'zustellung/42/ch.rosenweg4303.clock', 2), false);
  assert.equal(z.zugriff(zeile, 'zustellung/43/ch.rosenweg4303.clock', 1), false);
  assert.equal(z.zugriff(zeile, 'zustellung/42/#', 4), false);
  assert.equal(z.zugriff(zeile, 'zustellung/42/ch.rosenweg4303.notes', 1), false);
  assert.equal(z.zugriff(zeile, 'energy/r9/strom', 1), false);
  assert.equal(z.zugriff(null, 'sys/crisis', 1), false);
});

test('melden: retained QoS 1, ohne persoenliche Inhalte', () => {
  const gesendet = [];
  const s = z.erstelle({ pool: {}, publish: (t, p, o) => gesendet.push({ t, p: JSON.parse(p), o }) });
  assert.equal(s.melden({ userId: 7, app: UHR, version: 12 }), true);
  assert.deepEqual(gesendet, [{ t: 'zustellung/7/ch.rosenweg4303.clock',
    p: { art: 'app-daten', app: UHR, version: 12 }, o: { qos: 1, retain: true } }]);
});

test('melden: Broker fehlt -> nur Log', () => {
  const s = z.erstelle({ pool: {}, publish: () => { throw new Error('MQTT nicht konfiguriert'); }, log: { warn() {} } });
  assert.equal(s.melden({ userId: 7, app: UHR, version: 1 }), false);
});

test('zugang: rwzu-Benutzer, Thema in der Zeile, kurze Laufzeit mit Karte', async () => {
  const aufrufe = [];
  const pool = { query: async (sql, p) => { aufrufe.push({ sql, p }); return { rows: [] }; } };
  const s = z.erstelle({ pool });
  const a = await s.zugang({ userId: 42, email: 'A@B.ch', app: UHR, karte: true });
  assert.match(a.username, /^rwzu-[0-9a-f]{24}$/);
  assert.match(a.password, /^rwmqtt_/);
  assert.deepEqual(a.themen, ['zustellung/42/ch.rosenweg4303.clock', 'sys/crisis']);
  assert.equal(a.expires_in, 1800);
  const ins = aufrufe.find(x => x.sql.includes('zustellung:zugang'));
  assert.equal(ins.p[2], 'a@b.ch');
  assert.equal(ins.p[4], 'zustellung/42/ch.rosenweg4303.clock');
  assert.notEqual(ins.p[0], a.password);   // nur der Hash
  assert.equal(z.istZustellung(a.username), true);
  assert.equal(z.istZustellung('rwweb-1'), false);
});

test('zeile: nur gültige Tokens aktiver Personen (getuser und aclcheck)', async () => {
  const aufrufe = [];
  const pool = { query: async (sql, p) => { aufrufe.push({ sql, p }); return { rows: [] }; } };
  const s = z.erstelle({ pool });
  assert.equal(await s.zeile('rwweb-abc'), null);           // kein rwzu: gar nicht nachsehen
  assert.equal(aufrufe.length, 0);
  assert.equal(await s.zeile('rwzu-abc'), null);            // Person fehlt/inaktiv -> keine Zeile
  const q = aufrufe.find(x => x.sql.includes('zustellung:zeile')).sql;
  assert.match(q, /JOIN users u ON u\.id = /);
  assert.match(q, /u\.active IS NOT FALSE/);
  assert.match(q, /expires_at > NOW\(\)/);
  assert.equal(z.zugriff(null, 'zustellung/42/ch.rosenweg4303.clock', 1), false);
});

test('widerrufen: rwzu-Tokens der Person löschen', async () => {
  const aufrufe = [];
  const pool = { query: async (sql, p) => { aufrufe.push({ sql, p }); return { rows: [], rowCount: 2 }; } };
  const s = z.erstelle({ pool });
  assert.equal(await s.widerrufen(42), 2);
  const d = aufrufe.find(x => x.sql.includes('zustellung:widerrufen'));
  assert.deepEqual(d.p, ['zustellung/42/%']);
  assert.match(d.sql, /username LIKE 'rwzu-%'/);
});

test('server.js: getuser und aclcheck prüfen rwzu über zeile(), Deaktivieren widerruft', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /istZustellung\(username\)\) \{\n\s+return res\.status\(\(await zustellung\.zeile\(username\)\) \? 200 : 403\)/);
  assert.match(src, /zustellungLib\.zugriff\(await zustellung\.zeile\(username\), topic, acc\)/);
  assert.equal((src.match(/zustellung\.widerrufen\(u\.id\)/g) || []).length, 2);
});
