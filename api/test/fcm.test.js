// node --test api/test/fcm.test.js — FCM-Versand (lib/fcm.js) und Push-Geraete ohne Netz/Postgres
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { erstelle, zusicherung, tokenTot } = require('../lib/fcm');
const { benachrichtigen } = require('../routes/push-geraete');

const UHR = 'ch.rosenweg4303.clock';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const konto = { project_id: 'rw-uhr', client_email: 'x@rw-uhr.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.googleapis.com/token' };
const still = { log() {}, warn() {} };

function verzeichnis() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-'));
  fs.writeFileSync(path.join(d, `${UHR}.json`), JSON.stringify(konto));
  return d;
}

function netz(antworten) {
  const aufrufe = [];
  return {
    aufrufe,
    holen: async (url, opt) => {
      aufrufe.push({ url, opt });
      if (url.includes('oauth2')) return { ok: true, status: 200, json: async () => ({ access_token: 'zt', expires_in: 3600 }) };
      const a = antworten.shift() || { status: 200, json: {} };
      return { ok: a.status === 200, status: a.status, json: async () => a.json };
    },
  };
}

test('zusicherung: RS256 mit dem Schluessel des Projekts', () => {
  const [k, i, s] = zusicherung(konto, 1000).split('.');
  const inhalt = JSON.parse(Buffer.from(i, 'base64url'));
  assert.equal(inhalt.iss, konto.client_email);
  assert.equal(inhalt.exp, 4600);
  assert.ok(crypto.createVerify('RSA-SHA256').update(`${k}.${i}`).verify(publicKey, Buffer.from(s, 'base64url')));
});

test('senden: Datennachricht, Zugang wird wiederverwendet', async () => {
  const n = netz([]);
  const f = erstelle({ verzeichnis: verzeichnis(), holen: n.holen, log: still });
  assert.equal(f.aktiv(UHR), true);
  assert.equal(f.aktiv('ch.rosenweg4303.home'), false);
  assert.deepEqual(f.pakete(), [UHR]);
  assert.equal((await f.senden(UHR, { token: 't1' }, { art: 'app-daten', version: 9 })).ok, true);
  await f.senden(UHR, { topic: 'apps-katalog' }, { art: 'katalog' });
  assert.equal(n.aufrufe.filter(a => a.url.includes('oauth2')).length, 1);
  const m = JSON.parse(n.aufrufe[1].opt.body).message;
  assert.equal(n.aufrufe[1].url, 'https://fcm.googleapis.com/v1/projects/rw-uhr/messages:send');
  assert.deepEqual(m.data, { art: 'app-daten', version: '9' });
  assert.equal(m.token, 't1');
  assert.equal(m.android.priority, 'high');
  assert.equal(JSON.parse(n.aufrufe[2].opt.body).message.topic, 'apps-katalog');
});

test('senden: ohne Schluessel aus, ohne Netz', async () => {
  const n = netz([]);
  const f = erstelle({ verzeichnis: '/gibt/es/nicht', holen: n.holen, log: still });
  assert.deepEqual(await f.senden(UHR, { token: 't' }, {}), { ok: false, tot: false, aus: true });
  assert.equal(n.aufrufe.length, 0);
});

test('tokenTot: UNREGISTERED und 404', () => {
  assert.equal(tokenTot(404, {}), true);
  assert.equal(tokenTot(400, { error: { status: 'INVALID_ARGUMENT' } }), true);
  assert.equal(tokenTot(403, { error: { details: [{ errorCode: 'UNREGISTERED' }] } }), true);
  assert.equal(tokenTot(500, { error: { status: 'INTERNAL' } }), false);
});

test('benachrichtigen: alle Geraete ausser dem ausloesenden, tote Tokens weg', async () => {
  const geloescht = [];
  const pool = { query: async (sql, p) => {
    if (sql.includes('push:ziele')) return { rows: ['a', 'b', 'c'].filter(t => t !== p[2]).map(token => ({ token })) };
    if (sql.includes('push:tot')) { geloescht.push(p[0]); return { rowCount: 1 }; }
    return { rows: [] };
  } };
  const gesendet = [];
  const fcm = { aktiv: () => true, senden: async (app, ziel) => { gesendet.push(ziel.token); return ziel.token === 'c' ? { ok: false, tot: true } : { ok: true, tot: false }; } };
  const n = await benachrichtigen({ pool, fcm, userId: 1, app: UHR, ausser: 'a', daten: { art: 'app-daten' }, log: still });
  assert.equal(n, 1);
  assert.deepEqual(gesendet.sort(), ['b', 'c']);
  assert.deepEqual(geloescht, ['c']);
});

test('gemeinsames Projekt: ohne eigenen Schluessel fuer alle Apps, Themen je Projekt einmal', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-'));
  fs.writeFileSync(path.join(d, 'rosenweg-4303.json'), JSON.stringify({ ...konto, project_id: 'rosenweg-4303' }));
  const n = netz([]);
  const f = erstelle({ verzeichnis: d, holen: n.holen, log: still });
  assert.equal(f.aktiv('ch.rosenweg4303.home'), true);
  assert.deepEqual(f.projekte(), ['ch.rosenweg4303.alle']);
  assert.equal((await f.senden('ch.rosenweg4303.home', { token: 't1' }, { art: 'x' })).ok, true);
  assert.equal(n.aufrufe[1].url, 'https://fcm.googleapis.com/v1/projects/rosenweg-4303/messages:send');
});

test('Umzug: gemeinsamer Schluessel zuerst, bei SENDER_ID_MISMATCH der alte der App', async () => {
  const d = verzeichnis();
  const g = path.join(d, 'gemeinsam.json');
  fs.writeFileSync(g, JSON.stringify({ ...konto, project_id: 'rosenweg-4303' }));
  const n = netz([{ status: 403, json: { error: { status: 'PERMISSION_DENIED', details: [{ errorCode: 'SENDER_ID_MISMATCH' }] } } }]);
  const f = erstelle({ verzeichnis: d, gemeinsam: g, holen: n.holen, log: still });
  assert.deepEqual(f.projekte(), ['ch.rosenweg4303.alle', UHR]);
  const a = await f.senden(UHR, { token: 'alt' }, { art: 'app-daten' });
  assert.deepEqual(a, { ok: true, tot: false });
  const sendungen = n.aufrufe.filter(x => x.url.includes('messages:send')).map(x => x.url);
  assert.deepEqual(sendungen, [
    'https://fcm.googleapis.com/v1/projects/rosenweg-4303/messages:send',
    'https://fcm.googleapis.com/v1/projects/rw-uhr/messages:send',
  ]);
});
