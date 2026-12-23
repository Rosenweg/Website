// node --test api/test/netz-ansicht.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { netzAnsicht } = require('../lib/netz-ansicht');

test('netzAnsicht: das WLAN-Passwort faellt weg, has_wlan_password sagt, ob eines da ist', () => {
  const mit = netzAnsicht({ id: 7, gewuenschter_name: 'Werkstatt', wlan_password: 'ERFUNDEN-kein-echtes' });
  assert.strictEqual('wlan_password' in mit, false);
  assert.strictEqual(mit.has_wlan_password, true);
  assert.deepStrictEqual([mit.id, mit.gewuenschter_name], [7, 'Werkstatt']);
  assert.strictEqual(netzAnsicht({ id: 8, wlan_password: null }).has_wlan_password, false);
  assert.strictEqual(JSON.stringify(netzAnsicht({ id: 7, wlan_password: 'ERFUNDEN-kein-echtes' })).includes('ERFUNDEN'), false);
  // ohne das Feld wird nichts behauptet
  assert.strictEqual('has_wlan_password' in netzAnsicht({ id: 9 }), false);
});

test('netzAnsicht: auch im Ergebnis der Provisionierung (allein und eingebettet); die Zeile bleibt unveraendert', () => {
  const erg = { ok: true, unifi_network_id: 'n1', wlan_password: 'ERFUNDEN-neu', steps: [{ step: 'unifi', ok: true }] };
  const a = netzAnsicht(erg);
  assert.deepStrictEqual(a, { ok: true, unifi_network_id: 'n1', steps: [{ step: 'unifi', ok: true }], has_wlan_password: true });
  const zeile = { id: 7, wlan_password: 'ERFUNDEN-alt', provisioning: erg };
  const b = netzAnsicht(zeile);
  assert.strictEqual(JSON.stringify(b).includes('ERFUNDEN'), false);
  assert.strictEqual(b.provisioning.has_wlan_password, true);
  assert.deepStrictEqual(b.provisioning.steps, erg.steps);
  assert.strictEqual(zeile.wlan_password, 'ERFUNDEN-alt');
  assert.strictEqual(erg.wlan_password, 'ERFUNDEN-neu');
  assert.strictEqual(netzAnsicht({ id: 1, provisioning: null }).provisioning, null);
  for (const x of [null, undefined, 'text', 5]) assert.strictEqual(netzAnsicht(x), x);
});

// server.js: jede Erfolgs-Antwort der schreibenden Wege geht durch netzAnsicht, und kein
// Fehlertext der Datenbank geht an den Client.
test('server.js: POST/PUT vlan-requests und provision antworten nur über netzAnsicht', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const weg = (kopf) => {
    const a = src.indexOf(kopf);
    assert.ok(a > 0, kopf);
    return src.slice(a, src.indexOf('\n});', a));
  };
  for (const kopf of [
    "app.post('/api/isp/vlan-requests', authMiddleware",
    "app.put('/api/isp/vlan-requests/:id', authMiddleware",
    "app.post('/api/isp/vlan-requests/:id/provision', authMiddleware",
  ]) {
    const teil = weg(kopf);
    const antworten = teil.split('\n').filter(z => /res\.json\(/.test(z));
    assert.ok(antworten.length >= 1, kopf);
    for (const z of antworten) assert.ok(/res\.json\(netzAnsicht\(/.test(z), `${kopf}: ${z.trim()}`);
    assert.ok(!teil.includes('error: err.message'), `${kopf}: Fehlertext der Datenbank an den Client`);
  }
  assert.strictEqual(weg("app.put('/api/isp/vlan-requests/:id', authMiddleware").split('res.json(netzAnsicht(').length - 1, 3);
});

test('Technik-Seite zeigt nach der Provisionierung kein Passwort mehr an', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'isp-admin.html'), 'utf8');
  assert.ok(!html.includes('esc(data.wlan_password)'));
  assert.strictEqual(html.split('data.has_wlan_password ?').length - 1, 2);
});
