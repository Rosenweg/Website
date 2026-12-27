// node --test api/test/push-melden.test.js — Push an alle Rosenweg-Apps (lib/push-melden.js),
// fcm_not_configured (routes/push-geraete.js) und die Sende-Haken in den Routen. Ohne Postgres/Broker.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const pm = require('../lib/push-melden');
const z = require('../lib/zustellung');
const pushGeraete = require('../routes/push-geraete');
const stwegApp = require('../lib/stweg-app');

const STWEG = 'ch.rosenweg4303.stweg';

/** Personen-Tabelle zum Nachspielen der beiden Abfragen. */
function attrappe(personen) {
  const aufrufe = [];
  const pool = {
    query: async (sql, p) => {
      aufrufe.push({ sql, p });
      const aktiv = personen.filter(x => x.active !== false);
      if (sql.includes('push-melden:genannt')) {
        const [ids, mails] = p;
        return { rows: aktiv.filter(x => ids.includes(x.id) || mails.includes(x.email.toLowerCase())) };
      }
      if (sql.includes('push-melden:alle')) return { rows: aktiv };
      return { rows: [] };
    },
  };
  return { pool, aufrufe };
}

const PERSONEN = [
  { id: 1, email: 'anna@x.ch', groups_json: '["stweg3-eigentuemer"]' },
  { id: 2, email: 'ben@x.ch', groups_json: '["stweg5-bewohner"]' },
  { id: 3, email: 'cleo@x.ch', groups_json: '["technik"]' },
  { id: 4, email: 'dora@x.ch', groups_json: '["stweg3-bewohner"]', active: false },
];

function senderAttrappe() {
  const fcm = [];
  const mqtt = [];
  return {
    fcm, mqtt,
    benachrichtigen: async ({ userId, app, daten }) => { fcm.push({ userId, app, daten }); return 1; },
    zustellung: { melden: (m) => { mqtt.push(m); return true; } },
    fcmDienst: { aktiv: () => true },
  };
}

test('melden: FCM und eigene Verbindung zusammen, nur art/app/version', async () => {
  const { pool } = attrappe(PERSONEN);
  const s = senderAttrappe();
  const p = pm.erstelle({ pool, fcm: s.fcmDienst, benachrichtigen: s.benachrichtigen, zustellung: s.zustellung, uhr: () => 1000 });
  const a = await p.melden({ uids: [1, 2], app: STWEG, art: 'mitteilung' });
  assert.deepEqual(a, { personen: 2, fcm: 2, mqtt: 2 });
  assert.deepEqual(s.fcm.map(x => x.userId).sort(), [1, 2]);
  for (const x of s.fcm) assert.deepEqual(x.daten, { art: 'mitteilung', app: STWEG, version: 1000 });
  assert.deepEqual(s.mqtt[0], { userId: s.mqtt[0].userId, app: STWEG, version: 1000, art: 'mitteilung' });
});

test('melden: Empfänger per E-Mail, inaktive nie', async () => {
  const { pool } = attrappe(PERSONEN);
  const s = senderAttrappe();
  const p = pm.erstelle({ pool, fcm: s.fcmDienst, benachrichtigen: s.benachrichtigen, zustellung: s.zustellung });
  const a = await p.melden({ emails: ['ANNA@x.ch', 'dora@x.ch', 'fremd@x.ch', null], app: STWEG, art: 'x' });
  assert.equal(a.personen, 1);
  assert.deepEqual(s.fcm.map(x => x.userId), [1]);
});

test('melden: wer prüft Rechte über alle aktiven Personen (Gruppen wie bei der Anmeldung)', async () => {
  const { pool } = attrappe(PERSONEN);
  const s = senderAttrappe();
  const p = pm.erstelle({ pool, fcm: s.fcmDienst, benachrichtigen: s.benachrichtigen, zustellung: s.zustellung });
  const gesehen = [];
  await p.melden({ app: STWEG, art: 'x', wer: async (x) => { gesehen.push(x); return x.groups.includes('technik'); } });
  assert.deepEqual(s.fcm.map(x => x.userId), [3]);
  assert.deepEqual(gesehen.map(x => x.id), [1, 2, 3]);          // die inaktive nicht einmal geprüft
  assert.deepEqual(gesehen[0], { id: 1, email: 'anna@x.ch', groups: ['stweg3-eigentuemer'] });
});

test('melden: wer mit Liste prüft nur die Genannten nach', async () => {
  const { pool, aufrufe } = attrappe(PERSONEN);
  const s = senderAttrappe();
  const p = pm.erstelle({ pool, fcm: s.fcmDienst, benachrichtigen: s.benachrichtigen, zustellung: s.zustellung });
  await p.melden({ app: STWEG, art: 'x', emails: ['anna@x.ch', 'ben@x.ch'], wer: (x) => x.id === 2 });
  assert.deepEqual(s.fcm.map(x => x.userId), [2]);
  assert.equal(aufrufe.some(a => a.sql.includes('push-melden:alle')), false);
});

test('melden: ohne Angabe niemand; leere Liste niemand (nicht alle)', async () => {
  const { pool, aufrufe } = attrappe(PERSONEN);
  const s = senderAttrappe();
  const p = pm.erstelle({ pool, fcm: s.fcmDienst, benachrichtigen: s.benachrichtigen, zustellung: s.zustellung });
  assert.equal((await p.melden({ app: STWEG, art: 'x' })).personen, 0);
  assert.equal((await p.melden({ app: STWEG, art: 'x', emails: [], wer: () => true })).personen, 0);
  assert.equal(aufrufe.length, 0);
  assert.equal((await p.melden({ app: STWEG, art: 'x', alle: true })).personen, 3);
});

test('melden: version streng steigend, auch in derselben Millisekunde', async () => {
  const p = pm.erstelle({ pool: attrappe([]).pool, uhr: () => 5000 });
  assert.equal(p.version(), 5000);
  assert.equal(p.version(), 5001);
  assert.equal(p.version(), 5002);
});

test('melden: Fehler beim Senden oder in der Datenbank lehnen nie ab', async () => {
  const leise = { warn() {} };
  const { pool } = attrappe(PERSONEN);
  const p = pm.erstelle({
    pool, log: leise, fcm: { aktiv: () => true },
    benachrichtigen: async () => { throw new Error('FCM weg'); },
    zustellung: { melden: () => { throw new Error('Broker weg'); } },
  });
  assert.deepEqual(await p.melden({ uids: [1], app: STWEG, art: 'x' }), { personen: 1, fcm: 0, mqtt: 0 });
  const kaputt = pm.erstelle({ pool: { query: async () => { throw new Error('DB weg'); } }, log: leise });
  assert.deepEqual(await kaputt.melden({ uids: [1], app: STWEG, art: 'x' }), { personen: 0, fcm: 0, mqtt: 0 });
  const wirft = pm.erstelle({ pool, log: leise });
  assert.equal((await wirft.melden({ app: STWEG, art: 'x', wer: () => { throw new Error('Regel'); } })).personen, 0);
});

test('melden: fremde App-Kennung oder Art -> nichts', async () => {
  const { pool, aufrufe } = attrappe(PERSONEN);
  const p = pm.erstelle({ pool, log: { warn() {} } });
  assert.equal((await p.melden({ uids: [1], app: 'com.example.x', art: 'x' })).personen, 0);
  assert.equal((await p.melden({ uids: [1], app: STWEG, art: 'Hallo Welt' })).personen, 0);
  assert.equal(aufrufe.length, 0);
});

test('Modul: melden vor einrichten tut nichts und lehnt nie ab', async () => {
  assert.deepEqual(await pm.melden({ uids: [1], app: STWEG, art: 'x' }), { personen: 0, fcm: 0, mqtt: 0 });
});

test('APPS: Kennungen wie in lib/app.dart der Flutter-Apps', () => {
  for (const [name, paket] of Object.entries(pm.APPS)) {
    assert.match(paket, /^ch\.rosenweg4303\.[a-z]+$/);
    assert.equal(paket, `ch.rosenweg4303.${name}`);
  }
});

test('zustellung.melden: art geht mit (Standard app-daten für die Uhr)', () => {
  const gesendet = [];
  const s = z.erstelle({ pool: {}, publish: (t, p) => gesendet.push(JSON.parse(p)) });
  s.melden({ userId: 7, app: STWEG, version: 9, art: 'mitteilung' });
  s.melden({ userId: 7, app: STWEG, version: 10 });
  assert.deepEqual(gesendet, [{ art: 'mitteilung', app: STWEG, version: 9 }, { art: 'app-daten', app: STWEG, version: 10 }]);
});

// ─── POST /api/me/push-geraete: 503 fcm_not_configured ─────────────

function routen(fcm) {
  const h = {};
  const app = { post: (p, mw, f) => { h[`POST ${p}`] = f; }, delete: (p, mw, f) => { h[`DELETE ${p}`] = f; } };
  const pool = { query: async () => ({ rows: [], rowCount: 0 }) };
  pushGeraete.pushGeraeteRoutes(app, { pool, authMiddleware: null, fcm });
  return h;
}
function antwort() {
  const r = { code: 200, body: null, set() { return r; }, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; } };
  return r;
}
const anfrage = (app) => ({ user: { id: 5 }, body: { app, token: 'x'.repeat(40) } });

test('push-geraete: ohne FCM-Schlüssel 503 fcm_not_configured statt 200', async () => {
  const h = routen({ aktiv: () => false });
  const r = antwort();
  await h['POST /api/me/push-geraete'](anfrage(STWEG), r);
  assert.equal(r.code, 503);
  assert.deepEqual(r.body, { error: 'fcm not configured', code: 'fcm_not_configured' });
});

test('push-geraete: mit Schlüssel 200; Abmelden geht immer', async () => {
  const r = antwort();
  await routen({ aktiv: () => true })['POST /api/me/push-geraete'](anfrage(STWEG), r);
  assert.equal(r.code, 200);
  assert.deepEqual(r.body, { ok: true });
  const d = antwort();
  await routen({ aktiv: () => false })['DELETE /api/me/push-geraete'](anfrage(STWEG), d);
  assert.equal(d.code, 200);
});

test('push-geraete: fremde App bleibt 400 (vor der FCM-Frage)', async () => {
  const r = antwort();
  await routen({ aktiv: () => false })['POST /api/me/push-geraete'](anfrage('com.example.x'), r);
  assert.equal(r.code, 400);
});

// ─── Empfänger-Regeln ──────────────────────────────────────────────

test('stweg: Mitteilung betrifft Mitglieder mit passender Sichtbarkeit, nicht jedes Konto', () => {
  const { STWEG_GROUPS } = require('../lib/groups');
  const bew3 = [STWEG_GROUPS[3].bewohner];
  const eig3 = [STWEG_GROUPS[3].eigentuemer];
  const bew5 = [STWEG_GROUPS[5].bewohner];
  assert.equal(stwegApp.mitteilungBetrifft(bew3, 3, 'bewohner'), true);
  assert.equal(stwegApp.mitteilungBetrifft(bew3, 3, 'eigentuemer'), false);
  assert.equal(stwegApp.mitteilungBetrifft(eig3, 3, 'eigentuemer'), true);
  assert.equal(stwegApp.mitteilungBetrifft(bew5, 3, 'oeffentlich'), false);   // fremde STWEG
  assert.equal(stwegApp.mitteilungBetrifft([], 3, 'oeffentlich'), false);
  assert.equal(stwegApp.mitteilungBetrifft(bew5, stwegApp.KOOPERATION, 'bewohner'), true);
  assert.equal(stwegApp.mitteilungBetrifft(['technik'], 3, 'eigentuemer'), true);
});

// ─── Sende-Haken in den Routen ─────────────────────────────────────

const quelle = (datei) => fs.readFileSync(path.join(__dirname, '..', datei), 'utf8');

test('server.js: eingerichtet mit FCM, benachrichtigen und Zustellung; POST push-geraete kennt fcm', () => {
  const src = quelle('server.js');
  assert.match(src, /pushMelden\.einrichten\(\{ pool, fcm, benachrichtigen: pushGeraete\.benachrichtigen, zustellung \}\)/);
  assert.match(src, /pushGeraeteRoutes\(app, \{ pool, authMiddleware, fcm \}\)/);
});

test('server.js: Haken je Bereich mit der richtigen App', () => {
  const src = quelle('server.js');
  const erwartet = {
    termine: /function termineMelden[\s\S]{0,120}APPS\.termine/,
    zev: /async function zevRechnungMelden[\s\S]{0,400}APPS\.zev/,
    reparatur: /async function reklamationMelden[\s\S]{0,500}APPS\.reparatur/,
    waschkueche: /function waschMelden[\s\S]{0,100}APPS\.waschkueche/,
    vollmachten: /function vollmachtMelden[\s\S]{0,200}APPS\.vollmachten/,
    projekte: /function projektMelden[\s\S]{0,100}APPS\.projekte/,
    unterlagen: /function unterlagenMelden[\s\S]{0,300}APPS\.unterlagen/,
    mailfreigabe: /async function mailfreigabeMelden[\s\S]{0,400}APPS\.mailfreigabe/,
    internet: /function internetMelden[\s\S]{0,400}APPS\.internet/,
    personen: /function loeschungMelden[\s\S]{0,200}APPS\.personen/,
  };
  for (const [name, re] of Object.entries(erwartet)) assert.match(src, re, name);
  // gerufen, wo es Neues gibt (nicht nur definiert)
  const rufe = {
    termineMelden: 3, zevRechnungMelden: 2, reklamationMelden: 6, waschMelden: 4,
    projektMelden: 4, unterlagenMelden: 3, mailfreigabeMelden: 2, internetMelden: 5, loeschungMelden: 2,
  };
  for (const [f, n] of Object.entries(rufe)) {
    const gerufen = (src.match(new RegExp(`\\b${f}\\(`, 'g')) || []).length - 1;   // ohne Definition
    assert.ok(gerufen >= n, `${f}: ${gerufen} Aufrufe, erwartet mindestens ${n}`);
  }
  assert.match(src, /app\.use\('\/api\/vollmachten', \(req, res, next\)/);
  assert.match(src, /app\.use\('\/api\/verwaltung-mail-queue\/:id', \(req, res, next\)/);
  assert.match(src, /energieLesen\.warnungenWaechter\(\)/);
});

test('server.js: Middleware für Vollmachten und Mailfreigabe stehen vor den Routen', () => {
  const src = quelle('server.js');
  const vor = (a, b) => assert.ok(src.indexOf(a) > 0 && src.indexOf(a) < src.indexOf(b), `${a} vor ${b}`);
  vor("app.use('/api/vollmachten', (req, res, next)", "app.get('/api/vollmachten/templates'");
  vor("app.use('/api/vollmachten', (req, res, next)", "app.post('/api/vollmachten', authMiddleware");
  vor("app.use('/api/verwaltung-mail-queue/:id', (req, res, next)", "app.put('/api/verwaltung-mail-queue/:id'");
});

test('Routen-Dateien: STWEG-Mitteilungen, Salz und Energie-Warnungen melden', () => {
  assert.match(quelle('routes/stweg-app.js'), /APPS\.stweg, art: 'mitteilung'/);
  assert.equal((quelle('routes/stweg-app.js').match(/pushMitteilung\(req\.nr/g) || []).length, 4);
  assert.match(quelle('routes/salz.js'), /salzMelden\('vorrat-knapp', an\)/);
  assert.match(quelle('routes/salz.js'), /salzMelden\('einfuellen', an\)/);
  assert.match(quelle('routes/energie-lesen.js'), /APPS\.energie, art: neu\.length \? 'warnung' : 'warnung-ende'/);
});

test('Haken: nie Inhalte in der Meldung (nur art, app, Empfänger)', () => {
  // Jeder Aufruf von melden in den Routen nennt nur app/art/Empfänger — keine Titel, Texte, Beträge.
  const src = [quelle('server.js'), quelle('routes/stweg-app.js'), quelle('routes/salz.js'), quelle('routes/energie-lesen.js')].join('\n');
  const aufrufe = src.match(/(?:pushMelden|push)\.melden\(\{[^]*?\}\)/g) || [];
  assert.ok(aufrufe.length >= 10);
  for (const a of aufrufe) {
    assert.doesNotMatch(a, /\b(titel|title|text|betreff|subject|beschreibung|betrag|name)\s*:/, a.slice(0, 120));
  }
});

// ─── Auch die Erledigung stösst an (Entscheid Stefan 27.12.2026) ───
/** Quelltext einer Route bzw. Funktion: von `ab` bis zum nächsten Zeilenanfang `});` oder `}`. */
function block(src, ab) {
  const i = src.indexOf(ab);
  assert.ok(i >= 0, `nicht gefunden: ${ab}`);
  return src.slice(i, i + src.slice(i).search(/\n\}(\);)?\n/));
}

test('Erledigung: Löschen, Stoppen, Bezahlen und Umhängen stossen an', () => {
  const src = quelle('server.js');
  for (const r of ["app.put('/api/admin/pending-deletions/:id/cancel'", "app.put('/api/admin/pending-deletions/:id/reactivate'",
    "app.delete('/api/admin/pending-deletions/:id'", "app.post('/api/admin/pending-deletions/:id/sofort'"]) {
    assert.match(block(src, r), /loeschungMelden\(row\.stweg\)/, r);
  }
  assert.match(block(src, "app.delete('/api/documents/:path(*)'"), /unterlagenMelden\(filePath\)/);
  assert.match(block(src, "app.post('/api/documents/move'"), /unterlagenMelden\(from, to\)/);
  assert.match(block(src, "app.post('/api/zev/rechnung/:id/bezahlt'"), /zevRechnungMelden\(id\)/);
  const zuordnen = block(src, "app.post('/api/zev/rechnung/:id/zuordnen'");
  assert.match(zuordnen, /zevRechnungMelden\(id, vorher\)/);
  assert.match(zuordnen, /SELECT zr\.stweg, zr\.wohnung_id, zr\.bewohner_email/);
  assert.match(block(src, "app.delete('/api/projects/:slug'"), /projektMelden\(p\.stweg\)/);
  assert.match(block(src, "app.put('/api/projects/:slug'"), /projektMelden\(req\.projekt\.stweg\)/);
  assert.match(block(src, 'async function updateReklamation'), /reklamationMelden\(id, \{ bisher: before\.zugewiesen_an \}\)/);
  const vm = block(src, "app.delete('/api/vollmachten/:id'");
  assert.ok(vm.indexOf('vollmachtEmpfaenger(id)') < vm.indexOf('DELETE FROM vollmachten'), 'Empfänger vor dem Löschen');
  assert.ok(vm.indexOf('DELETE FROM vollmachten') < vm.indexOf('pushMelden.melden('), 'gemeldet erst nach dem Löschen');
  assert.match(quelle('routes/salz.js'), /salzMelden\('vorrat-ok'/);
  assert.match(quelle('routes/salz.js'), /salzMelden\('eingefuellt'/);
});

/** Funktion aus server.js mit nachgestellter Umgebung ausführen. */
function ausServer(ab, name, umgebung) {
  const code = `${block(quelle('server.js'), ab)}\n}`;
  return new Function(...Object.keys(umgebung), `${code}\nreturn ${name};`)(...Object.values(umgebung));
}

test('ZEV: beim Umhängen auch an die bisherige Wohnung und die bisherigen Zuordnenden', async () => {
  const gemeldet = [];
  const kontakte = { 1: 'alt@example.org', 2: 'neu@example.org' };
  const melde = ausServer('async function zevRechnungMelden', 'zevRechnungMelden', {
    pool: { query: async (sql, p) => (sql.includes('FROM zev_rechnungen')
      ? { rows: [{ id: 7, stweg: 3, wohnung_id: 2, bewohner_email: 'neu@example.org', zuordnung: 'wohnung' }] }
      : { rows: p[0].map(w => ({ email: kontakte[w] })) }) },
    pushMelden: { APPS: pm.APPS, melden: (m) => gemeldet.push(m) },
    zevSichtbareRechnungen: async (p, rows) => rows.filter(r => kontakte[r.wohnung_id] === p.email),
    isTechnik: (g) => g.includes('technik'), isPraesident: () => false,
    getAusschussStwegs: (g) => new Set(g.includes('stweg5-ausschuss') ? [5] : []), verwaltungStwegs: () => new Set(), console,
  });
  await melde(7);
  assert.equal(gemeldet.length, 1);
  assert.equal(await gemeldet[0].wer({ email: 'alt@example.org' }), false);

  gemeldet.length = 0;
  await melde(7, { stweg: 3, wohnung_id: 1, bewohner_email: 'alt@example.org', zuordnung: 'wohnung' });
  assert.equal(gemeldet.length, 1);
  assert.ok(gemeldet[0].emails.includes('alt@example.org') && gemeldet[0].emails.includes('neu@example.org'));
  assert.equal(await gemeldet[0].wer({ email: 'alt@example.org' }), true);
  assert.equal(await gemeldet[0].wer({ email: 'fremd@example.org' }), false);

  gemeldet.length = 0;
  await melde(7, { stweg: 5, wohnung_id: null, bewohner_email: null, zuordnung: null });
  const z2 = gemeldet.find(m => m.art === 'rechnung-zuordnen');
  assert.equal(z2.wer({ groups: ['stweg5-ausschuss'] }), true);
  assert.equal(z2.wer({ groups: ['r9-bewohner'] }), false);
});

test('Reparatur: bei neuer Zuweisung auch an das bisher zugewiesene Mitglied', async () => {
  const gemeldet = [];
  const ids = { Anna: 11, Beat: 12 };
  const melde = ausServer('async function reklamationMelden', 'reklamationMelden', {
    pool: { query: async (sql, p) => (sql.includes('FROM reklamationen') ? { rows: [{ stweg: 3, zugewiesen_an: 'Anna', melder: 'm@example.org' }] }
      : { rows: p[0].map(n => ({ id: ids[n] })) }) },
    pushMelden: { APPS: pm.APPS, melden: (m) => gemeldet.push(m) }, stwegSichtLib: {}, console,
  });
  await melde(1, { bisher: 'Beat' });
  await melde(1, { bisher: 'Anna' });
  await melde(1);
  assert.deepEqual(gemeldet.map(m => m.uids), [[11, 12], [11], [11]]);
});

test('Vollmacht löschen: Scheitern der Empfänger-Suche hält das Löschen nicht auf', async () => {
  const bauen = (empfaenger) => ausServer('async function vollmachtEmpfaenger', 'vollmachtEmpfaenger', {
    pushMelden: { empfaenger }, vmZeilen: async () => [], vmKontext: async () => ({}), console: { warn() {} } });
  assert.deepEqual(await bauen(async () => [4, 5])(1), [4, 5]);
  assert.deepEqual(await bauen(async () => { throw new Error('weg'); })(1), []);
});

test('Vollmacht löschen: läuft die Zeit ab, geht der Push an die bis dahin Gefundenen', async () => {
  let geprueft = 0;
  const f = ausServer('async function vollmachtEmpfaenger', 'vollmachtEmpfaenger', {
    pushMelden: { empfaenger: async ({ wer }) => { for (let id = 1; id < 50; id++) await wer({ id }); return ['zu spät']; } },
    vmKontext: async () => ({}), console: { warn() {} },
    vmZeilen: async () => { geprueft++; await new Promise(r => setTimeout(r, 20)); return [{}]; } });
  const uids = await f(1, 70);
  assert.ok(uids.length >= 1 && uids.length < 10, String(uids));
  assert.deepEqual(uids, uids.map((_, i) => i + 1));
  const danach = geprueft;
  await new Promise(r => setTimeout(r, 60));
  assert.ok(geprueft <= danach + 1, 'prüft danach nicht weiter');
});

test('Löschlauf: ein Anstoss für alle betroffenen STWEGs, ohne Änderung keiner', async () => {
  const gemeldet = [];
  const melden = ausServer('function loeschungMelden', 'loeschungMelden', {
    pushMelden: { APPS: pm.APPS, melden: (m) => gemeldet.push(m) },
    stwegSichtLib: { stwegSicht: (g) => g, sichtErlaubt: (g, s) => g.includes(s) } });
  const lauf = async (zeilen, scheitert) => {
    gemeldet.length = 0;
    const umgebung = {
      AUTHENTIK_API_TOKEN: 'x', loeschungMelden: melden, console: { log() {}, warn() {}, error() {} },
      kontoLoeschung: { bereit: async () => {} }, kontoAutoLoeschbar: () => true, authentikAPI: async () => {}, lokalesKontoNachLoeschung: async () => {},
      authentikKontoPerEmail: async (e) => { if (e === scheitert) throw new Error('weg'); return { pk: 1 }; },
      nochAktiverKontakt: async (row, betroffen) => { if (row.aktiv) betroffen.add(row.stweg); return !!row.aktiv; },
      pool: { query: async (sql) => ({ rows: /scheduled_at <= NOW/.test(sql) ? zeilen : [] }) },
    };
    await ausServer('async function processAuthentiKDeletions', 'processAuthentiKDeletions', umgebung)();
  };
  await lauf([{ id: 1, email: 'a', stweg: 3 }, { id: 2, email: 'b', stweg: 3 }, { id: 3, email: 'c', stweg: 5, aktiv: true }, { id: 4, email: 'd', stweg: 7 }], 'd');
  assert.equal(gemeldet.length, 1);
  assert.deepEqual([3, 5, 7].map(s => gemeldet[0].wer({ groups: [s] })), [true, true, false]);
  await lauf([]);
  assert.equal(gemeldet.length, 0);
});

test('WhatsApp-Bot: ein QR-Code heisst nicht gekoppelt', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'whatsapp-bot', 'index.js'), 'utf8');
  const qr = block(src, "client.on('qr'");
  assert.ok(qr.indexOf('isReady = false;') > 0 && qr.indexOf('isReady = false;') < qr.indexOf('await '), 'vor dem ersten await');
});

test('empfaenger(): bestimmt die Personen ohne zu senden', async () => {
  const { pool } = attrappe([{ id: 1, email: 'a@example.org', groups_json: '["technik"]' }, { id: 2, email: 'b@example.org', groups_json: '[]' }]);
  pm.einrichten({ pool });
  assert.deepEqual(await pm.empfaenger({ wer: (p) => p.groups.includes('technik') }), [1]);
});
