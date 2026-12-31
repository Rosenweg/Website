// node --test api/test/schluesselbund.test.js — Schlüssel je Person für den Schlüsselbund der Stationen
const test = require('node:test');
const assert = require('node:assert/strict');
const sb = require('../lib/schluesselbund');
const { personAusEintraegen } = require('../lib/adrechner');

const REALM = 'AD.ROSENWEG4303.CH';
const haupt = sb.hauptschluessel('test-geheimnis');

const EVA = { konto: 'a'.repeat(32), person: 'eva', ip: '100.64.13.5' };
const URS = { konto: 'b'.repeat(32), person: 'urs', ip: '100.64.13.5' };

function attrappe() {
  const zeilen = new Map(); const abrufe = [];
  return { zeilen, abrufe, async query(sql, p = []) {
    if (/^SELECT COUNT/.test(sql)) return { rows: [{ n: String(abrufe.filter((x) => x[0] === p[0]).length) }] };
    if (/^INSERT INTO station_schluesselbund /.test(sql)) {
      if (zeilen.has(p[0])) return { rowCount: 0, rows: [] };
      zeilen.set(p[0], p[2]); return { rowCount: 1, rows: [] };
    }
    if (/^SELECT schluessel/.test(sql)) return { rows: zeilen.has(p[0]) ? [{ schluessel: zeilen.get(p[0]) }] : [] };
    if (/^INSERT INTO station_schluesselbund_abrufe/.test(sql)) { abrufe.push(p); return { rowCount: 1, rows: [] }; }
    return { rowCount: 0, rows: [] };
  } };
}

test('Nur Personenkonten der eigenen Domäne', () => {
  const p = (principal, realm = REALM, ok = true) => sb.personAusTicket({ ok, principal, realm }, REALM);
  assert.equal(p('Eva.Muster'), 'eva.muster');
  assert.equal(p('eva.muster', REALM.toLowerCase()), 'eva.muster');
  for (const n of ['DESKTOP-TEST$', 'HTTP/www.rosenweg4303.ch', '', 'a b', "x';--"]) assert.equal(p(n), null, n);
  assert.equal(p('eva.muster', 'ANDERE.CH'), null);
  assert.equal(p('eva.muster', REALM, false), null);
  assert.equal(sb.personAusTicket(null, REALM), null);
});

test('Gleicher Schlüssel bei jedem Abruf, je Konto ein anderer, jeder Abruf vermerkt', async () => {
  const pool = attrappe();
  const eva = await sb.holen(pool, EVA, haupt);
  assert.match(eva, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await sb.holen(pool, EVA, haupt), eva);
  assert.notEqual(await sb.holen(pool, URS, haupt), eva);
  assert.notEqual(await sb.holen(pool, { ...EVA, konto: 'c'.repeat(32) }, haupt), eva, 'Name neu vergeben: neuer Schlüssel');
  assert.deepEqual(pool.abrufe.slice(0, 2), [[EVA.konto, 'eva', EVA.ip, true], [EVA.konto, 'eva', EVA.ip, false]]);
  for (const w of pool.zeilen.values()) assert.ok(!w.includes(eva), 'nie im Klartext gespeichert');
});

test('Eintrag gilt nur für sein Konto und nur mit dem richtigen Hauptschlüssel', async () => {
  const w = sb.verschluesseln('geheim', EVA.konto, haupt);
  assert.equal(sb.entschluesseln(w, EVA.konto, haupt), 'geheim');
  assert.throws(() => sb.entschluesseln(w, URS.konto, haupt));
  assert.throws(() => sb.entschluesseln(w, EVA.konto, sb.hauptschluessel('anderes')));
  const pool = attrappe(); await sb.holen(pool, EVA, haupt);
  const vorher = pool.zeilen.get(EVA.konto);
  await assert.rejects(sb.holen(pool, EVA, sb.hauptschluessel('anderes')));
  assert.equal(pool.zeilen.get(EVA.konto), vorher, 'nicht still ersetzt');
  assert.equal(pool.abrufe.length, 1);
});

test('Bremse je Konto', async () => {
  const pool = attrappe();
  for (let i = 0; i < sb.ABRUFE_JE_STUNDE; i += 1) assert.ok(await sb.holen(pool, EVA, haupt));
  assert.equal(await sb.holen(pool, EVA, haupt), null);
  assert.ok(await sb.holen(pool, URS, haupt));
});

test('Ohne Geheimnis oder Kennung kein Schlüssel', async () => {
  assert.equal(sb.hauptschluessel(''), null);
  await assert.rejects(sb.holen(attrappe(), EVA, null));
  await assert.rejects(sb.holen(attrappe(), { person: 'eva', ip: 'x' }, haupt));
});

test('Browser werden erkannt, curl nicht', () => {
  assert.ok(sb.ausBrowser({ origin: 'https://x.rosenweg4303.ch' }));
  assert.ok(sb.ausBrowser({ 'sec-fetch-site': 'same-origin' }));
  assert.ok(!sb.ausBrowser({ authorization: 'Negotiate x', 'user-agent': 'curl/8', accept: '*/*' }));
});

test('AD: nur genau ein aktives Konto mit Kennung', () => {
  const guid = Buffer.alloc(16, 7);
  assert.deepEqual(personAusEintraegen([{ objectGUID: guid, userAccountControl: '512' }]), { guid: '07'.repeat(16) });
  assert.equal(personAusEintraegen([{ objectGUID: guid, userAccountControl: '514' }]), null, 'deaktiviert');
  assert.equal(personAusEintraegen([]), null);
  assert.equal(personAusEintraegen([{ objectGUID: guid, userAccountControl: '512' }, {}]), null);
  assert.equal(personAusEintraegen([{ userAccountControl: '512' }]), null);
});
