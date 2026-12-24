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

// Sperrreihenfolge Antrag -> VXLAN (server.js): unter der VXLAN-Sperre wird nie provisioniert
// (weder mit noch ohne Antragssperre); das Wieder-Routen folgt nach deren Freigabe.
test('server.js: vxlanAbgleichenGesperrt provisioniert nicht selbst, vxlanAbgleichen danach unter der Antragssperre', () => {
  const quelle = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
  const stueck = name => { const von = quelle.indexOf(name); const bis = quelle.indexOf('\n}\n', von); assert.ok(von > 0 && bis > von, name); return quelle.slice(von, bis); };
  const gesperrt = stueck('async function vxlanAbgleichenGesperrt(');
  assert.doesNotMatch(gesperrt, /runProvisioning/);
  assert.match(gesperrt, /ergebnis\.wiederRouten = /);
  const aussen = stueck('async function vxlanAbgleichen(');
  assert.ok(aussen.indexOf('serialisiert(') < aussen.indexOf('runProvisioning(n.id)'));
  assert.doesNotMatch(aussen, /runProvisioningLauf/);
  // ein Provisionier-Lauf gibt nie «entfernt» mit (sonst waere die Reihenfolge verletzt)
  const lauf = stueck('async function runProvisioningLauf(');
  for (const m of lauf.matchAll(/vxlanAbgleichen\(([^)]*)\)/g)) assert.doesNotMatch(m[1], /,/, m[0]);
});
