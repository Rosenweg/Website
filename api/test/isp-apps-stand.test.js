// node --test api/test/isp-apps-stand.test.js — Rosenweg-ISP-App, Technik-Reiter «App-Versionen»:
// GET /api/isp/apps-stand reicht die Liste der Telefonanlage weiter (routes/isp-apps-stand.js).
// Ohne Datenbank und ohne Netz.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ispAppsStandRoutes, standFuerApp, MERKEN_MS } = require('../routes/isp-apps-stand');

const W = path.join(__dirname, '..', '..');

const ANLAGE = {
  apps: [{
    paket: 'ch.rosenweg4303.notes', plattform: 'android', name: 'Rosenweg Notizen', aktuell: '1.2.0', aktuell_code: 20,
    geraete: 3, veraltet: 1, anteil_veraltet: 0.333,
    liste: [
      { geraet: 'aaaaaaaaaaaa', art: 'eigen', version: '1.1.0', version_code: 19, veraltet: true, system: 'Android SDK 36', zuletzt: 1798000000 },
      { geraet: 'Telefon 2098', art: 'telefon', version: '', version_code: 20, veraltet: false, system: '', zuletzt: 1798000100 },
      { geraet: 'bbbbbbbbbbbb', art: 'eigen', version: '1.2.0', version_code: null, veraltet: null, system: 'Android SDK 35', zuletzt: 1798000200 },
    ],
  }],
  geraete: 3, alter_tage: 30,
};

/** Express-Ersatz: nimmt die eine Route auf und ruft sie mit erfundener Anfrage. */
function aufbauen({ geheimnis = 'pbx-geheim', antwort = { status: 200, text: JSON.stringify(ANLAGE) }, wirft = null, gruppen = ['Technik'] } = {}) {
  const routen = [];
  const app = { get: (muster, ...h) => routen.push({ muster, h }) };
  const aufrufe = [];
  const lage = { antwort, wirft, zeit: 1_000_000 };
  const fetchFn = async (url, opt) => {
    aufrufe.push({ url, ...opt });
    if (lage.wirft) throw lage.wirft;
    return { status: lage.antwort.status, text: async () => lage.antwort.text };
  };
  const authMiddleware = (req, _res, next) => next();
  // wie server.js: nur Technik oder Präsident kommen durch
  const requireTechnikOrPraesident = (req, res, next) => {
    const g = (req.user?.groups || []).map((x) => String(x).toLowerCase());
    if (!g.includes('technik') && !g.includes('präsident')) return res.status(403).json({ error: 'Nur für Technik oder Präsident' });
    return next();
  };
  ispAppsStandRoutes(app, { authMiddleware, requireTechnikOrPraesident, pbxUrl: 'http://pbx:8095', pbxGeheimnis: () => geheimnis, fetchFn, jetzt: () => lage.zeit });
  assert.equal(routen.length, 1);
  assert.equal(routen[0].muster, '/api/isp/apps-stand');
  const rufen = async (g = gruppen) => {
    const req = { method: 'GET', path: '/api/isp/apps-stand', user: { id: 7, email: 'erika.muster@example.org', groups: g } };
    const res = {
      code: 200, daten: null, kopf: {},
      status(c) { this.code = c; return this; },
      json(d) { this.daten = d; return this; },
      set(k, v) { this.kopf[k] = v; return this; },
    };
    // der Reihe nach wie Express: die nächste Stufe läuft nur, wenn die vorige next() ruft
    for (const h of routen[0].h) {
      let weiter = false;
      await h(req, res, () => { weiter = true; });
      if (!weiter) break;
    }
    return res;
  };
  return { rufen, aufrufe, lage };
}

test('Technik bekommt die Liste der Anlage, geholt mit dem Geheimnis und ohne Angaben zur Person', async () => {
  const { rufen, aufrufe } = aufbauen();
  const res = await rufen();
  assert.equal(res.code, 200);
  assert.deepEqual(res.daten, ANLAGE);
  assert.equal(res.kopf['Cache-Control'], 'no-store');
  assert.equal(aufrufe.length, 1);
  assert.equal(aufrufe[0].url, 'http://pbx:8095/api/pbx/apps-stand');
  assert.deepEqual(aufrufe[0].headers, { 'X-PBX-Secret': 'pbx-geheim', Accept: 'application/json' });
  assert.equal(aufrufe[0].redirect, 'manual');
  assert.equal(aufrufe[0].method, undefined); // GET, nichts Schreibendes
  assert.equal(aufrufe[0].body, undefined);
});

test('Präsident ja, Bewohner 403 – und ohne Berechtigung geht nichts an die Anlage', async () => {
  const { rufen, aufrufe } = aufbauen();
  const bewohner = await rufen(['Bewohner', 'r9-bewohner']);
  assert.equal(bewohner.code, 403);
  assert.equal(aufrufe.length, 0);
  assert.equal((await rufen([])).code, 403);
  assert.equal(aufrufe.length, 0);
  assert.equal((await rufen(['Präsident'])).code, 200);
  assert.equal(aufrufe.length, 1);
});

test('30 Sekunden gemerkt: der zweite Aufruf fragt die Anlage nicht noch einmal', async () => {
  const { rufen, aufrufe, lage } = aufbauen();
  await rufen();
  lage.zeit += MERKEN_MS - 1;
  assert.equal((await rufen()).code, 200);
  assert.equal(aufrufe.length, 1);
  // das Gemerkte hebt die Prüfung nicht auf
  assert.equal((await rufen(['Bewohner'])).code, 403);
  lage.zeit += 2;
  assert.equal((await rufen()).code, 200);
  assert.equal(aufrufe.length, 2);
});

test('Störungen: ohne Geheimnis 503, Anlage lehnt ab / antwortet falsch / nicht erreichbar 502 – nie ein Geheimnis in der Antwort', async () => {
  const ohne = aufbauen({ geheimnis: '' });
  const r0 = await ohne.rufen();
  assert.equal(r0.code, 503);
  assert.equal(ohne.aufrufe.length, 0);
  for (const fall of [
    { antwort: { status: 401, text: '{"error":"Unauthorized"}' } },
    { antwort: { status: 500, text: 'kaputt' } },
    { antwort: { status: 302, text: '' } },
    { antwort: { status: 200, text: '<html>' } },
    { antwort: { status: 200, text: 'x'.repeat(2 * 1024 * 1024 + 1) } },
    { wirft: Object.assign(new Error('pbx-geheim darf nicht hinaus'), { name: 'TimeoutError' }) },
  ]) {
    const { rufen } = aufbauen(fall);
    const res = await rufen();
    assert.equal(res.code, 502, JSON.stringify(fall).slice(0, 80));
    assert.deepEqual(res.daten, { error: 'App-Versionen nicht lesbar (Telefonanlage)' });
  }
});

test('Nach einer Störung wird nichts Altes gemerkt: der nächste Aufruf fragt wieder', async () => {
  const { rufen, aufrufe, lage } = aufbauen({ antwort: { status: 500, text: '' } });
  assert.equal((await rufen()).code, 502);
  lage.antwort = { status: 200, text: JSON.stringify(ANLAGE) };
  assert.equal((await rufen()).code, 200);
  assert.equal(aufrufe.length, 2);
});

test('standFuerApp: nur bekannte Felder, Unbrauchbares fällt weg', () => {
  const d = standFuerApp({
    apps: [
      { ...ANLAGE.apps[0], geheim: 'x', liste: [{ ...ANLAGE.apps[0].liste[0], ip: '10.0.0.1', person: 'Erika' }, null, 'x'] },
      { paket: 'ch.rosenweg4303.x', plattform: 'ios', liste: [] }, // unbekannte Plattform
      { plattform: 'android' }, // ohne Paket
      null,
    ],
    geraete: 3, alter_tage: 30, intern: true,
  });
  assert.deepEqual(Object.keys(d), ['apps', 'geraete', 'alter_tage']);
  assert.equal(d.apps.length, 1);
  assert.equal('geheim' in d.apps[0], false);
  assert.deepEqual(d.apps[0].liste, [ANLAGE.apps[0].liste[0]]);
  assert.deepEqual(standFuerApp(null), { apps: [], geraete: 0, alter_tage: 0 });
  assert.deepEqual(standFuerApp({ apps: 'x', geraete: -1, alter_tage: '30' }), { apps: [], geraete: 0, alter_tage: 0 });
  // Name fehlt: das Paket steht da; Anteil bleibt zwischen 0 und 1
  const e = standFuerApp({ apps: [{ paket: 'ch.rosenweg4303.vm', plattform: 'windows', anteil_veraltet: 7 }] }).apps[0];
  assert.equal(e.name, 'ch.rosenweg4303.vm');
  assert.equal(e.anteil_veraltet, 1);
  assert.deepEqual(e.liste, []);
});

test('server.js bindet die Route mit der Prüfung Technik/Präsident ein; die Anlage nimmt dafür das Geheimnis', () => {
  const s = fs.readFileSync(path.join(W, 'api', 'server.js'), 'utf8');
  assert.match(s, /require\('\.\/routes\/isp-apps-stand'\)\.ispAppsStandRoutes\(app, \{\s*authMiddleware, requireTechnikOrPraesident, pbxUrl: PBX_API_URL, pbxGeheimnis: \(\) => PBX_SHARED_SECRET,\s*\}\)/);
  const py = fs.readFileSync(path.join(W, 'pbx', 'api', 'app.py'), 'utf8');
  const fn = py.slice(py.indexOf('def apps_stand_liste():'), py.indexOf('@app.get("/api/pbx/apps-versionen")'));
  assert.match(fn, /if "X-PBX-Secret" in request\.headers:\s+deny = require_agi\(\)\s+else:\s+_, deny = require_admin\(\)/);
});

test('textMitGrenze: zu grosse Antworten brechen ab, bevor sie ganz gelesen sind', async () => {
  const { textMitGrenze } = require('../routes/isp-apps-stand');
  const strom = (teile) => {
    const lage = { gelesen: 0, abgebrochen: false };
    const r = {
      headers: { get: () => null },
      body: { getReader: () => ({
        read: async () => (lage.gelesen < teile.length ? { done: false, value: Buffer.from(teile[lage.gelesen++]) } : { done: true }),
        cancel: async () => { lage.abgebrochen = true; },
      }) },
      text: async () => { throw new Error('text() darf mit Strom nicht gerufen werden'); },
    };
    return { r, lage };
  };
  // passt: alle Teile zusammengesetzt (auch Umlaute über die Teilgrenze hinweg)
  const u = Buffer.from('{"a":"Zürich"}');
  const ok = strom([u.subarray(0, 8), u.subarray(8)]);
  assert.equal(await textMitGrenze(ok.r, 100), '{"a":"Zürich"}');
  // zu gross laut Content-Length: gar nicht erst lesen
  const kopf = strom(['xx']);
  kopf.r.headers = { get: (k) => (k === 'content-length' ? '101' : null) };
  await assert.rejects(textMitGrenze(kopf.r, 100), /Antwort zu gross/);
  assert.equal(kopf.lage.gelesen, 0);
  // zu gross ohne Content-Length: nach dem Teil, der die Grenze reisst, ist Schluss
  const viel = strom(['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60)]);
  await assert.rejects(textMitGrenze(viel.r, 100), /Antwort zu gross/);
  assert.equal(viel.lage.gelesen, 2);
  assert.equal(viel.lage.abgebrochen, true);
  // ohne Strom (Test-Ersatz, alte Laufzeit): Rückfall auf text(), Grenze in Bytes
  assert.equal(await textMitGrenze({ text: async () => 'kurz' }, 100), 'kurz');
  await assert.rejects(textMitGrenze({ text: async () => 'ü'.repeat(60) }, 100), /Antwort zu gross/);
});

test('Route: eine zu grosse Antwort der Anlage gibt 502 und wird nicht gemerkt', async () => {
  const { ANTWORT_MAX } = require('../routes/isp-apps-stand');
  const a = aufbauen({ antwort: { status: 200, text: 'x'.repeat(ANTWORT_MAX + 1) } });
  const res = await a.rufen();
  assert.equal(res.code, 502);
  assert.deepEqual(res.daten, { error: 'App-Versionen nicht lesbar (Telefonanlage)' });
});
