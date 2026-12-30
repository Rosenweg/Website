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
const GUT = { benutzer: 'anna.muster', zertifikat: CERT };
const mac = (t) => crypto.createHmac('sha256', 'g'.repeat(40)).update(t).digest('hex');
// Antwort der Ausgabestelle, unterschrieben über die Nonce der Anfrage (falsch: Unterschrift fehlt/passt nicht)
const antwort = (status, j, falsch) => (o) => {
  const text = JSON.stringify(j);
  const sig = falsch === undefined ? mac(`${JSON.parse(o.body).nonce}.${text}`) : falsch;
  return { ok: status < 300, status, text: async () => text, headers: { get: () => sig } };
};

function aufbau({ karte, konto = { email: 'Anna@example.ch', active: true }, zahlen = {}, holen, role = 'desktop', status = 'aktiv', live, offen = true } = {}) {
  const sql = [], protokoll = [], geholt = [];
  const d = sk.erstelle({
    pool: { async query(q, p) {
      sql.push({ q, p });
      if (/COUNT\(\*\)/.test(q)) return { rows: [{ geraet: 0, alle: 0, uid: 0, global: 0, ...zahlen }] };
      if (/FROM users/.test(q)) return { rows: konto ? [konto] : [] };
      if (/INSERT INTO station_karten_anmeldungen/.test(q)) return { rows: [{ id: 7 }] };
      if (/SELECT 1 FROM station_karten_anmeldungen/.test(q)) return { rows: offen ? [{}] : [] };
      if (/RETURNING id, email/.test(q)) return { rows: [{ id: 7, email: 'anna@example.ch', access_karten_token: 'tok-1', access_user_id: 'u-1' }] };
      return { rows: [], rowCount: 0 };
    } },
    accessKartenBesitzerId: (k) => k?.user_id || null,
    accessKarteLive: async () => { if (live instanceof Error) throw live; return live === undefined ? { status: 'assigned', user_id: 'u-1' } : live; },
    karteNachschlagen: async () => { if (karte instanceof Error) throw karte; return karte
      || { found: true, assigned: true, display_id: '0042', person: { email: 'anna@example.ch', name: 'Anna Muster' }, karte: { token: 'tok-1', user_id: 'u-1' } }; },
    kartenProtokollieren: async (aktion, f) => { protokoll.push({ aktion, ...f }); },
    absenderIp: () => '198.51.100.7',
    holen: async (x) => { geholt.push(x); return holen || { ok: true, ...GUT }; },
  });
  const los = async (body = { uid: '04:d4:c2:27:c2:2a:81', csr: CSR }) => {
    const res = { code: 200, set() {}, status(c) { this.code = c; return this; }, json(j) { this.j = j; return this; } };
    await d.anmelden({ station: { id: 'desktop-test', role, status }, body }, res);
    return res;
  };
  return { d, los, sql, protokoll, geholt };
}
const eintrag = (sql) => sql.find(s => /INSERT INTO station_karten_anmeldungen/.test(s.q));

test('gültige Karte: Zertifikat, Eintrag für den Entzug, Protokoll ohne UID', async () => {
  const x = aufbau();
  const r = await x.los();
  assert.equal(r.code, 200);
  assert.deepEqual(r.j, { ok: true, anmeldung: '7', benutzer: 'anna.muster', name: 'Anna Muster', zertifikat: CERT });
  assert.deepEqual(x.geholt, [{ email: 'anna@example.ch', csr: CSR, station: 'desktop-test' }]);
  assert.deepEqual(eintrag(x.sql).p, ['desktop-test', 'anna.muster', 'anna@example.ch', 'tok-1', '0042', 'u-1']);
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
  const zu = aufbau({ status: 'gesperrt' });
  assert.equal((await zu.los()).code, 403);
  assert.equal(zu.sql.length + zu.geholt.length, 0);
  assert.equal((await aufbau({ zahlen: { uid: 5 } }).los()).code, 429);
  assert.equal((await aufbau({ zahlen: { geraet: 10 } }).los()).code, 429);
  for (const b of [{}, { uid: 'zz', csr: CSR }, { uid: '04D4C227', csr: 'x' }, { uid: '04D4C227', csr: CSR + 'x'.repeat(7000) }]) {
    assert.equal((await aufbau().los(b)).code, 400);
  }
});

test('Entzug während der Anmeldung: kein Zertifikat, Eintrag weg', async () => {
  for (const [opt, code] of [[{ live: null }, 403], [{ live: { status: 'assigned', user_id: 'u-2' } }, 403],
    [{ live: { status: 'suspended', user_id: 'u-1' } }, 403], [{ offen: false }, 403], [{ live: new Error('weg') }, 502]]) {
    const x = aufbau(opt);
    const r = await x.los();
    assert.equal(r.code, code);
    assert.equal(r.j.zertifikat, undefined);
    assert.ok(x.sql.some(s => /DELETE FROM station_karten_anmeldungen WHERE id/.test(s.q)));
  }
});

test('Nachsehen: in Access entzogen oder Konto gesperrt -> markiert; Access-Ausfall nicht', async () => {
  for (const [opt, markiert] of [[{}, false], [{ live: null }, true], [{ live: new Error('weg') }, false],
    [{ konto: { active: false } }, true], [{ konto: null }, true]]) {
    const x = aufbau(opt);
    await x.d.nachsehen('desktop-test');
    assert.equal(x.sql.some(s => /SET entzogen_at/.test(s.q)), markiert, JSON.stringify(opt));
  }
});

test('ohne Geheimnis: keine Zertifikate, aber der Entzug wirkt weiter', async () => {
  const alt = process.env.KARTEN_AUSWEIS_SECRET;
  process.env.KARTEN_AUSWEIS_SECRET = '';
  try {
    const x = aufbau();
    assert.equal((await x.los()).code, 503);
    assert.equal(x.geholt.length, 0);
    await x.d.entzogeneBenutzer('desktop-test');
    assert.ok(x.sql.some(s => /entzogen_at IS NOT NULL/.test(s.q)));
  } finally { process.env.KARTEN_AUSWEIS_SECRET = alt; }
});

test('Ausgabestelle: Unterschrift stimmt, zweiter DC nur bei Störung', async () => {
  const x = { email: 'a@b.ch', csr: CSR, station: 's' };
  const rufe = [];
  const f = (...antworten) => async (url, o) => {
    rufe.push({ url, o });
    const a = antworten[rufe.length - 1];
    if (a instanceof Error) throw a;
    return a(o);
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
  for (const falsch of [null, '', mac('andere.{}')]) {
    rufe.length = 0;
    const g = antwort(200, GUT, falsch);
    assert.deepEqual(await sk.ausweisHolen(x, { fetchImpl: f(g, g) }), { ok: false, grund: 'antwort-ohne-unterschrift', stoerung: true });
  }
  rufe.length = 0;
  const schlecht = antwort(200, { ...GUT, benutzer: '../root' });
  assert.deepEqual(await sk.ausweisHolen(x, { fetchImpl: f(schlecht, schlecht) }), { ok: false, grund: 'http-200', stoerung: true });
});

test('Entzug ohne Karte macht nichts', async () => {
  const x = aufbau();
  assert.equal(await x.d.karteEntzogen({}), 0);
  assert.equal(x.sql.length, 0);
});
