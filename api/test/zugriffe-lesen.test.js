// node --test api/test/zugriffe-lesen.test.js — Zugriffsprotokoll im NOC (docs/plans/zugriffsprotokolle.md, Welle 4):
// nur Technik, Filter nur als Parameter, 90-Tage-Grenze, Limit, Zeitleiste über alle Quellen,
// jeder Aufruf wird festgehalten. Ohne Datenbank: der Pool ist eine Attrappe.
const test = require('node:test');
const assert = require('node:assert/strict');

// ─── Pool-Attrappe ──────────────────────────────────────────────────
const abfragen = [];
let auditSpaltenAntwort = ['id', 'table_name', 'action', 'record_id', 'old_data', 'new_data', 'user_email', 'changed_at'];
let festhaltenFehler = false;
const pool = {
  async query(sql, p = []) {
    abfragen.push({ sql, p });
    if (/^INSERT INTO zugriffsprotokoll_aufrufe/.test(sql)) {
      if (festhaltenFehler) throw new Error('DB weg');
      return { rowCount: 1 };
    }
    if (/information_schema\.columns/.test(sql)) return { rows: auditSpaltenAntwort.map((c) => ({ column_name: c })) };
    if (/FROM users/.test(sql)) {
      const alle = [
        { id: 42, name: 'Anna Muster', email: 'anna@example.org', username: 'anna.muster' },
        { id: 43, name: 'Annette Beispiel', email: 'annette@example.org', username: 'annette.b' },
      ];
      if (/WHERE id = \$1/.test(sql)) return { rows: alle.filter((u) => u.id === p[0]) };
      const t = p[1].toLowerCase();
      return { rows: alle.filter((u) => [u.name, u.email, u.username].some((w) => w.toLowerCase().includes(t))) };
    }
    if (/FROM datei_zugriffe d/.test(sql)) {
      return { rows: [
        { id: '9', zeit: '2026-12-20T10:00:00Z', quelle: 'samba', server: 'fs-106', konto: 'anna.muster', user_id: 42, aktion: 'geaendert', pfad: 'a', anzahl: 1 },
        { id: '8', zeit: '2026-12-20T09:00:00Z', quelle: 'samba', server: 'fs-106', konto: 'anna.muster', user_id: 42, aktion: 'geloescht', pfad: 'b', anzahl: 1 },
        { id: '7', zeit: '2026-12-20T08:00:00Z', quelle: 'samba', server: 'fs-106', konto: 'anna.muster', user_id: 42, aktion: 'angelegt', pfad: 'c', anzahl: 1 },
      ].slice(0, p[p.length - 1]) };
    }
    if (/FROM datei_zugriffe/.test(sql)) {
      return { rows: [{ zeit: '2026-12-20T10:00:00Z', quelle: 'samba', server: 'fs-106', aktion: 'umbenannt', freigabe: 'dokumente', pfad: 'alt.docx', pfad_neu: 'neu.docx', ergebnis: 'ok', anzahl: 1 }] };
    }
    if (/FROM email_archive_zugriffe/.test(sql)) return { rows: [{ zeit: '2026-12-20T11:00:00Z', aktion: 'angesehen', archive_id: 5, detail: null, weg: 'web' }] };
    if (/FROM audit_log/.test(sql)) {
      return { rows: [
        { zeit: '2026-12-20T09:30:00Z', tabelle: 'handwerker', aktion: 'UPDATE', datensatz: '3' },
        { zeit: '2026-12-20T08:30:00Z', tabelle: 'ssh_schluessel', aktion: 'INSERT', datensatz: '17' },
      ] };
    }
    if (/FROM ssh_sitzung/.test(sql)) return { rows: [{ host: 'r9-pc1', login: 'anna.muster', angemeldet_seit: '2026-12-20T07:00:00Z', zuletzt_gesehen: '2026-12-20T12:00:00Z' }] };
    return { rows: [] };
  },
};
const reg = (modul, exports) => { const pfad = require.resolve(modul); require.cache[pfad] = { id: pfad, filename: pfad, loaded: true, exports }; };
reg('../lib/db', { pool });
const zl = require('../routes/zugriffe-lesen');

// ─── Server wie in server.js, authMiddleware als Attrappe (Kopf x-test-gruppen) ─
const express = require('express');
const app = express();
const auth = (req, res, next) => {
  const g = req.headers['x-test-gruppen'];
  if (g === undefined) return res.status(401).json({ error: 'Nicht angemeldet' });
  req.user = { id: 7, email: 'Technik@Example.org', groups: g ? g.split(',') : [] };
  next();
};
app.get('/api/isp/noc/zugriffe', auth, zl.nurTechnik, zl.liste);
app.get('/api/isp/noc/zugriffe/zeitleiste', auth, zl.nurTechnik, zl.zeitleiste);
let server; let basis;
test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  basis = `http://127.0.0.1:${server.address().port}/api/isp/noc/zugriffe`;
});
test.after(() => server.close());

const holen = async (pfad, gruppen = 'technik') => {
  const headers = {};
  if (gruppen !== null) headers['x-test-gruppen'] = gruppen;
  const r = await fetch(basis + pfad, { headers });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const festgehalten = () => abfragen.filter((a) => /^INSERT INTO zugriffsprotokoll_aufrufe/.test(a.sql));

// ─── Recht ──────────────────────────────────────────────────────────
test('ohne Anmeldung 401, fremde Rolle 403 (auch Präsident), nichts gelesen oder festgehalten', async () => {
  abfragen.length = 0;
  assert.equal((await holen('', null)).status, 401);
  assert.equal((await holen('', 'bewohner,stweg3-eigentuemer')).status, 403);
  assert.equal((await holen('', 'Präsident')).status, 403);
  assert.equal((await holen('/zeitleiste?person=anna', 'ausschuss')).status, 403);
  assert.equal(abfragen.length, 0);
});

test('Technik → 200 mit Einträgen, Zeitraum und Aufbewahrung', async () => {
  const r = await holen('', 'Technik');
  assert.equal(r.status, 200);
  assert.equal(r.json.eintraege.length, 3);
  assert.equal(r.json.aufbewahrung_tage, 90);
  assert.equal(r.json.weiter, null);
  assert.ok(r.json.zeitraum.von < r.json.zeitraum.bis);
});

// ─── Filter → SQL ───────────────────────────────────────────────────
test('Filter landen nur als Parameter in der Abfrage, nie im SQL-Text', () => {
  const boese = "x'; DROP TABLE users; --";
  const f = zl.filterLesen({ person: boese, pfad: `${boese}%_`, quelle: 'samba', aktion: 'umbenannt', server: 'fs-106' });
  const { sql, params } = zl.listeSql(f);
  assert.doesNotMatch(sql, /DROP|fs-106|samba|umbenannt/);
  assert.ok(params.includes(`%${boese}%`));
  assert.ok(params.includes(`%x'; DROP TABLE users; --\\%\\_%`), 'Platzhalter im Teilwort wörtlich');
  assert.match(sql, /d\.pfad ILIKE \$\d+ OR d\.pfad_neu ILIKE \$\d+/);
  assert.match(sql, /u\.name ILIKE/);
  assert.match(sql, /ORDER BY d\.zeit DESC, d\.id DESC/);
  // Jeder Platzhalter hat einen Wert
  const n = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  assert.equal(n, params.length);
});

test('ungültige Auswahlwerte → 400, ohne Abfrage', async () => {
  abfragen.length = 0;
  assert.equal((await holen('?quelle=ftp')).status, 400);
  assert.equal((await holen('?aktion=gelesen')).status, 400);
  assert.equal((await holen('?server=a%20b')).status, 400);
  assert.equal((await holen('?von=gestern')).status, 400);
  assert.equal((await holen('?weiter=kaputt')).status, 400);
  assert.equal((await holen(`?pfad=${'x'.repeat(201)}`)).status, 400);
  assert.equal(abfragen.length, 0);
});

test('Zeitraum: Standard 7 Tage, nie älter als 90 Tage, bis nicht in der Zukunft', () => {
  const jetzt = Date.parse('2026-12-20T12:00:00Z');
  const tag = 864e5;
  const std = zl.zeitraum({}, jetzt);
  assert.equal(Date.parse(std.bis), jetzt);
  assert.equal(Date.parse(std.von), jetzt - 7 * tag);
  const weit = zl.zeitraum({ von: '2025-01-01T00:00:00Z', bis: '2027-01-01T00:00:00Z' }, jetzt);
  assert.equal(Date.parse(weit.von), jetzt - 90 * tag);
  assert.equal(Date.parse(weit.bis), jetzt);
  assert.throws(() => zl.zeitraum({ von: '2026-12-19T00:00:00Z', bis: '2026-12-18T00:00:00Z' }, jetzt), zl.Eingabefehler);
});

test('Limit höchstens 500, Seite mit Cursor', async () => {
  assert.equal(zl.filterLesen({ limit: '100000' }).limit, zl.MAX_LIMIT);
  assert.equal(zl.filterLesen({}).limit, 100);
  assert.throws(() => zl.filterLesen({ limit: '0' }), zl.Eingabefehler);
  const r = await holen('?limit=2');
  assert.equal(r.json.eintraege.length, 2);
  assert.equal(r.json.weiter, '2026-12-20T09:00:00.000Z|8');
  const { sql, params } = zl.listeSql(zl.filterLesen({ weiter: r.json.weiter, limit: '2' }));
  assert.match(sql, /\(d\.zeit, d\.id\) < \(\$\d+::timestamptz, \$\d+::bigint\)/);
  assert.equal(params[params.length - 1], 3, 'einer mehr als limit');
});

// ─── Festhalten ─────────────────────────────────────────────────────
test('jeder Aufruf wird festgehalten: wer, Ansicht, Filter, keine Ergebnisse', async () => {
  abfragen.length = 0;
  await holen('?person=anna&pfad=Protokoll&weiter=2026-12-20T09:00:00Z|8');
  const e = festgehalten();
  assert.equal(e.length, 1);
  const [uid, email, ansicht, filterJson] = e[0].p;
  assert.equal(uid, 7);
  assert.equal(email, 'technik@example.org');
  assert.equal(ansicht, 'liste');
  const filter = JSON.parse(filterJson);
  assert.equal(filter.person, 'anna');
  assert.equal(filter.pfad, 'Protokoll');
  assert.equal(filter.seite, 'weiter');
  assert.ok(filter.von && filter.bis);
  assert.doesNotMatch(filterJson, /fs-106|geaendert/, 'keine Ergebnisse im Protokoll');
  // Festhalten vor dem Lesen
  assert.ok(abfragen.findIndex((a) => /zugriffsprotokoll_aufrufe/.test(a.sql)) < abfragen.findIndex((a) => /FROM datei_zugriffe/.test(a.sql)));
});

test('Festhalten schlägt fehl → 500 und keine Daten', async () => {
  festhaltenFehler = true;
  abfragen.length = 0;
  try {
    const r = await holen('?person=anna');
    assert.equal(r.status, 500);
    assert.equal(r.json.eintraege, undefined);
    assert.ok(!abfragen.some((a) => /FROM datei_zugriffe/.test(a.sql)));
    assert.equal((await holen('/zeitleiste?person=anna.muster')).status, 500);
  } finally { festhaltenFehler = false; }
});

test('Schema: Aufruf-Tabelle hängt am Audit-Trigger (→ audit_log)', async () => {
  abfragen.length = 0;
  await zl.schemaSicherstellen(pool);
  assert.match(abfragen[0].sql, /CREATE TABLE IF NOT EXISTS zugriffsprotokoll_aufrufe/);
  assert.match(abfragen[0].sql, /EXECUTE FUNCTION audit_trigger_fn\(\)/);
});

// ─── Zeitleiste ─────────────────────────────────────────────────────
test('Zeitleiste vereinigt Datei, E-Mail-Archiv, audit_log und SSH, neuste zuerst', async () => {
  zl._auditCacheLeeren();
  abfragen.length = 0;
  const r = await holen('/zeitleiste?person=anna.muster');
  assert.equal(r.status, 200);
  assert.equal(r.json.person.id, 42);
  const quellen = r.json.eintraege.map((e) => e.quelle);
  assert.deepEqual(quellen, ['email-archiv', 'samba', 'audit', 'ssh', 'ssh']);
  assert.deepEqual(r.json.anzahl, { datei: 1, 'email-archiv': 1, audit: 2, 'ssh-sitzung': 1 });
  const datei = r.json.eintraege.find((e) => e.quelle === 'samba');
  assert.equal(datei.ziel, 'alt.docx → neu.docx');
  assert.equal(r.json.eintraege[2].aktion, 'update');
  // Person über user_id, Konto und E-Mail, als Parameter
  const d = abfragen.find((a) => /FROM datei_zugriffe/.test(a.sql));
  assert.equal(d.p[2], 42);
  assert.deepEqual(d.p[3], ['anna.muster']);
  const a = abfragen.find((x) => /FROM audit_log/.test(x.sql));
  assert.match(a.sql, /"changed_at"/);
  assert.match(a.sql, /LOWER\("user_email"\) = ANY\(\$3::text\[\]\)/);
  assert.deepEqual(a.p[2], ['anna@example.org']);
  // festgehalten als Zeitleiste mit Suchbegriff
  const e = festgehalten();
  assert.equal(e.length, 1);
  assert.equal(e[0].p[2], 'zeitleiste');
  assert.equal(JSON.parse(e[0].p[3]).person, 'anna.muster');
});

test('Zeitleiste: mehrdeutig → Auswahl, user_id → genau eine Person, Suchbegriff Pflicht', async () => {
  const m = await holen('/zeitleiste?person=ann');
  assert.equal(m.json.mehrdeutig, true);
  assert.equal(m.json.personen.length, 2);
  const u = await holen('/zeitleiste?user_id=43');
  assert.equal(u.json.person.id, 43);
  assert.equal((await holen('/zeitleiste?user_id=999')).status, 404);
  assert.equal((await holen('/zeitleiste')).status, 400);
  assert.equal((await holen('/zeitleiste?user_id=1;2')).status, 400);
});

test('Zeitleiste: audit_log mit unbekannten Spalten → Hinweis statt Fehler', async () => {
  zl._auditCacheLeeren();
  auditSpaltenAntwort = ['id', 'irgendwas'];
  try {
    const r = await holen('/zeitleiste?person=anna.muster');
    assert.equal(r.status, 200);
    assert.ok(r.json.hinweise.includes('audit: nicht lesbar'));
    assert.ok(r.json.eintraege.some((e) => e.quelle === 'samba'));
  } finally {
    auditSpaltenAntwort = ['id', 'table_name', 'action', 'record_id', 'old_data', 'new_data', 'user_email', 'changed_at'];
    zl._auditCacheLeeren();
  }
});

test('Zeitleiste: unbekannte Person wird wörtlich als Konto gesucht', () => {
  assert.deepEqual(zl.kennung(null, 'Scanner'), { user_id: null, konten: ['scanner'], emails: [] });
  assert.deepEqual(zl.kennung(null, 'x@y.ch').emails, ['x@y.ch']);
});

test('server.js: Routen mit authMiddleware + nurTechnik, kein /public/-Weg, Schema beim Start', () => {
  const quelle = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(quelle, /app\.get\('\/api\/isp\/noc\/zugriffe', authMiddleware, zugriffeLesen\.nurTechnik, zugriffeLesen\.liste\)/);
  assert.match(quelle, /app\.get\('\/api\/isp\/noc\/zugriffe\/zeitleiste', authMiddleware, zugriffeLesen\.nurTechnik, zugriffeLesen\.zeitleiste\)/);
  assert.doesNotMatch(quelle, /\/api\/isp\/noc\/public\/zugriffe/);
  assert.match(quelle, /require\('\.\/routes\/zugriffe-lesen'\)\.schemaSicherstellen\(client\)/);
});
