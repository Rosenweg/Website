// node --test api/test/mail-relay-ansicht.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { relayAnsicht, spaltenSql, SPALTEN } = require('../lib/mail-relay-ansicht');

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

// --- Erste Linie: der Schluessel wird gar nicht erst gelesen ---

test('spaltenSql: feste Spaltenliste ohne den Schluessel, dazu dkim_gesetzt aus der Datenbank', () => {
  const sql = spaltenSql();
  assert.ok(sql.startsWith('id, domain, target_host, '));
  assert.ok(sql.endsWith("(dkim_private_key IS NOT NULL AND btrim(dkim_private_key) <> '') AS dkim_gesetzt"));
  // der Schluessel selbst steht nie als Spalte der Ausgabe da – nur in der Ja/Nein-Auskunft
  assert.equal(SPALTEN.includes('dkim_private_key'), false);
  assert.equal(sql.split('dkim_private_key').length - 1, 2);
  assert.equal(new Set(SPALTEN).size, SPALTEN.length);
  const r = spaltenSql('r');
  assert.ok(r.startsWith('r.id, r.domain, '));
  assert.ok(r.endsWith("(r.dkim_private_key IS NOT NULL AND btrim(r.dkim_private_key) <> '') AS dkim_gesetzt"));
  for (const boese of ['r; DROP', 'R', 'r.x', '', '1r', 'a'.repeat(12)]) {
    if (boese === '') { assert.equal(spaltenSql(''), spaltenSql()); continue; }
    assert.throws(() => spaltenSql(boese), /Alias/, boese);
  }
});

test('relayAnsicht: ohne gelesenen Schluessel gilt die Auskunft der Datenbank', () => {
  assert.equal(relayAnsicht({ id: 1, dkim_gesetzt: true }).dkim_gesetzt, true);
  assert.equal(relayAnsicht({ id: 1, dkim_gesetzt: false }).dkim_gesetzt, false);
  assert.equal(relayAnsicht({ id: 1, dkim_gesetzt: 'ja' }).dkim_gesetzt, false);
  // kam der Schluessel doch mit, zaehlt er – und faellt weg
  const z = relayAnsicht({ id: 1, dkim_gesetzt: false, dkim_private_key: 'ERFUNDEN' });
  assert.equal(z.dkim_gesetzt, true);
  assert.equal('dkim_private_key' in z, false);
});

test('SPALTEN = alle Spalten von isp_mail_relays im Schema (initDB) ausser dem Schluessel', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = s.indexOf('CREATE TABLE IF NOT EXISTS isp_mail_relays (');
  assert.ok(a > 0);
  const block = s.slice(a, s.indexOf('\n      );', a)).split('\n').slice(1);
  const ausTabelle = block.map(z => (/^\s+([a-z_0-9]+)\s+[A-Z]/.exec(z) || [])[1]).filter(Boolean);
  const nachtraeglich = [...s.matchAll(/ALTER TABLE isp_mail_relays\s+ADD COLUMN IF NOT EXISTS ([a-z_0-9]+)/g)].map(m => m[1]);
  const schema = [...new Set([...ausTabelle, ...nachtraeglich])].sort();
  assert.ok(schema.length > 25, 'Schema nicht gefunden');
  assert.deepEqual([...SPALTEN, 'dkim_private_key'].sort(), schema,
    'neue Spalte in isp_mail_relays? Dann in lib/mail-relay-ansicht.js SPALTEN ergaenzen (oder bewusst geheim halten)');
});

test('server.js: nirgends SELECT * / r.* / RETURNING * auf isp_mail_relays', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.equal(/SELECT \*\s+FROM isp_mail_relays/.test(s), false);
  assert.equal(/RETURNING \*/.test(s.slice(s.indexOf("app.get('/api/isp/mail-relays'"), s.indexOf('// === Mailboxes (DEPRECATED'))), false);
  // Joins mit dem Alias r: nie «r.*», auch nicht bei den Mailbox-Antraegen (dort nur einzelne Spalten)
  for (const m of s.matchAll(/SELECT([^;`]{0,400}?)FROM[^;`]{0,200}?isp_mail_relays r\b/g)) {
    assert.equal(/\br\.\*/.test(m[1]), false, m[0].slice(0, 120));
  }
  assert.equal(s.split('${MAIL_RELAY_SPALTEN}').length - 1, 10);
  assert.equal(s.split('${MAIL_RELAY_SPALTEN_R}').length - 1, 2);
  // im Server liest niemand den Schluessel; geschrieben wird er nur ueber die Technik-Felder
  assert.equal(s.split('dkim_private_key').length - 1, 2, 'nur Schema und adminFields');
});
