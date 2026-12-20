// node --test api/test/zugriffe.test.js — Datei-Zugriffe (docs/plans/zugriffsprotokolle.md, Welle 1):
// Dienst-Token je Server, Grenzen, strenge Felder, ein INSERT für den ganzen Stapel,
// Konto → user_id über users.username. Ohne Datenbank: der Pool ist eine Attrappe.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN_106 = 'a'.repeat(32);
const TOKEN_104 = 'b'.repeat(32);
process.env.ZUGRIFF_SAMMLER_TOKENS = `fs-106:${TOKEN_106}, nextcloud-104:${TOKEN_104},kaputt,x:kurz`;

// ─── Pool-Attrappe ──────────────────────────────────────────────────
const abfragen = [];
const pool = {
  async query(sql, p = []) {
    abfragen.push({ sql, p });
    if (/FROM users/.test(sql)) return { rows: p[0].includes('anna.muster') ? [{ konto: 'anna.muster', id: 42 }] : [] };
    if (/^INSERT INTO datei_zugriffe/.test(sql)) return { rowCount: (sql.match(/\(\$/g) || []).length };
    return { rows: [] };
  },
};
const reg = (modul, exports) => { const pfad = require.resolve(modul); require.cache[pfad] = { id: pfad, filename: pfad, loaded: true, exports }; };
reg('../lib/db', { pool });
const zugriffe = require('../routes/zugriffe');

// ─── Server wie in server.js: Router vor dem globalen express.json() ─
const express = require('express');
const app = express();
app.use('/api/intern/zugriffe', zugriffe);
app.use(express.json({ limit: '10mb' }));
let server; let url;
test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}/api/intern/zugriffe`;
});
test.after(() => server.close());

const senden = async (body, token = TOKEN_106, roh) => {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(url, { method: 'POST', headers, body: roh ?? JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const eintrag = (x = {}) => ({ zeit: '2026-12-20T10:00:00Z', quelle: 'samba', konto: 'anna.muster', ip: '10.9.2.15', aktion: 'geaendert', freigabe: 'dokumente', pfad: 'Haus 9/Protokoll.docx', anzahl: 3, ...x });

test('Token fehlt oder falsch → 401, nichts geschrieben', async () => {
  abfragen.length = 0;
  assert.equal((await senden({ eintraege: [eintrag()] }, null)).status, 401);
  assert.equal((await senden({ eintraege: [eintrag()] }, 'falsch-falsch-falsch-falsch')).status, 401);
  assert.equal((await senden({ eintraege: [eintrag()] }, 'kurz')).status, 401, 'zu kurzes Token aus der Liste zählt nicht');
  assert.equal(abfragen.length, 0);
});

test('Tokens: server:token, ungültige Teile verworfen, Server aus dem Token', () => {
  const l = zugriffe.tokensLesen();
  assert.deepEqual(l.map((t) => t.server), ['fs-106', 'nextcloud-104']);
  assert.equal(zugriffe.serverZuToken(TOKEN_104, l), 'nextcloud-104');
  assert.equal(zugriffe.serverZuToken('', l), null);
  assert.deepEqual(zugriffe.tokensLesen(''), []);
});

test('zu viele Einträge → 413', async () => {
  const r = await senden({ eintraege: Array.from({ length: zugriffe.MAX_EINTRAEGE + 1 }, () => eintrag()) });
  assert.equal(r.status, 413);
});

test('Body über der Grössengrenze → 413 ohne Inhalt in der Antwort', async () => {
  const r = await senden(null, TOKEN_106, JSON.stringify({ eintraege: [eintrag({ pfad: 'x'.repeat(4 * 1024 * 1024) })] }));
  assert.equal(r.status, 413);
  assert.doesNotMatch(JSON.stringify(r.json), /xxxx/);
});

test('Fehler im Body → 400', async () => {
  assert.equal((await senden({ eintraege: [eintrag()], verloren: -1 })).status, 400);
  assert.equal((await senden({})).status, 400);
  assert.equal((await senden({ eintraege: [], fremd: 1 })).status, 400);
  assert.equal((await senden(null, TOKEN_106, '{kaputt')).status, 400);
});

test('fehlerhafte Einträge werden einzeln abgewiesen, gültige angenommen', async () => {
  const falsch = [
    ['aktion ungültig', { aktion: 'gelesen' }],
    ['quelle', { quelle: 'ftp' }],
    ['server nie aus dem Body', { server: 'fs-206' }],
    ['ip', { ip: 'kein-ip' }],
    ['konto zu lang', { konto: 'k'.repeat(129) }],
    ['umbenannt ohne pfad_neu', { aktion: 'umbenannt' }],
    ['pfad_neu nur bei umbenannt', { pfad_neu: 'b' }],
    ['zeit in der Zukunft', { zeit: '2099-01-01T00:00:00Z' }],
    ['anzahl 0', { anzahl: 0 }],
  ];
  for (const [name, f] of falsch) {
    const r = await senden({ eintraege: [eintrag(f)] });
    assert.equal(r.status, 200, name);
    assert.equal(r.json.eingetragen, 0, name);
    assert.equal(r.json.abgewiesen.length, 1, name);
    assert.equal(r.json.abgewiesen[0].index, 0, name);
  }
  abfragen.length = 0;
  const r = await senden({ eintraege: [eintrag(), eintrag({ aktion: 'gelesen', pfad: 'geheim.txt' }), eintrag()] });
  assert.equal(r.status, 200);
  assert.equal(r.json.eingetragen, 2);
  assert.deepEqual(r.json.abgewiesen, [{ index: 1, fehler: 'aktion ungültig' }]);
  assert.doesNotMatch(JSON.stringify(r.json), /geheim/);
  const inserts = abfragen.filter((x) => /^INSERT/.test(x.sql));
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].p.length, 2 * 12);
});

test('gültiger Stapel → ein INSERT, Server aus dem Token, Konto zugeordnet', async () => {
  abfragen.length = 0;
  const r = await senden({
    eintraege: [
      eintrag({ konto: 'Anna.Muster' }),
      eintrag({ quelle: 'nextcloud', konto: 'unbekannt', ip: '2001:db8::1', aktion: 'umbenannt', pfad: 'a\u0007.txt', pfad_neu: 'b.txt', anzahl: undefined }),
      eintrag({ konto: null, ip: null, aktion: 'anmeldung_fehlgeschlagen', ergebnis: 'fehler', pfad: undefined, freigabe: undefined }),
    ],
    verloren: 7,
  }, TOKEN_104);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, eingetragen: 3 });
  const inserts = abfragen.filter((a) => /^INSERT/.test(a.sql));
  assert.equal(inserts.length, 1, 'ein Multi-Row-INSERT');
  const p = inserts[0].p;
  assert.equal(p.length, 3 * 12);
  const zeile = (i) => p.slice(i * 12, i * 12 + 12);
  // Spalten: zeit, quelle, server, konto, user_id, ip, aktion, freigabe, pfad, pfad_neu, ergebnis, anzahl
  assert.deepEqual(zeile(0), ['2026-12-20T10:00:00.000Z', 'samba', 'nextcloud-104', 'Anna.Muster', 42, '10.9.2.15', 'geaendert', 'dokumente', 'Haus 9/Protokoll.docx', null, 'ok', 3]);
  assert.deepEqual(zeile(1).slice(2, 12), ['nextcloud-104', 'unbekannt', null, '2001:db8::1', 'umbenannt', 'dokumente', 'a?.txt', 'b.txt', 'ok', 1]);
  assert.deepEqual(zeile(2).slice(3, 12), [null, null, null, 'anmeldung_fehlgeschlagen', null, null, null, 'fehler', 3]);
  const users = abfragen.find((a) => /FROM users/.test(a.sql));
  assert.deepEqual(users.p[0].sort(), ['anna.muster', 'unbekannt']);
});

test('leerer Stapel → ok, keine Abfrage', async () => {
  abfragen.length = 0;
  const r = await senden({ eintraege: [] });
  assert.deepEqual(r.json, { ok: true, eingetragen: 0 });
  assert.equal(abfragen.length, 0);
});

test('Schema: Tabelle, Indizes, pg_trgm-Fehler bricht nicht ab', async () => {
  const sqls = [];
  await zugriffe.schemaSicherstellen({
    async query(sql) { sqls.push(sql); if (/pg_trgm/.test(sql)) throw new Error('permission denied'); return { rows: [] }; },
  });
  assert.match(sqls[0], /CREATE TABLE IF NOT EXISTS datei_zugriffe/);
  assert.match(sqls[0], /ON datei_zugriffe\(zeit DESC\)/);
  assert.match(sqls[0], /ON datei_zugriffe\(konto, zeit DESC\)/);
  assert.equal(sqls.length, 2);
});

test('server.js: vor dem globalen Parser eingehängt, Schema und 90-Tage-Aufräumen', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const einh = s.indexOf("app.use('/api/intern/zugriffe', require('./routes/zugriffe'))");
  assert.ok(einh > 0);
  assert.ok(einh < s.indexOf("app.use(express.json({ limit: '10mb' }))"));
  assert.match(s, /require\('\.\/routes\/zugriffe'\)\.schemaSicherstellen\(client\)/);
  assert.match(s, /DELETE FROM datei_zugriffe WHERE zeit < NOW\(\) - INTERVAL '90 days'/);
  const r = fs.readFileSync(path.join(__dirname, '..', 'routes', 'zugriffe.js'), 'utf8');
  assert.doesNotMatch(r, /console\.\w+\([^)]*(req\.body|authorization|token\b)/i, 'nie Body oder Token loggen');
});
