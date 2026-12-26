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

test('PUT vlan-requests: auch im Provisionierungs-Ergebnis kein roher Fehlertext', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf("app.put('/api/isp/vlan-requests/:id', authMiddleware");
  const teil = src.slice(a, src.indexOf('\n});', a));
  assert.strictEqual(/error: e\.message/.test(teil), false);
  assert.strictEqual(teil.split("error: fehlerFuerClient(e, '").length - 1, 2);
  for (const schritt of ['auto_provision', 'vrf_wechsel']) {
    assert.ok(new RegExp(`step: '${schritt}', error: fehlerFuerClient\\(e, '[^']+bei der Technik melden'\\)`).test(teil), schritt);
  }
});

test('Anschluss anlegen: 409 nur für die Einschränkung «ein Anschluss je Objekt»', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf("app.post('/api/isp/subscribers', authMiddleware");
  const teil = src.slice(a, src.indexOf('\n});', a));
  assert.ok(teil.includes("err.code === '23505' && err.constraint === 'isp_subscribers_wohnung_id_key'"));
  assert.strictEqual(teil.split("'23505'").length - 1, 1);
  assert.ok(teil.includes('res.status(500).json({ error: fehlerFuerClient(err) })'));
  // die Einschraenkung steht im Schema (Name = Vorgabe von PostgreSQL fuer UNIQUE (wohnung_id))
  const t = src.indexOf('CREATE TABLE IF NOT EXISTS isp_subscribers (');
  assert.ok(src.slice(t, src.indexOf('\n      );', t)).includes('UNIQUE (wohnung_id)'));
});

test('Technik-Seite: «öffnen und aktiv setzen» erst nach dem Laden der Anschlüsse, nie mit leerem Formular', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'isp-admin.html'), 'utf8');
  assert.ok(html.includes("data-braucht-anschluesse ${subscribersGeladen ? '' : 'disabled'}"));
  assert.ok(/subscribers = \(await r\.json\(\)\)\.subscribers \|\| \[\];\s*subscribersGeladen = true;\s*document\.querySelectorAll\('\[data-braucht-anschluesse\]'\)/.test(html));
  const fn = html.slice(html.indexOf('function erschlAnschlussOeffnen('), html.indexOf('function erschlAnschlussOeffnen(') + 500);
  assert.ok(/if \(!s\) \{ alert\([^)]*\); return; \}\s*showSubModal\(s\);/.test(fn));
  assert.strictEqual(html.includes('onclick="editSub(${Number(a.anschluss.id)})"'), false);
});

test('provisioningFuerBewohner: nur Schritt und Erfolg – keine rohen Fehlertexte, kein Skript, keine Kennungen', () => {
  const { provisioningFuerBewohner, FEHLER_BEWOHNER } = require('../lib/netz-ansicht');
  const protokoll = [];
  const roh = {
    ok: false, unifi_network_id: 'n1', wlan_password: 'ERFUNDEN-neu', router_lxc_script: 'pct exec 999 -- ERFUNDEN',
    steps: [{ step: 'unifi_network', ok: true, unifi_network_id: 'n1' }, { step: 'ipv6_praefix', ok: true, router_praefix: '2001:db8:1::/60' }],
    errors: [{ step: 'router_lxc', error: 'ssh: connect to host 192.0.2.7 port 22: ERFUNDEN' }],
  };
  const a = provisioningFuerBewohner(roh, (...t) => protokoll.push(t.join(' ')));
  assert.deepStrictEqual(a, {
    ok: false,
    steps: [{ step: 'unifi_network', ok: true }, { step: 'ipv6_praefix', ok: true }],
    errors: [{ step: 'router_lxc', error: FEHLER_BEWOHNER }],
  });
  for (const verboten of ['ERFUNDEN', '192.0.2.7', '2001:db8', 'n1', 'pct exec']) assert.strictEqual(JSON.stringify(a).includes(verboten), false, verboten);
  // der rohe Text steht dafür im Protokoll
  assert.strictEqual(protokoll.length, 1);
  assert.ok(protokoll[0].includes('router_lxc') && protokoll[0].includes('192.0.2.7'));
  // ohne Fehler: ok bleibt, nichts wird protokolliert
  assert.deepStrictEqual(provisioningFuerBewohner({ ok: true, steps: [{ step: 'ppsk', ok: true }], errors: [] }, () => { throw new Error('nichts zu protokollieren'); }),
    { ok: true, steps: [{ step: 'ppsk', ok: true }], errors: [] });
  assert.strictEqual(provisioningFuerBewohner(null), null);
  // das Original bleibt, wie es ist (die Technik bekommt es weiter vollständig)
  assert.strictEqual(roh.errors[0].error.includes('192.0.2.7'), true);
});

test('server.js: VRF-Wechsel durch Bewohner gibt das Ergebnis nur gekürzt heraus; Anschluss: Gastnetz beim Anlegen, Objekt bleibt fest', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf("app.put('/api/isp/vlan-requests/:id', authMiddleware");
  const put = src.slice(a, src.indexOf('\n});', a));
  assert.match(put, /step: 'vrf_wechsel'[^\n]+\n[^\n]*\n\s*if \(!admin\) provisioning = provisioningFuerBewohner\(provisioning\);\s*return res\.json\(netzAnsicht\(\{ \.\.\.updated, provisioning, \.\.\.hinweis\(\) \}\)\);/);
  // die rohe UniFi-Antwort geht nicht mehr in den Fehlertext
  assert.strictEqual(src.includes("'UniFi Response ohne _id: ' + JSON.stringify(created)"), false);
  const b = src.indexOf("app.post('/api/isp/subscribers', authMiddleware");
  const post = src.slice(b, src.indexOf('\n});', b));
  assert.match(post, /port_profile_id, fixed_ip, gastnetz\)\s*VALUES \(\$1,[^)]*\$15\) RETURNING \*/);
  assert.ok(post.includes('b.fixed_ip || null, b.gastnetz === true]'));
  const c = src.indexOf("app.put('/api/isp/subscribers/:id', authMiddleware");
  const sput = src.slice(c, src.indexOf('\n});', c));
  assert.ok(sput.includes("Number(b.wohnung_id) !== Number(alt.wohnung_id)"));
  assert.ok(sput.indexOf('Das Objekt eines Anschlusses lässt sich nicht ändern') < sput.indexOf('const updates = []'));
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'isp-admin.html'), 'utf8');
  assert.ok(html.includes(`<select id="s-wohnung" class="w-full border rounded px-2 py-1 disabled:bg-gray-100" \${s.id ? 'disabled title="Das Objekt eines Anschlusses lässt sich nicht ändern"' : ''}>`));
  assert.ok(html.includes('Die Anschlüsse liessen sich nicht laden – Seite neu laden'));
});

test('provisioningFuerBewohner: auch für Abbau (ohne «ok») und UniFi-Abgleich (Schritte nur als Namen), mit eigenem Text', () => {
  const { provisioningFuerBewohner, FEHLER_BEWOHNER } = require('../lib/netz-ansicht');
  const still = () => {};
  // Abbau: runDeprovisioning meldet kein ok – ohne Fehler gilt es als gelungen
  assert.deepStrictEqual(
    provisioningFuerBewohner({ steps: [{ step: 'ppsk', ok: true, detail: { wlan: 'ERFUNDEN' } }, { step: 'unifi_network', ok: true }], errors: [] }, still),
    { ok: true, steps: [{ step: 'ppsk', ok: true }, { step: 'unifi_network', ok: true }], errors: [] });
  const abbau = provisioningFuerBewohner({ steps: [], errors: [{ step: 'ppsk', error: 'UniFi 403 ERFUNDEN https://192.0.2.1/api' }] }, still, 'Abbau-Text');
  assert.deepStrictEqual(abbau, { ok: false, steps: [], errors: [{ step: 'ppsk', error: 'Abbau-Text' }] });
  // UniFi-Abgleich: Schritte sind Zeichenketten
  const sync = provisioningFuerBewohner({ ok: false, steps: ['clear_old_port', 'port_config'], errors: [{ step: 'dhcp_reservation', error: 'api.err.ERFUNDEN' }] }, still);
  assert.deepStrictEqual(sync, {
    ok: false,
    steps: [{ step: 'clear_old_port', ok: true }, { step: 'port_config', ok: true }],
    errors: [{ step: 'dhcp_reservation', error: FEHLER_BEWOHNER }],
  });
  for (const x of [abbau, sync]) assert.strictEqual(JSON.stringify(x).includes('ERFUNDEN'), false);
});

test('server.js: Netz löschen und MAC ändern geben Bewohnern nur das gekürzte Ergebnis; 500er ohne rohen Fehlertext', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const weg = (kopf) => {
    const a = src.indexOf(kopf);
    assert.ok(a > 0, kopf);
    return src.slice(a, src.indexOf('\n});', a));
  };
  const del = weg("app.delete('/api/isp/vlan-requests/:id', authMiddleware");
  assert.match(del, /if \(!admin\) deprovisioning = provisioningFuerBewohner\(deprovisioning, console\.error, '[^']+bei der Technik melden'\);/);
  assert.match(del, /step: 'deprovision', error: fehlerFuerClient\(e, '[^']+bei der Technik melden'\)/);
  // gekürzt wird vor der Antwort
  assert.ok(del.indexOf('provisioningFuerBewohner(deprovisioning') < del.indexOf('res.json({ ok: true, deprovisioning'));
  const mac = weg("app.put('/api/isp/subscribers/me/:id/mac', authMiddleware");
  assert.match(mac, /unifi_sync: admin \? sync : provisioningFuerBewohner\(sync, console\.error, '[^']+bei der Technik melden'\)/);
  for (const [name, teil] of [['löschen', del], ['mac', mac], ['ändern', weg("app.put('/api/isp/vlan-requests/:id', authMiddleware")]]) {
    assert.ok(!teil.includes('error: err.message'), name);
    assert.ok(!teil.includes('error: e.message'), name);
    assert.ok(teil.includes('res.status(500).json({ error: fehlerFuerClient(err) })'), name);
  }
});
