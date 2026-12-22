// node --test api/test/unwetter.test.js — Unwetterwarnungen für Rosenweg Wetter (lib/unwetter.js,
// routes/unwetter.js, Zusatz in lib/push-melden.js). Ohne Netz, ohne Postgres.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const uw = require('../lib/unwetter');
const pm = require('../lib/push-melden');

const MIN = 60 * 1000;
// Fläche um Kaiseraugst (47.535 / 7.726) und eine weit weg (Werdenberg)
const HIER = '47.50,7.68 47.50,7.78 47.57,7.78 47.57,7.68 47.50,7.68';
const WEG = '47.20,9.40 47.20,9.50 47.30,9.50 47.30,9.40 47.20,9.40';

function eintrag(id, polygon, uuid) {
  return `<entry>
    <cap:polygon>${polygon}</cap:polygon>
    <cap:areaDesc>Gebiet</cap:areaDesc>
    <cap:message_type>Alert</cap:message_type>
    <cap:identifier>${id}</cap:identifier>
    <link type="application/cap+xml" href="https://feeds.meteoalarm.org/cap/${uuid}"/>
  </entry>`;
}
const atom = (...e) => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:cap="urn:oasis:names:tc:emergency:cap:1.2">${e.join('')}</feed>`;

function cap({ id, typ = 'Alert', level = '3; orange; Severe', art = '1; wind', ref = '', ende = '2099-01-01T00:00:00+00:00', sent = '2026-12-22T10:00:00+01:00' }) {
  const info = (sprache, titel) => `<info><language>${sprache}</language><event>${titel}</event><severity>Severe</severity>
    <onset>2026-12-22T12:00:00+00:00</onset><expires>${ende}</expires><headline>${titel}</headline>
    <description>Böen bis 100 km/h &amp; mehr</description><instruction>Wälder meiden.</instruction>
    <parameter><valueName>awareness_level</valueName><value>${level}</value></parameter>
    <parameter><valueName>awareness_type</valueName><value>${art}</value></parameter>
    <area><areaDesc>Basel-Landschaft</areaDesc><polygon>${HIER}</polygon></area></info>`;
  return `<?xml version="1.0"?><alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><identifier>${id}</identifier>
    <sender>meteoalarm.cap@meteoswiss.ch</sender><sent>${sent}</sent><status>Actual</status><msgType>${typ}</msgType>
    ${ref ? `<references>${ref}</references>` : ''}${info('de-CH', 'Sturmböen')}${info('en-GB', 'Gusts')}</alert>`;
}

/** Speicher wie speicherPg, im Speicher */
function speicherAttrappe(personen = []) {
  const warn = new Map();   // kette -> zeile
  const zu = new Map();     // kette -> Map uid -> { stufe, entwarnt }
  const wahl = new Map();
  return {
    warn, zu, wahl,
    async schema() {},
    async ketteFuer(ids) {
      for (const w of warn.values()) if (ids.includes(w.kette) || w.meldungen.some(m => ids.includes(m))) return w.kette;
      return null;
    },
    async offene() { return [...warn.values()].filter(w => !w.entwarnt_um).map(w => ({ ...w })); },
    async speichern(w, j) {
      const alt = warn.get(w.kette);
      let r = 'gleich';
      if (!alt) r = 'neu';
      else if (alt.entwarnt_um && j - alt.entwarnt_um > 60 * MIN) { zu.delete(w.kette); r = 'neu'; }
      else if (alt.entwarnt_um) {
        // wie speicherPg (NEU-1): wer das «Ende» schon bekam, bekommt die Warnung neu
        const m = zu.get(w.kette) || new Map();
        for (const [uid, z] of [...m]) if (z.entwarnt) m.delete(uid);
        r = w.stufe > alt.stufe ? 'hoeher' : 'wieder';
      }
      else if (w.stufe > alt.stufe) r = 'hoeher';
      warn.set(w.kette, { ...w, meldungen: [...new Set([...(alt?.meldungen || []), ...(w.meldungen || [])])], entwarnt_um: null });
      return r;
    },
    async entwarnen(k, j) { const w = warn.get(k); if (w && !w.entwarnt_um) w.entwarnt_um = j; },
    async personen() { return personen.map(p => ({ id: p.id, wahl: wahl.get(p.id) || null })); },
    async zustellungen(ketten) {
      const m = new Map();
      for (const k of ketten) if (zu.has(k)) m.set(k, new Map([...zu.get(k)].map(([u, z]) => [u, z.stufe])));
      return m;
    },
    async zugestellt(k, uids, stufe) {
      if (!zu.has(k)) zu.set(k, new Map());
      for (const u of uids) { const z = zu.get(k).get(u); zu.get(k).set(u, { stufe: Math.max(stufe, z?.stufe || 0), entwarnt: false }); }
    },
    async offeneEntwarnungen() {
      const aus = [];
      for (const [k, m] of zu) {
        if (!warn.get(k)?.entwarnt_um) continue;
        const uids = [...m].filter(([, z]) => !z.entwarnt).map(([u]) => u);
        if (uids.length) aus.push({ kette: k, uids });
      }
      return aus;
    },
    async entwarnungGemeldet(k, uids) { for (const u of uids) zu.get(k).get(u).entwarnt = true; },
    async aufraeumen() {},
    async wahlLesen(u) { return wahl.get(u) || null; },
    async wahlSchreiben(u, w) { wahl.set(u, w); },
  };
}

/** Netz-Attrappe: url -> Antwort (Funktion oder Text) */
function netz(antworten) {
  const aufrufe = [];
  const abruf = async (url, opt) => {
    aufrufe.push({ url, opt });
    const a = antworten[url];
    const v = typeof a === 'function' ? a() : a;
    if (v === undefined) return { status: 404, text: '' };
    if (v && typeof v === 'object' && 'status' in v) return v;
    return { status: 200, text: v, etag: null, modified: null };
  };
  return { abruf, aufrufe, antworten };
}

function aufbau({ personen = [{ id: 1 }, { id: 2 }], jetzt = Date.parse('2026-12-22T11:00:00Z'), quellen = ['meteoalarm'] } = {}) {
  const cfg = { ...uw.konfig({ UNWETTER: '1' }), quellen };
  const speicher = speicherAttrappe(personen);
  const n = netz({});
  const gemeldet = [];
  const uhr = { t: jetzt };
  const u = uw.erstelle({ speicher, abruf: n.abruf, cfg, uhr: () => uhr.t, melden: async (a) => { gemeldet.push(a); }, log: { log() {}, warn() {} } });
  return { u, speicher, n, gemeldet, uhr, cfg };
}

// ─── reine Funktionen ──────────────────────────────────────────────────

test('LV95: Rosenweg liegt in Kaiseraugst (E 2621…, N 1264…/1265…)', () => {
  const [e, n] = uw.lv95(47.535, 7.726);
  assert.ok(e > 2621000 && e < 2622500, String(e));
  assert.ok(n > 1264000 && n < 1266000, String(n));
});

test('Punkt in Fläche: CAP-Polygon (lat,lon) und GeoJSON mit Loch', () => {
  assert.ok(uw.imRing([7.726, 47.535], uw.capRing(HIER)));
  assert.ok(!uw.imRing([7.726, 47.535], uw.capRing(WEG)));
  const loch = { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]], [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]]] };
  assert.ok(uw.inGeometrie([2, 2], loch));
  assert.ok(!uw.inGeometrie([5, 5], loch));
  assert.ok(uw.inGeometrie([5, 5], { type: 'MultiPolygon', coordinates: [loch.coordinates, [[[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]]]] }));
});

test('Stufe aus awareness_level; ohne Zahl aus severity; Stufe 5 nicht erfunden', () => {
  assert.equal(uw.capStufe('2; yellow; Moderate', 'Moderate'), 2);
  assert.equal(uw.capStufe('3; orange; Severe', 'Severe'), 3);
  assert.equal(uw.capStufe('4; red; Extreme', 'Extreme'), 4);
  assert.equal(uw.capStufe('', 'Severe'), 3);
  assert.equal(uw.capStufe('', ''), 0);
});

test('Ortszeit der BAFU-Karte (MEZ/MESZ) und Minuten in Zürich', () => {
  assert.equal(uw.ortszeit('22.12.2026 08:17'), '2026-12-22T07:17:00.000Z');
  assert.equal(uw.ortszeit('01.07.2026 08:17'), '2026-07-01T06:17:00.000Z');
  assert.equal(uw.ortszeit('kaputt'), null);
  assert.equal(uw.ortsMinuten(Date.parse('2026-12-22T21:30:00Z')), 22 * 60 + 30);
});

test('Atom lesen: je CAP-Kennung zusammengefasst, Link auf die CAP-Meldung', () => {
  const a = uw.atomLesen(atom(eintrag('A', HIER, 'u1'), eintrag('A', WEG, 'u1'), eintrag('B', WEG, 'u2')));
  assert.equal(a.length, 2);
  assert.equal(a[0].id, 'A');
  assert.equal(a[0].polygone.length, 2);
  assert.equal(a[0].capUrl, 'https://feeds.meteoalarm.org/cap/u1');
});

test('CAP lesen: Texte je Sprache unverändert (Entities aufgelöst), Art, Stufe, Bezüge, Aufhebung', () => {
  const w = uw.capLesen(cap({ id: 'X2', ref: 'meteoalarm.cap@meteoswiss.ch,X1,2026-12-22T09:00:00+01:00' }));
  assert.equal(w.id, 'X2');
  assert.deepEqual(w.bezuege, ['X1']);
  assert.equal(w.art, 'sturm');
  assert.equal(w.stufe, 3);
  assert.equal(w.region, 'Basel-Landschaft');
  assert.equal(w.ausgegeben, '2026-12-22T09:00:00.000Z');
  assert.deepEqual(Object.keys(w.texte).sort(), ['de', 'en']);
  assert.equal(w.texte.de.beschreibung, 'Böen bis 100 km/h & mehr');
  assert.equal(w.texte.de.empfehlung, 'Wälder meiden.');
  assert.equal(uw.capLesen(cap({ id: 'X3', typ: 'Cancel' })).aufgehoben, true);
});

test('Echte Meldung (MeteoAlarm, 21.12.2026, gekürzt): Glätte Stufe 2 -> schnee', () => {
  const w = uw.capLesen(fs.readFileSync(path.join(__dirname, 'unwetter-cap-beispiel.xml'), 'utf8'));
  assert.equal(w.art, 'schnee');
  assert.equal(w.stufe, 2);
  assert.equal(w.region, 'Werdenberg');
  assert.equal(w.texte.de.titel, 'Strassenglättegefahr');
});

test('BAFU Hochwasser: Hochrhein-Abschnitte und Region am Rosenweg, Stufe aus ws-class', () => {
  const cfg = uw.konfig({});
  const [e, n] = uw.lv95(47.535, 7.726);
  const um = [[e - 1000, n - 1000], [e + 1000, n - 1000], [e + 1000, n + 1000], [e - 1000, n + 1000], [e - 1000, n - 1000]];
  const json = { creation_time: '22.12.2026 08:17', features: [
    { properties: { ID: 5, description: '<b>Rhein von Mündung Aare bis Mündung Ergolz</b>: Gefahrenstufe 3: Erhebliche Hochwassergefahr', text: 'Gefahrenstufe 3: Erhebliche Hochwassergefahr', 'w-type': 'River', 'ws-class': 'River.3' }, geometry: { type: 'MultiLineString', coordinates: [] } },
    { properties: { ID: 9, description: '<b>Aare bei Bern</b>: x', 'w-type': 'River', 'ws-class': 'River.4' }, geometry: null },
    { properties: { ID: 1271, description: '<b>östlicher Jura</b>: x', text: 'Gefahrenstufe 2: Mässige Hochwassergefahr', 'w-type': 'Region', 'ws-class': 'Region.2' }, geometry: { type: 'MultiPolygon', coordinates: [[um]] } },
    { properties: { ID: 1272, description: '<b>Alpstein</b>: x', 'w-type': 'Region', 'ws-class': 'Region.5' }, geometry: { type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]] } },
  ] };
  const w = uw.hochwasserLesen(json, cfg);
  assert.deepEqual(w.map(x => [x.id, x.stufe, x.region]), [['bafu-hochwasser:5', 3, 'Rhein von Mündung Aare bis Mündung Ergolz'], ['bafu-hochwasser:1271', 2, 'östlicher Jura']]);
  assert.equal(w[0].art, 'hochwasser');
  assert.equal(w[0].ausgegeben, '2026-12-22T07:17:00.000Z');
});

test('BAFU Waldbrand: Region, in der der Rosenweg liegt', () => {
  const [e, n] = uw.lv95(47.535, 7.726);
  const um = [[e - 10, n - 10], [e + 10, n - 10], [e + 10, n + 10], [e - 10, n + 10], [e - 10, n - 10]];
  const w = uw.waldbrandLesen({ features: [
    { properties: { region_id: 11, level: 3, name_de: 'Kanton Aargau', title_de: 'Erhebliche Gefahr', valid_from: '2026-08-01T12:00:00+02:00' }, geometry: { type: 'MultiPolygon', coordinates: [[um]] } },
    { properties: { region_id: 350, level: 5, name_de: 'Aaretal (BE)' }, geometry: { type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]] } },
  ] }, uw.konfig({}));
  assert.equal(w.length, 1);
  assert.equal(w[0].stufe, 3);
  assert.equal(w[0].art, 'waldbrand');
  assert.equal(w[0].texte.de.titel, 'Kanton Aargau: Erhebliche Gefahr');
});

test('Wahl prüfen: Vorgabe, Grenzen, alle Arten = null', () => {
  assert.deepEqual(uw.wahlPruefen({}).wahl, { ab_stufe: 3, arten: null, ruhe: false, ruhe_von: '22:00', ruhe_bis: '07:00' });
  assert.ok(uw.wahlPruefen({ ab_stufe: 0 }).fehler);
  assert.ok(uw.wahlPruefen({ ab_stufe: 6 }).fehler);
  assert.ok(uw.wahlPruefen({ arten: ['tornado'] }).fehler);
  assert.ok(uw.wahlPruefen({ ruhe_von: '25:00' }).fehler);
  assert.deepEqual(uw.wahlPruefen({ arten: ['sturm', 'sturm', 'gewitter'] }).wahl.arten, ['sturm', 'gewitter']);
  assert.equal(uw.wahlPruefen({ arten: uw.ARTEN.map(a => a.key) }).wahl.arten, null);
});

test('Nachtruhe: nur wenn eingeschaltet, über Mitternacht, gilt nie ab Stufe 4', () => {
  const nacht = Date.parse('2026-12-22T23:30:00Z');   // 00:30 in Zürich
  const tag = Date.parse('2026-12-22T11:00:00Z');
  const w = { ab_stufe: 1, arten: null, ruhe: true, ruhe_von: '22:00', ruhe_bis: '07:00' };
  assert.equal(uw.inRuhe(w, nacht), true);
  assert.equal(uw.inRuhe(w, tag), false);
  assert.equal(uw.inRuhe({ ...w, ruhe: false }, nacht), false);
  assert.equal(uw.sollMelden(w, { stufe: 3, art: 'sturm' }, nacht), false);
  assert.equal(uw.sollMelden(w, { stufe: 4, art: 'sturm' }, nacht), true);
  assert.equal(uw.sollMelden(null, { stufe: 2, art: 'sturm' }, tag), false);   // Vorgabe ab 3
  assert.equal(uw.sollMelden(null, { stufe: 3, art: 'sturm' }, tag), true);
  assert.equal(uw.sollMelden({ ...w, ruhe: false, arten: ['gewitter'] }, { stufe: 5, art: 'sturm' }, tag), false);
});

// ─── Auswertung und Versand ────────────────────────────────────────────

test('Schalter: Vorgabe aus (UNWETTER fehlt), aktiv() liefert dann nichts', async () => {
  assert.equal(uw.konfig({}).an, false);
  assert.equal(uw.konfig({ UNWETTER: '1' }).an, true);
  assert.ok(uw.konfig({ UNWETTER_INTERVALL_MIN: '30' }).intervallMin <= 5);
  const u = uw.erstelle({ speicher: speicherAttrappe(), melden: async () => {}, cfg: uw.konfig({}) });
  assert.deepEqual(await u.aktiv(), []);
});

test('MeteoAlarm: neu -> einmal melden; gleich -> nicht; Stufe höher -> nochmals; Entwarnung leise an Empfänger', async () => {
  const { u, n, gemeldet, cfg, speicher, uhr } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'), eintrag('W1', WEG, 'w1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  assert.equal(gemeldet.length, 1);
  assert.deepEqual(gemeldet[0].uids, [1, 2]);
  assert.equal(gemeldet[0].art, 'unwetter');
  assert.deepEqual(gemeldet[0].zusatz, { warnung: 'meteoalarm:X1', stufe: 3, gefahr: 'sturm', quelle: 'meteoalarm' });
  assert.ok(!n.aufrufe.some(a => a.url.endsWith('/w1')), 'CAP fremder Gebiete wird nicht geholt');

  await u.lauf();
  assert.equal(gemeldet.length, 1, 'gleich: keine zweite Meldung');
  assert.equal(n.aufrufe.filter(a => a.url.endsWith('/u1')).length, 1, 'CAP nur einmal geholt');

  // Update: neue Kennung, verweist auf X1, Stufe 4
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X2', HIER, 'u2'));
  n.antworten['https://feeds.meteoalarm.org/cap/u2'] = cap({ id: 'X2', level: '4; red; Extreme', ref: 'meteoalarm.cap@meteoswiss.ch,X1,2026-12-22T09:00:00+01:00' });
  await u.lauf();
  assert.equal(gemeldet.length, 2);
  assert.equal(gemeldet[1].zusatz.warnung, 'meteoalarm:X1', 'dieselbe Kette');
  assert.equal(gemeldet[1].zusatz.stufe, 4);
  assert.equal(speicher.warn.size, 1);

  // Stufe tiefer: kein Push
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X3', HIER, 'u3'));
  n.antworten['https://feeds.meteoalarm.org/cap/u3'] = cap({ id: 'X3', level: '2; yellow; Moderate', ref: 'meteoalarm.cap@meteoswiss.ch,X2,2026-12-22T09:30:00+01:00', sent: '2026-12-22T11:00:00+01:00' });
  await u.lauf();
  assert.equal(gemeldet.length, 2);
  assert.equal((await u.aktiv())[0].stufe, 2, 'Anzeige zeigt die neue Stufe');

  // weg aus dem Feed -> Entwarnung erst nach zwei frischen Abrufen und 10 Minuten
  n.antworten[cfg.meteoalarmUrl] = atom();
  await u.lauf();
  assert.equal(gemeldet.length, 2, 'ein Lauf ohne die Warnung ist noch keine Entwarnung');
  await u.lauf();
  assert.equal(gemeldet.length, 2, 'zwei Läufe sofort hintereinander auch nicht (Mindestdauer)');
  uhr.t += 10 * MIN;
  await u.lauf();
  assert.equal(gemeldet.length, 3);
  assert.equal(gemeldet[2].art, 'unwetter-ende');
  assert.deepEqual(gemeldet[2].uids, [1, 2]);
  assert.deepEqual(await u.aktiv(), []);
  await u.lauf();
  assert.equal(gemeldet.length, 3, 'Entwarnung nur einmal');
});

test('Wahl je Person: Stufe, Art; ohne Wahl gilt ab Stufe 3', async () => {
  const { u, n, gemeldet, cfg, speicher } = aufbau({ personen: [{ id: 1 }, { id: 2 }, { id: 3 }] });
  speicher.wahl.set(2, { ab_stufe: 4, arten: null, ruhe: false, ruhe_von: '22:00', ruhe_bis: '07:00' });
  speicher.wahl.set(3, { ab_stufe: 1, arten: ['gewitter'], ruhe: false, ruhe_von: '22:00', ruhe_bis: '07:00' });
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.uids), [[1]]);
});

test('Nachtruhe: Stufe 3 wartet bis zum Morgen, gilt die Warnung noch, kommt sie dann', async () => {
  const { u, n, gemeldet, cfg, speicher, uhr } = aufbau({ jetzt: Date.parse('2026-12-22T23:30:00Z') });
  speicher.wahl.set(1, { ab_stufe: 3, arten: null, ruhe: true, ruhe_von: '22:00', ruhe_bis: '07:00' });
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.uids), [[2]]);
  uhr.t = Date.parse('2026-12-23T06:05:00Z');   // 07:05 in Zürich
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.uids), [[2], [1]]);
});

test('Quelle nicht erreichbar: keine Entwarnung, Stand im NOC, danach weiter wie vorher', async () => {
  const { u, n, gemeldet, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  n.antworten[cfg.meteoalarmUrl] = { status: 503, text: '' };
  await u.lauf();
  assert.equal(gemeldet.length, 1);
  assert.equal((await u.aktiv()).length, 1);
  const s = u.quellenStand()[0];
  assert.equal(s.ok, false);
  assert.match(s.fehler, /503/);
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  await u.lauf();
  assert.equal(u.quellenStand()[0].ok, true);
  assert.equal(gemeldet.length, 1);
});

test('Aufhebung (CAP Cancel) und Ablauf: Entwarnung; Warnung kommt danach wieder -> neu', async () => {
  const { u, n, gemeldet, cfg, uhr } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1', ende: '2026-12-22T12:00:00+00:00' });
  await u.lauf();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'), eintrag('C1', HIER, 'c1'));
  n.antworten['https://feeds.meteoalarm.org/cap/c1'] = cap({ id: 'C1', typ: 'Cancel', ref: 'meteoalarm.cap@meteoswiss.ch,X1,2026-12-22T09:00:00+01:00' });
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.art), ['unwetter', 'unwetter-ende']);

  // Abgelaufen (expires vorbei), obwohl noch im Feed
  const b = aufbau();
  b.n.antworten[b.cfg.meteoalarmUrl] = atom(eintrag('Y1', HIER, 'y1'));
  b.n.antworten['https://feeds.meteoalarm.org/cap/y1'] = cap({ id: 'Y1', ende: '2026-12-22T12:00:00+00:00' });
  await b.u.lauf();
  b.uhr.t = Date.parse('2026-12-22T12:01:00Z');
  await b.u.lauf();
  assert.deepEqual(b.gemeldet.map(g => g.art), ['unwetter', 'unwetter-ende']);
  void uhr;
});

test('BAFU-Quelle: höchstens alle 10 Minuten, Stufe 1 ist keine Warnung', async () => {
  const { u, n, gemeldet, cfg, uhr } = aufbau({ quellen: ['bafu-waldbrand'] });
  const [e, nn] = uw.lv95(47.535, 7.726);
  const um = [[e - 10, nn - 10], [e + 10, nn - 10], [e + 10, nn + 10], [e - 10, nn + 10], [e - 10, nn - 10]];
  let level = 1;
  n.antworten[cfg.waldbrandUrl] = () => JSON.stringify({ features: [{ properties: { region_id: 11, level, name_de: 'Kanton Aargau', title_de: 'x' }, geometry: { type: 'Polygon', coordinates: [um] } }] });
  await u.lauf();
  assert.equal(gemeldet.length, 0);
  level = 4;
  uhr.t += 3 * MIN;
  await u.lauf();
  assert.equal(n.aufrufe.length, 1, 'noch nicht wieder geholt');
  uhr.t += 8 * MIN;
  await u.lauf();
  assert.equal(n.aufrufe.length, 2);
  assert.equal(gemeldet.length, 1);
  assert.equal(gemeldet[0].zusatz.gefahr, 'waldbrand');
  assert.equal(gemeldet[0].zusatz.stufe, 4);
});

test('Abgeschnittener Feed oder kaputtes GeoJSON: keine falsche Entwarnung', async () => {
  const { u, n, gemeldet, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1')).slice(0, 200);
  await u.lauf();
  n.antworten[cfg.meteoalarmUrl] = '<html>Wartung</html>';
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.art), ['unwetter']);
  assert.equal((await u.aktiv()).length, 1);
  assert.match(u.quellenStand()[0].fehler, /unvollständig/);
  assert.throws(() => uw.hochwasserLesen({ error: 'x' }, uw.konfig({})), /ohne Features/);
  assert.throws(() => uw.waldbrandLesen(null, uw.konfig({})), /ohne Features/);
});

test('Nur echte Meldungen (status Actual): Test und Übung nie', () => {
  assert.equal(uw.capLesen(cap({ id: 'T1' }).replace('<status>Actual</status>', '<status>Test</status>')), null);
  assert.equal(uw.capLesen(cap({ id: 'T2' }).replace('<status>Actual</status>', '<status>Exercise</status>')), null);
  const e = eintrag('T3', HIER, 't3').replace('<cap:message_type>', '<cap:status>Exercise</cap:status><cap:message_type>');
  assert.equal(uw.atomLesen(atom(e)).length, 0);
});

test('Unlesbare CAP-Meldung: Quelle bleibt beim letzten Stand (keine stille Entwarnung)', async () => {
  assert.throws(() => uw.capLesen(cap({ id: 'K1' }).slice(0, 300)), /unvollständig/);
  assert.throws(() => uw.capLesen(cap({ id: 'K1' }).replace('<status>Actual</status>', '')), /Status fehlt/);
  const { u, n, gemeldet, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  // Update mit neuer Kennung, deren CAP kaputt ankommt
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X2', HIER, 'u2'));
  n.antworten['https://feeds.meteoalarm.org/cap/u2'] = '<html>502</html>';
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.art), ['unwetter']);
  assert.equal((await u.aktiv()).length, 1);
  assert.equal(u.quellenStand()[0].ok, false);
});

test('Kein Weg hat angenommen: nicht merken, nächster Lauf sendet nochmals', async () => {
  const cfg = { ...uw.konfig({ UNWETTER: '1' }), quellen: ['meteoalarm'] };
  const n = netz({});
  const antworten = [{ personen: 2, fcm: 0, mqtt: 0 }, { personen: 2, fcm: 1, mqtt: 0 }];
  const gemeldet = [];
  const u = uw.erstelle({ speicher: speicherAttrappe([{ id: 1 }, { id: 2 }]), abruf: n.abruf, cfg, uhr: () => Date.parse('2026-12-22T11:00:00Z'),
    melden: async (a) => { gemeldet.push(a); return antworten.shift() || { personen: 2, fcm: 1, mqtt: 1 }; }, log: { log() {}, warn() {} } });
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  await u.lauf();
  await u.lauf();
  assert.equal(gemeldet.length, 2, 'zweiter Lauf wiederholt, dritter nicht mehr');
  assert.equal(uw.angenommen({ personen: 0, fcm: 0, mqtt: 0 }), false);
  assert.equal(uw.angenommen({ personen: 1, fcm: 0, mqtt: 1 }), true);
});

test('Kettenschlüssel bleibt kurz (passt in den Zusatz der Meldung)', async () => {
  const lang = 'X'.repeat(150);
  assert.ok(uw.ketteAus('meteoalarm', lang).length <= 80);
  assert.equal(uw.ketteAus('meteoalarm', 'abc'), 'meteoalarm:abc');
  const { u, n, gemeldet, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag(lang, HIER, 'l1'));
  n.antworten['https://feeds.meteoalarm.org/cap/l1'] = cap({ id: lang });
  await u.lauf();
  assert.equal(gemeldet.length, 1);
  assert.doesNotThrow(() => pm.zusatzPruefen(gemeldet[0].zusatz));
});

test('Lauf läuft nie doppelt', async () => {
  const { u, n, cfg } = aufbau();
  let loslassen;
  n.antworten[cfg.meteoalarmUrl] = () => new Promise(r => { loslassen = () => r({ status: 200, text: atom() }); });
  const a = u.lauf();
  assert.equal(await u.lauf(), null);
  await new Promise(r => setImmediate(r));
  loslassen();
  await a;
});

// ─── Durchsicht Website#472 (H1–H3, M1–M4, N2–N4) ───────────────────────

test('H1: CAP-Adresse nur https und Host des Feeds; Eintrag am Ort mit fremder Adresse hält den Stand', async () => {
  assert.equal(uw.capAdresse('https://feeds.meteoalarm.org/api/v1/x', 'feeds.meteoalarm.org'), 'https://feeds.meteoalarm.org/api/v1/x');
  assert.equal(uw.capAdresse('http://feeds.meteoalarm.org/x', 'feeds.meteoalarm.org'), null);
  assert.equal(uw.capAdresse('https://127.0.0.1:9200/_x', 'feeds.meteoalarm.org'), null);
  assert.equal(uw.capAdresse('https://user:pw@feeds.meteoalarm.org/x', 'feeds.meteoalarm.org'), null);
  assert.equal(uw.capAdresse('kaputt', 'feeds.meteoalarm.org'), null);
  const boese = eintrag('B1', HIER, 'b1').replace('https://feeds.meteoalarm.org/cap/b1', 'http://127.0.0.1:9200/_x');
  assert.equal(uw.atomLesen(atom(boese), { erlaubterHost: 'feeds.meteoalarm.org' })[0].capUrl, null);
  const { u, n, gemeldet, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(boese);
  await u.lauf();
  assert.equal(gemeldet.length, 0);
  assert.ok(!n.aufrufe.some(x => x.url.includes('127.0.0.1')), 'nie abgerufen');
  assert.match(u.quellenStand()[0].fehler, /gültige CAP-Adresse/);
});

test('H1: Abruf folgt keiner Weiterleitung und bricht über 5 MB ab', async () => {
  const http = require('node:http');
  const srv = http.createServer((req, res) => {
    if (req.url === '/weiter') { res.writeHead(302, { Location: 'http://127.0.0.1:1/' }); return res.end(); }
    if (req.url === '/gross') { res.writeHead(200); const b = Buffer.alloc(1024 * 1024, 120); for (let i = 0; i < 6; i++) res.write(b); return res.end(); }
    if (req.url === '/laenge') { res.writeHead(200, { 'Content-Length': String(6 * 1024 * 1024) }); return res.end(); }
    res.writeHead(200); res.end('<feed></feed>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const basis = `http://127.0.0.1:${srv.address().port}`;
  const holen = uw.abrufErstellen(5000);
  try {
    assert.equal((await holen(`${basis}/ok`)).text, '<feed></feed>');
    await assert.rejects(holen(`${basis}/weiter`));
    await assert.rejects(holen(`${basis}/gross`), /zu gross/);
    await assert.rejects(holen(`${basis}/laenge`), /zu gross/);
  } finally {
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
  }
});

test('H2: ungeschlossene Tags und viele «<» blockieren nicht (linear)', () => {
  const t0 = Date.now();
  const offen = `<feed>${'<entry>'.repeat(200000)}</feed>`;
  assert.deepEqual(uw.bloecke(offen, 'entry'), []);
  assert.throws(() => uw.atomLesen(offen), /ohne Ende/);
  const viele = `<feed>${'<entry><cap:identifier>A</cap:identifier></entry>'.repeat(3500)}</feed>`;
  assert.equal(uw.bloecke(viele, 'entry', uw.GRENZE.eintraege).length, uw.GRENZE.eintraege);
  assert.throws(() => uw.atomLesen(viele), /mehr als 3000/);
  // CDATA linear, auch ungeschlossen
  assert.equal(uw.bloecke(`<a><![CDATA[x<y]]> &amp; z</a>`, 'a').length, 1);
  const cd = `<feed><entry><cap:identifier><![CDATA[${'<![CDATA['.repeat(20000)}</cap:identifier></entry></feed>`;
  assert.throws(() => uw.atomLesen(cd), /Kennung über/);
  const hw = { features: [{ properties: { ID: 1, description: '<b>Rhein von Mündung Aare bis Mündung Ergolz</b>', text: '<'.repeat(30000), 'w-type': 'River', 'ws-class': 'River.3' }, geometry: null }] };
  assert.equal(uw.hochwasserLesen(hw, uw.konfig({})).length, 1);
  assert.ok(Date.now() - t0 < 1500, `zu langsam: ${Date.now() - t0} ms`);
  assert.deepEqual(uw.bloecke('<a>1</a><ab>x</ab><a x="1">2</a><a/>', 'a'), ['1', '2', '']);
});

test('H3/NEU-1: Flattern bei Stufe 4 – nach «Ende» meldet die Rückkehr wieder; lange vorbei -> neu', async () => {
  const { u, n, gemeldet, cfg, uhr } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1', level: '4; red; Extreme' });
  await u.lauf();
  n.antworten[cfg.meteoalarmUrl] = atom();
  await u.lauf(); uhr.t += 3 * MIN; await u.lauf(); uhr.t += 7 * MIN; await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.art), ['unwetter', 'unwetter-ende']);
  uhr.t += 10 * MIN;
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.art), ['unwetter', 'unwetter-ende', 'unwetter'], 'Rückkehr nach «Ende» wird wieder gemeldet');
  assert.deepEqual(gemeldet.at(-1).uids, [1, 2]);
  assert.equal(gemeldet.at(-1).zusatz.stufe, 4);
  await u.lauf();
  assert.equal(gemeldet.length, 3, 'nur einmal');
  n.antworten[cfg.meteoalarmUrl] = atom();
  await u.lauf(); uhr.t += 10 * MIN; await u.lauf();
  assert.equal(gemeldet.at(-1).art, 'unwetter-ende', 'spätere Entwarnung kommt wieder');
  uhr.t += 2 * 60 * MIN;
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  await u.lauf();
  assert.equal(gemeldet.at(-1).art, 'unwetter', 'lange vorbei: wieder neu');
});

test('NEU-1: wer noch kein «Ende» bekam, bleibt bei der Rückkehr ohne Push und bekommt das Ende später', async () => {
  const cfg = { ...uw.konfig({ UNWETTER: '1' }), quellen: ['meteoalarm'] };
  const n = netz({});
  const uhr = { t: Date.parse('2026-12-22T11:00:00Z') };
  const gemeldet = [];
  let endeAn = false;   // «Ende» zuerst von keinem Weg angenommen
  const u = uw.erstelle({ speicher: speicherAttrappe([{ id: 1 }]), abruf: n.abruf, cfg, uhr: () => uhr.t, log: { log() {}, warn() {} },
    melden: async (a) => { gemeldet.push(a); return a.art === 'unwetter-ende' && !endeAn ? { personen: 1, fcm: 0, mqtt: 0 } : { personen: 1, fcm: 1, mqtt: 0 }; } });
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1', level: '4; red; Extreme' });
  await u.lauf();
  n.antworten[cfg.meteoalarmUrl] = atom();
  await u.lauf(); uhr.t += 10 * MIN; await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.art), ['unwetter', 'unwetter-ende'], 'Ende versucht, nicht angenommen');
  uhr.t += 5 * MIN;
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.art), ['unwetter', 'unwetter-ende'], 'glaubt nicht an Entwarnung: kein zweiter Push');
  endeAn = true;
  n.antworten[cfg.meteoalarmUrl] = atom();
  await u.lauf(); uhr.t += 10 * MIN; await u.lauf();
  assert.equal(gemeldet.at(-1).art, 'unwetter-ende');
});

test('NEU-2: ein leerer gültiger Abruf entwarnt nie allein (BAFU-Zwischenspeicher, MeteoAlarm 304, Mindestdauer)', async () => {
  // BAFU: einmal frisch «features: []» geholt, danach Läufe aus dem Zwischenspeicher -> keine Entwarnung
  const { u, n, gemeldet, cfg, uhr } = aufbau({ quellen: ['bafu-waldbrand'] });
  const [e, nn] = uw.lv95(47.535, 7.726);
  const um = [[e - 10, nn - 10], [e + 10, nn - 10], [e + 10, nn + 10], [e - 10, nn + 10], [e - 10, nn - 10]];
  const voll = JSON.stringify({ features: [{ properties: { region_id: 11, level: 4, name_de: 'Kanton Aargau', title_de: 'x' }, geometry: { type: 'Polygon', coordinates: [um] } }] });
  n.antworten[cfg.waldbrandUrl] = voll;
  await u.lauf();
  assert.equal(gemeldet.length, 1);
  uhr.t += 10 * MIN;
  n.antworten[cfg.waldbrandUrl] = JSON.stringify({ features: [] });
  await u.lauf();
  for (let i = 0; i < 3; i++) { uhr.t += 3 * MIN; await u.lauf(); }
  assert.equal(n.aufrufe.length, 2, 'nur einmal frisch geholt');
  assert.equal(gemeldet.length, 1, 'aus dem Zwischenspeicher keine Entwarnung');
  n.antworten[cfg.waldbrandUrl] = voll;
  uhr.t += 3 * MIN;
  await u.lauf();
  assert.equal(gemeldet.length, 1, 'wieder da, ohne dass je entwarnt wurde');
  // zweimal frisch leer (10 min auseinander) -> Entwarnung
  n.antworten[cfg.waldbrandUrl] = JSON.stringify({ features: [] });
  uhr.t += 10 * MIN; await u.lauf();
  uhr.t += 10 * MIN; await u.lauf();
  assert.equal(gemeldet.at(-1).art, 'unwetter-ende');

  // MeteoAlarm: leer, dann 304 kurz danach -> noch keine Entwarnung (Mindestdauer 10 min)
  const m = aufbau();
  m.n.antworten[m.cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  m.n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await m.u.lauf();
  m.n.antworten[m.cfg.meteoalarmUrl] = { status: 200, text: atom(), etag: '"leer"' };
  m.uhr.t += 3 * MIN; await m.u.lauf();
  m.n.antworten[m.cfg.meteoalarmUrl] = { status: 304, text: '' };
  m.uhr.t += 3 * MIN; await m.u.lauf();
  m.uhr.t += 3 * MIN; await m.u.lauf();
  m.uhr.t += 3 * MIN; await m.u.lauf();
  assert.equal(m.gemeldet.length, 1, '9 min seit dem ersten leeren Abruf: noch keine Entwarnung');
  m.uhr.t += 3 * MIN; await m.u.lauf();
  assert.equal(m.gemeldet.at(-1).art, 'unwetter-ende', 'nach 10 min und mehreren Antworten der Quelle');
  // Quelle antwortet gar nicht: zählt nicht
  const f = aufbau();
  f.n.antworten[f.cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  f.n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await f.u.lauf();
  f.n.antworten[f.cfg.meteoalarmUrl] = atom();
  f.uhr.t += 3 * MIN; await f.u.lauf();
  f.n.antworten[f.cfg.meteoalarmUrl] = { status: 503, text: '' };
  for (let i = 0; i < 10; i++) { f.uhr.t += 3 * MIN; await f.u.lauf(); }
  assert.equal(f.gemeldet.length, 1, 'Ausfall ist keine Bestätigung');
});

test('NEU-3: Grenzen lassen nichts still weg – werfen, Stand bleibt, NOC sofort rot', async () => {
  const gross = eintrag('G1', HIER, 'g1').replace('<cap:areaDesc>Gebiet</cap:areaDesc>', `<cap:areaDesc>${'x'.repeat(uw.GRENZE.eintragZeichen)}</cap:areaDesc>`);
  assert.throws(() => uw.atomLesen(atom(gross)), /über 200000 Zeichen/);
  const polys = eintrag('P1', HIER, 'p1').replace('<cap:areaDesc>', `${`<cap:polygon>${WEG}</cap:polygon>`.repeat(uw.GRENZE.polygone)}<cap:areaDesc>`);
  assert.throws(() => uw.atomLesen(atom(polys)), /mehr als 50 <cap:polygon>/);
  assert.throws(() => uw.atomLesen(atom('<entry><cap:polygon>x</cap:polygon></entry>')), /ohne cap:identifier/);
  assert.throws(() => uw.atomLesen(atom(eintrag('A', HIER, 'a'), '<entry><cap:identifier>B</cap:identifier>')), /ohne Ende/);
  assert.throws(() => uw.waldbrandLesen({ features: Array(uw.GRENZE.features + 1).fill(null) }, uw.konfig({})), /mehr als 5000 Features/);

  const { u, n, gemeldet, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'), gross);
  await u.lauf();
  assert.equal((await u.aktiv()).length, 1, 'Stand bleibt');
  assert.deepEqual(gemeldet.map(g => g.art), ['unwetter']);
  const s = u.quellenStand()[0];
  assert.equal(s.ok, false);
  assert.equal(s.grenze, true);
  assert.equal(s.rot, true, 'sofort rot, nicht erst nach 30 min');
  assert.equal(u.nocStand({ oeffentlich: true }).quellen[0].rot, true);
  // gewöhnlicher Ausfall: erst nach 30 min rot
  n.antworten[cfg.meteoalarmUrl] = { status: 503, text: '' };
  await u.lauf();
  assert.equal(u.quellenStand()[0].grenze, false);
  assert.equal(u.quellenStand()[0].rot, false);
});

test('NEU-4: CAP mit Status ≠ Actual wird gemerkt (nicht jedes Mal geholt); >20 Treffer sofort rot', async () => {
  const { u, n, gemeldet, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('T1', HIER, 't1'));
  n.antworten['https://feeds.meteoalarm.org/cap/t1'] = cap({ id: 'T1' }).replace('<status>Actual</status>', '<status>Test</status>');
  await u.lauf(); await u.lauf(); await u.lauf();
  assert.equal(n.aufrufe.filter(a => a.url.endsWith('/cap/t1')).length, 1);
  assert.equal(gemeldet.length, 0);
  const viele = Array.from({ length: 21 }, (_, i) => eintrag(`V${i}`, HIER, `v${i}`));
  n.antworten[cfg.meteoalarmUrl] = atom(...viele);
  await u.lauf();
  assert.equal(u.quellenStand()[0].rot, true);
});

test('M1: höchstens 20 Treffer je Quelle; höchstens 6 Warn-Push je Person und Stunde unter Stufe 4', async () => {
  const { u, n, gemeldet, cfg, uhr } = aufbau({ personen: [{ id: 1 }] });
  const viele = Array.from({ length: 21 }, (_, i) => eintrag(`V${i}`, HIER, `v${i}`));
  n.antworten[cfg.meteoalarmUrl] = atom(...viele);
  await u.lauf();
  assert.equal(gemeldet.length, 0);
  assert.match(u.quellenStand()[0].fehler, /mehr als 20/);

  const acht = Array.from({ length: 8 }, (_, i) => eintrag(`W${i}`, HIER, `w${i}`));
  for (let i = 0; i < 8; i++) n.antworten[`https://feeds.meteoalarm.org/cap/w${i}`] = cap({ id: `W${i}` });
  n.antworten['https://feeds.meteoalarm.org/cap/w7'] = cap({ id: 'W7', level: '4; red; Extreme' });
  n.antworten[cfg.meteoalarmUrl] = atom(...acht);
  const r = await u.lauf();
  assert.equal(gemeldet.length, 7, 'Stufe 4 plus 6 unter Stufe 4');
  assert.equal(gemeldet[0].zusatz.stufe, 4, 'höchste Stufe zuerst');
  assert.equal(r.gedrosselt, 1);
  assert.equal(u.nocStand().gedrosselt, 1);
  uhr.t += 61 * MIN;
  await u.lauf();
  assert.equal(gemeldet.length, 8, 'die wartende kommt nach einer Stunde');
});

test('M3: kaputte Werte legen eine Quelle nicht still', () => {
  assert.doesNotThrow(() => uw.capLesen(cap({ id: 'E1' }).replace('Wälder meiden.', 'Wälder &#x110000; &#99999999999; meiden.')));
  assert.match(uw.capLesen(cap({ id: 'E2' }).replace('Wälder meiden.', 'A &#x110000; B')).texte.de.empfehlung, /&#x110000;/);
  assert.equal(uw.imRing([0.5, 0.5], [[0, 0], null, [1, 0], 'x', [1, 1], [0, 1]]), true);
  const cfg = uw.konfig({});
  const [e, nn] = uw.lv95(47.535, 7.726);
  const um = [[e - 10, nn - 10], [e + 10, nn - 10], [e + 10, nn + 10], [e - 10, nn + 10], [e - 10, nn - 10]];
  const w = uw.waldbrandLesen({ features: [null, { properties: null, geometry: { type: 'Polygon', coordinates: [[null]] } }, { properties: { region_id: 11, level: 2, name_de: 'Kanton Aargau' }, geometry: { type: 'Polygon', coordinates: [um] } }] }, cfg);
  assert.equal(w.length, 1);
  assert.equal(uw.hochwasserLesen({ features: [null, 5, { properties: { 'w-type': 'Region', 'ws-class': 'Region.2' }, geometry: { type: 'Polygon', coordinates: 'x' } }] }, cfg).length, 0);
  assert.equal(uw.atomLesen(atom(eintrag('A', HIER, 'a'), '<entry><cap:identifier>B</cap:identifier><cap:polygon>x,y z</cap:polygon></entry>')).length, 2);
});

test('M4: Texte, Region, Sprachen und Kennungen begrenzt', () => {
  const lang = 'x'.repeat(10000);
  let c = cap({ id: 'L1' }).replace('<headline>Sturmböen</headline>', `<headline>${lang}</headline>`).replace('<description>Böen bis 100 km/h &amp; mehr</description>', `<description>${lang}</description>`);
  c = c.replace('<areaDesc>Basel-Landschaft</areaDesc>', `<areaDesc>${lang}</areaDesc>`);
  const w = uw.capLesen(c);
  assert.ok(w.texte.de.titel.length <= uw.GRENZE.titel);
  assert.ok(w.texte.de.beschreibung.length <= uw.GRENZE.text);
  assert.ok(w.region.length <= uw.GRENZE.region);
  const zehn = ['de', 'fr', 'it', 'en', 'rm', 'es', 'pt', 'nl', 'pl', 'cs'].map(l => `<info><language>${l}</language><headline>H</headline></info>`).join('');
  const v = uw.capLesen(`<alert><identifier>S1</identifier><status>Actual</status><sent>2026-12-22T10:00:00Z</sent>${zehn}</alert>`);
  assert.equal(Object.keys(v.texte).length, uw.GRENZE.sprachen);
  assert.throws(() => uw.capLesen(`<alert><identifier>${'i'.repeat(300)}</identifier><status>Actual</status></alert>`), /zu lang/);
  assert.throws(() => uw.atomLesen(atom(eintrag('i'.repeat(300), HIER, 'x'))), /Kennung über 200/);
});

test('N2: öffentlicher NOC-Stand ohne Fehlertexte', async () => {
  const { u, n, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = { status: 503, text: '' };
  await u.lauf();
  assert.match(u.nocStand().quellen[0].fehler, /503/);
  assert.equal(u.nocStand({ oeffentlich: true }).quellen[0].fehler, undefined);
  assert.equal(u.nocStand({ oeffentlich: true }).quellen[0].ok, false);
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /unwetter\.nocStand\(\{ oeffentlich: req\.nocOeffentlich === true \}\)/);
  // Merkmal nur in der öffentlichen Route nach checkNocToken, nie aus der Adresse
  assert.match(src, /if \(!checkNocToken\(req, res\)\) return;\n  req\.nocOeffentlich = true;\n  return nocWetterHandler\(req, res\);/);
  assert.doesNotMatch(src, /oeffentlich: req\.path/);
});

test('N3: Quelle aus UNWETTER_QUELLEN genommen -> ihre offenen Warnungen enden', async () => {
  const { u, speicher } = aufbau({ quellen: ['bafu-waldbrand'] });
  speicher.warn.set('meteoalarm:ALT', { kette: 'meteoalarm:ALT', quelle: 'meteoalarm', art: 'sturm', stufe: 3, meldungen: [], entwarnt_um: null, ende: null });
  u.cfg.waldbrandUrl = 'https://x.invalid/';   // Abruf scheitert, egal
  await u.lauf();
  assert.ok(speicher.warn.get('meteoalarm:ALT').entwarnt_um);
});

test('N4: Konfiguration: nur bekannte Quellen (kein «constructor»), Intervall mindestens 1 Minute', () => {
  assert.deepEqual(uw.konfig({ UNWETTER_QUELLEN: 'constructor,meteoalarm,__proto__,toString' }).quellen, ['meteoalarm']);
  assert.equal(uw.konfig({ UNWETTER_INTERVALL_MIN: '0.01' }).intervallMin, 1);
  assert.equal(uw.konfig({ UNWETTER_INTERVALL_MIN: '9' }).intervallMin, 5);
});

// ─── push-melden: Zusatz ───────────────────────────────────────────────

test('push-melden: Zusatz geht über FCM und eigene Verbindung, art/app/version bleiben', async () => {
  const fcmDaten = [], mqtt = [];
  const pool = { query: async (sql) => sql.includes('push-melden:genannt') ? { rows: [{ id: 7, email: 'a@b.ch', groups_json: '[]' }] } : { rows: [] } };
  const m = pm.erstelle({ pool, fcm: {}, uhr: () => 5000,
    benachrichtigen: async ({ daten }) => { fcmDaten.push(daten); return 1; },
    zustellung: { melden: (x) => { mqtt.push(x); return true; } } });
  const r = await m.melden({ uids: [7], app: pm.APPS.wetter, art: 'unwetter', zusatz: { warnung: 'meteoalarm:X1', stufe: 3, gefahr: 'sturm' } });
  assert.deepEqual(r, { personen: 1, fcm: 1, mqtt: 1 });
  assert.deepEqual(fcmDaten[0], { warnung: 'meteoalarm:X1', stufe: 3, gefahr: 'sturm', art: 'unwetter', app: 'ch.rosenweg4303.wetter', version: 5000 });
  assert.deepEqual(mqtt[0].daten, fcmDaten[0]);
  assert.throws(() => pm.zusatzPruefen({ art: 'x' }));
  assert.throws(() => pm.zusatzPruefen({ text: 'x'.repeat(121) }));
  assert.throws(() => pm.zusatzPruefen({ a: {} }));
  assert.equal(pm.zusatzPruefen(null), null);
});

// ─── Routen ────────────────────────────────────────────────────────────

function appAttrappe() {
  const routen = {};
  const reg = (m) => (pfad, ...h) => { routen[`${m} ${pfad}`] = h; };
  return { routen, get: reg('GET'), put: reg('PUT'), post: reg('POST') };
}
async function rufen(h, req) {
  const res = { code: 200, body: null, kopf: {}, set(k, v) { this.kopf[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  let i = 0;
  const weiter = async () => { const f = h[i++]; if (f) await f(req, res, weiter); };
  await weiter();
  return res;
}

test('Routen: öffentliche Liste mit Hinweis, Wahl lesen/schreiben, Test nur Technik', async () => {
  const { u, n, cfg, speicher } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.meteoalarm.org/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  const app = appAttrappe();
  const gemeldet = [];
  const auth = (req, res, next) => next();
  require('../routes/unwetter').unwetterRoutes(app, { authMiddleware: auth, unwetter: u, melden: (a) => gemeldet.push(a), darfTesten: (req) => req.user.technik === true });

  const l = await rufen(app.routen['GET /api/wetter/r9/warnungen'], {});
  assert.equal(l.body.aktiv, true);
  assert.equal(l.body.warnungen.length, 1);
  assert.equal(l.body.warnungen[0].herausgeber, 'MeteoSchweiz');
  assert.equal(l.body.warnungen[0].texte.de.titel, 'Sturmböen');
  assert.match(l.body.hinweis, /meteoalarm\.org/);

  const w1 = await rufen(app.routen['GET /api/me/wetter-warnungen'], { user: { id: 5 } });
  assert.equal(w1.body.wahl.ab_stufe, 3);
  assert.equal(w1.body.gespeichert, false);
  assert.equal(w1.body.arten.length, uw.ARTEN.length);

  const p = await rufen(app.routen['PUT /api/me/wetter-warnungen'], { user: { id: 5 }, body: { ab_stufe: 2, arten: ['sturm'], ruhe: true } });
  assert.equal(p.code, 200);
  assert.deepEqual(speicher.wahl.get(5), { ab_stufe: 2, arten: ['sturm'], ruhe: true, ruhe_von: '22:00', ruhe_bis: '07:00' });
  assert.equal((await rufen(app.routen['PUT /api/me/wetter-warnungen'], { user: { id: 5 }, body: { ab_stufe: 9 } })).code, 400);
  assert.equal((await rufen(app.routen['PUT /api/me/wetter-warnungen'], { user: { id: 5 }, appKarte: { app: 'ch.rosenweg4303.uhr' }, body: {} })).code, 403);

  assert.equal((await rufen(app.routen['POST /api/me/wetter-warnungen/test'], { user: { id: 5 }, body: {} })).code, 403);
  const t = await rufen(app.routen['POST /api/me/wetter-warnungen/test'], { user: { id: 6, technik: true }, body: { stufe: 4 } });
  assert.equal(t.code, 200);
  assert.deepEqual(gemeldet[0].uids, [6]);
  assert.equal(gemeldet[0].zusatz.test, 1);
  const w6 = await rufen(app.routen['GET /api/me/wetter-warnungen'], { user: { id: 6 } });
  assert.equal(w6.body.test.length, 1);
  assert.equal(w6.body.test[0].stufe, 4);
  assert.equal((await rufen(app.routen['GET /api/me/wetter-warnungen'], { user: { id: 5 } })).body.test.length, 0);
});

test('server.js: Unwetter eingebunden, Abruf nur mit Schalter', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /require\('\.\/routes\/unwetter'\)\.unwetterRoutes\(app/);
  assert.match(src, /if \(unwetter\.cfg\.an\) \{\s*setTimeout\(unwetterLauf/);
});

test('speicherPg: meldungen alt -> neu, die 50 zuletzt genannten bleiben; «wieder» löscht nur Zustellungen mit Ende (gegen Postgres 17 geprüft)', async () => {
  const sql = [];
  const c = { query: async (q, v) => { sql.push(q); return q.includes('FOR UPDATE') ? { rows: [{ stufe: 4, entwarnt_um: new Date(Date.parse('2026-12-22T10:50:00Z')) }] } : { rows: [] }; }, release() {} };
  const sp = uw.speicherPg({ connect: async () => c, query: async () => ({ rows: [] }) });
  const r = await sp.speichern({ kette: 'k:1', quelle: 'meteoalarm', art: 'sturm', stufe: 4, texte: {}, meldungen: ['a'] }, Date.parse('2026-12-22T11:00:00Z'));
  assert.equal(r, 'wieder');
  assert.ok(sql.some(q => /DELETE FROM unwetter_zustellung WHERE kette = \$1 AND entwarnt_gemeldet/.test(q)));
  assert.ok(!sql.some(q => /SET entwarnt_gemeldet = FALSE/.test(q)));
  assert.ok(sql.some(q => /ORDER BY max\(o\) DESC LIMIT 50\) neueste ORDER BY o\)\)/.test(q)));
});

test('R1: CAP mit mehr als 20 <info> oder 50 <parameter> wirft (nichts still weglassen)', () => {
  const info = '<info><language>de</language><headline>H</headline></info>';
  assert.throws(() => uw.capLesen(`<alert><identifier>R1</identifier><status>Actual</status>${info.repeat(21)}</alert>`), /mehr als 20 <info>/);
  const par = '<parameter><valueName>a</valueName><value>1</value></parameter>';
  assert.throws(() => uw.capLesen(`<alert><identifier>R2</identifier><status>Actual</status><info>${par.repeat(51)}</info></alert>`), /mehr als 50 <parameter>/);
  assert.throws(() => uw.capLesen('<alert><identifier>R3</identifier><status>Actual</status><info><language>de</language></alert>'), /<info> ohne Ende/);
  assert.ok(uw.capLesen(`<alert><identifier>R4</identifier><status>Actual</status>${info.repeat(20)}</alert>`));
});

test('R2: kaputter Eintrag / unlesbare Antwort friert die Quelle ein und zeigt sofort rot; Netzfehler erst nach 30 min', async () => {
  const { u, n, cfg, uhr } = aufbau({ quellen: ['meteoalarm', 'bafu-waldbrand'] });
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('A', HIER, 'a'), '<entry><cap:polygon>x</cap:polygon></entry>');
  n.antworten[cfg.waldbrandUrl] = '{"features": [';
  await u.lauf();
  const [m, w] = u.quellenStand();
  assert.equal(m.ok, false); assert.equal(m.inhalt, true); assert.equal(m.grenze, false); assert.equal(m.rot, true);
  assert.equal(w.ok, false); assert.equal(w.inhalt, true); assert.equal(w.rot, true, 'JSON kaputt');
  assert.equal(u.nocStand({ oeffentlich: true }).quellen[0].rot, true);
  // CAP am Ort unlesbar
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('A', HIER, 'a'));
  n.antworten['https://feeds.meteoalarm.org/cap/a'] = '<html>502</html>';
  await u.lauf();
  assert.equal(u.quellenStand()[0].rot, true);
  // Netzfehler: nicht sofort rot
  n.antworten[cfg.meteoalarmUrl] = { status: 503, text: '' };
  await u.lauf();
  assert.equal(u.quellenStand()[0].inhalt, false);
  assert.equal(u.quellenStand()[0].rot, false);
  uhr.t += 31 * MIN;
  await u.lauf();
  assert.equal(u.quellenStand()[0].rot, true);
});
