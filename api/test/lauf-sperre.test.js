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
  // erst nach der Berechtigungsprüfung nehmen (403/404 berühren die Sperre nie), im finally freigeben
  const post = stueck("app.post('/api/isp/vlan-requests/:id/provision', authMiddleware, async");
  assert.match(post, /if \(!ispIsAdmin\(req\)\) return res\.status\(403\)[^\n]+\n    if \(!provisionierSperre\.nehmen\(req, res\)\) return;/);
  const put = stueck("app.put('/api/isp/vlan-requests/:id', authMiddleware, async");
  assert.match(put, /if \(!admin && !vorab\.isOwner && !vorab\.isMitnutzer\) return res\.status\(403\)[^\n]+\n    if \(!provisionierSperre\.nehmen\(req, res\)\) return;/);
  // unter der Sperre wird die Zeile neu gelesen und die Berechtigung am frischen Stand wiederholt
  const nach = put.slice(put.indexOf('provisionierSperre.nehmen('));
  assert.match(nach, /const frisch = await pool\.query\('SELECT \* FROM isp_vlan_requests WHERE id = \$1', \[id\]\);[\s\S]{0,200}const v = frisch\.rows\[0\];\n    const \{ isOwner, isMitnutzer \} = darf\(v\);\n    if \(!admin && !isOwner && !isMitnutzer\) return res\.status\(403\)/);
  assert.doesNotMatch(nach, /existing\.rows/);
  for (const h of [post, put]) {
    assert.match(h, /\n  finally \{ provisionierSperre\.frei\(req\); \}$/);
    assert.equal(h.split('provisionierSperre.nehmen(').length - 1, 1);
  }
  assert.doesNotMatch(q, /provisionierEinstieg/);
  assert.match(q, /erstelleEinstieg\(laufSperreLib\.erstelleLaufSperre\(\), 'Provisionierung läuft bereits/);
  assert.match(q, /\nasync function runProvisioning\(id\) \{\n/);
  assert.doesNotMatch(stueck('\nasync function runProvisioning(id) {', '\n}\n'), /provisionierSperre/);
  assert.doesNotMatch(stueck('async function vxlanAbgleichenGesperrt(', '\n}\n'), /provisionierSperre/);
  assert.doesNotMatch(q, /lib\/seriell/);
});

test('Einstieg: erster Aufruf nimmt, zweiter bekommt 409; ein abgewiesener oder nie berechtigter Aufruf gibt die Sperre nicht frei', () => {
  const e = erstelleEinstieg(erstelleLaufSperre(), 'läuft bereits');
  const antwort = () => { const r = { code: 200, body: null, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; } }; return r; };
  const r1 = { params: { id: '3' } }, r2 = { params: { id: '03' } }, r3 = { params: { id: '4' } };
  const a1 = antwort(), a2 = antwort(), a3 = antwort();
  assert.equal(e.nehmen(r1, a1), true);
  assert.equal(e.nehmen(r2, a2), false);
  assert.equal(e.nehmen(r3, a3), true);
  assert.equal(a1.code, 200);
  assert.equal(a2.code, 409); assert.deepEqual(a2.body, { error: 'läuft bereits' });
  e.frei(r2); // abgewiesen: darf den laufenden Antrag 3 nicht freigeben
  e.frei({ params: { id: '3' } }); // 403/404 vor dem Nehmen: finally läuft trotzdem, gibt nichts frei
  assert.equal(e.nehmen({ params: { id: '3' } }, antwort()), false);
  e.frei(r1); e.frei(r1);
  assert.equal(e.nehmen({ params: { id: '3' } }, antwort()), true);
});
