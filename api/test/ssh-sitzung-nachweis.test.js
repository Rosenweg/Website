// node --test api/test/ssh-sitzung-nachweis.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../lib/ssh-sitzung');

test('Eigene Schlüssel zählen immer', () => {
  assert.equal(r.sitzungsschluesselZaehlt({ quelle: 'manuell' }, true, 'pflicht'), true);
  assert.equal(r.sitzungsschluesselZaehlt({ quelle: 'github' }, false, 'uebergang'), true);
});

test('Übergang: Sitzung ohne Nachweis nur ohne sudo', () => {
  const z = (k, sudo) => r.sitzungsschluesselZaehlt(k, sudo, 'uebergang');
  assert.equal(z({ quelle: 'sitzung', nachweis: null }, false), true);
  assert.equal(z({ quelle: 'sitzung', nachweis: null }, true), false);
  assert.equal(z({ quelle: 'sitzung', nachweis: 'kerberos' }, true), true);
});

test('Pflicht: Sitzung nur mit Kerberos', () => {
  const z = (k, sudo) => r.sitzungsschluesselZaehlt(k, sudo, 'pflicht');
  assert.equal(z({ quelle: 'sitzung', nachweis: null }, false), false);
  assert.equal(z({ quelle: 'sitzung', nachweis: 'kerberos' }, false), true);
});

test('Modus aus der Umgebung, Vorgabe Übergang', () => {
  assert.equal(r.nachweisModus({}), 'uebergang');
  assert.equal(r.nachweisModus({ SSH_SITZUNG_NACHWEIS: 'pflicht' }), 'pflicht');
  assert.equal(r.nachweisModus({ SSH_SITZUNG_NACHWEIS: 'quatsch' }), 'uebergang');
});

test('Ticket muss zu Login und Realm passen', () => {
  const R = 'AD.ROSENWEG4303.CH';
  assert.equal(r.principalPasst({ ok: true, principal: 'Andreas.DeBona', realm: 'ad.rosenweg4303.ch' }, 'andreas.debona', R), true);
  assert.equal(r.principalPasst({ ok: true, principal: 'stefan.mueller', realm: R }, 'andreas.debona', R), false);
  assert.equal(r.principalPasst({ ok: true, principal: 'andreas.debona', realm: 'JURO.LOCAL' }, 'andreas.debona', R), false);
  assert.equal(r.principalPasst({ ok: false }, 'x', R), false);
});
