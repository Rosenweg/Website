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

test('Freitext-Ort: keine Links; die Meldung an die Technik macht nichts anklickbar', () => {
  assert.ok(ap.antragEingabe({ ...gut, port_id: null, ort: 'siehe https://boese.example/x' }).fehler);
  assert.ok(ap.antragEingabe({ ...gut, port_id: null, ort: 'www.boese.example' }).fehler);
  assert.ok(ap.antragEingabe({ ...gut, port_id: null, ort: 'gewinn.ch jetzt' }).fehler);
  assert.strictEqual(ap.antragEingabe({ ...gut, port_id: null, ort: 'Keller Haus 9, z.B. beim Fenster' }).fehler, undefined);
  assert.strictEqual(ap.freitext('Mein *AP* bit.ly/x http://a.bc'), 'Mein AP bit . ly/x http: a . bc');
  assert.strictEqual(ap.freitext('a\nb\n\nc'), 'a b c', 'einzeilig: keine gefälschten Zeilen');
  assert.strictEqual(ap.meldungsText('RW9-3.OG'), 'RW9-3.OG', 'Bezeichnungen der Verwaltung bleiben lesbar');
  const m = ap.meldung({ id: 7, subscriber_id: 4, wohnung_bezeichnung: 'RW9-3.OG', port_bezeichnung: null, ort: 'Keller, mehr auf evil.example',
    bezeichnung: 'AP evil.example', ip: '100.64.99.37', mac: 'aa:bb:cc:00:11:22' }, 'erika@beispiel.example', 'https://rosenweg.example/isp-admin.html#allgemein');
  assert.ok(!m.includes('evil.example'));
  assert.strictEqual(m.split('\n').length, 5);
  assert.ok(m.endsWith('https://rosenweg.example/isp-admin.html#allgemein'));
});

test('Wohnungsdose: Geräte an allgemeinen Ports kommen nie auf ihre Freigabeliste (H1)', () => {
  assert.deepStrictEqual(ap.dosenMacs([
    { mac: 'AA:BB:CC:00:00:01', allgemein: false },
    { mac: 'aa:bb:cc:00:00:02', allgemein: true },     // Access Point im Keller
    { mac: 'aa:bb:cc:00:00:03' },                      // alte Zeile ohne Kennzeichen = an der Dose
    { mac: null, allgemein: false },
  ]), ['aa:bb:cc:00:00:01', 'aa:bb:cc:00:00:03']);
  // nur allgemeine Geraete: die Liste bleibt leer -> die Dose bleibt offen
  assert.deepStrictEqual(ap.dosenMacs([{ mac: 'aa:bb:cc:00:00:02', allgemein: true }]), []);
  assert.deepStrictEqual(ap.dosenMacs(null), []);
});

test('Wo hängt das Gerät? fremde Dose = nie; anderer Port, WLAN oder falsches Netz = nur mit Bestätigung (M1)', () => {
  const namen = new Map([['f0:00:00:00:00:01', 'sw-zs'], ['f0:00:00:00:00:02', 'sw-9']]);
  const port = { switch_name: 'SW-ZS ', switch_port: '7' };
  const dosen = [{ id: 1, switch_name: 'sw-9', switch_port: 3 }, { id: 2, switch_name: 'sw-9', switch_port: 4 }];
  const kabel = (sw, p, vlan = 99) => ({ mac: 'aa:bb:cc:00:11:22', is_wired: true, sw_mac: sw, sw_port: p, vlan });
  // nicht gesehen: nichts nachgewiesen -> nur mit Bestaetigung
  let g = ap.gesehenBewerten(undefined, namen, port, dosen, 1, 99);
  assert.deepStrictEqual([g.gesehen, g.fremd, g.passt, ap.abweichung(g)], [null, false, null, true]);
  assert.match(ap.abweichungFrage(g), /trotzdem freigeben/);
  // Kabel, aber UniFi kennt den Switch-Port nicht: ebenso
  g = ap.gesehenBewerten({ is_wired: true, vlan: 99 }, namen, port, dosen, 1, 99);
  assert.deepStrictEqual([g.passt, ap.abweichung(g)], [null, true]);
  // ohne Bewertung: nie stillschweigend freigeben
  assert.strictEqual(ap.abweichung(null), true);
  assert.strictEqual(ap.abweichung(undefined), true);
  // am gewaehlten Port, richtiges Netz
  g = ap.gesehenBewerten(kabel('F0:00:00:00:00:01', 7), namen, port, dosen, 1, 99);
  assert.deepStrictEqual([g.fremd, g.passt, g.vlanPasst, ap.abweichung(g)], [false, true, true, false]);
  assert.deepStrictEqual(g.gesehen, { switch: 'sw-zs', port: '7', vlan: 99 });
  // an der Dose eines ANDEREN Anschlusses: fremd, auch mit Bestaetigung nicht freigebbar
  g = ap.gesehenBewerten(kabel('f0:00:00:00:00:02', 4), namen, port, dosen, 1, 99);
  assert.strictEqual(g.fremd, true);
  assert.strictEqual(ap.abweichung(g), false, 'fremd ist keine bestätigbare Abweichung, sondern ein Nein');
  assert.match(g.text, /anderen Anschlusses/);
  // an der EIGENEN Wohnungsdose: nicht fremd, aber nicht am gewaehlten Port
  g = ap.gesehenBewerten(kabel('f0:00:00:00:00:02', 3), namen, port, dosen, 1, 99);
  assert.deepStrictEqual([g.fremd, g.passt, ap.abweichung(g)], [false, false, true]);
  assert.match(ap.abweichungFrage(g), /Port korrigieren/);
  // anderer Port desselben Switches
  g = ap.gesehenBewerten(kabel('f0:00:00:00:00:01', 8), namen, port, dosen, 1, 99);
  assert.deepStrictEqual([g.fremd, g.passt, ap.abweichung(g)], [false, false, true]);
  // richtiger Port, aber falsches Netz: die feste Adresse wirkt dort nicht
  g = ap.gesehenBewerten(kabel('f0:00:00:00:00:01', 7, 139), namen, port, dosen, 1, 99);
  assert.deepStrictEqual([g.passt, g.vlanPasst, ap.abweichung(g)], [true, false, true]);
  assert.match(g.text, /VLAN 139.*VLAN 99/);
  assert.match(ap.abweichungFrage(g), /richtige Netz/);
  // WLAN
  g = ap.gesehenBewerten({ is_wired: false, vlan: 99 }, namen, port, dosen, 1, 99);
  assert.deepStrictEqual([g.gesehen.wlan, g.passt, ap.abweichung(g)], [true, false, true]);
  // Port ohne erfassten Switch: nicht vergleichbar, aber fremde Dose wird trotzdem erkannt
  g = ap.gesehenBewerten(kabel('f0:00:00:00:00:01', 7), namen, { switch_name: null, switch_port: null }, dosen, 1, 99);
  assert.deepStrictEqual([g.passt, ap.abweichung(g)], [null, true]);
  assert.match(ap.abweichungFrage(g), /trotzdem freigeben/);
  assert.strictEqual(ap.gesehenBewerten(kabel('f0:00:00:00:00:02', 4), namen, null, dosen, 1, 99).fremd, true);
  // unbekannter Switch (kein Name): faellt auf die MAC zurueck und passt zu keiner Dose
  g = ap.gesehenBewerten(kabel('f0:00:00:00:00:09', 4), namen, port, dosen, 1, 99);
  assert.deepStrictEqual([g.fremd, g.passt], [false, false]);
});

// server.js: jeder Weg geht durch den Ablauf (dort stehen Rollen und Reihenfolge, mit
// Verhaltenstests in allgemeine-ports-ablauf.test.js). Hier nur, dass kein Weg daran vorbeifuehrt.
test('server.js: alle Wege gehen durch den Ablauf; kein Eingriff am Switch in diesem Abschnitt', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf('// === Allgemeine Ports ===');
  const e = src.indexOf('// === Ende Allgemeine Ports ===');
  assert.ok(a > 0 && e > a, 'Abschnitt «Allgemeine Ports» fehlt');
  const teil = src.slice(a, e);
  const wege = teil.split('\n').filter(z => /^app\.(get|post|put|delete)\(/.test(z));
  assert.strictEqual(wege.length, 11);
  for (const z of wege) {
    assert.ok(z.includes('authMiddleware'), z);
    if (z.includes("/antraege/:id/gesehen'")) continue;   // reine Auskunft, prueft ispIsAdmin selbst (naechste Zeilen)
    assert.ok(/authMiddleware, allgWeg\(\(wer(, req)?\) => allgAblauf\.\w+\(allgDienste, wer[,)]/.test(z), `nicht über den Ablauf: ${z}`);
  }
  const gesehen = teil.slice(teil.indexOf("/antraege/:id/gesehen'"));
  assert.ok(/if \(!ispIsAdmin\(req\)\) return res\.status\(403\)/.test(gesehen.split('\n').slice(0, 4).join('\n')));
  assert.ok(teil.includes('technik: technikWeg ? ispIsAdmin(req) : false'), 'die Rolle kommt aus ispIsAdmin, nie aus der Anfrage');
  // nur die Technik-Wege fragen ispIsAdmin (Karten-Vermerk); die /me-Wege nie
  for (const z of teil.split('\n').filter(x => /^app\.(get|post|put|delete)\(.*allgWeg\(/.test(x))) {
    assert.strictEqual(/, true\)\);$/.test(z), !z.includes('/allgemeine-ports/me'), `technikWeg falsch gesetzt: ${z}`);
  }
  for (const verboten of ['switchPortSetzen(', 'portFreigabeNachziehen(', 'unifiSetPortConfig(', 'err.message })']) {
    assert.ok(!teil.includes(verboten), `im Abschnitt verboten: ${verboten}`);
  }
  // Die Reservierung eines allgemeinen Geraets stellt die Wohnungsdose nicht um und traegt das Kennzeichen.
  const anlegen = src.slice(src.indexOf('async function reservierungAnlegen('), src.indexOf('async function reservierungLoesen('));
  assert.ok(/if \(!allgemein\) \{\s*try \{ nz = await portFreigabeNachziehen\(id\); \}/.test(anlegen));
  assert.ok(anlegen.includes('const anDose = !allgemein &&'));
  assert.ok(src.includes('return [...allgemeinePorts.dosenMacs(r.rows), ...await doseGeraeteMacs(subscriberId)];'));
  assert.ok(anlegen.includes("allgemeinePorts.abweichung(g) && !allgemein.abweichungOk"));
});

test('Portweiterleitung auf ein Gerät an einem allgemeinen Anschluss: nur im Rosenweg-Netz', () => {
  const allg = { ip: '100.64.99.37', mac: 'aa:bb:cc:00:11:22', allgemein: true };
  const wohnung = { ip: '100.64.99.34', mac: 'aa:bb:cc:00:11:23', allgemein: false };
  assert.match(ap.weiterleitungFehler(allg, 'internet'), /nur im Rosenweg-Netz, nicht aus dem Internet/);
  assert.strictEqual(ap.weiterleitungFehler(allg, 'gbt'), null);
  // fehlender oder unbekannter Umfang: gesperrt, nicht durchgewinkt
  assert.ok(ap.weiterleitungFehler(allg, undefined));
  assert.ok(ap.weiterleitungFehler(allg, 'Internet'));
  // Geraete der Wohnung: unveraendert beides
  assert.strictEqual(ap.weiterleitungFehler(wohnung, 'internet'), null);
  assert.strictEqual(ap.weiterleitungFehler(wohnung, 'gbt'), null);
  assert.strictEqual(ap.weiterleitungFehler({ ip: '100.64.99.35' }, 'internet'), null, 'alte Zeile ohne Kennzeichen');
  assert.strictEqual(ap.weiterleitungFehler(null, 'internet'), null);

  // server.js: dieselbe Regel bei Antrag/Direktanlage (pfAnlegen) UND Bewilligung (pfEinrichten)
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const kontext = src.slice(src.indexOf('async function pfZielKontext('), src.indexOf('function pfUsernetzGrund('));
  assert.ok(kontext.includes('COALESCE(allgemein, FALSE) AS allgemein'), 'der Zielkontext kennt das Kennzeichen');
  const zielFehler = src.slice(src.indexOf('function pfZielFehler('), src.indexOf('async function pfAnlegen('));
  assert.ok(zielFehler.includes('allgemeinePorts.weiterleitungFehler(res, e.umfang)'));
  const anlegen = src.slice(src.indexOf('async function pfAnlegen('), src.indexOf('async function pfEinrichten('));
  assert.ok(/e = portfreigaben\.eingabePruefen\(eingabe\)[\s\S]{0,200}pfZielFehler\(k, e, /.test(anlegen), 'Antrag prüft mit dem geprüften Umfang');
  const einrichten = src.slice(src.indexOf('async function pfEinrichten('));
  assert.ok(/pfZielFehler\(k, \{[^}]*umfang: z\.umfang \}/.test(einrichten.slice(0, 1500)), 'Bewilligung prüft mit dem gespeicherten Umfang');
  // und es gibt keinen dritten Aufrufer, der den Umfang weglassen koennte
  assert.strictEqual(src.split('pfZielFehler(').length - 1, 3, 'Definition + genau zwei Aufrufe');
});

test('Geräte an allgemeinen Anschlüssen sind keine Client-Router (A1)', () => {
  assert.deepStrictEqual(ap.ohneAllgemeine([
    { ip: '100.64.99.34', mac: 'aa:bb:cc:00:00:01', bezeichnung: 'Router', allgemein: false },
    { ip: '100.64.99.37', mac: 'aa:bb:cc:00:00:02', bezeichnung: 'Keller', allgemein: true },
    { ip: '100.64.99.35', mac: 'aa:bb:cc:00:00:03', bezeichnung: 'alt' },
  ]), [
    { ip: '100.64.99.34', mac: 'aa:bb:cc:00:00:01', bezeichnung: 'Router' },
    { ip: '100.64.99.35', mac: 'aa:bb:cc:00:00:03', bezeichnung: 'alt' },
  ]);
  assert.deepStrictEqual(ap.ohneAllgemeine(null), []);
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function v6cGeraete('), src.indexOf("app.get('/api/isp/ipv6-client/me'"));
  assert.ok(/const r = allgemeinePorts\.ohneAllgemeine\(\(await pool\.query\(\s*'SELECT[^']*COALESCE\(allgemein, FALSE\) AS allgemein FROM isp_adress_reservierungen/.test(fn));
});

test('Anschluss löschen: nicht, solange Geräte an allgemeinen Anschlüssen aktiv sind (N6)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const weg = src.slice(src.indexOf("app.delete('/api/isp/subscribers/:id'"), src.indexOf('// === Fix-IPs ==='));
  const sperre = weg.indexOf("FROM isp_allgemein_antraege WHERE subscriber_id = $1 AND status = 'aktiv'");
  const loeschen = weg.indexOf("'DELETE FROM isp_subscribers WHERE id = $1'");
  assert.ok(sperre > 0 && loeschen > sperre, 'die Sperre steht vor dem Löschen');
  assert.ok(/if \(allgAuf\.rows\[0\]\.n > 0\) return res\.status\(409\)/.test(weg.slice(sperre, loeschen)));
});

test('Protokoll (admin_protokoll, Bereich isp): Anträge und Technik-Aktionen stehen drin, Fehlschläge nicht', () => {
  const p = require('../lib/isp-protokoll');
  assert.strictEqual(p.eintrag('POST', '/allgemeine-ports/me', { bezeichnung: 'Keller-AP', mac: 'aa:bb:cc:00:11:22' }, 200).ziel, 'Allgemeiner Port: Antrag · Keller-AP');
  assert.strictEqual(p.eintrag('DELETE', '/allgemeine-ports/me/7', {}, 200).ziel, 'Allgemeiner Port: Antrag #7');
  assert.strictEqual(p.eintrag('POST', '/allgemeine-ports/antraege/7/freigeben', { port_id: 2, ip: '100.64.99.37', abweichung_ok: true }, 200).aktion, 'freigegeben');
  assert.match(p.eintrag('POST', '/allgemeine-ports/antraege/7/freigeben', { port_id: 2, abweichung_ok: true }, 200).detail, /abweichung_ok=true/);
  assert.strictEqual(p.eintrag('POST', '/allgemeine-ports/antraege/7/ablehnen', { grund: 'x' }, 200).aktion, 'abgelehnt');
  assert.strictEqual(p.eintrag('POST', '/allgemeine-ports/antraege/7/entziehen', { grund: 'x' }, 200).aktion, 'entzogen');
  assert.strictEqual(p.eintrag('PUT', '/allgemeine-ports/2', { bezeichnung: 'Zivilschutz Nord' }, 200).ziel, 'Allgemeiner Port #2 · Zivilschutz Nord');
  assert.strictEqual(p.eintrag('POST', '/allgemeine-ports/antraege/7/freigeben', {}, 409), null);
  assert.strictEqual(p.eintrag('GET', '/allgemeine-ports/antraege/7/gesehen', null, 200), null);
});
