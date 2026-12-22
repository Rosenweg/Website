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
    <link type="application/cap+xml" href="https://feeds.example/cap/${uuid}"/>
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
    async speichern(w) {
      const alt = warn.get(w.kette);
      let r = 'gleich';
      if (!alt) r = 'neu';
      else if (alt.entwarnt_um) { zu.delete(w.kette); r = 'neu'; }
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
  assert.equal(a[0].capUrl, 'https://feeds.example/cap/u1');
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
  const { u, n, gemeldet, cfg, speicher } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'), eintrag('W1', WEG, 'w1'));
  n.antworten['https://feeds.example/cap/u1'] = cap({ id: 'X1' });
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
  n.antworten['https://feeds.example/cap/u2'] = cap({ id: 'X2', level: '4; red; Extreme', ref: 'meteoalarm.cap@meteoswiss.ch,X1,2026-12-22T09:00:00+01:00' });
  await u.lauf();
  assert.equal(gemeldet.length, 2);
  assert.equal(gemeldet[1].zusatz.warnung, 'meteoalarm:X1', 'dieselbe Kette');
  assert.equal(gemeldet[1].zusatz.stufe, 4);
  assert.equal(speicher.warn.size, 1);

  // Stufe tiefer: kein Push
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X3', HIER, 'u3'));
  n.antworten['https://feeds.example/cap/u3'] = cap({ id: 'X3', level: '2; yellow; Moderate', ref: 'meteoalarm.cap@meteoswiss.ch,X2,2026-12-22T09:30:00+01:00', sent: '2026-12-22T11:00:00+01:00' });
  await u.lauf();
  assert.equal(gemeldet.length, 2);
  assert.equal((await u.aktiv())[0].stufe, 2, 'Anzeige zeigt die neue Stufe');

  // weg aus dem Feed -> Entwarnung
  n.antworten[cfg.meteoalarmUrl] = atom();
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
  n.antworten['https://feeds.example/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.uids), [[1]]);
});

test('Nachtruhe: Stufe 3 wartet bis zum Morgen, gilt die Warnung noch, kommt sie dann', async () => {
  const { u, n, gemeldet, cfg, speicher, uhr } = aufbau({ jetzt: Date.parse('2026-12-22T23:30:00Z') });
  speicher.wahl.set(1, { ab_stufe: 3, arten: null, ruhe: true, ruhe_von: '22:00', ruhe_bis: '07:00' });
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.example/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.uids), [[2]]);
  uhr.t = Date.parse('2026-12-23T06:05:00Z');   // 07:05 in Zürich
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.uids), [[2], [1]]);
});

test('Quelle nicht erreichbar: keine Entwarnung, Stand im NOC, danach weiter wie vorher', async () => {
  const { u, n, gemeldet, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'));
  n.antworten['https://feeds.example/cap/u1'] = cap({ id: 'X1' });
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
  n.antworten['https://feeds.example/cap/u1'] = cap({ id: 'X1', ende: '2026-12-22T12:00:00+00:00' });
  await u.lauf();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X1', HIER, 'u1'), eintrag('C1', HIER, 'c1'));
  n.antworten['https://feeds.example/cap/c1'] = cap({ id: 'C1', typ: 'Cancel', ref: 'meteoalarm.cap@meteoswiss.ch,X1,2026-12-22T09:00:00+01:00' });
  await u.lauf();
  assert.deepEqual(gemeldet.map(g => g.art), ['unwetter', 'unwetter-ende']);

  // Abgelaufen (expires vorbei), obwohl noch im Feed
  const b = aufbau();
  b.n.antworten[b.cfg.meteoalarmUrl] = atom(eintrag('Y1', HIER, 'y1'));
  b.n.antworten['https://feeds.example/cap/y1'] = cap({ id: 'Y1', ende: '2026-12-22T12:00:00+00:00' });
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
  n.antworten['https://feeds.example/cap/u1'] = cap({ id: 'X1' });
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
  n.antworten['https://feeds.example/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  // Update mit neuer Kennung, deren CAP kaputt ankommt
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag('X2', HIER, 'u2'));
  n.antworten['https://feeds.example/cap/u2'] = '<html>502</html>';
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
  n.antworten['https://feeds.example/cap/u1'] = cap({ id: 'X1' });
  await u.lauf();
  await u.lauf();
  await u.lauf();
  assert.equal(gemeldet.length, 2, 'zweiter Lauf wiederholt, dritter nicht mehr');
  assert.equal(uw.angenommen({ personen: 0, fcm: 0, mqtt: 0 }), false);
  assert.equal(uw.angenommen({ personen: 1, fcm: 0, mqtt: 1 }), true);
});

test('Kettenschlüssel bleibt kurz (passt in den Zusatz der Meldung)', async () => {
  const lang = 'X'.repeat(300);
  assert.ok(uw.ketteAus('meteoalarm', lang).length <= 80);
  assert.equal(uw.ketteAus('meteoalarm', 'abc'), 'meteoalarm:abc');
  const { u, n, gemeldet, cfg } = aufbau();
  n.antworten[cfg.meteoalarmUrl] = atom(eintrag(lang, HIER, 'l1'));
  n.antworten['https://feeds.example/cap/l1'] = cap({ id: lang });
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
  n.antworten['https://feeds.example/cap/u1'] = cap({ id: 'X1' });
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
