// node --test api/test/app-problem.test.js — «Problem melden» (Plan docs/plans/problem-melden.md,
// Server-Welle 1): Eingang streng prüfen, Mengengrenze, freiwillige Anmeldung, NOC nur Technik,
// Löschung nach 90 Tagen. Ohne Datenbank: Pool und Express sind Attrappen.
const test = require('node:test');
const assert = require('node:assert/strict');
const pm = require('../lib/problemmeldung');
const { appProblemRoutes } = require('../routes/app-problem');

const register = (p) => (['ch.rosenweg4303.phone', 'ch.rosenweg4303.salz'].includes(p) ? { art: 'katalog' } : null);
const gut = (x = {}) => ({
  paket: 'ch.rosenweg4303.phone', version: '1.4.0', version_code: 140, plattform: 'android', os_version: 'Android 10',
  geraet: 'Samsung SM-A515F', sprache: 'de-CH', zeitzone: 'Asia/Bangkok', zeit: '2026-12-19T09:30:00+07:00',
  angemeldet: false, netz: { tunnel: true, ipv4: true, ipv6: false },
  anmeldung: { weg: 'browser', gestartet_um: '2026-12-19T09:25:00+07:00', ruecksprung: false, fehler: null },
  browser: { paket: 'com.android.chrome', version: '159.0' }, beschreibung: 'Anmeldung kommt nicht zurück', log: 'Zeile 1\nZeile 2',
  unbekannt: { egal: 1 }, ...x,
});

// ─── Reine Logik ───────────────────────────────────────────────────────────
test('Eingang: Kopf verschachtelt wie commons-rosenweg cloud 0.19.0 (Rosenweg Telefon 1.14.0)', () => {
  const { beschreibung, log, ...kopf } = gut();
  const e = pm.eingabePruefen({ kopf: { ...kopf, name: 'Rosenweg Telefon', api: 29, quelle: 'keine' }, beschreibung, log },
    { registerSuchen: register });
  assert.equal(e.fehler, undefined);
  assert.equal(e.meldung.paket, 'ch.rosenweg4303.phone');
  assert.equal(e.meldung.version_code, 140);
  assert.equal(e.meldung.beschreibung, 'Anmeldung kommt nicht zurück');
  assert.equal(e.meldung.log, 'Zeile 1\nZeile 2');
  assert.deepEqual(e.meldung.netz, { tunnel: true, ipv4: true, ipv6: false });
  // paket oben hat Vorrang, kopf wird dann nicht gelesen
  assert.equal(pm.eingabePruefen({ ...gut(), kopf: { paket: 'ch.rosenweg4303.salz' } }, { registerSuchen: register }).meldung.paket,
    'ch.rosenweg4303.phone');
  assert.equal(pm.eingabePruefen({ kopf: [] }, { registerSuchen: register }).fehler, 'paket fehlt');
  assert.equal(pm.eingabePruefen({ kopf: { paket: 'com.fremd.app' } }, { registerSuchen: register }).fehler, 'paket: keine Rosenweg-App');
});

test('Eingang: gültiger Bericht, unbekannte Felder weg', () => {
  const e = pm.eingabePruefen(gut(), { registerSuchen: register });
  assert.equal(e.fehler, undefined);
  assert.equal(e.meldung.paket, 'ch.rosenweg4303.phone');
  assert.equal(e.meldung.unbekannt, undefined);
  assert.deepEqual(e.meldung.netz, { tunnel: true, ipv4: true, ipv6: false });
  assert.equal(e.meldung.log, 'Zeile 1\nZeile 2');
  const k = pm.kopf(e.meldung, 'ch.rosenweg4303.phone/1.4.0');
  assert.equal(k.log, undefined);
  assert.equal(k.beschreibung, undefined);
  assert.equal(k.browser.paket, 'com.android.chrome');
  assert.equal(k.x_rosenweg_app, 'ch.rosenweg4303.phone/1.4.0');
});

test('Eingang: nur paket ist Pflicht, null = fehlt', () => {
  const e = pm.eingabePruefen({ paket: 'ch.rosenweg4303.salz', netz: null, log: null }, { registerSuchen: register });
  assert.equal(e.fehler, undefined);
  assert.equal(e.meldung.netz, null);
  assert.equal(e.meldung.log, null);
});

test('Eingang: Typen und Grenzen streng', () => {
  const f = (x) => pm.eingabePruefen(gut(x), { registerSuchen: register }).fehler;
  assert.ok(pm.eingabePruefen(null, { registerSuchen: register }).fehler);
  assert.ok(pm.eingabePruefen([], { registerSuchen: register }).fehler);
  assert.match(f({ paket: undefined }), /paket fehlt/);
  assert.match(f({ paket: 'com.fremd.app' }), /keine Rosenweg-App/);
  assert.match(f({ paket: 'kein paket' }), /ungültig/);
  assert.match(f({ version: 140 }), /version: Text/);
  assert.match(f({ version_code: '140' }), /version_code/);
  assert.match(f({ version_code: 1.5 }), /version_code/);
  assert.match(f({ angemeldet: 'ja' }), /angemeldet/);
  assert.match(f({ netz: 'wlan' }), /netz: Objekt/);
  assert.match(f({ netz: { tunnel: 1 } }), /netz.tunnel/);
  assert.match(f({ anmeldung: { ruecksprung: 'nein' } }), /ruecksprung/);
  assert.match(f({ browser: { paket: 'kein paket' } }), /browser.paket/);
  assert.match(f({ beschreibung: 'x'.repeat(2001) }), /2000/);
  assert.equal(f({ beschreibung: 'ä'.repeat(2000) }), undefined, '2000 Zeichen, nicht Bytes');
  assert.match(f({ log: 'x'.repeat(200 * 1024 + 1) }), /200 KB/);
  assert.equal(f({ log: 'x'.repeat(200 * 1024) }), undefined);
  assert.match(f({ log: ['a'] }), /log: Text/);
  assert.match(f({ geraet: 'x'.repeat(101) }), /geraet/);
});

test('Eingang: Steuerzeichen raus, Tokens im Log entfernt', () => {
  const e = pm.eingabePruefen(gut({
    geraet: 'Pixel\u0007 8',
    log: 'Authorization: Bearer eyJhbGciOiJSUzI1NiJ9.abc.def\nrw_app_0123456789abcdef ok\n'
      + '{"refresh_token":"abcdefgh12345678"}\nGET /cb?code=geheim123&state=xyz\u0000',
  }), { registerSuchen: register });
  assert.equal(e.meldung.geraet, 'Pixel  8');
  assert.doesNotMatch(e.meldung.log, /eyJhbGci|0123456789abcdef|abcdefgh12345678|geheim123|xyz/);
  assert.match(e.meldung.log, /Bearer \[entfernt\]/);
  assert.match(e.meldung.log, /\n/);
});

test('Filter der NOC-Liste', () => {
  assert.deepEqual(pm.filterLesen({}), { paket: null, status: 'offen' });
  assert.deepEqual(pm.filterLesen({ paket: 'ch.rosenweg4303.phone', status: 'erledigt' }), { paket: 'ch.rosenweg4303.phone', status: 'erledigt' });
  assert.deepEqual(pm.filterLesen({ paket: "x'; drop", status: 'quatsch' }), { paket: null, status: 'offen' });
});

// ─── Route mit Attrappen ─────────────────────────────────────────────────
function aufbau({ technik = true } = {}) {
  const routen = {};
  const app = {
    post: (pfad, ...h) => { routen['POST ' + pfad] = h; },
    get: (pfad, ...h) => { routen['GET ' + pfad] = h; },
  };
  const db = { zeilen: [], sql: [] };
  const pool = {
    query: async (sql, werte = []) => {
      db.sql.push(sql);
      if (/^\s*INSERT INTO app_problemmeldungen/.test(sql)) {
        const id = db.zeilen.length + 1;
        db.zeilen.push({ id, werte });
        return { rows: [{ id }] };
      }
      if (/^\s*DELETE FROM app_problemmeldungen/.test(sql)) return { rowCount: 2, rows: [] };
      if (/^\s*UPDATE app_problemmeldungen/.test(sql)) {
        return { rows: werte[0] === 1 ? [{ id: 1, erledigt_at: sql.includes('NOW()') ? 'jetzt' : null, erledigt_von: werte[1] }] : [] };
      }
      if (/FROM app_problemmeldungen p LEFT JOIN users u ON u.id = p.user_id WHERE p.id/.test(sql)) {
        return { rows: werte[0] === 1 ? [{ id: 1, log_text: 'Log' }] : [] };
      }
      return { rows: [] };
    },
  };
  const buckets = new Map();
  const rateLimitGuard = (name, key, max) => {
    const k = `${name}:${key}`;
    const n = (buckets.get(k) || 0) + 1;
    if (n > max) return { ok: false };
    buckets.set(k, n);
    return { ok: true };
  };
  let geplant = null;
  const dienst = appProblemRoutes(app, {
    pool, rateLimitGuard,
    authMiddleware: (req, res, next) => { req.user = { email: 'technik@example.ch', groups: technik ? ['technik'] : ['bewohner'] }; return next(); },
    isTechnik: (g) => g.includes('technik'),
    absenderIp: (req) => req.ip,
    istAppToken: (t) => t.startsWith('eyJ'),
    validateAppToken: async (t) => (t === 'eyJgut' ? { id: 7, email: 'rolf@example.ch' } : null),
    karteZugangPruefen: async (pool_, t, ip, anfrage) => {
      assert.deepEqual(anfrage, { methode: 'POST', pfad: 'apps/problem' });
      return t === 'rw_app_gut' ? { user: { id: 8 }, sitzung: {} } : null;
    },
    taeglichUm: (h, m, fn) => { geplant = fn; },
    registerSuchen: register,
  });
  async function rufe(schluessel, { body = {}, headers = {}, ip = '203.0.113.5', params = {}, query = {} } = {}) {
    const req = { body, headers, ip, params, query };
    const res = {
      status: 200, daten: undefined, kopf: {},
      set(k, v) { this.kopf[k] = v; return this; },
      json(d) { this.daten = d; return this; },
    };
    res.status = function (s) { this.code = s; return this; };
    res.code = 200;
    const h = routen[schluessel];
    let i = 0;
    const weiter = async () => { const f = h[i++]; if (f) await f(req, res, weiter); };
    await weiter();
    return res;
  }
  return { rufe, db, routen, dienst, geplant: () => geplant };
}

test('POST: ohne Anmeldung -> 201 {id}, gespeichert ohne Person', async () => {
  const a = aufbau();
  const r = await a.rufe('POST /api/apps/problem', { body: gut(), headers: { 'x-rosenweg-app': 'ch.rosenweg4303.phone' } });
  assert.equal(r.code, 201);
  assert.deepEqual(r.daten, { id: 1 });
  const w = a.db.zeilen[0].werte;
  assert.equal(w[0], null, 'user_id');
  assert.equal(w[1], 'ch.rosenweg4303.phone');
  assert.equal(JSON.parse(w[7]).x_rosenweg_app, 'ch.rosenweg4303.phone');
  assert.equal(w[8], 'Zeile 1\nZeile 2');
  assert.equal(w[9], '203.0.113.5');
  assert.ok(a.db.sql.some((s) => /CREATE TABLE IF NOT EXISTS app_problemmeldungen/.test(s)));
});

test('POST: mit Authentik-Token bzw. rw_app_ -> Person; ungültiges Token -> trotzdem angenommen', async () => {
  const a = aufbau();
  await a.rufe('POST /api/apps/problem', { body: gut(), headers: { authorization: 'Bearer eyJgut' }, ip: '198.51.100.1' });
  await a.rufe('POST /api/apps/problem', { body: gut(), headers: { authorization: 'Bearer rw_app_gut' }, ip: '198.51.100.2' });
  const r = await a.rufe('POST /api/apps/problem', { body: gut(), headers: { authorization: 'Bearer eyJabgelaufen' }, ip: '198.51.100.3' });
  assert.equal(r.code, 201);
  assert.deepEqual(a.db.zeilen.map((z) => z.werte[0]), [7, 8, null]);
});

test('POST: 400 bei falschem Body, fremdem Paket', async () => {
  const a = aufbau();
  let r = await a.rufe('POST /api/apps/problem', { body: gut({ paket: 'com.fremd.app' }) });
  assert.equal(r.code, 400);
  r = await a.rufe('POST /api/apps/problem', { body: gut({ angemeldet: 'nein' }) });
  assert.equal(r.code, 400);
  assert.equal(a.db.zeilen.length, 0);
});

test('POST: 5 je IP und Stunde, 100 gesamt -> 429 mit deutscher Meldung', async () => {
  const a = aufbau();
  for (let i = 0; i < 5; i++) assert.equal((await a.rufe('POST /api/apps/problem', { body: gut() })).code, 201);
  const r = await a.rufe('POST /api/apps/problem', { body: gut() });
  assert.equal(r.code, 429);
  assert.match(r.daten.error, /Zu viele Problemmeldungen/);
  // gesamt: 100 aus verschiedenen IPs (5 sind schon verbraucht)
  for (let i = 0; i < 95; i++) assert.equal((await a.rufe('POST /api/apps/problem', { body: gut(), ip: `192.0.2.${i}` })).code, 201);
  assert.equal((await a.rufe('POST /api/apps/problem', { body: gut(), ip: '192.0.2.250' })).code, 429);
  assert.equal(a.db.zeilen.length, 100);
});

test('NOC: nur Technik, Filter, Bericht, erledigt', async () => {
  const nicht = aufbau({ technik: false });
  assert.equal((await nicht.rufe('GET /api/isp/noc/problemmeldungen')).code, 403);
  assert.equal((await nicht.rufe('GET /api/isp/noc/problemmeldungen/:id', { params: { id: '1' } })).code, 403);
  assert.equal((await nicht.rufe('POST /api/isp/noc/problemmeldungen/:id/erledigt', { params: { id: '1' } })).code, 403);

  const a = aufbau();
  let r = await a.rufe('GET /api/isp/noc/problemmeldungen', { query: { paket: 'ch.rosenweg4303.phone', status: 'erledigt' } });
  assert.equal(r.code, 200);
  assert.deepEqual(r.daten.filter, { paket: 'ch.rosenweg4303.phone', status: 'erledigt' });
  const liste = a.db.sql.find((s) => /ORDER BY p.created_at DESC/.test(s));
  assert.match(liste, /p.paket = \$1/);
  assert.match(liste, /erledigt_at IS NOT NULL/);
  assert.doesNotMatch(liste, /SELECT p\.\*|, p\.log_text\b/, 'Liste ohne Log');

  r = await a.rufe('GET /api/isp/noc/problemmeldungen/:id', { params: { id: '1' } });
  assert.equal(r.daten.meldung.log_text, 'Log');
  assert.equal((await a.rufe('GET /api/isp/noc/problemmeldungen/:id', { params: { id: '2' } })).code, 404);
  assert.equal((await a.rufe('GET /api/isp/noc/problemmeldungen/:id', { params: { id: '1 OR 1=1' } })).code, 400);

  r = await a.rufe('POST /api/isp/noc/problemmeldungen/:id/erledigt', { params: { id: '1' }, body: {} });
  assert.equal(r.daten.erledigt_von, 'technik@example.ch');
  r = await a.rufe('POST /api/isp/noc/problemmeldungen/:id/erledigt', { params: { id: '1' }, body: { erledigt: false } });
  assert.equal(r.daten.erledigt_at, null);
  assert.equal((await a.rufe('POST /api/isp/noc/problemmeldungen/:id/erledigt', { params: { id: '1' }, body: { erledigt: 'ja' } })).code, 400);
});

test('Aufräumen: täglich geplant, löscht älter als 90 Tage', async () => {
  const a = aufbau();
  assert.equal(typeof a.geplant(), 'function');
  assert.equal(await a.dienst.aufraeumen(), 2);
  const sql = a.db.sql.find((s) => /DELETE FROM app_problemmeldungen/.test(s));
  assert.match(sql, /created_at < NOW\(\) - make_interval\(days => \$1\)/);
  assert.equal(pm.AUFBEWAHRUNG_TAGE, 90);
});
