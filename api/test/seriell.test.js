// node --test api/test/seriell.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { erstelleSeriell } = require('../lib/seriell');
const pause = ms => new Promise(r => setTimeout(r, ms));

test('gleicher Schlüssel: zweiter Lauf beginnt erst nach dem ersten (Doppelklick)', async () => {
  const seriell = erstelleSeriell();
  const spur = [];
  const lauf = n => seriell(3, async () => { spur.push(`an${n}`); await pause(20); spur.push(`ab${n}`); return n; });
  assert.deepEqual(await Promise.all([lauf(1), lauf(2)]), [1, 2]);
  assert.deepEqual(spur, ['an1', 'ab1', 'an2', 'ab2']);
  await pause(0);
  assert.equal(seriell.offen(), 0);
});

test('verschiedene Schlüssel laufen gleichzeitig; ein Fehler hält den nächsten Lauf nicht auf', async () => {
  const seriell = erstelleSeriell();
  const spur = [];
  const a = seriell(3, async () => { spur.push('a-an'); await pause(20); spur.push('a-ab'); throw new Error('kaputt'); });
  const b = seriell(4, async () => { spur.push('b-an'); });
  const c = seriell(3, async () => { spur.push('c-an'); return 'ok'; });
  await assert.rejects(a, /kaputt/);
  await b;
  assert.equal(await c, 'ok');
  assert.deepEqual(spur, ['a-an', 'b-an', 'a-ab', 'c-an']);
});
