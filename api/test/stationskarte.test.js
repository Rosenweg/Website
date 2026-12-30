// node --test api/test/stationskarte.test.js — Karten-Anmeldung an den Stationen
// (lib/stationskarte.js). Datenbank, UniFi Access und Ausgabestelle sind Attrappen.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.KARTEN_AUSWEIS_SECRET = 'g'.repeat(40);
process.env.KARTEN_AUSWEIS_URLS = 'http://dc-a:8447,http://dc-b:8447/';
const sk = require('../lib/stationskarte');

const CSR = '-----BEGIN CERTIFICATE REQUEST-----\nQUJD\n-----END CERTIFICATE REQUEST-----\n';
const CERT = '-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----\n';
const GUT = { benutzer: 'anna.muster', zertifikat: CERT, ca: CERT };
const antwort = (status, j) => ({ ok: status < 300, status, json: async () => j });

function aufbau({ karte, konto = { email: 'Anna@example.ch', active: true }, zahlen = {}, holen, role = 'desktop' } = {}) {
  const sql = [], protokoll = [], geholt = [];
  const d = sk.erstelle({
    pool: { async query(q, p) {
      sql.push({ q, p });
      if (/COUNT\(\*\)/.test(q)) return { rows: [{ geraet: 0, alle: 0, uid: 0, global: 0, ...zahlen }] };
      if (/FROM users/.test(q)) return { rows: konto ? [konto] : [] };
      return { rows: [], rowCount: 0 };
    } },
    karteNachschlagen: async () => { if (karte instanceof Error) throw karte; return karte
      || { found: true, assigned: true, display_id: '0042', person: { email: 'anna@example.ch', name: 'Anna Muster' }, karte: { token: 'tok-1' } }; },
    kartenProtokollieren: async (aktion, f) => { protokoll.push({ aktion, ...f }); },
    absenderIp: () => '198.51.100.7',
    holen: async (x) => { geholt.push(x); return holen || { ok: true, ...GUT }; },
  });
  const los = async (body = { uid: '04:d4:c2:27:c2:2a:81', csr: CSR }) => {
    const res = { code: 200, set() {}, status(c) { this.code = c; return this; }, json(j) { this.j = j; return this; } };
    await d.anmelden({ station: { id: 'desktop-test', role }, body }, res);
    return res;
  };
  return { d, los, sql, protokoll, geholt };
}
const eintrag = (sql) => sql.find(s => /INSERT INTO station_karten_anmeldungen/.test(s.q));

test('gültige Karte: Zertifikat, Eintrag für den Entzug, Protokoll ohne UID', async () => {
  const x = aufbau();
  const r = await x.los();
  assert.equal(r.code, 200);
  assert.deepEqual(r.j, { ok: true, benutzer: 'anna.muster', name: 'Anna Muster', zertifikat: CERT, ca: CERT });
  assert.deepEqual(x.geholt, [{ email: 'anna@example.ch', csr: CSR, station: 'desktop-test' }]);
  assert.deepEqual(eintrag(x.sql).p, ['desktop-test', 'anna.muster', 'anna@example.ch', 'tok-1', '0042']);
  assert.equal(x.protokoll[0].erfolg, true);
  assert.doesNotMatch(JSON.stringify([x.protokoll, x.sql]), /04D4C227C22A81/i);
});

test('Absagen sehen von aussen gleich aus und holen kein Zertifikat', async () => {
  const p = { email: 'anna@example.ch', name: 'Anna' };
  const faelle = [
    [{ karte: { found: false } }, 'unbekannt'],
    [{ karte: { found: true, assigned: false, person: p } }, 'gesperrt'],
    [{ karte: { found: true, assigned: true, person: null } }, 'ohne-person'],
    [{ konto: null }, 'kein-konto'],
    [{ konto: { email: 'anna@example.ch', active: false } }, 'konto-inaktiv'],
    [{ holen: { ok: false, grund: 'gruppe', stoerung: false } }, 'ad:gruppe'],
  ];
  const antworten = new Set();
  for (const [opt, grund] of faelle) {
    const x = aufbau(opt);
    const r = await x.los();
    assert.equal(r.code, 403, grund);
    antworten.add(JSON.stringify(r.j));
    assert.equal(x.protokoll[0].detail, grund);
    assert.equal(x.geholt.length, opt.holen ? 1 : 0, grund);
    assert.equal(eintrag(x.sql), undefined, grund);
  }
  assert.equal(antworten.size, 1);
});

test('Störung ist keine Absage; Rolle, Bremse, Anfrage', async () => {
  assert.equal((await aufbau({ karte: new Error('weg') }).los()).code, 502);
  assert.equal((await aufbau({ holen: { ok: false, grund: 'intern', stoerung: true } }).los()).code, 502);
  assert.equal((await aufbau({ role: 'kiosk' }).los()).code, 403);
  assert.equal((await aufbau({ zahlen: { uid: 5 } }).los()).code, 429);
  assert.equal((await aufbau({ zahlen: { geraet: 10 } }).los()).code, 429);
  for (const b of [{}, { uid: 'zz', csr: CSR }, { uid: '04D4C227', csr: 'x' }, { uid: '04D4C227', csr: CSR + 'x'.repeat(7000) }]) {
    assert.equal((await aufbau().los(b)).code, 400);
  }
});

test('ohne Geheimnis ist die Funktion aus', async () => {
  const alt = process.env.KARTEN_AUSWEIS_SECRET;
  process.env.KARTEN_AUSWEIS_SECRET = '';
  try {
    const x = aufbau();
    assert.equal((await x.los()).code, 503);
    assert.deepEqual(await x.d.entzogeneBenutzer('desktop-test'), []);
    assert.equal(x.sql.length, 0);
  } finally { process.env.KARTEN_AUSWEIS_SECRET = alt; }
});

test('Ausgabestelle: Unterschrift stimmt, zweiter DC nur bei Störung', async () => {
  const x = { email: 'a@b.ch', csr: CSR, station: 's' };
  const rufe = [];
  const f = (...antworten) => async (url, o) => {
    rufe.push({ url, o });
    const a = antworten[rufe.length - 1];
    if (a instanceof Error) throw a;
    return a;
  };
  assert.equal((await sk.ausweisHolen(x, { fetchImpl: f(new Error('weg'), antwort(200, GUT)) })).benutzer, 'anna.muster');
  assert.deepEqual(rufe.map(r => r.url), ['http://dc-a:8447/ausweis', 'http://dc-b:8447/ausweis']);
  for (const r of rufe) {
    assert.equal(r.o.headers['X-Signatur'], crypto.createHmac('sha256', 'g'.repeat(40)).update(r.o.body).digest('hex'));
  }
  assert.notEqual(JSON.parse(rufe[0].o.body).nonce, JSON.parse(rufe[1].o.body).nonce);
  rufe.length = 0;
  assert.deepEqual(await sk.ausweisHolen(x, { fetchImpl: f(antwort(403, { grund: 'gruppe' })) }), { ok: false, grund: 'gruppe', stoerung: false });
  assert.equal(rufe.length, 1);
  rufe.length = 0;
  assert.equal((await sk.ausweisHolen(x, { fetchImpl: f(antwort(403, { grund: 'zeit' }), antwort(200, GUT)) })).ok, true);
  rufe.length = 0;
  const schlecht = antwort(200, { ...GUT, benutzer: '../root' });
  assert.deepEqual(await sk.ausweisHolen(x, { fetchImpl: f(schlecht, schlecht) }), { ok: false, grund: 'http-200', stoerung: true });
});

test('Entzug ohne Karte macht nichts', async () => {
  const x = aufbau();
  assert.equal(await x.d.karteEntzogen({}), 0);
  assert.equal(x.sql.length, 0);
});
