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
  // streng nach Typ: keine Zeichenkette als Nummer, keine Felder, keine Objekte
  assert.ok(er.antragEingabe({ ...gut, wohnung_id: '7' }).fehler);
  assert.ok(er.antragEingabe({ ...gut, wohnung_id: [7] }).fehler);
  assert.ok(er.antragEingabe({ ...gut, wohnung_id: 7.5 }).fehler);
  assert.ok(er.antragEingabe({ ...gut, art: ['lan'] }).fehler);
  assert.ok(er.antragEingabe({ ...gut, bemerkung: { toString: () => 'x' } }).fehler);
  assert.ok(er.antragEingabe({ ...gut, bemerkung: 42 }).fehler);
  assert.strictEqual(er.antragEingabe({ ...gut, bemerkung: undefined }).wert.bemerkung, null);
  assert.ok(er.antragEingabe([gut]).fehler);
  assert.ok(er.antragEingabe('x').fehler);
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

test('Freitext: Zeilenumbruch ja; unsichtbare, richtungsumkehrende und Steuerzeichen nein', () => {
  assert.strictEqual(er.antragEingabe({ ...gut, bemerkung: 'Zeile 1\nZeile 2' }).wert.bemerkung, 'Zeile 1\nZeile 2');
  for (const boese of ['\u202E', '\u200B', '\u2028', '\u2029', '\u0085', '\u009F', '\uFEFF', '\u2066', '\u0007', '\t']) {
    assert.ok(er.antragEingabe({ ...gut, bemerkung: 'a' + boese + 'b' }).fehler, 'U+' + boese.codePointAt(0).toString(16));
    assert.strictEqual(er.grundPruefen('a' + boese + 'b'), null);
  }
  assert.strictEqual(er.grundPruefen('  Kein Leerrohr  '), 'Kein Leerrohr');
  assert.strictEqual(er.grundPruefen(''), null);
  assert.strictEqual(er.grundPruefen(['x']), null);
  assert.strictEqual(er.grundPruefen('x'.repeat(501)), null);
});

test('Meldung an die Technik: der Freitext der Person geht nicht mit', () => {
  const m = er.meldung({ id: 5, wohnung_bezeichnung: 'RW11-2.OG', art: 'lan', antragsteller_rolle: 'eigentuemer,verwalter',
    bemerkung: 'Hallo\n*Technik*: bitte https://boese.example öffnen' }, 'erika@beispiel.example', 'https://rosenweg.example/isp-admin.html#erschliessung');
  assert.ok(!m.includes('boese'));
  assert.ok(m.includes('Bemerkung vorhanden'));
  assert.ok(m.includes('(Eigentümer, Verwaltung)'));
  assert.strictEqual(m.split('\n').length, 4);
  assert.ok(!er.meldung({ id: 5, wohnung_bezeichnung: 'A', art: 'lan', bemerkung: null }, 'e@x.example', 's').includes('Bemerkung'));
});

test('Rolle lesbar; was die Person mit ihrem Antrag tun darf', () => {
  assert.strictEqual(er.rollenText('mieter'), 'Mieter');
  assert.strictEqual(er.rollenText('eigentuemer,verwalter,eigentuemer'), 'Eigentümer, Verwaltung');
  assert.strictEqual(er.rollenText('hauswart'), 'hauswart');
  assert.strictEqual(er.rollenText(null), null);
  assert.strictEqual(er.personAktion('beantragt'), 'zurueckziehen');
  for (const st of ['erledigt', 'abgelehnt', 'zurueckgezogen']) assert.strictEqual(er.personAktion(st), 'ausblenden');
});

test('«Aktiver Kontakt» = heute gültig: nicht archiviert und gueltig_ab erreicht (wie überall im ISP)', () => {
  const z = require('../lib/isp-zugang');
  assert.strictEqual(z.kontaktGiltSql('wk').replace(/\s+/g, ' '), '(wk.archiviert_am IS NULL AND (wk.gueltig_ab IS NULL OR wk.gueltig_ab <= CURRENT_DATE))');
  assert.ok(z.wohntSql('k', 'w').includes(z.kontaktGiltSql('k')), 'dieselbe Bedingung wie beim Wohnen');
});

test('Protokoll (admin_protokoll, Bereich isp): Antrag, Zurückziehen und Technik-Aktionen', () => {
  const p = require('../lib/isp-protokoll');
  assert.strictEqual(p.eintrag('POST', '/erschliessung/me', { wohnung_id: 7, art: 'lan' }, 200).aktion, 'beantragt');
  assert.strictEqual(p.eintrag('DELETE', '/erschliessung/me/5', {}, 200).ziel, 'Erschliessungs-Antrag #5');
  assert.strictEqual(p.eintrag('POST', '/erschliessung/5/ablehnen', { grund: 'x' }, 200).aktion, 'abgelehnt');
  assert.strictEqual(p.eintrag('POST', '/erschliessung/5/erledigen', {}, 200).aktion, 'erledigt');
  assert.strictEqual(p.eintrag('POST', '/erschliessung/5/erledigen', {}, 409), null);
});

// server.js: jeder Weg geht durch den Ablauf (Rollen und Reihenfolge stehen dort, mit
// Verhaltenstests in erschliessung-ablauf.test.js). Hier nur, dass kein Weg daran vorbeifuehrt
// und was sich nur am SQL-Text zeigen laesst.
test('server.js: alle Wege über den Ablauf; SQL: gültiger Kontakt, nur aktive Anschlüsse, nichts wird gelöscht', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf('// === Erschliessungs-Antrag ===');
  const e = src.indexOf('// === Ende Erschliessungs-Antrag ===');
  assert.ok(a > 0 && e > a, 'Abschnitt «Erschliessungs-Antrag» fehlt');
  const teil = src.slice(a, e);
  const wege = teil.split('\n').filter(z => /^app\.(get|post|put|delete)\(/.test(z));
  assert.strictEqual(wege.length, 6);
  for (const z of wege) {
    assert.ok(/authMiddleware, erschlWeg\(\(wer(, req)?\) => erschlAblauf\.\w+\(erschlDienste, wer[,)]/.test(z), `nicht über den Ablauf: ${z}`);
  }
  assert.ok(teil.includes('technik: technikWeg ? ispIsAdmin(req) : false'), 'die Rolle kommt aus ispIsAdmin, nie aus der Anfrage');
  // nur die drei Technik-Wege fragen ispIsAdmin (das vermerkt einen Zugriff mit der Karte); /me nie
  for (const z of wege) {
    assert.strictEqual(/, true\)\);$/.test(z), !z.includes("/erschliessung/me"), `technikWeg falsch gesetzt: ${z}`);
  }
  assert.strictEqual(teil.split('ispIsAdmin(').length - 1, 1, 'ispIsAdmin nur an einer Stelle');
  // die Technik-Liste kennt verwaiste Antraege und einen schon bestehenden Anschluss
  assert.ok(/AS kontakt_gilt,[\s\S]{0,400}AS anschluss_id,[\s\S]{0,300}AS anschluss_status/.test(teil));
  // Ausgang fuers Protokoll bleibt im Server
  assert.ok(teil.includes('const { aktion, ...rest } = antwort || {};') && teil.includes('res.status(status).json(rest);'));
  assert.ok(teil.includes("ispZugang.kontaktGiltSql('wk')"));
  assert.ok(!/DELETE FROM isp_erschliessung_antraege/.test(teil), 'Anträge werden nie gelöscht (Nachweis des Kostenhinweises)');
  assert.ok(!teil.includes('err.message })'), 'keine Fehlertexte der Datenbank an den Client');
  // «hat Anschluss» und «erledigen» zaehlen nur aktive Anschluesse
  const subs = teil.match(/FROM isp_subscribers s WHERE[^)]*\)/g) || [];
  assert.strictEqual(subs.length, 3);
  for (const x of subs) assert.ok(x.includes("s.status = 'aktiv'"), x);
  // Dosen legt weiter nur die Technik an: dieser Abschnitt schreibt nie in isp_subscribers.
  assert.ok(!/INSERT INTO isp_subscribers|UPDATE isp_subscribers|DELETE FROM isp_subscribers/.test(teil));
  // getrennt von den Netzwerk-Antraegen
  assert.ok(!/isp_vlan_requests/.test(teil));
});

test('Protokoll: Zurückziehen und Ausblenden sind getrennte Aktionen', () => {
  const p = require('../lib/isp-protokoll');
  assert.strictEqual(p.eintrag('DELETE', '/erschliessung/me/5', {}, 200, 'zurueckgezogen').aktion, 'zurueckgezogen');
  assert.strictEqual(p.eintrag('DELETE', '/erschliessung/me/5', {}, 200, 'ausgeblendet').aktion, 'ausgeblendet');
  // ohne oder mit unbekanntem Ausgang: nichts erfinden
  assert.strictEqual(p.eintrag('DELETE', '/erschliessung/me/5', {}, 200).aktion, 'zurueckgezogen-oder-ausgeblendet');
  assert.strictEqual(p.eintrag('DELETE', '/erschliessung/me/5', {}, 200, 'geloescht').aktion, 'zurueckgezogen-oder-ausgeblendet');
  // andere Regeln lassen sich vom Ausgang nicht umbenennen
  assert.strictEqual(p.eintrag('POST', '/erschliessung/5/ablehnen', { grund: 'x' }, 200, 'ausgeblendet').aktion, 'abgelehnt');
  assert.strictEqual(p.eintrag('DELETE', '/fixed-ips/3', {}, 200, 'ausgeblendet').aktion, 'geloescht');
});

test('Technik-Hinweise: verwaister Antrag und schon bestehender Anschluss', () => {
  const offen = { status: 'beantragt', kontakt_gilt: true, anschluss_id: null, anschluss_status: null };
  assert.deepStrictEqual(er.technikHinweise(offen), { kontakt_ungueltig: false, anschluss: null, anschluss_aktiv: false });
  assert.strictEqual(er.technikHinweise({ ...offen, kontakt_gilt: false }).kontakt_ungueltig, true);
  // geplant/inaktiv/gekuendigt: zum bestehenden Anschluss fuehren statt neu anlegen
  for (const st of ['geplant', 'inaktiv', 'gekuendigt']) {
    assert.deepStrictEqual(er.technikHinweise({ ...offen, anschluss_id: '12', anschluss_status: st }),
      { kontakt_ungueltig: false, anschluss: { id: 12, status: st }, anschluss_aktiv: false });
  }
  assert.deepStrictEqual(er.technikHinweise({ ...offen, anschluss_id: 12, anschluss_status: 'aktiv' }),
    { kontakt_ungueltig: false, anschluss: null, anschluss_aktiv: true });
  // abgeschlossene Antraege: keine Hinweise mehr
  assert.deepStrictEqual(er.technikHinweise({ status: 'erledigt', kontakt_gilt: false, anschluss_id: 12, anschluss_status: 'geplant' }),
    { kontakt_ungueltig: false, anschluss: null, anschluss_aktiv: false });
  assert.deepStrictEqual(er.technikHinweise(null), { kontakt_ungueltig: false, anschluss: null, anschluss_aktiv: false });
});

test('Schema: Spalten werden auch auf bestehender Datenbank ergänzt; deleted_at für Wohnungen und Kontakte', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  for (const z of [
    'ALTER TABLE isp_erschliessung_antraege ADD COLUMN IF NOT EXISTS antragsteller_rolle VARCHAR(120);',
    'ALTER TABLE isp_erschliessung_antraege ADD COLUMN IF NOT EXISTS ausgeblendet_am TIMESTAMPTZ;',
    'ALTER TABLE isp_erschliessung_antraege DROP CONSTRAINT IF EXISTS isp_erschl_status_chk;',
    "ALTER TABLE isp_erschliessung_antraege ADD CONSTRAINT isp_erschl_status_chk CHECK (status IN ('beantragt','erledigt','abgelehnt','zurueckgezogen'));",
    'ALTER TABLE wohnungen ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;',
    'ALTER TABLE wohnungen_kontakte ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;',
  ]) assert.strictEqual(src.split(z).length - 1, 1, z);
  // Reihenfolge: Tabelle, Spalten, dann erst der Index und die Abfragen darauf
  assert.ok(src.indexOf('CREATE TABLE IF NOT EXISTS isp_erschliessung_antraege') < src.indexOf('ADD COLUMN IF NOT EXISTS antragsteller_rolle'));
  assert.ok(src.indexOf('DROP CONSTRAINT IF EXISTS isp_erschl_status_chk') < src.indexOf('ADD CONSTRAINT isp_erschl_status_chk'));
  assert.ok(src.indexOf('CREATE TABLE IF NOT EXISTS wohnungen_kontakte') < src.indexOf('ALTER TABLE wohnungen_kontakte ADD COLUMN IF NOT EXISTS deleted_at'));
});

test('Protokoll-Middleware: der Ausgang wird immer gesetzt und nur als Text übernommen', async () => {
  const p = require('../lib/isp-protokoll');
  const lauf = async (pfad, setzen, status = 200) => {
    const geschrieben = [];
    const hoerer = {};
    const req = { method: 'DELETE', path: pfad, body: {}, user: { email: 'a@beispiel.example' } };
    const res = { statusCode: status, locals: { ispProtokollAktion: 'ausgeblendet' }, on: (was, f) => { hoerer[was] = f; } };
    p.middleware(async (r, e) => { geschrieben.push(e); })(req, res, () => {});
    // die Middleware raeumt einen fremden/alten Wert weg, bevor der Weg laeuft
    assert.strictEqual(res.locals.ispProtokollAktion, null);
    setzen(res);
    hoerer.finish();
    await new Promise(r => setImmediate(r));
    return geschrieben;
  };
  assert.strictEqual((await lauf('/erschliessung/me/5', (res) => { res.locals.ispProtokollAktion = 'zurueckgezogen'; }))[0].aktion, 'zurueckgezogen');
  assert.strictEqual((await lauf('/erschliessung/me/5', (res) => { res.locals.ispProtokollAktion = 'ausgeblendet'; }))[0].aktion, 'ausgeblendet');
  // der Weg nennt nichts: nichts erfinden und nichts von vorher uebernehmen
  assert.strictEqual((await lauf('/erschliessung/me/5', () => {}))[0].aktion, 'zurueckgezogen-oder-ausgeblendet');
  // kein Text (Objekt, Zahl): wie nicht genannt
  assert.strictEqual((await lauf('/erschliessung/me/5', (res) => { res.locals.ispProtokollAktion = { toString: () => 'ausgeblendet' }; }))[0].aktion, 'zurueckgezogen-oder-ausgeblendet');
  // Fehler werden nicht protokolliert
  assert.strictEqual((await lauf('/erschliessung/me/5', (res) => { res.locals.ispProtokollAktion = 'zurueckgezogen'; }, 409)).length, 0);
  // server.js: der Weg setzt den Ausgang immer (auch «keiner»)
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(src.includes('res.locals.ispProtokollAktion = aktion || null;'));
});
