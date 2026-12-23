'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ap = require('../lib/allgemeine-ports');

const gut = { subscriber_id: 4, port_id: 2, mac: 'AA-BB-CC-00-11-22', bezeichnung: 'Keller-AP', ip: '100.64.99.37' };

test('MAC: verschiedene Schreibweisen, keine Gruppen- oder Null-MAC', () => {
  assert.strictEqual(ap.macLesen('AA-BB-CC-00-11-22'), 'aa:bb:cc:00:11:22');
  assert.strictEqual(ap.macLesen('aabb.cc00.1122'), 'aa:bb:cc:00:11:22');
  assert.strictEqual(ap.macLesen('aa:bb:cc'), null);
  assert.strictEqual(ap.macFehler('aa:bb:cc:00:11:22'), null);
  assert.ok(ap.macFehler('01:00:5e:00:00:01'));
  assert.ok(ap.macFehler('00:00:00:00:00:00'));
  assert.ok(ap.macFehler('ff:ff:ff:ff:ff:ff'));
  assert.ok(ap.macFehler(''));
});

test('Port der Technik: Bezeichnung Pflicht, Switch und Port nur zusammen', () => {
  const p = ap.portEingabe({ bezeichnung: ' Zivilschutz Nord, Dose 3 ', haus: '13', switch_name: 'sw-zs', switch_port: '7', notiz: '' });
  assert.deepStrictEqual(p.wert, { bezeichnung: 'Zivilschutz Nord, Dose 3', haus: 13, switch_name: 'sw-zs', switch_port: '7', notiz: null, aktiv: true });
  assert.ok(ap.portEingabe({ bezeichnung: '' }).fehler);
  assert.ok(ap.portEingabe({ bezeichnung: 'x<script>' }).fehler);
  assert.ok(ap.portEingabe({ bezeichnung: 'Dose', switch_name: 'sw' }).fehler);
  assert.ok(ap.portEingabe({ bezeichnung: 'Dose', switch_port: '7' }).fehler);
  assert.ok(ap.portEingabe({ bezeichnung: 'Dose', switch_name: 'sw', switch_port: 'eth7' }).fehler);
  assert.ok(ap.portEingabe({ bezeichnung: 'Dose', haus: 'abc' }).fehler);
  assert.strictEqual(ap.portEingabe({ bezeichnung: 'Dose', aktiv: false }).wert.aktiv, false);
  assert.strictEqual(ap.portEingabe({ bezeichnung: 'Dose' }).wert.haus, null);
});

test('Antrag: Port aus der Liste ODER Freitext, Adresse Pflicht (Bewohner wählt)', () => {
  assert.deepStrictEqual(ap.antragEingabe(gut).wert,
    { subscriber_id: 4, port_id: 2, ort: null, mac: 'aa:bb:cc:00:11:22', bezeichnung: 'Keller-AP', ip: '100.64.99.37' });
  const frei = ap.antragEingabe({ ...gut, port_id: null, ort: 'Veloraum Haus 11, Dose links' });
  assert.strictEqual(frei.wert.port_id, null);
  assert.strictEqual(frei.wert.ort, 'Veloraum Haus 11, Dose links');
  assert.ok(ap.antragEingabe({ ...gut, ort: 'auch noch Text' }).fehler, 'nicht beides');
  assert.ok(ap.antragEingabe({ ...gut, port_id: null }).fehler, 'eines von beiden');
  assert.ok(ap.antragEingabe({ ...gut, ip: '' }).fehler, 'Adresse fehlt');
  assert.ok(ap.antragEingabe({ ...gut, mac: 'xx' }).fehler);
  assert.ok(ap.antragEingabe({ ...gut, bezeichnung: '' }).fehler);
  assert.ok(ap.antragEingabe({ ...gut, subscriber_id: 'x' }).fehler);
  assert.ok(ap.antragEingabe({ ...gut, port_id: null, ort: 'x'.repeat(201) }).fehler);
  assert.ok(ap.antragEingabe(null).fehler);
});

test('Konflikt: gleiche MAC, gleiche Adresse, Obergrenze je Anschluss; Erledigtes zählt nicht', () => {
  const neu = ap.antragEingabe(gut).wert;
  assert.strictEqual(ap.antragKonflikt([], neu), null);
  assert.ok(ap.antragKonflikt([{ subscriber_id: 9, mac: 'AA:BB:CC:00:11:22', ip: '100.64.1.1', status: 'beantragt' }], neu));
  assert.ok(ap.antragKonflikt([{ subscriber_id: 9, mac: '02:00:00:00:00:01', ip: '100.64.99.37', status: 'aktiv' }], neu));
  assert.strictEqual(ap.antragKonflikt([{ subscriber_id: 4, mac: 'aa:bb:cc:00:11:22', ip: '100.64.99.37', status: 'abgelehnt' }], neu), null);
  assert.strictEqual(ap.antragKonflikt([{ subscriber_id: 4, mac: 'aa:bb:cc:00:11:22', ip: '100.64.99.37', status: 'entzogen' }], neu), null);
  const voll = Array.from({ length: ap.HOECHSTENS_JE_ANSCHLUSS }, (_, i) =>
    ({ subscriber_id: 4, mac: `02:00:00:00:00:0${i}`, ip: `100.64.99.4${i}`, status: i % 2 ? 'aktiv' : 'beantragt' }));
  assert.ok(ap.antragKonflikt(voll, neu));
  assert.strictEqual(ap.antragKonflikt(voll.map(a => ({ ...a, subscriber_id: 5 })), neu), null, 'anderer Anschluss zählt nicht');
});

test('Aktionen je Status', () => {
  for (const a of ['zurueckziehen', 'freigeben', 'ablehnen']) {
    assert.strictEqual(ap.aktionErlaubt('beantragt', a), true, a);
    assert.strictEqual(ap.aktionErlaubt('aktiv', a), false, a);
    assert.strictEqual(ap.aktionErlaubt('abgelehnt', a), false, a);
  }
  for (const a of ['zurueckgeben', 'entziehen']) {
    assert.strictEqual(ap.aktionErlaubt('aktiv', a), true, a);
    assert.strictEqual(ap.aktionErlaubt('beantragt', a), false, a);
    assert.strictEqual(ap.aktionErlaubt('entzogen', a), false, a);
  }
  assert.strictEqual(ap.aktionErlaubt('aktiv', 'irgendwas'), false);
});

test('Bewohner-Sicht: kein Switch, kein Port, keine Notiz, kein Bearbeiter', () => {
  const p = ap.portFuerBewohner({ id: 2, bezeichnung: 'Zivilschutz Nord', haus: '13', switch_name: 'sw-zs', switch_port: '7', notiz: 'intern', aktiv: true });
  assert.deepStrictEqual(p, { id: 2, bezeichnung: 'Zivilschutz Nord', haus: 13 });
  const a = ap.antragFuerBewohner({ id: 1, subscriber_id: 4, port_id: 2, port_bezeichnung: 'Zivilschutz Nord', mac: 'aa:bb:cc:00:11:22',
    bezeichnung: 'AP', ip: '100.64.99.37', status: 'beantragt', ablehnung_grund: 'alt', bearbeitet_von: 'technik@example.org', erstellt_von: 'x@example.org' });
  assert.strictEqual(a.bearbeitet_von, undefined);
  assert.strictEqual(a.erstellt_von, undefined);
  assert.strictEqual(a.ablehnung_grund, null, 'Grund nur bei abgelehnt/entzogen');
  assert.strictEqual(ap.antragFuerBewohner({ status: 'abgelehnt', ablehnung_grund: 'Dose defekt' }).ablehnung_grund, 'Dose defekt');
});

test('Technik-Liste: je Port nur aktive Geräte', () => {
  const l = ap.geraeteJePort([{ id: 2, bezeichnung: 'A' }, { id: 3, bezeichnung: 'B' }], [
    { id: 1, port_id: 2, status: 'aktiv', mac: 'aa:bb:cc:00:11:22', ip: '100.64.99.37', bezeichnung: 'AP', wohnung_bezeichnung: 'RW9-3.OG' },
    { id: 2, port_id: 2, status: 'beantragt', mac: '02:00:00:00:00:01', ip: '100.64.99.38', bezeichnung: 'X' },
    { id: 3, port_id: null, status: 'aktiv', mac: '02:00:00:00:00:02', ip: '100.64.99.39', bezeichnung: 'Y' },
  ]);
  assert.strictEqual(l[0].geraete.length, 1);
  assert.strictEqual(l[0].geraete[0].wohnung, 'RW9-3.OG');
  assert.strictEqual(l[1].geraete.length, 0);
});

// Der Server muss die Regeln auch wirklich benutzen und die Rollen pruefen.
test('server.js: Endpunkte vorhanden, Technik-Wege mit ispIsAdmin, keine Sperre am Switch', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf('// === Allgemeine Ports');
  const e = src.indexOf('// === Ende Allgemeine Ports');
  assert.ok(a > 0 && e > a, 'Abschnitt «Allgemeine Ports» fehlt');
  const teil = src.slice(a, e);
  for (const weg of ["app.get('/api/isp/allgemeine-ports/me'", "app.post('/api/isp/allgemeine-ports/me'", "app.delete('/api/isp/allgemeine-ports/me/:id'",
    "app.get('/api/isp/allgemeine-ports'", "app.post('/api/isp/allgemeine-ports'", "app.put('/api/isp/allgemeine-ports/:id'",
    "/antraege/:id/freigeben'", "/antraege/:id/ablehnen'", "/antraege/:id/entziehen'"]) {
    assert.ok(teil.includes(weg), `fehlt: ${weg}`);
  }
  // jeder Technik-Endpunkt (alles ausser /me) prueft die Rolle als Erstes
  const bloecke = teil.split(/\napp\.(?=get|post|put|delete)/).slice(1);
  for (const b of bloecke) {
    const kopf = b.slice(0, b.indexOf('\n'));
    if (kopf.includes('/allgemeine-ports/me')) {
      assert.ok(!/ispIsAdmin\(req\)\) return/.test(b.split('\n').slice(0, 3).join('\n')), `Bewohner-Weg darf nicht nur für Technik sein: ${kopf}`);
    } else {
      assert.ok(/if \(!ispIsAdmin\(req\)\) return res\.status\(403\)/.test(b.split('\n').slice(0, 4).join('\n')), `Rollenprüfung fehlt: ${kopf}`);
    }
  }
  // Die Sperre bleibt aus: in diesem Abschnitt wird kein Switch-Port umgestellt.
  assert.ok(!/switchPortSetzen\(/.test(teil), 'allgemeine Ports dürfen keinen Switch-Port umstellen');
  assert.ok(teil.includes('allgemeinePorts.antragEingabe('));
  assert.ok(teil.includes('allgemeinePorts.antragKonflikt('));
  assert.ok(teil.includes('allgemeinePorts.portFuerBewohner'));
});
