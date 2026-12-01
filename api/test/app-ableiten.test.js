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
  const x = dienst((sql) => (/RETURNING id, email, app_name/.test(sql) ? { rows: [zeile] } : null));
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
  assert.ok(x.anfragen.some(q => /eltern_id = \$1 AND app = \$2 AND LOWER\(email\) = LOWER\(\$3\)/.test(q.sql)), 'Person: nur eigene');
  const z = dienst((sql) => (/RETURNING id, email, app_name/.test(sql) ? { rows: [zeile] } : null));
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
  const k = await karteZugangPruefen(pool, 'rw_app_' + 'x'.repeat(43), '198.51.100.7');
  assert.match(sql, /LEFT JOIN app_karten_sitzungen e ON e\.id = s\.eltern_id/);
  assert.match(sql, /s\.eltern_id IS NULL OR \(e\.id IS NOT NULL AND e\.revoked_at IS NULL AND e\.expires_at > NOW\(\)\)/);
  assert.equal(k.sitzung.art, 'abgeleitet');
  assert.equal(k.sitzung.eltern_id, 'ks_' + '1'.repeat(32));
  assert.equal(k.user.auth_source, 'app-abgeleitet');
  assert.equal(k.user.role, 'bewohner');
  assert.equal(params[0], ak.hash('rw_app_' + 'x'.repeat(43)));
});

test('authMiddleware: Kind-Token laeuft durch die Pfadpruefung app_pfade', () => {
  const fs = require('node:fs'), path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'middleware', 'auth.js'), 'utf8');
  const i = src.indexOf("k.sitzung.art === 'abgeleitet'");
  assert.ok(i > 0, 'Pruefung vorhanden');
  assert.ok(i > src.indexOf('karteGesperrt(req.method, vollerPfad)'), 'nach der Sperrliste');
  assert.ok(i < src.indexOf('req.user = k.user;'), 'vor dem Setzen des Benutzers');
  assert.match(src.slice(i, i + 300), /apppfade\.erlaubt\(k\.sitzung\.app, req\.method, vollerPfad\)/);
});
