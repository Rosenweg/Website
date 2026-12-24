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

// Sperrreihenfolge Antrag -> VXLAN (server.js): wer die VXLAN-Sperre hält, darf nie auf die
// Antragssperre warten, sonst blockieren sich Provisionieren und VXLAN-Rückbau gegenseitig.
test('server.js: unter der VXLAN-Sperre wird runProvisioningLauf direkt gerufen, nie runProvisioning', () => {
  const quelle = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
  const von = quelle.indexOf('async function vxlanAbgleichenGesperrt(');
  const bis = quelle.indexOf('\n}\n', von);
  const rumpf = quelle.slice(von, bis);
  assert.ok(von > 0 && bis > von);
  assert.match(rumpf, /runProvisioningLauf\(n\.id\)/);
  assert.doesNotMatch(rumpf, /runProvisioning\(/);
});
