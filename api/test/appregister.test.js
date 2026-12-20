// node --test api/test/appregister.test.js — App-Register (apps-register.json,
// lib/appregister.js) und App-Kennung (X-Rosenweg-App, lib/appkennung.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const reg = require('../lib/appregister');
const { appKennung, merken } = require('../lib/appkennung');
const ak = require('../lib/appkarte');

const WURZEL = path.join(__dirname, '..', '..');
const DATEI = path.join(WURZEL, 'apps-register.json');
const daten = JSON.parse(fs.readFileSync(DATEI, 'utf8'));

test('apps-register.json ist gueltig und kennt die bisherigen Apps', () => {
  assert.deepEqual(reg.pruefen(daten), []);
  for (const k of ['vm', 'salz', 'kiosk', 'profil', 'zutritt', 'mein-telefon', 'reparatur']) assert.ok(daten.apps[k], k);
  assert.equal(daten.apps.salz.paket, 'ch.rosenweg4303.salz');
  assert.equal(Object.keys(daten.katalog).length >= 16, true);
  assert.equal(daten.katalog['ch.rosenweg4303.telefon'].nicht_oeffentlich, true);
  // Rosenweg Karten ist in Rosenweg Zutritt aufgegangen (Stefan 27.11.2026): eigenes Paket,
  // Karten weder unter apps noch im Katalog, sondern unter aufgegeben
  assert.equal(daten.apps.zutritt.paket, 'ch.rosenweg4303.zutritt');
  assert.equal(daten.apps.zutritt.repo, 'Rosenweg/rosenweg-zutritt');
  assert.equal(daten.apps.zutritt.technik, true);
  assert.equal(daten.apps.karten, undefined);
  assert.equal(daten.katalog['ch.rosenweg4303.karten'], undefined);
  assert.equal(daten.aufgegeben['ch.rosenweg4303.karten'].ersetzt_durch, 'ch.rosenweg4303.zutritt');
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.zutritt.logo.split('?')[0])));
  assert.equal(daten.apps.reparatur.paket, 'ch.rosenweg4303.reparatur');
  assert.equal(daten.apps.reparatur.technik, false);
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.reparatur.logo.split('?')[0])));
  assert.ok(!fs.existsSync(path.join(WURZEL, 'img', 'apps', 'rosenweg-karten.png')));
  // Rosenweg Waschkueche (Welle 1): Bewohner-App, nicht in der Technik-Gruppe
  assert.equal(daten.apps.waschkueche.paket, 'ch.rosenweg4303.waschkueche');
  assert.equal(daten.apps.waschkueche.repo, 'Rosenweg/rosenweg-waschkueche');
  assert.ok(!daten.apps.waschkueche.technik);
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.waschkueche.logo)));
  // Rosenweg Termine (Welle 2): Bewohner-App, Logo mit Cache-Marke
  assert.equal(daten.apps.termine.paket, 'ch.rosenweg4303.termine');
  assert.equal(daten.apps.termine.repo, 'Rosenweg/rosenweg-termine');
  assert.ok(!daten.apps.termine.technik);
  assert.equal(daten.apps.termine.logo, '/img/apps/rosenweg-termine.png?v=20261128');
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.termine.logo.split('?')[0])));
  // Rosenweg Vollmachten (Flutter, 28.11.2026)
  assert.equal(daten.apps.vollmachten.paket, 'ch.rosenweg4303.vollmachten');
  assert.equal(daten.apps.vollmachten.repo, 'Rosenweg/rosenweg-vollmachten');
  assert.ok(!daten.apps.vollmachten.technik);
  assert.equal(daten.apps.vollmachten.logo, '/img/apps/rosenweg-vollmachten.png?v=20261128');
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.vollmachten.logo.split('?')[0])));
  // Rosenweg ZEV (Flutter, 28.11.2026)
  assert.equal(daten.apps.zev.paket, 'ch.rosenweg4303.zev');
  assert.equal(daten.apps.zev.repo, 'Rosenweg/rosenweg-zev');
  assert.ok(!daten.apps.zev.technik);
  assert.equal(daten.apps.zev.logo, '/img/apps/rosenweg-zev.png?v=20261128');
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.zev.logo.split('?')[0])));
  // Rosenweg Wetter (Welle 2): Bewohner-App, Logo mit Cache-Zusatz ?v=
  assert.equal(daten.apps.wetter.paket, 'ch.rosenweg4303.wetter');
  assert.equal(daten.apps.wetter.repo, 'Rosenweg/rosenweg-wetter');
  assert.ok(!daten.apps.wetter.technik);
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.wetter.logo.split('?')[0])));
  // Rosenweg Energie (Flutter, 28.11.2026)
  assert.equal(daten.apps.energie.paket, 'ch.rosenweg4303.energie');
  assert.equal(daten.apps.energie.repo, 'Rosenweg/rosenweg-energie');
  assert.ok(!daten.apps.energie.technik);
  assert.equal(daten.apps.energie.logo, '/img/apps/rosenweg-energie.png?v=20261128');
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.energie.logo.split('?')[0])));
  // Rosenweg Anlagen (Flutter, 03.12.2026): Kern-API /api/anlagen, Kind-Token mit dem Standard von app_pfade
  assert.equal(daten.apps.anlagen.paket, 'ch.rosenweg4303.anlagen');
  assert.equal(daten.apps.anlagen.repo, 'Rosenweg/rosenweg-anlagen');
  assert.ok(!daten.apps.anlagen.technik);
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.anlagen.logo.split('?')[0])));
  assert.ok(require('../lib/apppfade').erlaubt('ch.rosenweg4303.anlagen', 'GET', 'anlagen/solar-r9/live'));
  assert.ok(require('../lib/apppfade').erlaubt('ch.rosenweg4303.anlagen', 'POST', 'anlagen/heizung-r9/schalten'));
  // Rosenweg Unterlagen (Flutter, 28.11.2026)
  assert.equal(daten.apps.unterlagen.paket, 'ch.rosenweg4303.unterlagen');
  assert.equal(daten.apps.unterlagen.repo, 'Rosenweg/rosenweg-unterlagen');
  assert.ok(!daten.apps.unterlagen.technik);
  assert.equal(daten.apps.unterlagen.logo, '/img/apps/rosenweg-unterlagen.png?v=20261128');
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.unterlagen.logo.split('?')[0])));
  // Rosenweg Projekte (Flutter, 28.11.2026)
  assert.equal(daten.apps.projekte.paket, 'ch.rosenweg4303.projekte');
  assert.equal(daten.apps.projekte.repo, 'Rosenweg/rosenweg-projekte');
  assert.ok(!daten.apps.projekte.technik);
  assert.equal(daten.apps.projekte.logo, '/img/apps/rosenweg-projekte.png?v=20261128');
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.projekte.logo.split('?')[0])));
  // Rosenweg Internet: nur Bewohner, keine Verwaltung (Welle 4), also nie 'technik'
  assert.equal(daten.apps.internet.paket, 'ch.rosenweg4303.internet');
  assert.equal(daten.apps.internet.repo, 'Rosenweg/rosenweg-internet');
  assert.ok(!daten.apps.internet.technik);
  assert.equal(daten.apps.internet.logo, '/img/apps/rosenweg-internet.png?v=20261128');
  assert.ok(fs.existsSync(path.join(WURZEL, daten.apps.internet.logo.split('?')[0])));
});

test('pruefen findet Fehler', () => {
  const kopie = () => JSON.parse(JSON.stringify(daten));
  let d = kopie(); d.apps.neu = { ...d.apps.salz };            // gleiches Paket und Repo
  assert.match(reg.pruefen(d).join('\n'), /paket ch\.rosenweg4303\.salz doppelt/);
  d = kopie(); d.apps.vm.repo = 'fremd/repo';
  assert.match(reg.pruefen(d).join('\n'), /apps\.vm: repo ungültig/);
  d = kopie(); delete d.apps.vm.name;
  assert.match(reg.pruefen(d).join('\n'), /apps\.vm: name fehlt/);
  d = kopie(); d.katalog['Kein Paket'] = { repo: 'Rosenweg/x' };
  assert.match(reg.pruefen(d).join('\n'), /Paketname ungültig/);
  d = kopie(); d.version = 2;
  assert.match(reg.pruefen(d).join('\n'), /version/);
  assert.deepEqual(reg.pruefen(null), ['kein Objekt']);
  d = kopie(); d.aufgegeben['ch.rosenweg4303.salz'] = {};       // aufgegeben und zugleich unter apps
  assert.match(reg.pruefen(d).join('\n'), /paket ch\.rosenweg4303\.salz doppelt/);
  d = kopie(); d.aufgegeben = [];
  assert.match(reg.pruefen(d).join('\n'), /aufgegeben ist kein Objekt/);
  d = kopie(); delete d.aufgegeben;                                // freiwillig
  assert.deepEqual(reg.pruefen(d), []);
});

test('nachPaket und oeffentliche Fassung', () => {
  assert.deepEqual(reg.nachPaket('ch.rosenweg4303.salz', daten), { art: 'app', schluessel: 'salz', name: 'Rosenweg Salz', technik: false });
  assert.equal(reg.nachPaket('ch.rosenweg4303.calendar', daten).art, 'katalog');
  assert.equal(reg.nachPaket('ch.rosenweg4303.gibtsnicht', daten), null);
  const o = reg.oeffentlich(daten);
  assert.equal(o.apps.kiosk._notiz, undefined);
  assert.equal(o.apps.kiosk.name, 'Rosenweg Kiosk');
  assert.equal(o._hinweis, undefined);
  // register() liest dieselbe Datei aus dem Repo
  assert.equal(reg.register().apps.vm.paket, 'ch.rosenweg4303.vm');
});

test('X-Rosenweg-App lesen', () => {
  assert.deepEqual(appKennung('ch.rosenweg4303.salz/1.9.0'),
    { paket: 'ch.rosenweg4303.salz', version: '1.9.0', bekannt: true, text: 'ch.rosenweg4303.salz/1.9.0' });
  assert.equal(appKennung('ch.rosenweg4303.neu/0.1.0+3').bekannt, false);
  assert.equal(appKennung('CH.Rosenweg4303.Salz/2.0').paket, 'ch.rosenweg4303.salz');
  for (const falsch of [undefined, '', 'salz', 'ch.rosenweg4303.salz/', '/1.0', 'ch.rosenweg4303.salz/1 0',
    'ch.rosenweg4303.salz/<b>', 'x'.repeat(200) + '/1.0', 'ch..x/1.0']) {
    assert.equal(appKennung(falsch), null, String(falsch));
  }
  assert.equal(appKennung(['ch.rosenweg4303.vm/1.0', 'x']).paket, 'ch.rosenweg4303.vm');
});

test('Kennung merken: hoechstens einmal je Person, App, Version und Stunde', async () => {
  const anfragen = [];
  const pool = { query: async (sql, p) => { anfragen.push([sql.trim().split(/\s+/)[0], p]); return { rows: [] }; } };
  const k = appKennung('ch.rosenweg4303.salz/1.9.0');
  const t = Date.now();
  assert.equal(merken(pool, 'A@example.org', k, 'karte', t), true);
  assert.equal(merken(pool, 'a@example.org', k, 'karte', t + 1000), false);
  assert.equal(merken(pool, 'a@example.org', appKennung('ch.rosenweg4303.salz/1.9.1'), 'app', t + 1000), true);
  assert.equal(merken(pool, 'a@example.org', k, 'karte', t + 61 * 60 * 1000), true);
  assert.equal(merken(pool, '', k, 'karte', t), false);
  assert.equal(merken(pool, 'a@example.org', null, 'karte', t), false);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(anfragen.filter(a => a[0] === 'INSERT').length, 3);
});

test('Karten-Sitzung: Anzeigename aus dem Register, nicht aus der Anfrage', () => {
  const geraet = { kennung: 'a'.repeat(64), name: 'Galaxy' };
  const schluessel = require('crypto').generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const basis = { uid: '04:d4:c2:27:c2:2a:81', geraet, schluessel };
  let p = ak.anmeldungPruefen({ ...basis, app: 'ch.rosenweg4303.salz', app_name: 'Rosenweg Bank' });
  assert.equal(p.werte.appName, 'Rosenweg Salz');
  p = ak.anmeldungPruefen({ ...basis, app: 'ch.rosenweg4303.calendar', app_name: 'Rosenweg Kalender' });
  assert.equal(p.werte.appName, 'Rosenweg Kalender');    // Katalog ohne Namen: wie bisher
  p = ak.anmeldungPruefen({ ...basis, app: 'ch.example.fremd', app_name: 'Fremd' });
  assert.equal(p.werte.appName, 'Fremd');                // unbekannte App: wie bisher
});

test('PBX: Register nicht mehr im Code, Lader versteht apps-register.json', (t) => {
  const appPy = fs.readFileSync(path.join(WURZEL, 'pbx', 'api', 'app.py'), 'utf8');
  assert.doesNotMatch(appPy, /^APPS_REGISTER = \{\s*\n\s+"/m);
  assert.doesNotMatch(appPy, /^APPS_KATALOG_REPOS = \{\s*\n\s+"/m);
  assert.match(appPy, /def _apps_register_uebernehmen\(d, quelle\)/);
  const py = spawnSync('python3', ['--version']);
  if (py.status !== 0) { t.skip('python3 fehlt'); return; }
  // Den Lader aus app.py ohne Flask ausfuehren und das Ergebnis ansehen
  const code = `
import json, re, sys
src = open(sys.argv[1], encoding="utf-8").read()
i = src.index("_APP_SCHLUESSEL = re.compile"); j = src.index("def _apps_register_datei")
class L:
    def warning(self, *a): print("WARN", a, file=sys.stderr)
class A: logger = L()
g = {"re": re, "app": A(), "_APPS_REGISTER_STAND": {"zeit": 0, "quelle": "", "fehler": ""}}
exec(src[i:j], g)
ok = g["_apps_register_uebernehmen"](json.load(open(sys.argv[2], encoding="utf-8")), "test")
kaputt = g["_apps_register_uebernehmen"]({"version": 1, "apps": {"x": {"paket": "kein paket"}}, "katalog": {}}, "kaputt")
print(json.dumps({"ok": ok, "kaputt": kaputt, "register": g["APPS_REGISTER"], "repos": g["APPS_KATALOG_REPOS"],
                  "info": g["APPS_KATALOG_INFO"], "ohne": sorted(g["APPS_OEFFENTLICH_OHNE"]),
                  "aus": sorted(g["APPS_AUFGEGEBEN"])}))
`;
  const r = spawnSync('python3', ['-I', '-c', code, path.join(WURZEL, 'pbx', 'api', 'app.py'), DATEI], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const e = JSON.parse(r.stdout);
  assert.equal(e.ok, true);
  assert.equal(e.kaputt, false);                       // ungueltig: alter Stand bleibt
  assert.equal(e.register.salz.repo, 'Rosenweg/rosenweg-salz');
  assert.equal(e.register.zutritt.repo, 'Rosenweg/rosenweg-zutritt');
  assert.equal(e.register.zutritt.technik, true);
  assert.equal(e.register.karten, undefined);
  assert.equal(e.repos['Rosenweg/rosenweg-karten'], undefined);   // keine Releases mehr
  assert.deepEqual(e.aus, ['ch.rosenweg4303.karten']);
  assert.equal(e.repos['Rosenweg/calendar-rosenweg'], 'ch.rosenweg4303.calendar');
  assert.deepEqual(e.ohne, ['ch.rosenweg4303.browser', 'ch.rosenweg4303.telefon']);   // Browser: nur geteilte Telefone (20.12.2026)
  assert.equal(e.register.kiosk._notiz, undefined);
});

test('Rosenweg Anmeldung: nur_privat, Logo da, Paket und Repo wie die Begleit-App', () => {
  const a = daten.apps.anmeldung;
  assert.ok(a);
  assert.equal(a.paket, 'ch.rosenweg4303.anmeldung');
  assert.equal(a.repo, 'Rosenweg/rosenweg-anmeldung');
  assert.equal(a.nur_privat, true);
  assert.ok(fs.existsSync(path.join(WURZEL, a.logo.split('?')[0])));
  // sie steht nur unter apps, nie im Katalog der geteilten Telefone
  assert.equal(daten.katalog['ch.rosenweg4303.anmeldung'], undefined);
  assert.equal(reg.nachPaket('ch.rosenweg4303.anmeldung', daten).name, 'Rosenweg Anmeldung');
});

test('Rosenweg Messenger: eine Karte, alle Plattformen aus rosenweg-messenger-app (Flutter)', () => {
  const k = daten.katalog['ch.rosenweg4303.messages'];
  assert.equal(k.repo, 'Rosenweg/rosenweg-messenger-app');
  assert.equal(k.weitere_repos, undefined);
  assert.deepEqual(reg.pruefen(daten), []);
});

test('weitere_repos: nur Desktop-Plattformen, Repo einmalig', () => {
  // mit weitere_repos wie vor dem Umstieg auf Flutter (Desktop aus einem zweiten Repo)
  const kopie = () => {
    const d = JSON.parse(JSON.stringify(daten));
    d.katalog['ch.rosenweg4303.messages'].weitere_repos = { 'Rosenweg/rosenweg-messenger': ['linux-deb', 'macos', 'windows'] };
    return d;
  };
  let d = kopie();
  assert.deepEqual(reg.pruefen(d), []);
  d.katalog['ch.rosenweg4303.messages'].weitere_repos['Rosenweg/rosenweg-messenger'] = ['android'];
  assert.ok(reg.pruefen(d).some((f) => f.includes('Plattformen nur aus')));
  d = kopie();
  d.katalog['ch.rosenweg4303.messages'].weitere_repos['Rosenweg/rosenweg-messenger'] = [];
  assert.ok(reg.pruefen(d).length > 0);
  d = kopie();
  d.katalog['ch.rosenweg4303.messages'].weitere_repos['Rosenweg/rosenweg-messenger-app'] = ['macos'];
  assert.ok(reg.pruefen(d).length > 0);   // Hauptrepo nochmal
  d = kopie();
  d.katalog['ch.rosenweg4303.messages'].weitere_repos['Rosenweg/rosenweg-vm'] = ['macos'];
  assert.ok(reg.pruefen(d).length > 0);   // Repo gehoert schon einer anderen App
});
