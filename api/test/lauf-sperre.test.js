// node --test api/test/lauf-sperre.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { erstelleLaufSperre, erstelleEinstieg } = require('../lib/lauf-sperre');
const pause = ms => new Promise(r => setTimeout(r, ms));

test('zweiter Lauf mit demselben Schlüssel wird abgewiesen, ohne zu starten; danach wieder frei', async () => {
  const s = erstelleLaufSperre();
  const spur = [];
  const lauf = n => s.mit(3, async () => { spur.push(`an${n}`); await pause(20); return `fertig${n}`; }, () => 'besetzt');
  assert.deepEqual(await Promise.all([lauf(1), lauf(2)]), ['fertig1', 'besetzt']);
  assert.deepEqual(spur, ['an1']);
  assert.equal(s.offen(), 0);
  assert.equal(await lauf(3), 'fertig3');
});

test('anderer Schlüssel läuft gleichzeitig; Fehler gibt die Sperre frei; 3 und "3" sind derselbe Schlüssel', async () => {
  const s = erstelleLaufSperre();
  const a = s.mit(3, async () => { await pause(10); throw new Error('kaputt'); }, () => 'besetzt');
  assert.equal(await s.mit(4, async () => 'vier', () => 'besetzt'), 'vier');
  assert.equal(await s.mit('3', async () => 'drei', () => 'besetzt'), 'besetzt');
  await assert.rejects(a, /kaputt/);
  assert.equal(await s.mit(3, async () => 'drei', () => 'besetzt'), 'drei');
});

// Einbau in server.js: Sperre nur an den HTTP-Einstiegen, nie in runProvisioning selbst
// (dort würde sie sich mit der VXLAN-Sperre gegenseitig blockieren können).
test('server.js: POST /provision und PUT weisen mit 409 ab; runProvisioning und VXLAN-Abgleich bleiben ohne Sperre', () => {
  const q = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const stueck = (von, ende = '\n});\n') => { const a = q.indexOf(von); const b = q.indexOf(ende, a); assert.ok(a > 0 && b > a, von); return q.slice(a, b); };
  for (const kopf of ["app.post('/api/isp/vlan-requests/:id/provision', authMiddleware, provisionierEinstieg, ", "app.put('/api/isp/vlan-requests/:id', authMiddleware, provisionierEinstieg, "]) {
    // nach der Anmeldung nehmen, im finally des Handlers freigeben
    assert.match(stueck(kopf), /\n  finally \{ provisionierSperre\.frei\(req\); \}$/);
  }
  assert.match(q, /erstelleEinstieg\(laufSperreLib\.erstelleLaufSperre\(\), 'Provisionierung läuft bereits/);
  assert.match(q, /\nasync function runProvisioning\(id\) \{\n/);
  assert.doesNotMatch(stueck('\nasync function runProvisioning(id) {', '\n}\n'), /provisionierSperre/);
  assert.doesNotMatch(stueck('async function vxlanAbgleichenGesperrt(', '\n}\n'), /provisionierSperre/);
  assert.doesNotMatch(q, /lib\/seriell/);
});

test('Einstieg: erster Aufruf läuft, zweiter bekommt 409 ohne Handler; ein abgewiesener Aufruf gibt die Sperre nicht frei', () => {
  const e = erstelleEinstieg(erstelleLaufSperre(), 'läuft bereits');
  const antwort = () => { const r = { code: 200, body: null, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; } }; return r; };
  const r1 = { params: { id: '3' } }, r2 = { params: { id: '03' } }, r3 = { params: { id: '4' } };
  const a1 = antwort(), a2 = antwort(), a3 = antwort();
  let weiter = 0;
  e.mw(r1, a1, () => weiter++);
  e.mw(r2, a2, () => weiter++);
  e.mw(r3, a3, () => weiter++);
  assert.equal(weiter, 2);
  assert.equal(a2.code, 409); assert.deepEqual(a2.body, { error: 'läuft bereits' });
  e.frei(r2); // abgewiesen: darf den laufenden Antrag 3 nicht freigeben
  const a4 = antwort(); e.mw({ params: { id: '3' } }, a4, () => weiter++);
  assert.equal(a4.code, 409);
  e.frei(r1); e.frei(r1);
  const a5 = antwort(); e.mw({ params: { id: '3' } }, a5, () => weiter++);
  assert.equal(a5.code, 200); assert.equal(weiter, 3);
});
