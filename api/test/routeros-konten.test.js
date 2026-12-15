// node --test api/test/routeros-konten.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../lib/routeros-konten');

// echter Ed25519-Blob (claude@claude-r9), Fingerabdruck wie RouterOS ihn zeigt
const ED = 'AAAAC3NzaC1lZDI1NTE5AAAAIB7m5l0J0p8c2mA5xNqVb7o1o0vS3Zq3bq6eGg3r8Y2a';
const fpEd = r.fingerabdruck(ED);

const konten = [
  { login: 'stefan.mueller', sudo: true, schluessel: [
    { quelle: 'manuell', typ: 'ssh-ed25519', blob_b64: ED },
    { quelle: 'manuell', typ: 'ecdsa-sha2-nistp256', blob_b64: 'AAAA' },     // RouterOS kann kein ECDSA
    { quelle: 'sitzung', typ: 'ssh-ed25519', blob_b64: 'AAAAC3Nz' },         // Sitzung ohne Nachweis zählt nicht
  ] },
  { login: 'lesend', sudo: false, schluessel: [{ quelle: 'manuell', typ: 'ssh-ed25519', blob_b64: ED }] },
  { login: 'admin', sudo: true, schluessel: [{ quelle: 'manuell', typ: 'ssh-ed25519', blob_b64: ED }] },
  { login: 'ohne.key', sudo: true, schluessel: [] },
];

test('Fingerabdruck im RouterOS-Format (SHA256, base64 mit Padding)', () => {
  assert.match(fpEd, /^SHA256:[A-Za-z0-9+/]{43}=$/);
});

test('Soll: nur sudo, nur RouterOS-Typen, Sitzungsschlüssel nur mit Kerberos, nie admin, nicht ohne Schlüssel', () => {
  const soll = r.sollAusKonten(konten);
  assert.deepEqual(soll.map(s => s.login), ['stefan.mueller']);
  assert.equal(soll[0].schluessel.length, 1);
  assert.equal(soll[0].schluessel[0].zeile, `ssh-ed25519 ${ED}`);
});

test('Plan: anlegen + Schlüssel dazu, wenn nichts da ist', () => {
  const soll = r.sollAusKonten(konten);
  const p = r.planen(soll, [{ '.id': '*1', name: 'admin', comment: 'system default user', group: 'full' }], []);
  assert.deepEqual(p.aktionen.map(a => a.art), ['benutzer-anlegen', 'schluessel-dazu']);
});

test('Plan: nichts, wenn alles stimmt (Fingerabdruck mit/ohne Padding)', () => {
  const soll = r.sollAusKonten(konten);
  const p = r.planen(soll,
    [{ '.id': '*5', name: 'stefan.mueller', comment: 'rw-verwaltet: x', group: 'full', disabled: 'false' }],
    [{ '.id': '*9', user: 'stefan.mueller', fingerprint: fpEd.replace(/=$/, '') }]);
  assert.deepEqual(p.aktionen, []);
});

test('Plan: Handkonto gleichen Namens wird nicht angefasst', () => {
  const soll = r.sollAusKonten(konten);
  const p = r.planen(soll, [{ '.id': '*5', name: 'stefan.mueller', comment: '', group: 'full' }], []);
  assert.deepEqual(p.aktionen, []);
  assert.match(p.hinweise[0], /Handkonto/);
});

test('Plan: Entzug sperrt verwaltetes Konto und nimmt Schlüssel weg, fremde Schlüssel bleiben', () => {
  const soll = r.sollAusKonten(konten);
  const p = r.planen(soll, [
    { '.id': '*5', name: 'stefan.mueller', comment: 'rw-verwaltet', group: 'full', disabled: 'false' },
    { '.id': '*6', name: 'weg.person', comment: 'rw-verwaltet', group: 'full', disabled: 'false' },
    { '.id': '*1', name: 'admin', comment: 'system default user', group: 'full' },
  ], [
    { '.id': '*9', user: 'stefan.mueller', fingerprint: fpEd },
    { '.id': '*A', user: 'stefan.mueller', fingerprint: 'SHA256:alt=' },
    { '.id': '*B', user: 'weg.person', fingerprint: 'SHA256:x=' },
    { '.id': '*C', user: 'admin', fingerprint: 'SHA256:y=' },
  ]);
  assert.deepEqual(p.aktionen.map(a => `${a.art} ${a.login} ${a.id}`).sort(), [
    'benutzer-sperren weg.person *6',
    'schluessel-weg stefan.mueller *A',
    'schluessel-weg weg.person *B',
  ]);
});

test('Plan: Schutz, wenn alle verwalteten Konten gesperrt würden', () => {
  const p = r.planen([], [{ '.id': '*5', name: 'stefan.mueller', comment: 'rw-verwaltet', group: 'full', disabled: 'false' }], []);
  assert.match(p.gestoppt, /alle 1 verwalteten/);
  assert.deepEqual(p.aktionen, []);
});

test('Ausführen: richtige REST-Aufrufe, Fehler pro Aktion', async () => {
  const aufrufe = [];
  const rest = async (m, p, b) => { aufrufe.push([m, p, b]); if (p.includes('*X')) throw new Error('kaputt'); return {}; };
  const erg = await r.ausfuehren(rest, [
    { art: 'benutzer-anlegen', login: 'a.b' },
    { art: 'schluessel-dazu', login: 'a.b', zeile: `ssh-ed25519 ${ED}` },
    { art: 'benutzer-sperren', login: 'c', id: '*X' },
  ], { zufall: () => 'pw' });
  assert.deepEqual(aufrufe[0], ['PUT', '/user', { name: 'a.b', group: 'full', password: 'pw', comment: 'rw-verwaltet: aus der Zugriffsmatrix (Kern-API)' }]);
  assert.deepEqual(aufrufe[1], ['PUT', '/user/ssh-keys', { user: 'a.b', key: `ssh-ed25519 ${ED}` }]);
  assert.equal(erg[2].ok, false);
});

test('Abgleich trocken: plant nur, schreibt nichts', async () => {
  const aufrufe = [];
  const rest = async (m, p) => { aufrufe.push(m); return p === '/user' ? [] : []; };
  const b = await r.abgleichen({
    switches: [{ name: 'r9-wohnungen', host: 'x' }],
    konten: async () => konten,
    env: { ROUTEROS_KONTEN_TROCKEN: '1' },
    restFuer: () => rest,
    log: { log() {}, warn() {} },
  });
  assert.deepEqual(b[0].geplant.map(x => x.split(' ')[0]), ['benutzer-anlegen', 'schluessel-dazu']);
  assert.ok(aufrufe.every(m => m === 'GET'));
});

test('Sitzungsschlüssel mit Kerberos-Nachweis kommt auf den Switch', () => {
  const soll = r.sollAusKonten([{ login: 'andreas.debona', sudo: true, schluessel: [
    { quelle: 'sitzung', nachweis: 'kerberos', typ: 'ssh-ed25519', blob_b64: ED },
  ] }]);
  assert.deepEqual(soll.map(s => s.login), ['andreas.debona']);
});
