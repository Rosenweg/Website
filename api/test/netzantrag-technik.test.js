// node --test api/test/netzantrag-technik.test.js
// Netz-Antrag der Technik fuer eine Wohnung (Entscheid Stefan 01.01.2027): nur
// ausdruecklich (als_technik), mit Grund im Vermerk; die Wohnung sieht den Antrag
// in «Mein Zugang», ohne Notizen der Technik.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const lies = f => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');
const server = lies('api/server.js');
const admin = lies('isp-admin.html');
const meinZugang = lies('isp-mein-zugang.html');

test('Server: Vermerk-Spalte, nur als_technik mit Grund', () => {
  assert.match(server, /ALTER TABLE isp_vlan_requests ADD COLUMN IF NOT EXISTS technik_vermerk TEXT/);
  assert.match(server, /const alsTechnik = usernetzVxlan\.alsTechnik\(ispIsAdmin\(req\), b, req\.query\)/);
  assert.match(server, /Grund für die Wohnung Pflicht/);
});

test('Server: die Wohnung sieht Technik-Anträge, aber ohne Interna', () => {
  assert.match(server, /OR \(v\.technik_vermerk IS NOT NULL AND v\.wohnung_id = ANY\(\$2::int\[\]\)\)/);
  assert.match(server, /nurWohnung \? \{ notizen_technik: null, antragsteller_email: null, mitnutzer_emails: \[\] \}/);
});

test('ISP-Admin: Dialog schickt als_technik, Wohnung und Grund', () => {
  assert.match(admin, /onclick="vlanFuerWohnungDialog\(\)"/);
  assert.match(admin, /als_technik: true, wohnung_id:/);
  assert.match(admin, /technik_grund: wert\('tw-grund'\)/);
});

test('Vermerk wird in beiden Seiten angezeigt (escaped)', () => {
  for (const seite of [admin, meinZugang]) assert.match(seite, /\$\{esc\(v\.technik_vermerk\)\}/);
});
