// node --test api/test/heizraum-meldung.test.js — Heizraum-Wächter (ioBroker) und sein Weg über die Kern-API
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { technikMeldungRouter, voicemailMeldung } = require('../routes/technik-meldung');

async function mitApi(fn, { schluessel = 'mg_x', frei = true } = {}) {
  const rufe = [];
  const app = express();
  app.use(express.json());
  app.use('/api/technik', technikMeldungRouter({
    schluessel, rateLimitGuard: () => ({ ok: frei }),
    technik: {
      technikMelden: async (m) => { rufe.push(['melden', m]); return { whatsapp: true, messenger: true }; },
      technikEntwarnen: async (m) => { rufe.push(['entwarnen', m]); return { whatsapp: false, zurueckgenommen: 1 }; },
    },
  }));
  const s = app.listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const senden = async (body, key = 'mg_x') => {
    const r = await fetch(`http://127.0.0.1:${s.address().port}/api/technik/heizraum`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Messaging-Key': key } : {}) }, body: JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  try { await fn(senden, rufe); } finally { s.closeAllConnections(); s.close(); }
}

test('Endpunkt: nur mit Schlüssel, nur bekannte Vorgänge, Ziel und Schlüssel des Vorgangs stehen fest', async () => {
  await mitApi(async (senden, rufe) => {
    const gut = { vorgang: 'temperatur', text: 'warm' };
    assert.equal((await senden(gut, null))[0], 401);
    assert.equal((await senden(gut, 'falsch'))[0], 401);
    for (const b of [{ vorgang: 'rauch', text: 'x' }, { vorgang: 'temperatur' }, { vorgang: 'temperatur', text: ' ' }, { vorgang: 'temperatur', text: {} }]) assert.equal((await senden(b))[0], 400);
    assert.equal(rufe.length, 0);
    assert.deepEqual(await senden({ ...gut, chatId: 'andere@g.us', sourceType: 'x', schluessel: 'zaehler:1' }), [200, { ok: true, whatsapp: true }]);
    assert.deepEqual(await senden({ vorgang: 'sensor', text: 'gut', entwarnung: true }), [200, { ok: true, whatsapp: false }]);
    assert.deepEqual(rufe, [
      ['melden', { text: 'warm', sourceType: 'heizraum', schluessel: 'heizraum:temperatur' }],
      ['entwarnen', { text: 'gut', sourceType: 'heizraum', schluessel: 'heizraum:sensor' }]]);
  });
  await mitApi(async (senden) => assert.equal((await senden({ vorgang: 'sensor', text: 'x' }, ''))[0], 503), { schluessel: '' });
  await mitApi(async (senden) => assert.equal((await senden({ vorgang: 'sensor', text: 'x' }))[0], 429), { frei: false });
});

test('Scheitert das Melden, kommt sofort 500 statt keiner Antwort (Heizraum und Voicemail)', async (t) => {
  t.mock.method(console, 'error', () => {});
  const wirft = async () => { throw new Error('geheimes Detail'); };
  const app = express();
  app.use(express.json());
  app.use('/api/technik', technikMeldungRouter({ schluessel: 'mg_x', rateLimitGuard: () => ({ ok: true }), technik: { technikMelden: wirft, technikEntwarnen: wirft } }));
  app.post('/voicemail', voicemailMeldung({ technikMelden: wirft }));
  app.post('/voicemail-gut', voicemailMeldung({ technikMelden: async (m) => ({ whatsapp: m.text === 'Hallo', messenger: false }) }));
  const s = app.listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const senden = async (weg, body) => {
    const r = await fetch(`http://127.0.0.1:${s.address().port}${weg}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Messaging-Key': 'mg_x' }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    return [r.status, await r.text()];
  };
  try {
    for (const [weg, body] of [['/api/technik/heizraum', { vorgang: 'sensor', text: 'x' }], ['/api/technik/heizraum', { vorgang: 'sensor', text: 'x', entwarnung: true }], ['/voicemail', { text: 'x' }]]) {
      const [status, text] = await senden(weg, body);
      assert.equal(status, 500, weg); assert.doesNotMatch(text, /geheimes Detail/);
    }
    assert.equal((await senden('/voicemail', { text: ' ' }))[0], 400);
    assert.deepEqual(await senden('/voicemail-gut', { text: 'Hallo' }), [200, '{"ok":true,"whatsapp":true}']);
  } finally { s.closeAllConnections(); s.close(); }
});

// Das ioBroker-Script mit nachgestellten ioBroker-Funktionen
function waechter(antwort) {
  const st = {}, rufe = [];
  let pruefen;
  const temp = { val: 30, ts: Date.now() };
  const ctx = {
    getState: (id) => (id.startsWith('shelly') ? temp : { val: st[id] }), setState: (id, v) => { st[id] = v; }, createState: (id, v) => { st[id] = v; },
    log() {}, setTimeout: (f) => f(), setInterval: (f) => { pruefen = f; },
    httpPost: (url, body, _o, cb) => { rufe.push([url.includes('/api/technik/') ? 'api' : 'direkt', JSON.parse(body)]); if (url.includes('/api/technik/')) antwort(cb); else cb(null, { statusCode: 200 }); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', '..', 'iobroker', 'heizraum-temp.js'), 'utf8'), ctx);
  return { rufe, bei: (val, ts = Date.now()) => { rufe.length = 0; Object.assign(temp, { val, ts }); pruefen(); return rufe.map(([w, b]) => [w, b.vorgang, b.entwarnung]); } };
}

test('Wächter: Warnung, Alarm und Entwarnung gehen über die API, je Zustand einmal', () => {
  const w = waechter((cb) => cb(null, { statusCode: 200, data: '{"ok":true,"whatsapp":true}' }));
  assert.deepEqual(w.bei(30), []);
  assert.deepEqual(w.bei(41), [['api', 'temperatur', false]]);
  assert.deepEqual(w.bei(41), []);
  assert.deepEqual(w.bei(46), [['api', 'temperatur', false]]);
  assert.match(w.rufe[0][1].text, /HEIZRAUM-ALARM Rosenweg 9 — 46\.0/);
  assert.deepEqual(w.bei(30), [['api', 'temperatur', true]]);
  assert.deepEqual(w.bei(30, 0), [['api', 'sensor', false]]);
  assert.deepEqual(w.bei(30), [['api', 'sensor', true]]);
});

test('Wächter: nimmt die API nichts an, geht dieselbe Meldung direkt an WhatsApp', () => {
  for (const antwort of [
    (cb) => cb('ECONNREFUSED'), (cb) => cb(null, { statusCode: 503, data: '{}' }), (cb) => cb('401', { statusCode: 401, data: '{}' }),
    (cb) => cb(null, { statusCode: 200, data: '<html>' }), (cb) => cb(null, { statusCode: 200, data: '{"ok":true,"whatsapp":false}' }), (cb) => cb(null, undefined),
  ]) {
    const w = waechter(antwort);
    w.bei(46);
    assert.deepEqual(w.rufe.map((r) => r[0]), ['api', 'direkt']);
    assert.equal(w.rufe[1][1].to, '120363407257445046@g.us');
    assert.equal(w.rufe[1][1].body, w.rufe[0][1].text);
  }
});
