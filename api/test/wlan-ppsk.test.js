// node --test api/test/wlan-ppsk.test.js — WLAN-Passwort eines privaten Netzes selber setzen
// (Mein Zugang): Pruefung, Eindeutigkeit, PPSK-Liste ersetzen; Route, Sperre, Seite.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const w = require('../lib/wlan-ppsk');
const prot = require('../lib/isp-protokoll');

const lies = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

test('Passwort: 8–63 druckbare ASCII-Zeichen, ohne Rand-Leerzeichen', () => {
  assert.equal(w.passwortFehler('abcdefgh'), null);
  assert.equal(w.passwortFehler('a'.repeat(63)), null);
  assert.equal(w.passwortFehler('Mein Netz! #42 ;:,"\\'), null);
  assert.match(w.passwortFehler('kurz'), /8 bis 63/);
  assert.match(w.passwortFehler('a'.repeat(64)), /8 bis 63/);
  assert.match(w.passwortFehler('abc\ndefgh'), /druckbare/);
  assert.match(w.passwortFehler('abc\tdefgh'), /druckbare/);
  assert.match(w.passwortFehler('Grüezi-mitenand'), /druckbare/);
  assert.match(w.passwortFehler(' abcdefgh'), /Leerzeichen/);
  assert.match(w.passwortFehler('abcdefgh '), /Leerzeichen/);
  assert.match(w.passwortFehler(undefined), /fehlt/);
  assert.match(w.passwortFehler(12345678), /fehlt/);
});

const WLANS = [
  { _id: 'w1', name: 'Rosenweg', x_passphrase: 'hauptpass1', private_preshared_keys: [
    { networkconf_id: 'n-rw9', password: 'haus9pass' },
    { networkconf_id: 'n-eigen', password: 'eigenalt1' },
    { networkconf_id: 'n-fremd', password: 'fremdpass' },
  ] },
  { _id: 'w2', name: 'Rosenweg-Technik', x_passphrase: 'technikpw', private_preshared_keys: [
    { networkconf_id: 'n-x', password: 'anderswlan' },
  ] },
  { _id: 'w3', name: 'Rosenweg-Guest' },
];

test('Eindeutigkeit: alle WLANs, Passphrasen, andere Antraege; eigenes Netz zaehlt nicht', () => {
  assert.equal(w.passwortVergeben('ganzneu99', WLANS, 'n-eigen', []), false);
  assert.equal(w.passwortVergeben('eigenalt1', WLANS, 'n-eigen', []), false); // eigenes
  assert.equal(w.passwortVergeben('haus9pass', WLANS, 'n-eigen', []), true);
  assert.equal(w.passwortVergeben('fremdpass', WLANS, 'n-eigen', []), true);
  assert.equal(w.passwortVergeben('anderswlan', WLANS, 'n-eigen', []), true); // anderes WLAN
  assert.equal(w.passwortVergeben('hauptpass1', WLANS, 'n-eigen', []), true); // Passphrase
  assert.equal(w.passwortVergeben('technikpw', WLANS, 'n-eigen', []), true);
  assert.equal(w.passwortVergeben('ausdb1234', WLANS, 'n-eigen', ['ausdb1234']), true);
  assert.equal(w.passwortVergeben('ganzneu99', [null, {}], 'n-eigen'), false);
});

test('PPSK-Liste: nur der eigene Eintrag wird ersetzt, Rest unveraendert', () => {
  const vorher = WLANS[0].private_preshared_keys;
  const kopie = JSON.parse(JSON.stringify(vorher));
  const nach = w.ppskErsetzen(vorher, 'n-eigen', 'neues-pw-1', 'eigenalt1');
  assert.deepEqual(vorher, kopie, 'Eingabe bleibt unveraendert');
  assert.deepEqual(nach, [
    { networkconf_id: 'n-rw9', password: 'haus9pass' },
    { networkconf_id: 'n-eigen', password: 'neues-pw-1' },
    { networkconf_id: 'n-fremd', password: 'fremdpass' },
  ]);
  // weitere Felder des Eintrags bleiben
  assert.deepEqual(w.ppskErsetzen([{ networkconf_id: 'a', password: 'x', extra: 1 }], 'a', 'y'), [{ networkconf_id: 'a', password: 'y', extra: 1 }]);
  // mehrere Eintraege desselben Netzes: alle alten weg, genau ein neuer
  assert.deepEqual(w.ppskErsetzen([{ networkconf_id: 'a', password: 'p1' }, { networkconf_id: 'b', password: 'q' }, { networkconf_id: 'a', password: 'p2' }], 'a', 'neu', 'p2'),
    [{ networkconf_id: 'a', password: 'neu' }, { networkconf_id: 'b', password: 'q' }]);
  // bisheriges unbekannt: der erste
  assert.deepEqual(w.ppskErsetzen([{ networkconf_id: 'b', password: 'q' }, { networkconf_id: 'a', password: 'p1' }], 'a', 'neu', 'weg'),
    [{ networkconf_id: 'b', password: 'q' }, { networkconf_id: 'a', password: 'neu' }]);
  // keiner da: anhaengen
  assert.deepEqual(w.ppskErsetzen([{ networkconf_id: 'b', password: 'q' }], 'a', 'neu'),
    [{ networkconf_id: 'b', password: 'q' }, { password: 'neu', networkconf_id: 'a' }]);
  assert.deepEqual(w.ppskErsetzen(undefined, 'a', 'neu'), [{ password: 'neu', networkconf_id: 'a' }]);
  assert.equal(w.rosenwegWlan(WLANS)._id, 'w1');
  assert.equal(w.rosenwegWlan([]), null);
});

test('Protokoll: Aenderung als Netz-Antrag, Passwort nur als ***', () => {
  const e = prot.eintrag('PUT', '/vlan-requests/17/wlan-passwort', { passwort: 'geheim-123' }, 200);
  assert.equal(e.aktion, 'wlan-passwort-geaendert');
  assert.match(e.ziel, /^Netz-Antrag #17/);
  assert.equal(e.detail, 'passwort=***');
  assert.doesNotMatch(JSON.stringify(e), /geheim-123/);
  assert.equal(prot.eintrag('PUT', '/vlan-requests/17/wlan-passwort', { passwort: 'x' }, 409), null);
});

test('Route: Antragsteller/Mitnutzer/Technik, Sperre, erst UDM dann DB, kein Passwort im Log', () => {
  const server = lies('api/server.js');
  const i = server.indexOf("app.put('/api/isp/vlan-requests/:id/wlan-passwort'");
  assert.ok(i >= 0, 'PUT-Route fehlt');
  const r = server.slice(i, server.indexOf('\napp.', i + 10));
  assert.match(r, /if \(!eigen && !ispIsAdmin\(req\)\) return res\.status\(403\)/);
  assert.match(r, /if \(!v\.with_wlan \|\| !v\.unifi_network_id\)/);
  assert.match(r, /wlanPpsk\.passwortFehler\(/);
  assert.match(r, /mitWlanconfSperre\(/);
  assert.match(r, /Dieses Passwort ist schon vergeben, bitte ein anderes wählen/);
  // erst UDM (PUT wlanconf), dann DB
  const udm = r.indexOf("unifiCall('PUT', `rest/wlanconf/");
  const db = r.indexOf('UPDATE isp_vlan_requests SET wlan_password');
  assert.ok(udm > 0 && db > udm, 'DB erst nach UDM-Erfolg');
  assert.match(r, /if \(!eigen\) \{\s*await ispAdminSichtProtokoll\(req, 'wlan-passwort-geaendert'/);
  for (const z of r.split('\n').filter((l) => /console\.(log|warn|error)/.test(l))) {
    assert.doesNotMatch(z, /\$\{[^}]*(neu|wunsch|erg|liste|wlan_password|pw)\b/, `Log-Zeile mit Passwort? ${z.trim()}`);
  }
  // dieselbe Sperre auch beim Anlegen/Entfernen von PPSKs
  for (const f of ['unifiAddPpskToRosenwegWlan', 'unifiRemovePpskForNetwork']) {
    const k = server.indexOf(`async function ${f}(`);
    assert.match(server.slice(k, k + 300), /return mitWlanconfSperre\(async \(\) => \{/, f);
  }
});

test('Seite Mein Zugang: verdeckt, anzeigen, kopieren, QR wie wlan.html, aendern mit Bestaetigung', () => {
  const s = lies('isp-mein-zugang.html');
  assert.match(s, /<script src="\/js\/qrious\.min\.js"><\/script>/);
  assert.match(s, /function wlanPwZeigen\(id\)/);
  assert.match(s, /function wlanPwKopieren\(id\)/);
  assert.match(s, /WIFI:T:WPA;S:\$\{escWifi\('Rosenweg'\)\};P:\$\{escWifi\(/);
  assert.match(s, /Alle Geräte in diesem Netz müssen danach das neue Passwort eingeben/);
  assert.match(s, /confirm\(/);
  assert.match(s, /'\/api\/isp\/vlan-requests\/' \+ id \+ '\/wlan-passwort'/);
  assert.doesNotMatch(s, /data-pw=/, 'Passwort nicht ins DOM-Attribut');
});
