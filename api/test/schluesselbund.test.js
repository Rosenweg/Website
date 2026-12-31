// node --test api/test/schluesselbund.test.js — Schlüssel je Person für den Schlüsselbund der Stationen
const test = require('node:test');
const assert = require('node:assert/strict');
const sb = require('../lib/schluesselbund');

const REALM = 'AD.ROSENWEG4303.CH';
const haupt = sb.hauptschluessel('test-geheimnis');

function attrappe() {
  const zeilen = new Map(); const abrufe = [];
  return { zeilen, abrufe, async query(sql, p = []) {
    if (/^INSERT INTO station_schluesselbund /.test(sql)) {
      if (zeilen.has(p[0])) return { rowCount: 0, rows: [] };
      zeilen.set(p[0], p[1]); return { rowCount: 1, rows: [] };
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

test('Gleicher Schlüssel bei jedem Abruf, je Person ein anderer, jeder Abruf vermerkt', async () => {
  const pool = attrappe();
  const eva = await sb.holen(pool, 'eva', '100.64.13.5', haupt);
  assert.match(eva, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await sb.holen(pool, 'eva', '100.64.13.6', haupt), eva);
  assert.notEqual(await sb.holen(pool, 'urs', '100.64.13.5', haupt), eva);
  assert.deepEqual(pool.abrufe, [['eva', '100.64.13.5', true], ['eva', '100.64.13.6', false], ['urs', '100.64.13.5', true]]);
  for (const w of pool.zeilen.values()) assert.ok(!w.includes(eva), 'nie im Klartext gespeichert');
});

test('Eintrag gilt nur für seine Person und nur mit dem richtigen Hauptschlüssel', async () => {
  const w = sb.verschluesseln('geheim', 'eva', haupt);
  assert.equal(sb.entschluesseln(w, 'eva', haupt), 'geheim');
  assert.throws(() => sb.entschluesseln(w, 'urs', haupt));
  assert.throws(() => sb.entschluesseln(w, 'eva', sb.hauptschluessel('anderes')));
  const pool = attrappe(); await sb.holen(pool, 'eva', 'x', haupt);
  const vorher = pool.zeilen.get('eva');
  await assert.rejects(sb.holen(pool, 'eva', 'x', sb.hauptschluessel('anderes')));
  assert.equal(pool.zeilen.get('eva'), vorher, 'nicht still ersetzt');
  assert.equal(pool.abrufe.length, 1);
});

test('Ohne Geheimnis kein Schlüssel', async () => {
  assert.equal(sb.hauptschluessel(''), null);
  await assert.rejects(sb.holen(attrappe(), 'eva', 'x', null));
});
