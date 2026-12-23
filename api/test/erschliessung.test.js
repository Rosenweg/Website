'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const er = require('../lib/erschliessung');

const gut = { wohnung_id: 7, art: 'lan', bemerkung: ' Dose im Wohnzimmer ', kosten_gelesen: true };

test('Eingabe: Objekt, Art aus der Liste, Bemerkung freiwillig, Kostenhinweis bestätigt', () => {
  assert.deepStrictEqual(er.antragEingabe(gut).wert, { wohnung_id: 7, art: 'lan', bemerkung: 'Dose im Wohnzimmer' });
  assert.strictEqual(er.antragEingabe({ ...gut, bemerkung: '' }).wert.bemerkung, null);
  assert.ok(er.antragEingabe({ ...gut, wohnung_id: 'x' }).fehler);
  assert.ok(er.antragEingabe({ ...gut, art: 'kupfer' }).fehler);
  assert.ok(er.antragEingabe({ ...gut, art: '' }).fehler);
  assert.ok(er.antragEingabe({ ...gut, bemerkung: 'x'.repeat(1001) }).fehler);
  assert.ok(er.antragEingabe({ ...gut, bemerkung: '<b>' }).fehler);
  assert.ok(er.antragEingabe({ ...gut, kosten_gelesen: false }).fehler);
  assert.ok(er.antragEingabe({ ...gut, kosten_gelesen: 'true' }).fehler, 'nur echtes true zählt');
  assert.ok(er.antragEingabe(null).fehler);
});

test('Arten wie im Technik-Formular', () => {
  assert.deepStrictEqual(er.ARTEN.map(a => a.wert), ['glasfaser', 'lan', 'wlan-only', 'tv-only']);
  assert.strictEqual(er.artText('wlan-only'), 'nur WLAN');
  assert.strictEqual(er.artText('unbekannt'), 'unbekannt');
});

test('Sperre: nur eigenes Objekt (aktiver Kontakt), ohne Anschluss, ohne offenen Antrag', () => {
  const objekte = [
    { wohnung_id: 7, hat_anschluss: false, offener_antrag: false },
    { wohnung_id: 8, hat_anschluss: true, offener_antrag: false },
    { wohnung_id: 9, hat_anschluss: false, offener_antrag: true },
  ];
  assert.strictEqual(er.antragSperre(objekte, 7), null);
  assert.strictEqual(er.antragSperre(objekte, 8).status, 409);
  assert.strictEqual(er.antragSperre(objekte, 9).status, 409);
  assert.strictEqual(er.antragSperre(objekte, 10).status, 403, 'fremdes Objekt');
  assert.strictEqual(er.antragSperre([], 7).status, 403);
  assert.deepStrictEqual(er.waehlbar(objekte).map(o => o.wohnung_id), [7]);
});

test('Sicht der Person: kein Bearbeiter, keine Mail; Grund nur bei abgelehnt', () => {
  const a = er.antragFuerPerson({ id: 1, wohnung_id: 7, wohnung_bezeichnung: 'RW9-3.OG', art: 'glasfaser', bemerkung: null, status: 'beantragt',
    ablehnung_grund: 'alt', bearbeitet_von: 'technik@example.org', antragsteller_email: 'x@example.org' });
  assert.strictEqual(a.bearbeitet_von, undefined);
  assert.strictEqual(a.antragsteller_email, undefined);
  assert.strictEqual(a.ablehnung_grund, null);
  assert.strictEqual(a.art_text, 'Glasfaser');
  assert.strictEqual(er.antragFuerPerson({ status: 'abgelehnt', ablehnung_grund: 'Kein Leerrohr' }).ablehnung_grund, 'Kein Leerrohr');
});

test('Erledigen: nur offene, nur wenn der Anschluss angelegt ist', () => {
  assert.strictEqual(er.erledigenSperre(null, 1).status, 404);
  assert.strictEqual(er.erledigenSperre({ status: 'abgelehnt' }, 1).status, 409);
  assert.strictEqual(er.erledigenSperre({ status: 'beantragt' }, null).status, 409);
  assert.strictEqual(er.erledigenSperre({ status: 'beantragt' }, 5), null);
});

test('server.js: Endpunkte vorhanden, Technik-Wege mit ispIsAdmin, Objekte nie aus der Anfrage', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf('// === Erschliessungs-Antrag');
  const e = src.indexOf('// === Ende Erschliessungs-Antrag');
  assert.ok(a > 0 && e > a, 'Abschnitt «Erschliessungs-Antrag» fehlt');
  const teil = src.slice(a, e);
  for (const weg of ["app.get('/api/isp/erschliessung/me'", "app.post('/api/isp/erschliessung/me'", "app.delete('/api/isp/erschliessung/me/:id'",
    "app.get('/api/isp/erschliessung'", "/api/isp/erschliessung/:id/ablehnen'", "/api/isp/erschliessung/:id/erledigen'"]) {
    assert.ok(teil.includes(weg), `fehlt: ${weg}`);
  }
  const bloecke = teil.split(/\napp\.(?=get|post|put|delete)/).slice(1);
  for (const b of bloecke) {
    const kopf = b.slice(0, b.indexOf('\n'));
    if (!kopf.includes('/erschliessung/me')) {
      assert.ok(/if \(!ispIsAdmin\(req\)\) return res\.status\(403\)/.test(b.split('\n').slice(0, 4).join('\n')), `Rollenprüfung fehlt: ${kopf}`);
    }
  }
  assert.ok(teil.includes('erschliessung.antragSperre(await erschlObjekte('), 'der Server holt die Objekte der Person selbst');
  // Dosen legt weiter nur die Technik an: dieser Abschnitt schreibt nie in isp_subscribers.
  assert.ok(!/INSERT INTO isp_subscribers|UPDATE isp_subscribers|DELETE FROM isp_subscribers/.test(teil));
  // getrennt von den Netzwerk-Antraegen
  assert.ok(!/isp_vlan_requests/.test(teil));
});
