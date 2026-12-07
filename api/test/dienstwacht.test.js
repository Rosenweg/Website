// node --test api/test/dienstwacht.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { dienstwachtText } = require('../lib/dienstwacht');

const url = 'https://isp.rosenweg4303.ch/isp-admin.html#dienstwacht';

test('Meldung: Neues, dann Gesamtstand und Link zur Liste (07.12.2026)', () => {
  const t = dienstwachtText({
    knoten: 'pve3', url,
    melden: [{ host: 'ct901-iobrokerr9-technik', unit: 'postfix.service', zustand: 'failed' }],
    gesamt: { n: 29, hosts: 17, alt: 15 },
  });
  assert.equal(t, [
    'Dienstwacht pve3: 1 neuer Befund',
    '• ct901-iobrokerr9-technik: postfix.service (failed)',
    '',
    'Offen insgesamt: 29 Befunde in 17 Containern/Knoten, davon 15 älter als ein Tag',
    `Liste: ${url}`,
  ].join('\n'));
});

test('Meldung: hoechstens 12 Zeilen, der Rest als Zahl; Einzahl richtig', () => {
  const melden = Array.from({ length: 15 }, (_, i) => ({ host: `ct${i}`, unit: 'x.service', zustand: 'failed' }));
  const t = dienstwachtText({ knoten: 'pve1', melden, gesamt: { n: 1, hosts: 1, alt: 0 }, url });
  assert.match(t, /^Dienstwacht pve1: 15 neue Befunde/);
  assert.equal(t.split('\n').filter((z) => z.startsWith('• ct')).length, 12);
  assert.match(t, /• … und 3 weitere/);
  assert.match(t, /Offen insgesamt: 1 Befund in 1 Container\/Knoten\n/);
  assert.doesNotMatch(t, /älter als ein Tag/);
});
