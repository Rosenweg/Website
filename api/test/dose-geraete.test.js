// node --test api/test/dose-geraete.test.js — Geraete an der Wohnungsdose ohne feste Adresse
// (lib/dose-geraete.js): Eingabe, MAC nur an einem Ort (auch bei gleichzeitigen Anfragen),
// Obergrenze, Meldung «Sperre ein / Sperre offen».
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const g = require('../lib/dose-geraete');

const MAC = '94:2a:6f:1c:3b:af';

test('eingabePruefen: MAC wird normalisiert, Name ist Pflicht', () => {
  assert.deepEqual(g.eingabePruefen({ mac: '94-2A-6F-1C-3B-AF', bezeichnung: '  Drucker  ' }), { mac: MAC, bezeichnung: 'Drucker' });
  assert.match(g.eingabePruefen({ mac: '', bezeichnung: 'x' }).fehler, /MAC-Adresse des Geräts/);
  assert.match(g.eingabePruefen({ bezeichnung: 'x' }).fehler, /MAC-Adresse des Geräts/);
  assert.match(g.eingabePruefen(null).fehler, /MAC-Adresse des Geräts/);
  assert.match(g.eingabePruefen({ mac: 'keine', bezeichnung: 'x' }).fehler, /Keine gültige MAC-Adresse/);
  assert.match(g.eingabePruefen({ mac: 'ff:ff:ff:ff:ff:ff', bezeichnung: 'x' }).fehler, /keine Geräte-Adresse/);
  assert.match(g.eingabePruefen({ mac: '01:00:5e:00:00:01', bezeichnung: 'x' }).fehler, /Multicast/i);
  for (const bezeichnung of ['', '   ', 'a'.repeat(81), 'x<script>', 'zeile\numbruch', undefined]) {
    assert.match(g.eingabePruefen({ mac: MAC, bezeichnung }).fehler, /Namen/, String(bezeichnung));
  }
  assert.equal(g.eingabePruefen({ mac: MAC, bezeichnung: 'a'.repeat(80) }).bezeichnung.length, 80);
});

test('vergebenText: fremder Anschluss wird nie genannt, eigener Ort schon', () => {
  assert.equal(g.vergebenText([], 7), null);
  assert.equal(g.vergebenText(null, 7), null);
  const fremd = 'Diese MAC-Adresse ist schon an einem anderen Anschluss eingetragen.';
  assert.equal(g.vergebenText([{ ort: 'reservierung', subscriber_id: 9 }], 7), fremd);
  assert.equal(g.vergebenText([{ ort: 'geraet', subscriber_id: 9 }], null), fremd);
  assert.equal(g.vergebenText([{ ort: 'anschluss', subscriber_id: 7 }, { ort: 'geraet', subscriber_id: 9 }], 7), fremd, 'einmal fremd genuegt');
  assert.match(g.vergebenText([{ ort: 'reservierung', subscriber_id: 7 }], 7), /schon eine feste Adresse/);
  assert.match(g.vergebenText([{ ort: 'anschluss', subscriber_id: '7' }], 7), /Gerät des Anschlusses/);
  assert.match(g.vergebenText([{ ort: 'geraet', subscriber_id: 7 }], 7), /schon eingetragen/);
  for (const t of [fremd, g.TEXT_SPERRE_NEU, g.TEXT_SPERRE_OFFEN, g.grenzeFehler(32)]) assert.doesNotMatch(t, /\b(du|dein|deine|dir|dich)\b/i);
});

test('macVergeben: fragt alle drei Orte ab; ohne die neue Tabelle die zwei alten', async () => {
  const rufe = [];
  const db = { query: async (sql, p) => { rufe.push([sql, p]); return { rows: [{ ort: 'geraet', subscriber_id: 3 }] }; } };
  assert.match(await g.macVergeben(db, MAC, 3), /schon eingetragen/);
  assert.deepEqual(rufe[0][1], [MAC]);
  for (const tabelle of ['isp_adress_reservierungen', 'isp_subscribers', 'isp_dose_geraete']) assert.ok(rufe[0][0].includes(tabelle), tabelle);
  // frische Datenbank vor der Migration: Tabelle fehlt (42P01)
  const alt = [];
  const dbAlt = { query: async sql => {
    alt.push(sql);
    if (sql.includes('isp_dose_geraete')) { const e = new Error('relation does not exist'); e.code = '42P01'; throw e; }
    return { rows: [] };
  } };
  assert.equal(await g.macVergeben(dbAlt, MAC), null);
  assert.equal(alt.length, 2);
  assert.ok(alt[1].includes('isp_adress_reservierungen') && alt[1].includes('isp_subscribers') && !alt[1].includes('isp_dose_geraete'));
  // andere Fehler gehen durch
  await assert.rejects(g.macVergeben({ query: async () => { throw new Error('weg'); } }, MAC), /weg/);
});

test('Obergrenze: 32 je Dose, eine Konstante', () => {
  assert.equal(g.HOECHSTENS_JE_DOSE, 32);
  assert.equal(g.grenzeFehler(0), null);
  assert.equal(g.grenzeFehler(31), null);
  assert.match(g.grenzeFehler(32), /schon 32 Geräte eingetragen/);
  assert.match(g.grenzeFehler(40), /schon 32 Geräte/, 'mehr als die Grenze (alte Reservierungen) bleibt gueltig, nur Neues wird abgelehnt');
});

test('sperreWechsel: erster Eintrag schaltet die Sperre ein, letzter Abgang macht sie auf', () => {
  assert.deepEqual(g.sperreWechsel(0, 1), { sperre_neu: true, sperre_offen: false });
  assert.deepEqual(g.sperreWechsel(1, 2), { sperre_neu: false, sperre_offen: false });
  assert.deepEqual(g.sperreWechsel(1, 0), { sperre_neu: false, sperre_offen: true });
  assert.deepEqual(g.sperreWechsel(2, 1), { sperre_neu: false, sperre_offen: false });
  assert.deepEqual(g.sperreWechsel(0, 0), { sperre_neu: false, sperre_offen: false });
});

// Attrappe eines pg-Pools mit Advisory-Locks: ein Schluessel gehoert hoechstens einer Verbindung.
function attrappe() {
  const gehalten = new Map(); let naechste = 0; const stand = { offen: 0, zerstoert: 0, hoechstens: 0 };
  return { stand, gehalten, pool: { connect: async () => {
    const nr = ++naechste; stand.offen++; stand.hoechstens = Math.max(stand.hoechstens, stand.offen);
    return {
      query: async (sql, [k]) => {
        await new Promise(r => setImmediate(r));
        if (sql.includes('pg_try_advisory_lock')) {
          if (gehalten.has(k)) return { rows: [{ ok: false }] };
          gehalten.set(k, nr); return { rows: [{ ok: true }] };
        }
        if (sql.includes('pg_advisory_unlock')) { if (gehalten.get(k) === nr) gehalten.delete(k); return { rows: [{}] }; }
        throw new Error('unerwartet: ' + sql);
      },
      release: kaputt => { stand.offen--; if (kaputt) { stand.zerstoert++; for (const [k, v] of gehalten) if (v === nr) gehalten.delete(k); } },
    };
  } } };
}
const ohneWarten = { schlaf: () => new Promise(r => setImmediate(r)) };

test('mitSperre: zwei gleichzeitige Anfragen fuer dieselbe MAC – nur eine traegt ein', async () => {
  const a = attrappe();
  const tabelle = []; // die drei Orte zusammen
  const eintragen = ort => g.mitSperre(a.pool, g.macSchluessel(MAC), async () => {
    const schon = tabelle.includes(MAC);               // pruefen …
    await new Promise(r => setTimeout(r, 5));           // … die andere Anfrage kommt dazwischen …
    if (schon) return `${ort}: abgelehnt`;
    tabelle.push(MAC); return `${ort}: eingetragen`;    // … schreiben
  }, ohneWarten);
  const ergebnis = await Promise.all([eintragen('geraet'), eintragen('reservierung'), eintragen('anschluss')]);
  assert.deepEqual(tabelle, [MAC]);
  assert.equal(ergebnis.filter(x => x.endsWith('eingetragen')).length, 1, ergebnis.join(', '));
  assert.equal(a.gehalten.size, 0, 'Sperre wieder frei');
  assert.equal(a.stand.offen, 0, 'alle Verbindungen zurueck im Pool');
  // Gegenprobe: ohne Sperre tragen alle drei ein
  const ohne = [];
  const frei = async () => { const schon = ohne.includes(MAC); await new Promise(r => setTimeout(r, 5)); if (!schon) ohne.push(MAC); };
  await Promise.all([frei(), frei(), frei()]);
  assert.equal(ohne.length, 3);
});

test('mitSperre: verschiedene MACs warten nicht aufeinander; Gross-/Kleinschreibung ist derselbe Schluessel', async () => {
  const a = attrappe();
  let gleichzeitig = 0, hoechstens = 0;
  const lauf = mac => g.mitSperre(a.pool, g.macSchluessel(mac), async () => {
    gleichzeitig++; hoechstens = Math.max(hoechstens, gleichzeitig);
    await new Promise(r => setTimeout(r, 5)); gleichzeitig--;
  }, ohneWarten);
  await Promise.all([lauf(MAC), lauf('aa:bb:cc:dd:ee:01')]);
  assert.equal(hoechstens, 2);
  hoechstens = 0;
  await Promise.all([lauf(MAC), lauf(MAC.toUpperCase())]);
  assert.equal(hoechstens, 1);
});

test('mitSperre: Fehler in fn gibt die Sperre frei; belegte Sperre laeuft in die Zeitgrenze', async () => {
  const a = attrappe();
  await assert.rejects(g.mitSperre(a.pool, 'k', async () => { throw new Error('kaputt'); }, ohneWarten), /kaputt/);
  assert.equal(a.gehalten.size, 0);
  assert.equal(await g.mitSperre(a.pool, 'k', async () => 'geht', ohneWarten), 'geht');
  a.gehalten.set('k', 999); // jemand anders haelt sie
  let gelaufen = false;
  await assert.rejects(g.mitSperre(a.pool, 'k', async () => { gelaufen = true; }, { wartenMs: 20, schlaf: () => new Promise(r => setTimeout(r, 5)) }),
    e => e instanceof g.SperreBelegt && /wird gerade bearbeitet/.test(e.message));
  assert.equal(gelaufen, false);
  assert.equal(a.stand.offen, 0, 'wartende Anfragen halten keine Verbindung');
  assert.equal(a.stand.hoechstens, 1);
});

test('mitSperre: scheitert das Freigeben, wird die Verbindung verworfen (die Sperre haengt an ihr)', async () => {
  const a = attrappe();
  const pool = { connect: async () => {
    const c = await a.pool.connect();
    return { ...c, query: async (sql, p) => { if (sql.includes('unlock')) throw new Error('Verbindung weg'); return c.query(sql, p); } };
  } };
  assert.equal(await g.mitSperre(pool, 'k', async () => 1, ohneWarten), 1);
  assert.equal(a.stand.zerstoert, 1);
  assert.equal(a.gehalten.size, 0);
});

test('anschlussMacFehler: MAC am Anschluss nur, wenn sie an keinem anderen Ort steht', () => {
  const f = g.anschlussMacFehler;
  assert.equal(f([], 7), null);
  assert.equal(f(null, 7), null);
  assert.equal(f([{ ort: 'anschluss', subscriber_id: 7 }], 7), null, 'der eigene bisherige Wert');
  assert.equal(f([{ ort: 'reservierung', subscriber_id: 7 }], 7), null, 'eigene Reservierung stoert nicht (wie bisher)');
  assert.match(f([{ ort: 'anschluss', subscriber_id: 9 }], 7), /bereits einem anderen Anschluss zugeordnet/);
  assert.match(f([{ ort: 'reservierung', subscriber_id: 9 }], 7), /an einem anderen Anschluss schon eine feste Adresse/);
  assert.match(f([{ ort: 'geraet', subscriber_id: 9 }], 7), /als Gerät an einer Netzwerkdose eingetragen/);
  assert.match(f([{ ort: 'geraet', subscriber_id: 7 }], 7), /als Gerät an einer Netzwerkdose eingetragen/, 'auch am eigenen Anschluss: zuerst dort entfernen');
  // neuer Anschluss (noch keine ID): jeder Treffer ist fremd
  assert.match(f([{ ort: 'reservierung', subscriber_id: 7 }], null), /feste Adresse/);
  assert.match(f([{ ort: 'anschluss', subscriber_id: 7 }], null), /anderen Anschluss/);
  assert.match(f([{ ort: 'reservierung', subscriber_id: 7 }, { ort: 'anschluss', subscriber_id: 9 }], 7), /anderen Anschluss/, 'ein fremder Treffer genuegt');
});

test('mitSperre: hoechstens zwei Halter zugleich im Prozess, auch bei vielen verschiedenen MACs', async () => {
  const a = attrappe();
  let drin = 0, hoechstens = 0;
  const lauf = i => g.mitSperre(a.pool, g.macSchluessel(`aa:bb:cc:dd:ee:${String(i).padStart(2, '0')}`), async () => {
    drin++; hoechstens = Math.max(hoechstens, drin);
    await new Promise(r => setTimeout(r, 3)); drin--; return i;
  }, ohneWarten);
  const ergebnis = await Promise.all(Array.from({ length: 12 }, (_, i) => lauf(i)));
  assert.deepEqual(ergebnis, Array.from({ length: 12 }, (_, i) => i));
  assert.equal(g.GLEICHZEITIG, 2);
  assert.equal(hoechstens, 2, 'der Pool laeuft nicht leer');
  assert.ok(a.stand.hoechstens <= 2, `Verbindungen fuer Sperren: ${a.stand.hoechstens}`);
  // ein Fehler gibt den Platz frei
  await assert.rejects(g.mitSperre(a.pool, 'x', async () => { throw new Error('nein'); }, ohneWarten), /nein/);
  await Promise.all([lauf(1), lauf(2), lauf(3)]);
  assert.equal(drin, 0);
});

test('mitSperreInnen: zweite Sperre innerhalb der ersten verklemmt nicht (Obergrenze je Dose)', async () => {
  const a = attrappe();
  const liste = [];
  const eintragen = mac => g.mitSperre(a.pool, g.macSchluessel(mac), () =>
    g.mitSperreInnen(a.pool, g.doseSchluessel(7), async () => {
      const anzahl = liste.length;                     // zaehlen …
      await new Promise(r => setTimeout(r, 3));
      if (anzahl >= 2) return 'voll';
      liste.push(mac); return 'ok';                    // … einfuegen
    }, ohneWarten), ohneWarten);
  const macs = Array.from({ length: 6 }, (_, i) => `aa:bb:cc:dd:ee:1${i}`);
  const ergebnis = await Promise.all(macs.map(eintragen));
  assert.equal(liste.length, 2, 'Grenze haelt auch bei gleichzeitigen Anfragen fuer verschiedene MACs');
  assert.equal(ergebnis.filter(x => x === 'voll').length, 4);
  assert.equal(a.gehalten.size, 0);
  assert.equal(a.stand.offen, 0);
});

test('mitSperre: Anstehen fuer einen Platz endet nach der Zeitgrenze und haelt niemanden auf', async () => {
  const a = attrappe();
  let los; const tor = new Promise(r => { los = r; });
  const halter = [1, 2].map(i => g.mitSperre(a.pool, `h${i}`, () => tor, ohneWarten));
  let gelaufen = false;
  const start = Date.now();
  await assert.rejects(g.mitSperre(a.pool, 'dritter', async () => { gelaufen = true; }, { ...ohneWarten, wartenMs: 30 }),
    e => e instanceof g.SperreBelegt && /gleich noch einmal/.test(e.message));
  assert.ok(Date.now() - start < 2000);
  assert.equal(gelaufen, false);
  // Wer danach ansteht, bekommt den Platz (der Abgelaufene steht nicht mehr in der Schlange)
  const vierter = g.mitSperre(a.pool, 'vierter', async () => 'dran', ohneWarten);
  los('fertig');
  assert.deepEqual(await Promise.all(halter), ['fertig', 'fertig']);
  assert.equal(await vierter, 'dran');
  assert.equal(await g.mitSperre(a.pool, 'x', () => g.mitSperreInnen(a.pool, 'y', async () => 1, ohneWarten), ohneWarten), 1);
  assert.equal(a.stand.offen, 0);
});

test('uebernahmeHindernis: jede vergebene MAC haelt die Uebernahme auf, ausser der eigenen beim Umzug', () => {
  const h = g.uebernahmeHindernis;
  assert.equal(h([], 7), null);
  assert.equal(h(null, 7), null);
  assert.equal(h([{ ort: 'geraet', subscriber_id: 7 }], 7), 'geraet, Anschluss 7');
  assert.equal(h([{ ort: 'reservierung', subscriber_id: 9 }], 7), 'reservierung, Anschluss 9');
  assert.equal(h([{ ort: 'anschluss', subscriber_id: 7 }], 7), 'anschluss, Anschluss 7');
  const umzug = { eigeneAnschlussMac: true };
  assert.equal(h([{ ort: 'anschluss', subscriber_id: '7' }], 7, umzug), null);
  assert.equal(h([{ ort: 'anschluss', subscriber_id: 9 }], 7, umzug), 'anschluss, Anschluss 9');
  assert.equal(h([{ ort: 'anschluss', subscriber_id: 7 }, { ort: 'geraet', subscriber_id: 7 }], 7, umzug), 'geraet, Anschluss 7');
});

// ── server.js und isp-admin.html (Quelltext) ──
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const stueck = (von, bis = '\n}\n') => { const a = src.indexOf(von); assert.ok(a > 0, von); return src.slice(a, src.indexOf(bis, a)); };

test('server.js: Freigabeliste der Dose nimmt die Geraete ohne feste Adresse mit', () => {
  assert.match(stueck('async function reservierteMacs('), /\.\.\.allgemeinePorts\.dosenMacs\(r\.rows\), \.\.\.await doseGeraeteMacs\(subscriberId\)/);
  assert.match(stueck('async function doseGeraeteMacs('), /FROM isp_dose_geraete WHERE subscriber_id = \$1/);
  assert.match(src, /UNION SELECT mac FROM isp_dose_geraete WHERE subscriber_id = \$1`, \[sub\.id\]\)/, '«gesehen» zaehlt sie als eingetragen');
});

test('server.js: jeder Weg, der eine MAC vergibt, prueft und schreibt unter mitMacSperre', () => {
  // Geraet ohne feste Adresse
  const anlegen = stueck('async function doseGeraetAnlegen(');
  assert.match(anlegen, /mitMacSperre\(e\.mac, async \(\) => \{\s+const vergeben = await doseGeraete\.macVergeben\(pool, e\.mac, id\);[\s\S]*grenzeFehler\(vorher\)[\s\S]*INSERT INTO isp_dose_geraete/);
  // Obergrenze: zaehlen und einfuegen unter der Sperre der Dose, innerhalb der Sperre der MAC
  assert.match(anlegen, /doseGeraete\.mitSperreInnen\(pool, doseGeraete\.doseSchluessel\(id\), async \(\) => \{\s+vorher = await doseListeAnzahl\(id\);\s+const voll = doseGeraete\.grenzeFehler\(vorher\);[\s\S]*INSERT INTO isp_dose_geraete/);
  // Reservierung
  const res = stueck('async function reservierungAnlegen(');
  assert.match(res, /mitMacSperre\(mac, async \(\) => \{\s+if \(await doseGeraete\.macVergeben\(pool, mac\)\) throw new MacAbgelehnt[\s\S]*INSERT INTO isp_adress_reservierungen/);
  // MAC am Anschluss: Bewohner, Technik anlegen, Technik aendern
  const bewohner = stueck("app.put('/api/isp/subscribers/me/:id/mac'", '\n});\n');
  assert.match(bewohner, /mitMacSperre\(mac, async \(\) => \{[\s\S]*doseGeraete\.anschlussMacFehler\(await doseGeraete\.macZeilen\(pool, mac\), id\)[\s\S]*UPDATE isp_subscribers SET mac_dot1x/);
  const post = stueck("app.post('/api/isp/subscribers', ", '\n});\n');
  assert.match(post, /mitMacSperre\(macRoh\.mac, async \(\) => \{\s+const mp = await technikMacPruefen[\s\S]*INSERT INTO isp_subscribers/);
  const put = stueck("app.put('/api/isp/subscribers/:id', ", '\n});\n');
  assert.match(put, /mitMacSperre\(macRoh\.mac, async \(\) => \{[\s\S]*technikMacPruefen\(b\.mac_dot1x, id\)[\s\S]*UPDATE isp_subscribers SET/);
  assert.match(stueck('async function technikMacPruefen('), /doseGeraete\.anschlussMacFehler\(await doseGeraete\.macZeilen\(pool, e\.mac\), eigeneId\)/);
  // Uebernahme aus UniFi: beide Einfuegungen unter der Sperre, mit Pruefung aller drei Orte
  assert.match(stueck('async function unterUebernahmeSperre('), /mitMacSperre\(mac, async \(\) => \{\s+const grund = doseGeraete\.uebernahmeHindernis\(await doseGeraete\.macZeilen\([\s\S]*return einfuegen\(\);/);
  const ueb = stueck('async function fremdeUebernehmen(');
  assert.equal([...ueb.matchAll(/INSERT INTO isp_adress_reservierungen/g)].length, 2);
  assert.equal([...ueb.matchAll(/await unterUebernahmeSperre\(/g)].length, 2);
  assert.match(ueb, /SET mac_dot1x = NULL[^']*AND LOWER\(mac_dot1x\) = LOWER\(\$2\)'/, 'leert nur die umgezogene MAC');
  // AP-Verwaltung und allgemeine Ports
  const ap = stueck('async function apReservieren(');
  assert.match(ap, /mitMacSperre\(mac, async \(\) => \(\(await doseGeraete\.macZeilen\(pool, mac\)\)\.length\s+\? \{ skipped: [^\n]*\n\s+: unifiSetStaticDhcp\(mac, ip, netz\._id, name, eigen \|\| null\)/);
  assert.ok(ap.indexOf("unifiHolen('rest/user')") < ap.indexOf('mitMacSperre(') && ap.indexOf("unifiGet('rest/networkconf')") < ap.indexOf('mitMacSperre('), 'UniFi wird vor der Sperre gelesen');
  assert.match(ueb, /const bis = Date\.now\(\) \+ 4000;/, 'Obergrenze fuer den ganzen Lauf');
  assert.match(src, /wartenMs: Math\.max\(0, Math\.min\(2000, bis - Date\.now\(\)\)\)/);
  assert.match(src, /schonReserviert: async \(mac, ip\) => \(await doseGeraete\.macZeilen\(/);
  assert.match(src, /mitMacSperre: \(mac, fn\) => mitMacSperre\(mac, fn\)/);
  // ausserhalb der Sperre fuegt niemand in die drei Orte ein
  assert.equal([...src.matchAll(/INSERT INTO isp_adress_reservierungen/g)].length, 3, 'neuer Weg? Dann auch dort mitMacSperre');
  assert.equal([...src.matchAll(/INSERT INTO isp_dose_geraete/g)].length, 1);
  assert.match(src, /CREATE UNIQUE INDEX IF NOT EXISTS idx_isp_dose_geraete_mac ON isp_dose_geraete \(LOWER\(mac\)\)/);
});

test('server.js: Eintragen nimmt den Eintrag zurueck, wenn die Dose ihn nicht annimmt; Antworten sagen, was die Sperre tut', () => {
  const anlegen = stueck('async function doseGeraetAnlegen(');
  assert.match(anlegen, /catch \(err\) \{\s+console\.warn\('\[isp\] Gerät an der Dose:', err\.message\);\s+try \{ await pool\.query\('DELETE FROM isp_dose_geraete WHERE id = \$1', \[angelegt\]\); \}\s+catch \(weg\) \{\s+console\.error\([\s\S]*?steht trotzdem noch in der Liste/, 'scheitert auch die Ruecknahme, sagt es die Antwort');
  assert.doesNotMatch(anlegen, /Es wurde nichts geändert/);
  assert.match(anlegen, /sperre_neu: true, sperre_text: doseGeraete\.TEXT_SPERRE_NEU/);
  assert.match(anlegen, /const gesetzt = !\(nz && \(nz\.uebersprungen \|\| nz\.warnung\)\);\s+const wechsel = gesetzt \? /, '«Sperre ein» nur, wenn der Port sie traegt');
  assert.match(anlegen, /warnung: doseGeraete\.TEXT_SPERRE_NICHT_GESETZT/);
  assert.match(stueck('async function reservierungAnlegen('), /const gesetzt = !allgemein && !\(nz && \(nz\.uebersprungen \|\| nz\.warnung\)\);/);
  assert.match(stueck('async function doseGeraetEntfernen('), /const offen = !warnung && geschrieben && /);
  assert.match(stueck('async function reservierungLoesen('), /const offen = !warnung && geschrieben && /);
  assert.match(anlegen, /return \[503, /, 'ohne UniFi wird nichts blind zugelassen');
  assert.match(anlegen, /if \(!technik\) \{\s+const amPort = adressblock\.geraetAmAnschluss/);
  const weg = stueck('async function doseGeraetEntfernen(');
  assert.match(weg, /DELETE FROM isp_dose_geraete WHERE id = \$1 AND subscriber_id = \$2/, 'nur am eigenen Anschluss');
  assert.match(weg, /sperre_offen: true, sperre_text: doseGeraete\.TEXT_SPERRE_OFFEN/);
  assert.match(weg, /steht aber noch auf der Freigabeliste der Dose/);
  // dasselbe bei Reservierungen
  assert.match(stueck('async function reservierungAnlegen('), /sperre_neu: true, sperre_text: doseGeraete\.TEXT_SPERRE_NEU/);
  assert.match(stueck('async function reservierungLoesen('), /sperre_offen: true, sperre_text: doseGeraete\.TEXT_SPERRE_OFFEN/);
});

test('server.js: Bewohner-Routen pruefen den eigenen Anschluss, Technik-Routen die Rolle', () => {
  for (const [methode, pfad] of [['get', "'/api/isp/subscribers/me/:id/geraete'"], ['post', "'/api/isp/subscribers/me/:id/geraete'"], ['delete', "'/api/isp/subscribers/me/:id/geraete/:gid'"]]) {
    const r = stueck(`app.${methode}(${pfad}`, '\n});\n');
    assert.match(r, /authMiddleware/);
    assert.match(r, /await wohnAnschluss\(req, id\)/, pfad);
    assert.match(r, /return res\.status\(403\)\.json\(\{ error: 'Das ist nicht Ihr Anschluss\.' \}\)/);
    assert.doesNotMatch(r, /err\.message \}/, 'kein Rohtext an Bewohner');
  }
  for (const [methode, pfad] of [['get', "'/api/isp/subscribers/:id/geraete'"], ['post', "'/api/isp/subscribers/:id/geraete'"], ['delete', "'/api/isp/subscribers/:id/geraete/:gid'"]]) {
    const r = stueck(`app.${methode}(${pfad}`, '\n});\n');
    assert.match(r, /if \(!ispIsAdmin\(req\)\) return res\.status\(403\)/, pfad);
  }
});

test('server.js: erstellt_von (E-Mail-Adresse) geht nur an die Technik', () => {
  assert.match(stueck('async function doseGeraeteListe('), /\$\{technik \? ' erstellt_von,' : ''\}/);
  assert.match(src, /doseGeraeteAntwort = async \(id, \{ technik = false \} = \{\}\)/, 'Vorgabe: ohne');
  assert.match(stueck("app.get('/api/isp/subscribers/me/:id/geraete'", '\n});\n'), /doseGeraeteAntwort\(id\)\)/);
  assert.match(stueck("app.get('/api/isp/subscribers/:id/geraete'", '\n});\n'), /doseGeraeteAntwort\(id, \{ technik: true \}\)/);
});

test('isp-admin.html: Technik sieht die Geraete, kann eintragen und entfernen, Meldungen werden gezeigt', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'isp-admin.html'), 'utf8');
  assert.match(html, /id="s-dose-geraete"/);
  assert.match(html, /adminAdressenLaden\(s\.id\); adminDoseGeraeteLaden\(s\.id\);/);
  const teil = name => { const a = html.indexOf(`async function ${name}(`); assert.ok(a > 0, name); return html.slice(a, html.indexOf('\n  }\n', a)); };
  assert.match(teil('adminDoseGeraeteLaden'), /esc\(g\.mac\)[\s\S]*esc\(g\.bezeichnung\)/, 'Namen nie roh ins HTML');
  assert.match(teil('adminDoseGeraetEintragen'), /\[d\.sperre_text, d\.hinweis\]/);
  assert.match(teil('adminDoseGeraetEntfernen'), /\[d\.warnung, d\.sperre_text\]/);
});

test('mitSperre: Dosen haben eigene Plaetze und halten Reservierungen nicht auf', async () => {
  const a = attrappe();
  let los; const tor = new Promise(ok => { los = ok; });
  const halter = [1, 2].map(i => g.mitSperre(a.pool, g.doseNetzeSchluessel(i), () => tor, { ...ohneWarten, plaetze: g.dosePlaetze }));
  assert.equal(await g.mitSperre(a.pool, g.macSchluessel(MAC), async () => 'frei', { ...ohneWarten, wartenMs: 30 }), 'frei');
  await assert.rejects(g.mitSperre(a.pool, 'dritte', async () => 1, { ...ohneWarten, wartenMs: 30, plaetze: g.dosePlaetze }), g.SperreBelegt);
  los(); await Promise.all(halter);
});
