// node --test api/test/passwort-mail.test.js — Mail-Hinweis des Passwort-Managers
// (routes/passwort-mail.js): Dienst-Token, Empfänger nur aktive Admin-Personen,
// fester Text ohne Geheimnisse, Grenzen. Ohne Datenbank und ohne Mailversand (Attrappen).
const test = require('node:test');
const assert = require('node:assert/strict');

const TOKEN = 't'.repeat(40);
process.env.PASSWORT_MAIL_TOKEN = TOKEN;
delete process.env.PASSWORT_MAIL_GRUPPEN;

// ─── Attrappen ──────────────────────────────────────────────────────
const users = [
  { email: 'admin@example.ch', active: true, groups_json: '["Technik"]' },
  { email: 'praesi@example.ch', active: true, groups_json: '["präsident"]' },
  { email: 'bewohner@example.ch', active: true, groups_json: '["bewohner"]' },
  { email: 'weg@example.ch', active: false, groups_json: '["technik"]' },
];
const abfragen = [];
const pool = {
  async query(sql, p = []) {
    abfragen.push({ sql, p });
    if (/FROM users/.test(sql)) return { rows: users.filter((u) => u.active && u.email.toLowerCase() === p[0]) };
    return { rows: [] };
  },
};
const gesendet = [];
let sendenFehler = null;
const reg = (modul, exports) => { const pfad = require.resolve(modul); require.cache[pfad] = { id: pfad, filename: pfad, loaded: true, exports }; };
reg('../lib/db', { pool });
reg('../lib/mail', {
  MAIL_FROM: 'noreply@rosenweg4303.ch',
  async loggedSendMail(opts, trigger) {
    if (sendenFehler) throw sendenFehler;
    gesendet.push({ ...opts, trigger });
    return { messageId: 'x' };
  },
});
const pm = require('../routes/passwort-mail');

// ─── Server wie in server.js: Router vor dem globalen express.json() ─
const express = require('express');
const app = express();
app.use('/api/intern/passwort', pm);
app.use(express.json({ limit: '10mb' }));
let server; let url;
test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}/api/intern/passwort/mail-hinweis`;
});
test.after(() => server.close());
test.beforeEach(() => {
  gesendet.length = 0;
  abfragen.length = 0;
  sendenFehler = null;
  pm._verlauf.alle = [];
  pm._verlauf.empfaenger.clear();
});

const senden = async (body, token = TOKEN, roh) => {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(url, { method: 'POST', headers, body: roh ?? JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const gut = (x = {}) => ({ an: 'Admin@Example.ch', hinweise: [{ art: 'neues_mitglied', person: 'Anna Muster' }], ...x });

test('Token fehlt oder falsch → 401, nichts gelesen und nichts gesendet', async () => {
  assert.equal((await senden(gut(), null)).status, 401);
  assert.equal((await senden(gut(), 'x'.repeat(40))).status, 401);
  assert.equal(abfragen.length, 0);
  assert.equal(gesendet.length, 0);
});

test('Token in der Umgebung fehlt oder zu kurz → 503 (fail closed)', async () => {
  const alt = process.env.PASSWORT_MAIL_TOKEN;
  try {
    process.env.PASSWORT_MAIL_TOKEN = '';
    assert.equal((await senden(gut(), '')).status, 503);
    process.env.PASSWORT_MAIL_TOKEN = 'kurz';
    assert.equal((await senden(gut(), 'kurz')).status, 503);
  } finally {
    process.env.PASSWORT_MAIL_TOKEN = alt;
  }
  assert.equal(gesendet.length, 0);
});

test('gültig → eine Mail an die Admin-Person, fester Text, Link, keine fremden Angaben', async () => {
  const r = await senden(gut());
  assert.equal(r.status, 200);
  assert.equal(gesendet.length, 1);
  const m = gesendet[0];
  assert.equal(m.to, 'admin@example.ch');
  assert.equal(m.trigger, 'passwort-hinweis');
  assert.equal(m.subject, 'Im Passwort-Manager wartet eine Bestätigung');
  assert.match(m.text, /Neues Mitglied in einem verwalteten Tresor: Anna Muster/);
  assert.match(m.text, /https:\/\/passwort\.rosenweg4303\.ch/);
  assert.match(m.from, /noreply@rosenweg4303\.ch/);
  assert.equal(m.html, undefined, 'nur Text, kein HTML');
});

test('Erinnerung und mehrere Hinweise: Betreff und Trigger', async () => {
  const r = await senden(gut({ erinnerung: true, hinweise: [{ art: 'dienst_neu', person: 'Rosenweg Tresor-Dienst' }, { art: 'schluessel_geaendert', person: 'Beat Beispiel' }] }));
  assert.equal(r.status, 200);
  assert.equal(gesendet[0].subject, 'Erinnerung: Im Passwort-Manager warten 2 Bestätigungen');
  assert.equal(gesendet[0].trigger, 'passwort-hinweis-erinnerung');
  assert.match(gesendet[0].text, /Zur Erinnerung/);
});

test('Empfänger: nur aktive Personen der Haupt-API in einer Admin-Gruppe', async () => {
  assert.equal((await senden(gut({ an: 'praesi@example.ch' }))).status, 200);
  for (const an of ['bewohner@example.ch', 'weg@example.ch', 'fremd@example.org']) {
    const r = await senden(gut({ an }));
    assert.equal(r.status, 403, an);
  }
  assert.equal(gesendet.length, 1);
});

test('PASSWORT_MAIL_GRUPPEN leer → jede aktive Person der Haupt-API', async () => {
  process.env.PASSWORT_MAIL_GRUPPEN = '';
  try {
    assert.equal((await senden(gut({ an: 'bewohner@example.ch' }))).status, 200);
    assert.equal((await senden(gut({ an: 'weg@example.ch' }))).status, 403);
  } finally {
    delete process.env.PASSWORT_MAIL_GRUPPEN;
  }
});

test('Name der Person: keine Links, kein HTML, keine Steuerzeichen', async () => {
  assert.equal(pm.personSaeubern('Anna <b>Muster</b> https://böse.example/x?a=1\r\nBcc: x@y'), 'Anna b Muster b https böse example x a Bcc x y');
  assert.equal(pm.personSaeubern('Zoë D’Amico-Rüegg'), 'Zoë D’Amico-Rüegg');
  assert.equal(pm.personSaeubern(42), '');
  assert.equal(pm.personSaeubern('x'.repeat(300)).length, 80);
  const r = await senden(gut({ hinweise: [{ art: 'neues_mitglied', person: 'Klick http://phish.example' }] }));
  assert.equal(r.status, 200);
  assert.doesNotMatch(gesendet[0].text, /phish\.example|http:\/\//);
});

test('Body: nur bekannte Felder und Arten, Grenzen', async () => {
  const falsch = [
    gut({ an: 'kein-mail' }),
    gut({ an: 'a@b.ch, c@d.ch' }),
    gut({ hinweise: [] }),
    gut({ hinweise: [{ art: 'pruefcode', person: 'x' }] }),
    gut({ hinweise: [{ art: 'neues_mitglied', tresor: 'Geheim' }] }),
    gut({ erinnerung: 'ja' }),
    { ...gut(), text: 'eigener Text' },
  ];
  for (const b of falsch) assert.equal((await senden(b)).status, 400, JSON.stringify(b));
  assert.equal((await senden(gut({ hinweise: Array.from({ length: 21 }, () => ({ art: 'bestaetigung' })) }))).status, 413);
  assert.equal((await senden(null, TOKEN, '{kaputt')).status, 400);
  assert.equal((await senden(null, TOKEN, JSON.stringify({ an: 'x'.repeat(20000) }))).status, 413);
  assert.equal(gesendet.length, 0);
});

test('Grenze je Empfänger → 429', async () => {
  for (let i = 0; i < pm.JE_EMPFAENGER.anzahl; i++) assert.equal((await senden(gut())).status, 200);
  assert.equal((await senden(gut())).status, 429);
  assert.equal((await senden(gut({ an: 'praesi@example.ch' }))).status, 200, 'andere Person nicht betroffen');
});

test('Grenze insgesamt', () => {
  const t0 = 1_000_000;
  for (let i = 0; i < pm.INSGESAMT.anzahl; i++) pm.grenzeZaehlen(`p${i}@example.ch`, t0);
  assert.equal(pm.grenzeOk('neu@example.ch', t0 + 1), false);
  assert.equal(pm.grenzeOk('neu@example.ch', t0 + pm.INSGESAMT.ms + 1), true, 'nach einer Stunde wieder offen');
});

test('Versand scheitert → 502 ohne Einzelheiten', async () => {
  sendenFehler = new Error('SMTP 535 Zugang abgelehnt');
  const r = await senden(gut());
  assert.equal(r.status, 502);
  assert.doesNotMatch(JSON.stringify(r.json), /535/);
});

test('server.js hängt den Router vor dem globalen express.json() ein', () => {
  const s = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
  const i = s.indexOf("app.use('/api/intern/passwort', require('./routes/passwort-mail'))");
  const j = s.indexOf("app.use(express.json({ limit: '10mb' }))");
  assert.ok(i > 0 && j > i);
});
