// node --test api/test/internet-messung.test.js — Rosenweg ISP (Web): Messung vom Rosenweg ins
// Internet, Weiterreichen an den Messdienst auf CT 146 (routes/internet-messung.js). Ohne Netz.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { internetMessungRoutes, standFuerApp } = require('../routes/internet-messung');

const LAUF = 'AbCdEfGhIjKlMnOpQrStUv';
const STAND = {
  stand: 'laeuft', begonnen: '2026-12-27T13:00:00Z', beendet: null, neue_ab: null, neu: true, lauf: LAUF, geheim: 'x',
  orte: [{
    id: 'frankfurt', name: 'Frankfurt', ping_ms: 8.8, intern: 1,
    download: { stand: 'gemessen', mbit: 912.3, ip: 6, ziel: 'fra.speedtest.clouvider.net', befehl: 'iperf3' },
    upload: { stand: 'laeuft' },
  }],
};

function aufbauen({ antwort = { status: 200, text: JSON.stringify(STAND) }, wirft = null, url = 'http://ct146:8098', token = 'mess-token', user = { email: 'erika.muster@example.org' } } = {}) {
  const routen = {};
  const app = {};
  for (const m of ['get', 'post', 'delete']) app[m] = (muster, ...h) => { routen[`${m.toUpperCase()} ${muster}`] = h; };
  const aufrufe = [];
  internetMessungRoutes(app, {
    url, token,
    authMiddleware: (req, res, next) => (req.angemeldet ? next() : res.status(401).json({ error: 'Nicht authentifiziert' })),
    fetchFn: async (u, opt) => {
      aufrufe.push({ url: u, ...opt });
      if (wirft) throw wirft;
      return { status: antwort.status, text: async () => antwort.text };
    },
  });
  const rufen = async (route, { angemeldet = true, params = {}, body, query } = {}) => {
    const req = { angemeldet, user: angemeldet ? user : undefined, params, body, query };
    const res = { code: 200, kopf: {}, locals: {}, status(c) { this.code = c; return this; }, json(d) { this.daten = d; return this; }, set(k, v) { this.kopf[k] = v; return this; } };
    for (const h of routen[route]) {
      let weiter = false;
      await h(req, res, () => { weiter = true; });
      if (!weiter) break;
    }
    return res;
  };
  return { rufen, aufrufe, routen };
}
const WEG = '/api/isp/internet-messung';

test('ohne Anmeldung geht nichts an den Messdienst', async () => {
  const a = aufbauen();
  for (const r of Object.keys(a.routen)) assert.equal((await a.rufen(r, { angemeldet: false, params: { lauf: LAUF } })).code, 401, r);
  const ohne = aufbauen({ user: {} });
  assert.equal((await ohne.rufen(`POST ${WEG}`)).code, 403);
  assert.equal(a.aufrufe.length + ohne.aufrufe.length, 0);
});

test('starten: nichts aus der Anfrage geht weiter, nur bekannte Felder kommen zurück', async () => {
  const a = aufbauen();
  const res = await a.rufen(`POST ${WEG}`, { body: { ziel: 'boese.example.org', port: 22 }, query: { ziel: 'boese.example.org' } });
  assert.equal(res.code, 200);
  assert.equal(res.kopf['Cache-Control'], 'no-store');
  assert.deepEqual(res.daten, {
    stand: 'laeuft', begonnen: '2026-12-27T13:00:00Z', beendet: null, neue_ab: null, neu: true, lauf: LAUF,
    orte: [{ id: 'frankfurt', name: 'Frankfurt', ping_ms: 8.8, download: { stand: 'gemessen', mbit: 912.3, ip: 6, ziel: 'fra.speedtest.clouvider.net' }, upload: { stand: 'laeuft' } }],
  });
  assert.equal(a.aufrufe.length, 1);
  assert.equal(a.aufrufe[0].url, 'http://ct146:8098/messung');
  assert.equal(a.aufrufe[0].method, 'POST');
  assert.equal(a.aufrufe[0].headers.Authorization, 'Bearer mess-token');
  assert.equal(a.aufrufe[0].body, undefined);
  assert.ok(!JSON.stringify(a.aufrufe).includes('boese'));
});

test('abbrechen: nur eine Kennung in der erwarteten Form erreicht den Messdienst', async () => {
  const a = aufbauen({ antwort: { status: 200, text: '{"ok":true}' } });
  for (const lauf of ['../messung', 'kurz', `${LAUF}/x`, `${LAUF}?a=1`]) {
    assert.equal((await a.rufen(`DELETE ${WEG}/:lauf`, { params: { lauf } })).code, 404, lauf);
  }
  assert.equal(a.aufrufe.length, 0);
  assert.deepEqual((await a.rufen(`DELETE ${WEG}/:lauf`, { params: { lauf: LAUF } })).daten, { ok: true });
  assert.equal(a.aufrufe[0].url, `http://ct146:8098/messung/${LAUF}`);
  const weg = aufbauen({ antwort: { status: 404, text: '{"error":"x"}' } });
  assert.equal((await weg.rufen(`DELETE ${WEG}/:lauf`, { params: { lauf: LAUF } })).code, 404);
});

test('nie eine falsche 0: «gemessen» ohne brauchbare Zahl ist kein Messwert', () => {
  for (const mbit of [0, null, -1, 'viel', undefined]) {
    const o = standFuerApp({ stand: 'fertig', orte: [{ id: 'x', name: 'X', ping_ms: 0, download: { stand: 'gemessen', mbit }, upload: { stand: 'besetzt', mbit: 0 } }] }).orte[0];
    assert.deepEqual([o.ping_ms, o.download, o.upload], [null, { stand: 'nicht_erreichbar' }, { stand: 'besetzt' }]);
  }
});

test('nicht eingerichtet 503, Messdienst weg oder unverständlich 502 ohne Einzelheiten', async () => {
  assert.equal((await aufbauen({ token: '' }).rufen(`GET ${WEG}`)).code, 503);
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const f of [{ wirft: new Error('connect ECONNREFUSED 100.64.2.64') }, { antwort: { status: 401, text: '{}' } }, { antwort: { status: 200, text: '<html>' } }, { antwort: { status: 200, text: '{}' } }, { antwort: { status: 200, text: 'x'.repeat(70000) } }]) {
      const res = await aufbauen(f).rufen(`GET ${WEG}`);
      assert.equal(res.code, 502);
      assert.ok(!JSON.stringify(res.daten).includes('100.64'));
    }
  } finally { console.warn = warn; }
});

test('Tagesgrenze: klarer Text mit dem letzten Ergebnis', () => {
  const d = standFuerApp({ stand: 'fertig', tagesgrenze: true, neue_ab: '2026-12-28T09:00:00Z', orte: [] });
  assert.equal(d.tagesgrenze, true);
  assert.match(d.hinweis, /letzten 24 Stunden.*Sie sehen das letzte Ergebnis/);
  assert.ok(!('hinweis' in standFuerApp({ stand: 'fertig', tagesgrenze: false, orte: [] })));
});

test('Protokoll: wer startet oder abbricht, nicht wer nur das Ergebnis bekommt; Kennung bleibt draussen', async () => {
  const { eintrag } = require('../lib/isp-protokoll');
  const start = await aufbauen().rufen(`POST ${WEG}`);
  assert.deepEqual(eintrag('POST', '/internet-messung', {}, 200, start.locals.ispProtokollAktion),
    { bereich: 'isp', aktion: 'gestartet', ziel: 'Messung ins Internet', detail: null });
  const alt = await aufbauen({ antwort: { status: 200, text: JSON.stringify({ ...STAND, neu: false }) } }).rufen(`POST ${WEG}`);
  assert.equal(eintrag('POST', '/internet-messung', {}, 200, alt.locals.ispProtokollAktion ?? null), null);
  const ab = await aufbauen({ antwort: { status: 200, text: '{"ok":true}' } }).rufen(`DELETE ${WEG}/:lauf`, { params: { lauf: LAUF } });
  const e = eintrag('DELETE', `/internet-messung/${LAUF}`, undefined, 200, ab.locals.ispProtokollAktion);
  assert.equal(e.aktion, 'abgebrochen');
  assert.ok(!JSON.stringify(e).includes(LAUF));
});

test('server.js bindet die Route mit der Anmeldung ein', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(s, /require\('\.\/routes\/internet-messung'\)\.internetMessungRoutes\(app, \{\s*authMiddleware,/);
});
