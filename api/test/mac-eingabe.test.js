// node --test api/test/mac-eingabe.test.js — MAC am Anschluss (mac_dot1x): Technik-Wege pruefen und
// normalisieren neue Eingaben wie der Bewohner-Weg. Eine Eingabe wie AA-BB-… fiel sonst still aus dem
// MAC-Filter des Ports (unifiSetPortConfigJetzt nimmt nur aa:bb:cc:dd:ee:ff).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const m = require('../lib/mac-eingabe');

test('macNormalisieren: jede uebliche Schreibweise wird aa:bb:cc:dd:ee:ff', () => {
  for (const roh of ['94:2A:6F:1C:3B:AF', '94-2a-6f-1c-3b-af', '942a.6f1c.3baf', '942A6F1C3BAF', ' 94 2a 6f 1c 3b af ']) {
    assert.equal(m.macNormalisieren(roh), '94:2a:6f:1c:3b:af', roh);
  }
  for (const roh of ['', null, undefined, '94:2a:6f:1c:3b', '94:2a:6f:1c:3b:af:00', 'keine mac']) {
    assert.equal(m.macNormalisieren(roh), null, String(roh));
  }
});

test('technikMacEingabe: leer ist erlaubt (keine MAC), gueltig wird normalisiert', () => {
  assert.deepEqual(m.technikMacEingabe(null), { mac: null });
  assert.deepEqual(m.technikMacEingabe(undefined), { mac: null });
  assert.deepEqual(m.technikMacEingabe(''), { mac: null });
  assert.deepEqual(m.technikMacEingabe('   '), { mac: null });
  assert.deepEqual(m.technikMacEingabe('94-2A-6F-1C-3B-AF'), { mac: '94:2a:6f:1c:3b:af' });
  assert.ok(m.MAC_MUSTER.test(m.technikMacEingabe('942A.6F1C.3BAF').mac));
});

test('technikMacEingabe: ungueltig -> Satz in der Sie-Form, nichts wird gespeichert', () => {
  for (const roh of ['94:2a:6f:1c:3b', 'router', '94:2a:6f:1c:3b:zz', 12345]) {
    const r = m.technikMacEingabe(roh);
    assert.equal(r.mac, undefined, String(roh));
    assert.match(r.fehler, /Keine gültige MAC-Adresse\. Bitte geben Sie 12 Zeichen/);
  }
  assert.match(m.technikMacEingabe('00:00:00:00:00:00').fehler, /keine Geräte-Adresse/);
  assert.match(m.technikMacEingabe('FF-FF-FF-FF-FF-FF').fehler, /keine Geräte-Adresse/);
  assert.match(m.technikMacEingabe('01:00:5e:00:00:01').fehler, /Multicast/);
  for (const r of ['x', '00:00:00:00:00:00', '01:00:5e:00:00:01']) {
    assert.ok(!/\b(du|dir|dich|dein\w*)\b/i.test(m.technikMacEingabe(r).fehler));
  }
});

// --- Die Routen ---
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const stueck = (anfang) => { const von = server.indexOf(anfang); assert.ok(von >= 0, anfang); return server.slice(von, server.indexOf('\napp.', von + 10)); };

test('server.js: eine Funktion fuer alle Wege, keine zweite Fassung', () => {
  assert.match(server, /const \{ MAC_MUSTER, macNormalisieren, technikMacEingabe \} = require\('\.\/lib\/mac-eingabe'\);/);
  assert.ok(!/function macNormalisieren\(/.test(server), 'macNormalisieren steht nur in der Lib');
  const p = server.slice(server.indexOf('async function technikMacPruefen('), server.indexOf("app.put('/api/isp/subscribers/me/:id/mac'"));
  assert.match(p, /technikMacEingabe\(roh\)/);
  assert.match(p, /status: 400/);
  // dieselbe Doppel-Pruefung wie der Bewohner-Weg, gegen alle drei Orte einer MAC (lib/dose-geraete.js)
  assert.match(p, /doseGeraete\.anschlussMacFehler\(await doseGeraete\.macZeilen\(pool, e\.mac\), eigeneId\)/);
  assert.match(p, /status: 409/);
  assert.ok(!/UPDATE|INSERT|DELETE|unifi/i.test(p), 'die Pruefung schreibt nichts und fasst UniFi nicht an');
});

test('POST /api/isp/subscribers: nur Technik, MAC geprueft, gespeichert wird die normalisierte', () => {
  const r = stueck("app.post('/api/isp/subscribers', authMiddleware");
  const i = r.indexOf('ispIsAdmin(req)'), j = r.indexOf('technikMacPruefen(b.mac_dot1x, null)'), k = r.indexOf('INSERT INTO isp_subscribers');
  assert.ok(i >= 0 && j > i && k > j, 'erst Berechtigung, dann MAC-Pruefung, dann speichern');
  // Pruefen und speichern laufen unter der Sperre der MAC (lib/dose-geraete.js)
  assert.match(r, /if \(mp\.error\) throw new MacAbgelehnt\(mp\.status, mp\.error\);/);
  assert.match(r, /if \(macFehlerAntwort\(res, e\)\) return;/);
  assert.match(r, /b\.bandbreite_up_mbps \|\| null, mp\.mac,/);
  assert.ok(!r.includes('b.mac_dot1x || null'), 'die rohe Eingabe wird nicht mehr gespeichert');
});

test('PUT /api/isp/subscribers/:id: neue MAC geprueft; unveraenderter Wert bleibt, wie er ist', () => {
  const r = stueck("app.put('/api/isp/subscribers/:id', authMiddleware");
  const i = r.indexOf('ispIsAdmin(req)'), j = r.indexOf('technikMacPruefen(b.mac_dot1x, id)'), k = r.indexOf('UPDATE isp_subscribers SET ${updates');
  assert.ok(i >= 0 && j > i && k > j, 'erst Berechtigung, dann MAC-Pruefung, dann speichern');
  assert.match(r, /String\(b\.mac_dot1x \?\? ''\) !== String\(alt\.mac_dot1x \?\? ''\)/);
  assert.match(r, /if \(col === 'mac_dot1x'\) \{ if \(macNeu !== undefined\) push\(col, macNeu\); continue; \}/);
  // kein Umschreiben bestehender Eintraege, keine Migration
  assert.ok(!/UPDATE isp_subscribers SET mac_dot1x/.test(r));
});

test('Bewohner-Weg unveraendert: nimmt weiter macNormalisieren und MAC_MUSTER', () => {
  const r = stueck("app.put('/api/isp/subscribers/me/:id/mac', authMiddleware");
  assert.match(r, /const mac = leeren \? null : macNormalisieren\(roh\);/);
  assert.match(r, /MAC_MUSTER\.test\(mac\)/);
});
