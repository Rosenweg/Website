// node --test api/test/mail-relay-ansicht.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { relayAnsicht } = require('../lib/mail-relay-ansicht');

test('relayAnsicht: privater DKIM-Schluessel faellt weg, dkim_gesetzt sagt ob einer da ist', () => {
  const mit = relayAnsicht({ id: 1, domain: 'beispiel.example', dkim_selector: 's1', dkim_private_key: 'ERFUNDEN-KEIN-SCHLUESSEL' });
  assert.equal('dkim_private_key' in mit, false);
  assert.equal(mit.dkim_gesetzt, true);
  assert.deepEqual([mit.id, mit.domain, mit.dkim_selector], [1, 'beispiel.example', 's1']);
  assert.equal(JSON.stringify(mit).includes('ERFUNDEN'), false);
  for (const leer of [null, undefined, '', '   ']) {
    const ohne = relayAnsicht({ id: 2, dkim_private_key: leer });
    assert.equal('dkim_private_key' in ohne, false);
    assert.equal(ohne.dkim_gesetzt, false);
  }
  assert.equal(relayAnsicht({ id: 3 }).dkim_gesetzt, false);
});

test('relayAnsicht: aendert die Zeile nicht und vertraegt leere Eingaben', () => {
  const zeile = { id: 1, dkim_private_key: 'x' };
  relayAnsicht(zeile);
  assert.equal(zeile.dkim_private_key, 'x');
  assert.equal(relayAnsicht(null), null);
  assert.equal(relayAnsicht(undefined), undefined);
});

// Jede Antwort, die eine Zeile aus isp_mail_relays traegt, geht durch relayAnsicht.
test('server.js: keine Antwort gibt Relay-Zeilen ungefiltert aus', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const von = s.indexOf("app.get('/api/isp/mail-relays'");
  const bis = s.indexOf('// === Mailboxes (DEPRECATED');
  assert.ok(von > 0 && bis > von);
  const teil = s.slice(von, bis);
  assert.ok(teil.includes('mail_relays: r.rows.map(relayAnsicht)'));
  assert.ok(teil.includes('res.json({ ...relayAnsicht(r.rows[0]), dns_info'));
  assert.ok(teil.includes('res.json(relayAnsicht(r.rows[0]));'));
  // Was sonst noch mit res.json antwortet, darf keine ganze Zeile enthalten.
  const antworten = teil.match(/res\.json\([^;]*\);/g) || [];
  assert.ok(antworten.length > 5);
  // Ausnahme: die Monatszahlen des Versands (isp_outbound_usage) sind keine Relay-Zeilen.
  const keineRelayZeile = ['res.json({ domain, months: r.rows });'];
  for (const a of antworten) {
    if (keineRelayZeile.includes(a)) continue;
    if (a.includes('.rows') || a.includes('...v')) assert.ok(a.includes('relayAnsicht'), a);
  }
  // Schreiben bleibt moeglich (nur Technik).
  assert.match(teil, /adminFields = \[[^\]]*'dkim_private_key'/);
  // Keine Web-Seite liest das Feld.
  const wurzel = path.join(__dirname, '..', '..');
  for (const f of fs.readdirSync(wurzel).filter(n => n.endsWith('.html'))) {
    assert.equal(fs.readFileSync(path.join(wurzel, f), 'utf8').includes('dkim_private_key'), false, f);
  }
});
