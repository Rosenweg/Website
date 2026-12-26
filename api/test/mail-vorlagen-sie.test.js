// Umstellung der Mailvorlagen in der Datenbank auf die Sie-Form (lib/mail-vorlagen-sie.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { ALT, DU, aufSieUmstellen } = require('../lib/mail-vorlagen-sie');
const { SPERR_VORLAGE } = require('../lib/wasch-regeln');
const { VORLAGEN } = require('../lib/vollmacht-mail');

const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const block = src.slice(src.indexOf('const MAIL_TEMPLATE_DEFAULTS = ['), src.indexOf('async function seedMailTemplates()'));
const DEFAULTS = new Function('waschRegeln', 'vollmachtMail', `${block}; return MAIL_TEMPLATE_DEFAULTS;`)(
  { SPERR_VORLAGE }, { VORLAGEN });

// Kleine Tabelle im Speicher: versteht genau die zwei Abfragen der Funktion.
function tabelle(zeilen) {
  return { zeilen, async query(sql, p) {
    if (/^SELECT/.test(sql)) return { rows: zeilen };
    const t = zeilen.filter(z => z.source_type === p[0] && z.empfaenger_kategorie == null && z.body_html_template == null
      && z.subject_template === p[1] && z.body_template === p[2]);
    for (const z of t) { z.subject_template = p[3]; z.body_template = p[4]; }
    return { rowCount: t.length };
  } };
}
const kopie = () => ALT.map(a => ({ ...a, empfaenger_kategorie: null, body_html_template: null }));

test('keine Standardvorlage spricht mit «du» an', () => {
  for (const d of DEFAULTS) {
    assert.doesNotMatch([d.subject_template, d.body_template, d.body_html_template].filter(Boolean).join('\n'), DU, d.source_type);
  }
});

test('jede alte Vorlage hat einen heutigen Standard mit denselben Platzhaltern', () => {
  const platz = (v) => [...new Set((v.subject_template + v.body_template).match(/\{\{[^}]+\}\}/g))].sort();
  for (const a of ALT) {
    const neu = DEFAULTS.find(d => d.source_type === a.source_type);
    assert.ok(neu, a.source_type);
    assert.deepEqual(platz(neu), platz(a), a.source_type);
  }
});

test('unveraenderte Vorlagen werden ersetzt, ein zweiter Lauf tut nichts', async () => {
  const db = tabelle(kopie());
  assert.deepEqual(await aufSieUmstellen(db, DEFAULTS), { ersetzt: ALT.map(a => a.source_type), offen: [] });
  assert.deepEqual(await aufSieUmstellen(db, DEFAULTS), { ersetzt: [], offen: [] });
});

test('angepasste Vorlagen bleiben und werden genannt', async () => {
  const z = kopie();
  z[0].body_template += '\nGruss vom Ausschuss';     // Text angepasst
  z[1].subject_template = 'Reklamation {{label}}';   // nur Betreff angepasst
  z[2].body_html_template = '<p>eigenes HTML</p>';   // eigener HTML-Teil
  const vorher = JSON.stringify(z.slice(0, 3));
  const r = await aufSieUmstellen(tabelle(z), DEFAULTS);
  assert.equal(JSON.stringify(z.slice(0, 3)), vorher);
  assert.deepEqual(r.offen, z.slice(0, 3).map(a => a.source_type));
  assert.equal(r.ersetzt.length, ALT.length - 3);
});
