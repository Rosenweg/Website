// node --test api/test/app-ableiten.test.js — Rosenweg Anmeldung, Welle 1 (Server):
// Kind-Token je App (POST /api/apps/sitzung/ableiten), Geltungsbereich app_pfade, Kaskade beim
// Abmelden, Widerruf je App. Plan: docs/plans/rosenweg-anmeldung-sso.md 2.3 und 5.4.
// Ohne Datenbank und ohne Netz: der Pool ist eine Attrappe, die die SQL-Anweisungen aufzeichnet.
const test = require('node:test');
const assert = require('node:assert/strict');

const ak = require('../lib/appkarte');
const ap = require('../lib/apppfade');
const appregister = require('../lib/appregister');
const { anmeldung, KARTEN_ARTEN } = require('../lib/stufen');
const { appKarteRoutes, karteZugangPruefen } = require('../routes/app-karte');

const REGISTER = {
  version: 1,
  apps: {
    salz: { name: 'Rosenweg Salz', repo: 'Rosenweg/rosenweg-salz', paket: 'ch.rosenweg4303.salz', reihenfolge: 1 },
    profil: { name: 'Rosenweg Profil', repo: 'Rosenweg/rosenweg-profil', paket: 'ch.rosenweg4303.profil', reihenfolge: 2 },
  },
  katalog: {
    'ch.rosenweg4303.gallery': { repo: 'Rosenweg/gallery-rosenweg' },
    'ch.rosenweg4303.telefon': { repo: 'Rosenweg/android-sip-rosenweg' },
    'ch.rosenweg4303.debug': { repo: 'Rosenweg/rosenweg-debug' },
    'ch.rosenweg4303.clock': { repo: 'Rosenweg/clock-rosenweg' },
    'ch.rosenweg4303.phone': { repo: 'Rosenweg/phone-rosenweg' },
  },
};
const KENNUNG = 'a'.repeat(64);

// ── apppfade ────────────────────────────────────────────────────────────────

test('app_pfade: ohne Config darf eine Flutter-App /api/, eine Katalog-App (Fossify-Fork) nichts', () => {
  const r = ap.regeln(undefined);
  assert.equal(ap.erlaubt('ch.rosenweg4303.salz', 'GET', 'salz/lager', r, REGISTER), true);
  assert.equal(ap.erlaubt('ch.rosenweg4303.gallery', 'GET', 'salz/lager', r, REGISTER), false);
  assert.equal(ap.hatApiZugang('ch.rosenweg4303.gallery', r, REGISTER), false);
  assert.equal(ap.hatApiZugang('ch.rosenweg4303.telefon', r, REGISTER), false, 'auch Rosenweg Geraet');
  assert.equal(ap.hatApiZugang('ch.rosenweg4303.salz', r, REGISTER), true);
});

test('app_pfade: Config je Paket, Methoden, "*" und Pfadgrenzen', () => {
  const r = ap.regeln(JSON.stringify({
    '*': ['GET /api/auth/me'],
    'ch.rosenweg4303.salz': ['/api/salz/', 'GET,POST /api/projekte'],
    'ch.rosenweg4303.gallery': ['/api/documents/'],
  }));
  const s = 'ch.rosenweg4303.salz';
  assert.equal(ap.erlaubt(s, 'POST', 'salz/buchung', r, REGISTER), true);
  assert.equal(ap.erlaubt(s, 'GET', 'projekte', r, REGISTER), true);
  assert.equal(ap.erlaubt(s, 'DELETE', 'projekte', r, REGISTER), false, 'Methode nicht aufgefuehrt');
  assert.equal(ap.erlaubt(s, 'GET', 'projekte/5', r, REGISTER), false, 'genauer Pfad, keine Unterpfade');
  assert.equal(ap.erlaubt(s, 'GET', 'salzlager', r, REGISTER), false, 'Segmentgrenze');
  assert.equal(ap.erlaubt(s, 'GET', 'SALZ//lager/', r, REGISTER), true, 'wie Express: Gross/klein, doppelter Schraegstrich');
  assert.equal(ap.erlaubt('ch.rosenweg4303.profil', 'GET', 'auth/me', r, REGISTER), true, '"*" gilt fuer alle');
  assert.equal(ap.erlaubt('ch.rosenweg4303.profil', 'GET', 'salz/lager', r, REGISTER), false);
  // Katalog-App nur mit eigenem Eintrag; "*" gilt dort nicht
  assert.equal(ap.erlaubt('ch.rosenweg4303.gallery', 'GET', 'documents/x', r, REGISTER), true);
  assert.equal(ap.erlaubt('ch.rosenweg4303.gallery', 'GET', 'auth/me', r, REGISTER), false);
});

test('app_pfade: Rosenweg Debug (Katalog) bekommt fest nur GET /api/auth/me, Config kann sperren', () => {
  const d = 'ch.rosenweg4303.debug';
  for (const r of [ap.regeln(undefined), ap.regeln({ '*': ['/api/'] })]) {
    assert.equal(ap.hatApiZugang(d, r, REGISTER), true);
    assert.equal(ap.erlaubt(d, 'GET', 'auth/me', r, REGISTER), true);
    assert.equal(ap.erlaubt(d, 'POST', 'auth/me', r, REGISTER), false, 'nur GET');
    assert.equal(ap.erlaubt(d, 'GET', 'salz/lager', r, REGISTER), false, '"*" gilt fuer Katalog-Apps nicht');
  }
  assert.equal(ap.hatApiZugang(d, ap.regeln({ [d]: [] }), REGISTER), false, 'leerer Config-Eintrag sperrt');
  assert.equal(ap.hatApiZugang('ch.rosenweg4303.gallery', ap.regeln(undefined), REGISTER), false, 'andere Katalog-Apps unveraendert');
});

test('app_pfade: Rosenweg Uhr (Katalog) darf nur ihre App-Daten, Push und Zustellung', () => {
  const u = 'ch.rosenweg4303.clock';
  for (const r of [ap.regeln(undefined), ap.regeln({ '*': ['/api/'] })]) {
    assert.equal(ap.hatApiZugang(u, r, REGISTER), true);
    assert.equal(ap.erlaubt(u, 'GET', 'me/app-daten/ch.rosenweg4303.clock', r, REGISTER), true);
    assert.equal(ap.erlaubt(u, 'PUT', 'me/app-daten/ch.rosenweg4303.clock', r, REGISTER), true);
    assert.equal(ap.erlaubt(u, 'DELETE', 'me/app-daten/ch.rosenweg4303.clock', r, REGISTER), false);
    assert.equal(ap.erlaubt(u, 'GET', 'me/app-daten/ch.rosenweg4303.salz', r, REGISTER), false, 'fremde App-Daten nicht');
    assert.equal(ap.erlaubt(u, 'POST', 'me/push-geraete', r, REGISTER), true);
    assert.equal(ap.erlaubt(u, 'POST', 'me/zustellung', r, REGISTER), true);
    assert.equal(ap.erlaubt(u, 'GET', 'auth/me', r, REGISTER), false);
  }
});

test('app_pfade: Rosenweg Telefon (Katalog) bekommt nur GET /api/auth/me fuer die Telefonanlage', () => {
  const t = 'ch.rosenweg4303.phone';
  const r = ap.regeln(undefined);
  assert.equal(ap.erlaubt(t, 'GET', 'auth/me', r, REGISTER), true);
  assert.equal(ap.erlaubt(t, 'GET', 'me/app-daten/ch.rosenweg4303.phone', r, REGISTER), false);
});

test('app_pfade: leere Liste = kein Zugang; kaputte Config = Standard', () => {
  const leer = ap.regeln({ '*': ['/api/'], 'ch.rosenweg4303.salz': [] });
  assert.equal(ap.erlaubt('ch.rosenweg4303.salz', 'GET', 'salz/x', leer, REGISTER), true, '"*" bleibt');
  const nurLeer = ap.regeln({ 'ch.rosenweg4303.salz': [] });
  assert.equal(ap.hatApiZugang('ch.rosenweg4303.salz', nurLeer, REGISTER), false);
  assert.equal(ap.hatApiZugang('ch.rosenweg4303.profil', nurLeer, REGISTER), false, 'weder "*" noch Eintrag');
  assert.deepEqual(ap.regeln('{kaputt'), ap.STANDARD);
  assert.deepEqual(ap.regeln('[1]'), ap.STANDARD);
  assert.deepEqual(ap.regeln({ '*': 'nein' }), ap.STANDARD);
});

test('app_pfade: nie Ausweise, nie weiter ableiten oder QR ausstellen, auch wenn die Config alles erlaubt', () => {
  const r = ap.regeln({ '*': ['/api/'] });
  const s = 'ch.rosenweg4303.salz';
  for (const [m, p] of [
    ['POST', 'auth/change-password'], ['POST', 'me/tokens'], ['GET', 'me/passkeys'], ['GET', 'auth/login'],
    ['POST', 'mqtt/my-app-passwords'], ['POST', 'apps/sitzung/ableiten'], ['POST', 'apps/sitzung/erneuern'],
    ['POST', 'apps/sitzung/abmelden'], ['POST', 'apps/sitzung/zugang-entziehen'], ['POST', 'apps/qr-ausweis'],
    ['GET', 'apps/handy-code/ABCD'], ['POST', 'apps/handy-code/ABCD/bestaetigen'],
    ['DELETE', 'apps/sitzungen/ks_abc'], ['POST', 'apps/sitzungen/alle-abmelden'], ['DELETE', 'apps/sitzungen/ks_abc/apps/x'],
  ]) assert.equal(ap.erlaubt(s, m, p, r, REGISTER), false, `${m} ${p}`);
  // lesen darf die App ihre eigenen Sitzungen nicht verbieten lassen, nur aendern
  assert.equal(ap.erlaubt(s, 'GET', 'apps/sitzungen', r, REGISTER), true);
  assert.equal(ap.erlaubt(s, 'GET', 'auth/me', r, REGISTER), true);
});

// ── Pruefungen ───────────────────────────────────────────────────────────────

const begleit = (extra = {}) => ({ appKarte: { id: 'ks_' + '1'.repeat(32), app: ak.BEGLEIT_PAKET, art: 'karte' }, auth: { art: 'karte' }, ...extra });

test('Wer darf ableiten: nur die Haupt-Sitzung der Begleit-App (oder deren Konto-Anmeldung)', () => {
  assert.deepEqual(ak.ableitenErlaubtVon(begleit()), { ok: true, eltern: 'ks_' + '1'.repeat(32) });
  for (const art of ['qr', 'handy']) assert.equal(ak.ableitenErlaubtVon(begleit({ appKarte: { id: 'ks_x', app: ak.BEGLEIT_PAKET, art } })).ok, true);
  const fremd = ak.ableitenErlaubtVon({ appKarte: { id: 'ks_x', app: 'ch.rosenweg4303.salz', art: 'karte' } });
  assert.equal(fremd.ok, false); assert.equal(fremd.grund, 'keine-begleit-app');
  const kind = ak.ableitenErlaubtVon({ appKarte: { id: 'ks_x', app: ak.BEGLEIT_PAKET, art: 'abgeleitet' } });
  assert.equal(kind.ok, false); assert.equal(kind.grund, 'kind');
  for (const req of [{ pat: true }, { anlage: { ext: '2101' } }, { kartenBestaetigung: {} }, { auth: { art: 'website' } }, {}]) {
    assert.equal(ak.ableitenErlaubtVon(req).ok, false);
  }
  // Konto-Anmeldung (Authentik-Token der Apps): nur mit der Kennung der Begleit-App
  assert.deepEqual(ak.ableitenErlaubtVon({ auth: { art: 'app' }, rosenwegApp: { paket: ak.BEGLEIT_PAKET } }), { ok: true, eltern: null });
  assert.equal(ak.ableitenErlaubtVon({ auth: { art: 'app' }, rosenwegApp: { paket: 'ch.rosenweg4303.salz' } }).ok, false);
  assert.equal(ak.ableitenErlaubtVon({ auth: { art: 'app' } }).ok, false);
});

test('Ableiten-Anfrage: Paket aus ch.rosenweg4303.*, bekannt, mit API-Zugang', () => {
  const opt = { register: REGISTER, hatApiZugang: (p) => ap.hatApiZugang(p, ap.STANDARD, REGISTER) };
  assert.deepEqual(ak.ableitenPruefen({ app: 'ch.rosenweg4303.Salz' }, opt), { ok: true, paket: 'ch.rosenweg4303.salz', kennung: null });
  assert.equal(ak.ableitenPruefen({ app: 'ch.rosenweg4303.salz', geraet_kennung: KENNUNG.toUpperCase() }, opt).kennung, KENNUNG);
  const grund = (b) => { const p = ak.ableitenPruefen(b, opt); return p.ok ? 'ok' : `${p.status} ${p.grund}`; };
  assert.equal(grund({ app: 'com.example.fremd' }), '400 app-ungueltig');
  assert.equal(grund({ app: 'ch.rosenweg4303.salz/../x' }), '400 app-ungueltig');
  assert.equal(grund({}), '400 app-ungueltig');
  assert.equal(grund(null), '400 app-ungueltig');
  assert.equal(grund({ app: ak.BEGLEIT_PAKET }), '400 app-ungueltig');
  assert.equal(grund({ app: 'ch.rosenweg4303.erfunden' }), '404 app-unbekannt');
  assert.equal(grund({ app: 'ch.rosenweg4303.gallery' }), '403 kein-api-zugang');
  assert.equal(grund({ app: 'ch.rosenweg4303.salz', geraet_kennung: 'kurz' }), '400 geraet-ungueltig');
});

test('Ratenbegrenzung je Person: Fenster gleitet, Personen getrennt', () => {
  const b = ak.ratenBremse({ max: 3, fensterMs: 1000 });
  assert.equal(b.pruefen('a@x.ch', 0), true);
  assert.equal(b.pruefen('A@x.ch', 100), true, 'Gross/klein egal');
  assert.equal(b.pruefen('a@x.ch', 200), true);
  assert.equal(b.pruefen('a@x.ch', 300), false);
  assert.equal(b.pruefen('b@x.ch', 300), true);
  assert.equal(b.pruefen('a@x.ch', 1001), true, 'das erste ist aus dem Fenster');
});

test('Kind-Token zaehlt als Karten-Ausweis (Stufe karte, Admin-Aktionen bestaetigen)', () => {
  assert.equal(anmeldung('abgeleitet').stufe, 'karte');
  assert.ok(KARTEN_ARTEN.has('abgeleitet'));
});

test('App-Register kennt nur_privat (Ja/Nein) bei apps und katalog', () => {
  const ok = JSON.parse(JSON.stringify(REGISTER));
  ok.apps.salz.nur_privat = true; ok.katalog['ch.rosenweg4303.gallery'].nur_privat = false;
  assert.deepEqual(appregister.pruefen(ok), []);
  ok.apps.profil.nur_privat = 'ja';
  assert.match(appregister.pruefen(ok).join(';'), /apps\.profil: nur_privat ist kein Ja\/Nein/);
  const k = JSON.parse(JSON.stringify(REGISTER)); k.katalog['ch.rosenweg4303.gallery'].nur_privat = 1;
  assert.match(appregister.pruefen(k).join(';'), /katalog\.ch\.rosenweg4303\.gallery: nur_privat/);
});

// ── Routen mit Attrappen ─────────────────────────────────────────────────────

/** appKarteRoutes mit aufgezeichneten Routen und einem Pool, dessen Antworten der Test je Anweisung vorgibt. */
function dienst(antwort) {
  const routen = {}, anfragen = [], protokoll = [];
  const reg = (m) => (pfad, ...h) => { routen[`${m} ${pfad}`] = h[h.length - 1]; };
  const app = { get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE') };
  const pool = {
    async query(sql, params) {
      anfragen.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      const a = antwort(sql, params);
      return a || { rows: [], rowCount: 0 };
    },
  };
  const d = appKarteRoutes(app, {
    pool, authMiddleware: () => {}, requireUserLogin: () => {}, absenderIp: () => '198.51.100.7',
    loggedSendMail: async () => {}, MAIL_FROM: 'portal@example.org', karteNachschlagen: async () => ({}),
    accessKarteLive: async () => null, accessKartenBesitzerId: () => null, kartenPerson: async () => null,
    kartenProtokollieren: async (aktion, f) => { protokoll.push({ aktion, ...f }); },
    authentikUserByEmail: async () => null, karteZurAnzeige: async () => null,
  });
  return { d, routen, anfragen, protokoll };
}
function antwortObjekt() {
  const r = { code: 200, body: null, kopf: {} };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.set = (k, v) => { r.kopf[k] = v; return r; };
  return r;
}
const person = { email: 'Erika@Example.org', id: 7, name: 'Erika Muster', groups: ['bewohner'] };
const elternZeile = { id: 'ks_' + '1'.repeat(32), geraet_kennung: KENNUNG, geraet_name: 'Pixel 9', plattform: 'Android 16',
  expires_at: new Date(Date.now() + 20 * 864e5).toISOString() };

async function ableiten(x, req) {
  const res = antwortObjekt();
  await x.routen['POST /api/apps/sitzung/ableiten'](req, res);
  return res;
}

test('ableiten: neue Zeile je App mit eltern_id, 5 Minuten, Kennung des Handys, kein Schluessel', async () => {
  const x = dienst((sql) => (/FROM app_karten_sitzungen WHERE id = \$1 AND revoked_at IS NULL/.test(sql.replace(/\s+/g, ' ')) ? { rows: [elternZeile] } : null));
  const res = await ableiten(x, { ...begleit({ appKarte: { id: elternZeile.id, app: ak.BEGLEIT_PAKET, art: 'karte' } }), user: person, body: { app: 'ch.rosenweg4303.salz' } });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.match(res.body.zugang, /^rw_app_/);
  assert.equal(res.body.expires_in, 300);
  assert.equal(res.body.app, 'ch.rosenweg4303.salz');
  assert.equal(res.kopf['Cache-Control'], 'no-store');
  const ins = x.anfragen.find(a => /^INSERT INTO app_karten_sitzungen/.test(a.sql));
  assert.ok(ins, 'Zeile angelegt');
  assert.match(ins.sql, /'abgeleitet'/);
  const p = ins.params;
  assert.equal(p[1], 7); assert.equal(p[2], 'erika@example.org'); assert.equal(p[4], 'ch.rosenweg4303.salz');
  assert.equal(p[6], KENNUNG, 'Kennung der Haupt-Sitzung'); assert.equal(p[12], elternZeile.id, 'eltern_id');
  assert.equal(p[13], ak.hash(res.body.zugang), 'nur der Hash steht in der Datenbank');
  assert.ok(!JSON.stringify(x.anfragen).includes(res.body.zugang), 'Token im Klartext nie in einer Anweisung');
  // laeuft nie laenger als die Haupt-Sitzung, Zugang 5 Minuten
  assert.equal(new Date(p[11]).getTime(), new Date(elternZeile.expires_at).getTime());
  assert.ok(Math.abs(new Date(p[14]) - (Date.now() + 300e3)) < 5000);
});

test('ableiten: bestehende Zeile dieser App wird neu ausgestellt statt eine weitere anzulegen', async () => {
  const x = dienst((sql) => {
    const s = sql.replace(/\s+/g, ' ');
    if (/FROM app_karten_sitzungen WHERE id = \$1 AND revoked_at IS NULL/.test(s)) return { rows: [elternZeile] };
    if (/^UPDATE app_karten_sitzungen SET zugang_hash/.test(s)) return { rows: [{ id: 'ks_' + '2'.repeat(32) }] };
    return null;
  });
  const res = await ableiten(x, { ...begleit({ appKarte: { id: elternZeile.id, app: ak.BEGLEIT_PAKET, art: 'karte' } }), user: person, body: { app: 'ch.rosenweg4303.profil' } });
  assert.equal(res.code, 200);
  assert.equal(res.body.sitzung, 'ks_' + '2'.repeat(32));
  assert.equal(x.anfragen.some(a => /^INSERT INTO app_karten_sitzungen/.test(a.sql)), false);
  const up = x.anfragen.find(a => /^UPDATE app_karten_sitzungen SET zugang_hash/.test(a.sql));
  assert.match(up.sql, /eltern_id IS NOT DISTINCT FROM \$8/);
  assert.equal(up.params[7], elternZeile.id);
});

test('ableiten: mit dem Rosenweg-Konto (ohne Haupt-Sitzung) je Geraet eine Zeile', async () => {
  // Zwei Geraete derselben Person: die Zeile des anderen darf nicht neu ausgestellt werden,
  // sonst wird dessen Token mitten im Abgleich ungueltig (401).
  const x = dienst(() => null);
  const res = await ableiten(x, { auth: { art: 'app' }, rosenwegApp: { paket: ak.BEGLEIT_PAKET }, user: person,
    body: { app: 'ch.rosenweg4303.profil', geraet_kennung: KENNUNG } });
  assert.equal(res.code, 200);
  const up = x.anfragen.find(a => /^UPDATE app_karten_sitzungen SET zugang_hash/.test(a.sql));
  assert.match(up.sql.replace(/\s+/g, ' '), /\$8::text IS NOT NULL OR geraet_kennung = \$9/);
  assert.equal(up.params[7], null);
  assert.equal(up.params[8], KENNUNG);
  // keine Zeile fuer dieses Geraet gefunden: eine eigene anlegen
  assert.equal(x.anfragen.some(a => /^INSERT INTO app_karten_sitzungen/.test(a.sql)), true);
});

test('ableiten: Fossify-Fork, fremdes Paket, Kind-Token, Haupt-Sitzung abgelaufen, zu viele Anfragen', async () => {
  const x = dienst(() => null);
  const mit = (body, extra = {}) => ({ ...begleit(), user: person, body, ...extra });
  let r = await ableiten(x, mit({ app: 'ch.rosenweg4303.gallery' }));
  assert.equal(r.code, 403); assert.equal(r.body.grund, 'kein-api-zugang');
  r = await ableiten(x, mit({ app: 'com.example.boese' }));
  assert.equal(r.code, 400);
  r = await ableiten(x, mit({ app: 'ch.rosenweg4303.salz' }, { appKarte: { id: 'ks_x', app: 'ch.rosenweg4303.salz', art: 'karte' } }));
  assert.equal(r.code, 403); assert.equal(r.body.grund, 'keine-begleit-app');
  r = await ableiten(x, mit({ app: 'ch.rosenweg4303.salz' }, { appKarte: { id: 'ks_x', app: ak.BEGLEIT_PAKET, art: 'abgeleitet' } }));
  assert.equal(r.code, 403); assert.equal(r.body.grund, 'kind');
  r = await ableiten(x, mit({ app: 'ch.rosenweg4303.salz' }));   // Pool findet die Haupt-Sitzung nicht (widerrufen/abgelaufen)
  assert.equal(r.code, 401); assert.equal(r.body.grund, 'abgelaufen');
  assert.equal(x.anfragen.some(a => /^INSERT/.test(a.sql)), false, 'nichts ausgestellt');
  // Bremse: nach 240 Aufrufen in 10 Minuten 429
  const y = dienst((sql) => (/WHERE id = \$1 AND revoked_at IS NULL/.test(sql.replace(/\s+/g, ' ')) ? { rows: [elternZeile] } : null));
  let letzte;
  for (let i = 0; i < 241; i++) letzte = await ableiten(y, { ...begleit(), user: { ...person, email: 'viel@example.org' }, body: { app: 'ch.rosenweg4303.salz' } });
  assert.equal(letzte.code, 429);
});

test('ableiten ueber die Konto-Anmeldung: ohne Eltern-Zeile, Zeile laeuft nur 5 Minuten', async () => {
  const x = dienst(() => null);
  const res = await ableiten(x, { auth: { art: 'app' }, rosenwegApp: { paket: ak.BEGLEIT_PAKET }, user: person,
    body: { app: 'ch.rosenweg4303.salz', geraet_kennung: KENNUNG } });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  const ins = x.anfragen.find(a => /^INSERT INTO app_karten_sitzungen/.test(a.sql));
  assert.equal(ins.params[12], null, 'keine eltern_id');
  assert.equal(ins.params[6], KENNUNG);
  assert.ok(Math.abs(new Date(ins.params[11]) - (Date.now() + 300e3)) < 5000, 'expires_at = Zugang');
});

test('Kaskade: Haupt-Sitzung widerrufen meldet die Kind-Token mit ab (Abmelden der Begleit-App)', async () => {
  const eltern = 'ks_' + '1'.repeat(32);
  const x = dienst((sql) => (/^UPDATE app_karten_sitzungen SET revoked_at .* RETURNING id, email, app_name/.test(sql.replace(/\s+/g, ' '))
    ? { rows: [{ id: eltern, email: 'erika@example.org', app_name: 'Rosenweg Anmeldung', geraet_name: 'Pixel 9' }] } : null));
  const res = antwortObjekt();
  await x.routen['POST /api/apps/sitzung/abmelden']({ appKarte: { id: eltern, app: ak.BEGLEIT_PAKET, art: 'karte' }, user: person }, res);
  assert.equal(res.body.ok, true);
  const k = x.anfragen.find(a => /eltern_id = ANY\(\$1\)/.test(a.sql));
  assert.ok(k, 'Kinder abgemeldet');
  assert.deepEqual(k.params[0], [eltern]);
  assert.match(k.params[2], /Haupt-Sitzung abgemeldet/);
});

test('Kaskade: Karte entzogen und "alle abmelden" nehmen die Kind-Token mit', async () => {
  const eltern = 'ks_' + '1'.repeat(32);
  const x = dienst((sql) => (/RETURNING id, email/.test(sql)
    ? { rows: [{ id: eltern, email: 'erika@example.org', name: 'Erika', app: ak.BEGLEIT_PAKET, app_name: 'Rosenweg Anmeldung', geraet_name: 'Pixel 9', art: 'karte', karte_anzeige: '0042' }] } : null));
  assert.equal(await x.d.karteEntzogen({ token: 'tok-1', anzeige: '0042' }, { durch: 'tina@example.org' }), 1);
  assert.ok(x.anfragen.some(a => /eltern_id = ANY\(\$1\)/.test(a.sql) && a.params[0][0] === eltern), 'Entzug: Kinder');
  const y = dienst((sql) => (/RETURNING id, email, app_name/.test(sql) ? { rows: [{ id: eltern, email: 'erika@example.org', app_name: 'x', geraet_name: 'y' }] } : null));
  const res = antwortObjekt();
  await y.routen['POST /api/apps/sitzungen/alle-abmelden']({ user: { ...person, groups: [] }, body: {} }, res);
  assert.equal(res.body.abgemeldet, 1);
  assert.ok(y.anfragen.some(a => /eltern_id = ANY\(\$1\)/.test(a.sql)), 'alle abmelden: Kinder');
});

test('Widerruf je App: Begleit-App und Portal, nur Kinder unter der Haupt-Sitzung, Person nur eigene', async () => {
  const eltern = 'ks_' + '1'.repeat(32);
  const zeile = { id: 'ks_' + '3'.repeat(32), email: 'erika@example.org', app_name: 'Rosenweg Salz', geraet_name: 'Pixel 9' };
  const elternRow = (sql) => (/SELECT email FROM app_karten_sitzungen WHERE id = \$1 AND art <> 'abgeleitet'/.test(sql) ? { rows: [{ email: 'erika@example.org' }] } : null);
  const x = dienst((sql) => (/RETURNING id, email, app_name/.test(sql) ? { rows: [zeile] } : elternRow(sql)));
  let res = antwortObjekt();
  await x.routen['POST /api/apps/sitzung/zugang-entziehen']({ ...begleit({ appKarte: { id: eltern, app: ak.BEGLEIT_PAKET, art: 'karte' } }), user: person, body: { app: 'ch.rosenweg4303.salz' } }, res);
  assert.deepEqual(res.body, { ok: true, entzogen: 1 });
  const a = x.anfragen.find(q => /art = 'abgeleitet' AND eltern_id = \$1 AND app = \$2/.test(q.sql));
  assert.deepEqual(a.params.slice(0, 2), [eltern, 'ch.rosenweg4303.salz']);
  // eine andere App darf das nicht
  res = antwortObjekt();
  await x.routen['POST /api/apps/sitzung/zugang-entziehen']({ appKarte: { id: 'ks_x', app: 'ch.rosenweg4303.salz', art: 'karte' }, user: person, body: { app: 'ch.rosenweg4303.salz' } }, res);
  assert.equal(res.code, 403);
  // Portal: Person nur eigene (Bedingung auf die E-Mail), Technik jede
  const route = x.routen['DELETE /api/apps/sitzungen/:id/apps/:app'];
  res = antwortObjekt();
  await route({ params: { id: eltern, app: 'ch.rosenweg4303.salz' }, user: { ...person, groups: ['bewohner'] } }, res);
  assert.equal(res.body.ok, true);
  assert.ok(x.anfragen.some(q => /SELECT email FROM app_karten_sitzungen WHERE id = \$1 AND art <> 'abgeleitet'/.test(q.sql)), 'Person: Besitz der Haupt-Sitzung geprueft');
  res = antwortObjekt();
  await route({ params: { id: eltern, app: 'ch.rosenweg4303.salz' }, user: { ...person, email: 'fremd@example.org' } }, res);
  assert.equal(res.code, 404, 'fremde Sitzung');
  const z = dienst((sql) => (/RETURNING id, email, app_name/.test(sql) ? { rows: [zeile] } : elternRow(sql)));
  await z.routen['DELETE /api/apps/sitzungen/:id/apps/:app']({ params: { id: eltern, app: 'ch.rosenweg4303.salz' }, user: { ...person, groups: ['Technik'] } }, antwortObjekt());
  assert.ok(z.anfragen.some(q => /eltern_id = \$1 AND app = \$2 RETURNING/.test(q.sql)), 'Technik: ohne E-Mail-Bedingung');
  res = antwortObjekt();
  await route({ params: { id: 'kaputt', app: 'ch.rosenweg4303.salz' }, user: person }, res);
  assert.equal(res.code, 400);
  res = antwortObjekt();
  await route({ params: { id: eltern, app: 'com.fremd.app' }, user: person }, res);
  assert.equal(res.code, 400);
});

test('Kind-Token pruefen: nur solange die Haupt-Sitzung gilt, mit Paket und Haupt-Sitzung in der Anfrage', async () => {
  let sql, params;
  const pool = { async query(s, p) {
    if (!sql) { sql = s.replace(/\s+/g, ' '); params = p; }
    return { rows: [{ id: 'ks_' + '3'.repeat(32), app: 'ch.rosenweg4303.salz', art: 'abgeleitet', eltern_id: 'ks_' + '1'.repeat(32),
      groups_json: '["bewohner"]', app_name: 'Rosenweg Salz', geraet_name: 'Pixel 9', user_id: 7, email: 'erika@example.org', name: 'Erika' }] };
  } };
  const k = await karteZugangPruefen(pool, 'rw_app_' + 'x'.repeat(43), '198.51.100.7', { methode: 'GET', pfad: 'salz/x' });
  assert.match(sql, /LEFT JOIN app_karten_sitzungen e ON e\.id = s\.eltern_id/);
  assert.match(sql, /s\.eltern_id IS NULL OR \(e\.id IS NOT NULL AND e\.revoked_at IS NULL AND e\.expires_at > NOW\(\)\)/);
  assert.equal(k.sitzung.art, 'abgeleitet');
  assert.equal(k.sitzung.eltern_id, 'ks_' + '1'.repeat(32));
  assert.equal(k.user.auth_source, 'app-abgeleitet');
  assert.equal(k.user.role, 'bewohner');
  assert.equal(params[0], ak.hash('rw_app_' + 'x'.repeat(43)));
});

// ── Sicherheitsbefunde (Pruefung von PR 276) ─────────────────────────────────

const kindZeile = (extra = {}) => ({ id: 'ks_' + '3'.repeat(32), app: 'ch.rosenweg4303.salz', art: 'abgeleitet', eltern_id: 'ks_' + '1'.repeat(32),
  groups_json: '["bewohner","Technik","praesident"]', app_name: 'Rosenweg Salz', geraet_name: 'Pixel 9', user_id: 7,
  email: 'erika@example.org', name: 'Erika', ...extra });
const poolMit = (zeile) => ({ async query(sql) { return /^SELECT s\.id/.test(sql.replace(/\s+/g, ' ')) ? { rows: [zeile] } : { rows: [] }; } });
const TOKEN = 'rw_app_' + 'x'.repeat(43);

test('Befund 1: karteZugangPruefen ist die eine Stelle fuer app_pfade; ohne Anfrage wird ein Kind-Token nicht angenommen', async () => {
  const pool = poolMit(kindZeile());
  assert.equal(await karteZugangPruefen(pool, TOKEN, '198.51.100.7'), null, 'ohne anfrage: nie');
  const gesperrt = await karteZugangPruefen(pool, TOKEN, '198.51.100.7', { methode: 'POST', pfad: 'apps/sitzung/ableiten' });
  assert.deepEqual(gesperrt, { gesperrt: 'app-pfade' });
  assert.deepEqual(await karteZugangPruefen(pool, TOKEN, '198.51.100.7', { methode: 'POST', pfad: 'auth/change-password' }), { gesperrt: 'app-pfade' });
  const ok = await karteZugangPruefen(pool, TOKEN, '198.51.100.7', { methode: 'GET', pfad: 'salz/lager' });
  assert.equal(ok.sitzung.art, 'abgeleitet');
  // Karten-Sitzungen (Haupt-Zugang) brauchen keine Anfrage
  const haupt = await karteZugangPruefen(poolMit(kindZeile({ art: 'karte', eltern_id: null, app: ak.BEGLEIT_PAKET })), TOKEN, '198.51.100.7');
  assert.equal(haupt.sitzung.art, 'karte');
});

test('Befund 1: authMiddleware und app-tunnel reichen die Anfrage durch, keine Stelle prueft rw_app_ ohne sie', () => {
  const fs = require('node:fs'), path = require('node:path');
  const lies = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const f of ['middleware/auth.js', 'routes/app-tunnel.js', 'routes/app-problem.js']) {
    const src = lies(f);
    const aufrufe = src.match(/karteZugangPruefen\(/g) || [];
    const mit = src.match(/karteZugangPruefen\(pool, token, absenderIp\(req\),\s*\{ methode/g) || [];
    assert.ok(aufrufe.length >= 1 && aufrufe.length === mit.length, `${f}: jeder Aufruf mit Anfrage`);
    assert.match(src, /k\.gesperrt/, `${f} antwortet 403`);
  }
  // alle Nutzer im ganzen api/-Baum
  const alle = [];
  const gehe = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) {
    if (n.name === 'node_modules' || n.name === 'test') continue;
    const p = path.join(d, n.name);
    if (n.isDirectory()) gehe(p); else if (n.name.endsWith('.js') && /karteZugangPruefen\(/.test(fs.readFileSync(p, 'utf8'))) alle.push(n.name);
  } };
  gehe(path.join(__dirname, '..'));
  assert.deepEqual(alle.sort(), ['app-karte.js', 'app-problem.js', 'app-tunnel.js', 'auth.js'], 'neue Nutzer bitte hier aufnehmen und app_pfade pruefen');
});

test('Befund 2: Kind-Token ist nie Admin (Rolle, Gruppen), /auth/me nennt Art und Paket', async () => {
  // Paket ausserhalb von APP_ADMIN (Salz steht in der Standardliste, siehe naechsten Test)
  const k = await karteZugangPruefen(poolMit(kindZeile({ app: 'ch.rosenweg4303.energie' })), TOKEN, '198.51.100.7', { methode: 'GET', pfad: 'auth/me' });
  assert.equal(k.user.role, 'bewohner');
  assert.equal(k.user.isAdmin, false);
  assert.deepEqual(k.user.groups, ['bewohner']);
  const fs = require('node:fs'), path = require('node:path');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /auth_art: 'abgeleitet', app_paket: req\.appKarte\.app/);
  assert.match(srv, /const kindToken = req\.appKarte\?\.art === 'abgeleitet';/);
});

test('APP_ADMIN (Entscheid 20.12.2026): Admin-Apps behalten die Gruppen der Person, nie mehr', async () => {
  assert.equal(ap.adminErlaubt('ch.rosenweg4303.salz'), true);
  assert.equal(ap.adminErlaubt('ch.rosenweg4303.energie'), false);
  // Rosenweg ISP: der Technik-Bereich der App braucht die Gruppen der Person (Meldung 24.12.2026)
  assert.equal(ap.adminErlaubt('ch.rosenweg4303.internet'), true);
  assert.equal(ap.adminErlaubt('ch.rosenweg4303.internet', '[]'), false, 'APP_ADMIN ersetzt die Standardliste');
  assert.equal(ap.adminErlaubt('ch.rosenweg4303.energie', '["ch.rosenweg4303.energie"]'), true);
  assert.equal(ap.adminErlaubt('ch.rosenweg4303.salz', '[]'), false, 'leere Liste: keine');
  assert.equal(ap.adminErlaubt('ch.rosenweg4303.salz', 'kaputt'), true, 'kaputte Config: Standard');
  assert.equal(ap.adminErlaubt('', '[""]'), false);
  const admin = await karteZugangPruefen(poolMit(kindZeile()), TOKEN, '198.51.100.7', { methode: 'GET', pfad: 'auth/me' });
  assert.equal(admin.user.role, 'admin');
  assert.deepEqual(admin.user.groups, ['bewohner', 'Technik', 'praesident']);
  const bewohner = await karteZugangPruefen(poolMit(kindZeile({ groups_json: '["bewohner"]' })), TOKEN, '198.51.100.7', { methode: 'GET', pfad: 'auth/me' });
  assert.equal(bewohner.user.role, 'bewohner', 'Bewohner bleibt Bewohner, auch in einer Admin-App');
  const fs = require('node:fs'), path = require('node:path');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /kind_admin: true/);
});

test('Befund 3: Zugang entziehen sperrt, /ableiten gibt 403 bis zum ausdruecklichen Wiederzulassen', async () => {
  const eltern = 'ks_' + '1'.repeat(32);
  const sperren = new Set();
  const x = dienst((sql, p) => {
    const s = sql.replace(/\s+/g, ' ');
    if (/^INSERT INTO app_zugang_sperren/.test(s)) { sperren.add(p[0] + '|' + p[1]); return { rows: [], rowCount: 1 }; }
    if (/^DELETE FROM app_zugang_sperren WHERE eltern_key/.test(s)) { const n = sperren.delete(p[0] + '|' + p[1]); return { rows: [], rowCount: n ? 1 : 0 }; }
    if (/^SELECT 1 FROM app_zugang_sperren/.test(s)) return { rows: [], rowCount: sperren.has(p[0] + '|' + p[1]) ? 1 : 0 };
    if (/FROM app_karten_sitzungen WHERE id = \$1 AND revoked_at IS NULL/.test(s)) return { rows: [elternZeile] };
    if (/SELECT email FROM app_karten_sitzungen WHERE id = \$1 AND art <> 'abgeleitet'/.test(s)) return { rows: [{ email: 'erika@example.org' }] };
    if (/RETURNING id, email, app_name/.test(s)) return { rows: [{ id: 'ks_k', email: 'erika@example.org', app_name: 'Rosenweg Salz', geraet_name: 'Pixel' }] };
    return null;
  });
  const haupt = { appKarte: { id: elternZeile.id, app: ak.BEGLEIT_PAKET, art: 'karte' }, auth: { art: 'karte' }, user: person };
  const salz = 'ch.rosenweg4303.salz';
  assert.equal((await ableiten(x, { ...haupt, body: { app: salz } })).code, 200);
  // entziehen in der Begleit-App
  let res = antwortObjekt();
  await x.routen['POST /api/apps/sitzung/zugang-entziehen']({ ...haupt, body: { app: salz } }, res);
  assert.equal(res.body.ok, true);
  assert.ok(sperren.has(eltern + '|' + salz), 'Sperre je Haupt-Sitzung und App');
  let r = await ableiten(x, { ...haupt, body: { app: salz } });
  assert.equal(r.code, 403); assert.equal(r.body.grund, 'zugang-entzogen');
  // andere App bleibt moeglich
  assert.equal((await ableiten(x, { ...haupt, body: { app: 'ch.rosenweg4303.profil' } })).code, 200);
  // wieder zulassen
  res = antwortObjekt();
  await x.routen['POST /api/apps/sitzung/zugang-zulassen']({ ...haupt, body: { app: salz } }, res);
  assert.deepEqual(res.body, { ok: true, zugelassen: 1 });
  assert.equal((await ableiten(x, { ...haupt, body: { app: salz } })).code, 200);
  // Portal: entziehen sperrt ebenfalls, zulassen hebt auf; fremde Person: 404
  res = antwortObjekt();
  await x.routen['DELETE /api/apps/sitzungen/:id/apps/:app']({ params: { id: eltern, app: salz }, user: person }, res);
  assert.equal(res.body.gesperrt, true);
  assert.equal((await ableiten(x, { ...haupt, body: { app: salz } })).code, 403);
  res = antwortObjekt();
  await x.routen['POST /api/apps/sitzungen/:id/apps/:app/zulassen']({ params: { id: eltern, app: salz }, user: person }, res);
  assert.equal(res.body.zugelassen, 1);
  assert.equal((await ableiten(x, { ...haupt, body: { app: salz } })).code, 200);
  res = antwortObjekt();
  await x.routen['POST /api/apps/sitzungen/:id/apps/:app/zulassen']({ params: { id: eltern, app: salz }, user: { ...person, email: 'fremd@example.org' } }, res);
  assert.equal(res.code, 404);
});

test('Befund 3: Konto-Anmeldung ohne Eltern-Zeile sperrt je Person und App', async () => {
  const sperren = new Set();
  const x = dienst((sql, p) => {
    const s = sql.replace(/\s+/g, ' ');
    if (/^INSERT INTO app_zugang_sperren/.test(s)) { sperren.add(p[0] + '|' + p[1]); return { rows: [], rowCount: 1 }; }
    if (/^SELECT 1 FROM app_zugang_sperren/.test(s)) return { rows: [], rowCount: sperren.has(p[0] + '|' + p[1]) ? 1 : 0 };
    return null;
  });
  const req = { auth: { art: 'app' }, rosenwegApp: { paket: ak.BEGLEIT_PAKET }, user: person };
  await x.routen['POST /api/apps/sitzung/zugang-entziehen']({ ...req, body: { app: 'ch.rosenweg4303.salz' } }, antwortObjekt());
  assert.ok(sperren.has('konto:erika@example.org|ch.rosenweg4303.salz'));
  assert.equal((await ableiten(x, { ...req, body: { app: 'ch.rosenweg4303.salz' } })).code, 403);
});

test('app_pfade sperrt Wiederzulassen und Entziehen fuer Kind-Token', () => {
  const r = ap.regeln({ '*': ['/api/'] });
  const s = 'ch.rosenweg4303.salz';
  assert.equal(ap.erlaubt(s, 'POST', 'apps/sitzung/zugang-zulassen', r, REGISTER), false);
  assert.equal(ap.erlaubt(s, 'POST', 'apps/sitzungen/ks_x/apps/ch.rosenweg4303.salz/zulassen', r, REGISTER), false);
});

test('Sperren verfallen nicht nach Alter: nur die einer toten Haupt-Sitzung werden aufgeraeumt, konto:-Sperren nie', async () => {
  const x = dienst(() => ({ rows: [], rowCount: 1 }));
  assert.equal(await x.d.sperrenAufraeumen(), 1);
  const q = x.anfragen.find(a => /^DELETE FROM app_zugang_sperren/.test(a.sql)).sql;
  assert.doesNotMatch(q, /INTERVAL|created_at/, 'kein Alterskriterium, auch eine 90 Tage alte Sperre einer gueltigen Haupt-Sitzung bleibt');
  assert.match(q, /s\.eltern_key NOT LIKE 'konto:%'/);
  assert.match(q, /NOT EXISTS \(SELECT 1 FROM app_karten_sitzungen e WHERE e\.id = s\.eltern_key AND e\.revoked_at IS NULL AND e\.expires_at > NOW\(\)\)/);
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'routes', 'app-karte.js'), 'utf8');
  assert.doesNotMatch(src, /DELETE FROM app_zugang_sperren WHERE created_at/);
});
