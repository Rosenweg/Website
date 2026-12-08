// node --test api/test/anlagen.test.js
// Anlagen-Ansicht (lib/anlagen.js, routes/anlagen.js, anlagen.json): Gruppenfilter,
// kein Zugriff auf fremde Anlagen, nur Register-Werte werden abgefragt, Schalten
// nur Technik + nur schaltbare Werte + Protokoll, Datenschutz in den Solar-Antworten.
// Ohne Netz und ohne Datenbank: Quellen und Anmeldung sind Attrappen, es wird nie real geschaltet.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const anlagen = require('../lib/anlagen');
const { anlagenRouter } = require('../routes/anlagen');

const register = anlagen.ladeRegister();
const heizung = register.anlagen.find(a => a.id === 'heizung-r9');
const solar = register.anlagen.find(a => a.id === 'solar-r9');
const salzAnlage = register.anlagen.find(a => a.id === 'enthaertung-r9');

// ─── Anmeldung: Token = Name der Person ─────────────────────────────
const PERSONEN = {
  technik: { email: 'tina@example.ch', name: 'Tina Technik', groups: ['technik'], isAdmin: true },
  praesident: { email: 'paul@example.ch', name: 'Paul Praesident', groups: ['praesident'], isAdmin: true },
  bewohner: { email: 'bea@example.ch', name: 'Bea Bewohnerin', groups: ['r9-bewohner'], isAdmin: false },
  fremd: { email: 'fritz@example.ch', name: 'Fritz Fremd', groups: ['stweg5-bewohner'], isAdmin: false },
  salz: { email: 'sara@example.ch', name: 'Sara Salz', groups: ['salz-hauswart'], isAdmin: false },
};
function authAttrappe(req, res, next) {
  const t = String(req.headers.authorization || '').replace('Bearer ', '');
  if (!PERSONEN[t]) return res.status(401).json({ error: 'Nicht authentifiziert' });
  req.user = PERSONEN[t];
  next();
}

// ─── Quellen-Attrappe (zählt die Abfragen) ──────────────────────────
function neueApp({ holerFehler = false, salzErlaubt = (u) => u.groups.includes('salz-hauswart'), auth = authAttrappe } = {}) {
  const z = { holer: 0, geschaltet: [], protokoll: [], schalterFehler: false };
  const holer = {
    iobroker: async (a) => {
      z.holer++;
      if (holerFehler) throw new Error('ioBroker nicht erreichbar');
      const roh = {};
      for (const v of a.werte) roh[v.key] = v.typ === 'bool' ? true : v.typ === 'gas' ? 'none' : v.typ === 'text' ? 'auto' : 21.5;
      return { verbunden: true, roh };
    },
    energie: async (a) => {
      z.holer++;
      if (holerFehler) throw new Error('Collector nicht erreichbar');
      const roh = {};
      for (const v of a.werte) roh[v.key] = v.key === 'netz' ? -1500 : (v.key.startsWith('wr') ? null : 2500);
      return { verbunden: true, roh };
    },
    salz: async (a) => { z.holer++; return { verbunden: true, roh: { bestand: 7, reichweite: 3.5 }, stufe: 'warn' }; },
  };
  const live = anlagen.neuesLive({ register, holer, taktMs: 30 });
  const app = express();
  app.use('/api/anlagen', anlagenRouter({
    register, live, authMiddleware: auth, salzDarf: async (u) => salzErlaubt(u),
    protokoll: async (req, e) => { z.protokoll.push({ wer: req.user.email, ...e }); },
    schalten: async (a, key, wert) => { if (z.schalterFehler) throw new Error('aus'); z.geschaltet.push([a.id, key, wert]); },
    kartenVermerk: (req, res, next) => next(),
  }));
  return { app, z, live };
}

let server, basis, ctx;
test.before(async () => {
  ctx = neueApp();
  server = ctx.app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  basis = `http://127.0.0.1:${server.address().port}/api/anlagen`;
});
test.after(() => server.close());

const GET = (pfad, wer) => fetch(basis + pfad, { headers: wer ? { Authorization: `Bearer ${wer}` } : {} });
const POST = (pfad, wer, body) => fetch(basis + pfad, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(wer ? { Authorization: `Bearer ${wer}` } : {}) }, body: JSON.stringify(body),
});
const ids = async (wer) => (await (await GET('/', wer)).json()).anlagen.map(a => a.id).sort();

// ─── Register ───────────────────────────────────────────────────────

test('anlagen.json ist gültig und enthält die drei Anlagen der Welle 1', () => {
  assert.deepEqual(anlagen.validiere(register), []);
  assert.deepEqual(register.anlagen.map(a => a.id), ['heizung-r9', 'solar-r9', 'enthaertung-r9']);
  assert.equal(solar.gruppen, null);
  assert.deepEqual(heizung.gruppen, ['technik', 'präsident', 'praesident', 'r9-bewohner', 'r9-eigentuemer', 'stweg3-eigentuemer', 'stweg3-ausschuss']);
  assert.equal(salzAnlage.gruppen, 'salz');
});

test('Register verbietet kWh-Themen, Wohnungszähler und Schalter ausserhalb von ioBroker', () => {
  const kopie = () => JSON.parse(JSON.stringify(register));
  const mit = (f) => { const r = kopie(); f(r.anlagen.find(a => a.id === 'solar-r9')); return anlagen.validiere(r).join('|'); };
  assert.match(mit(a => { a.werte[0].topic = 'solar/energy_export_kwh'; }), /topic nicht erlaubt/);
  assert.match(mit(a => { a.werte[0].topic = 'meter/r9-eg1/power_w'; }), /topic nicht erlaubt/);
  assert.match(mit(a => { a.werte[0].topic = 'meter/r9-eg1/today_kwh'; }), /topic nicht erlaubt/);
  assert.match(mit(a => { a.werte[0].topic = 'meter/r9-keller-hobby/today_kwh'; }), /topic nicht erlaubt/);
  assert.match(mit(a => { a.werte[0].topic = 'ueberschuss/eg1/energy_kwh'; }), /topic nicht erlaubt/);
  assert.match(mit(a => { a.werte[0].topic = 'meter/r9-haupt/energy_import_kwh'; }), /topic nicht erlaubt/);
  assert.match(mit(a => { a.werte[0].schaltbar = true; }), /schaltbar nur bei iobroker/);
  const r = kopie(); r.anlagen[0].werte.find(v => v.key === 'toben').schaltbar = true;
  assert.match(anlagen.validiere(r).join('|'), /schaltbar nur bei iobroker-Schaltern/);
});

test('Solar-Register: keine Wohnungs-/Hobbyraumzähler, keine kWh je Wohnung', () => {
  for (const v of solar.werte) {
    assert.doesNotMatch(v.topic, /energy_|import|export/i, v.key);
    assert.doesNotMatch(v.topic, /^meter\/r\d+-(eg|\d?og|keller)/, v.key);
    if (/kwh/i.test(v.topic)) assert.match(v.topic, /^(solar\/today_(production|feed_in)_kwh|meter\/r9-(allgemein|heizstab)\/today_kwh)$/, v.key);
    if (v.topic.startsWith('ueberschuss/')) assert.match(v.topic, /^ueberschuss\/[a-z0-9]+(?:-[a-z0-9]+)*\/total_w$/, v.key);
  }
});

// ─── Gruppenfilter ──────────────────────────────────────────────────

test('Liste: ohne Anmeldung nur die offene Solaranlage', async () => {
  assert.deepEqual(await ids(null), ['solar-r9']);
});

test('Liste: ungültiges Token gilt als nicht angemeldet (kein 401)', async () => {
  const r = await GET('/', 'gibtsnicht');
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).anlagen.map(a => a.id), ['solar-r9']);
});

test('Liste: Bewohner R9 sieht Heizung und Solar, fremde STWEG nur Solar', async () => {
  assert.deepEqual(await ids('bewohner'), ['heizung-r9', 'solar-r9']);
  assert.deepEqual(await ids('fremd'), ['solar-r9']);
});

test('Liste: Technik und Präsident sehen alles (Enthärtung per Salz-Recht)', async () => {
  assert.deepEqual(await ids('technik'), ['enthaertung-r9', 'heizung-r9', 'solar-r9']);
  assert.deepEqual(await ids('praesident'), ['enthaertung-r9', 'heizung-r9', 'solar-r9']);
});

test('Liste: Enthärtung nur, wer im Salzvorrat buchen darf', async () => {
  assert.deepEqual(await ids('salz'), ['enthaertung-r9', 'solar-r9']);
  assert.ok(!(await ids('bewohner')).includes('enthaertung-r9'));
});

test('Liste: Kurzwerte und Status je Anlage', async () => {
  const j = await (await GET('/', 'technik')).json();
  const h = j.anlagen.find(a => a.id === 'heizung-r9');
  assert.equal(h.status, 'ok');
  assert.deepEqual(h.kurz.map(k => k.key), ['toben', 'tunten', 'heiz']);
  assert.equal(h.kurz[0].t, '21.5');
  const s = j.anlagen.find(a => a.id === 'enthaertung-r9');
  assert.equal(s.status, 'warn');
});

// ─── Kein Zugriff auf fremde Anlagen ────────────────────────────────

test('fremde Anlage: ohne Anmeldung 401, falsche Gruppe 403, unbekannt 404', async () => {
  assert.equal((await GET('/heizung-r9')).status, 401);
  assert.equal((await GET('/heizung-r9', 'fremd')).status, 403);
  assert.equal((await GET('/enthaertung-r9', 'bewohner')).status, 403);
  assert.equal((await GET('/gibtsnicht', 'technik')).status, 404);
  assert.equal((await GET('/..%2Fetc', 'technik')).status, 404);
  assert.equal((await GET('/heizung-r9/live', 'fremd')).status, 403);
  assert.equal((await GET('/heizung-r9/live')).status, 401);
});

test('Anlage: offene Solaranlage ohne Anmeldung, Register-Eintrag ohne Quell-Adressen', async () => {
  const r = await GET('/solar-r9');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.anlage.id, 'solar-r9');
  assert.ok(!/"topic"|"state"|"feld"|r9-eg|neziri/i.test(JSON.stringify(j)));
  const h = await (await GET('/heizung-r9', 'technik')).json();
  assert.ok(!/"state"|shelly|mqtt\.0|0_userdata/i.test(JSON.stringify(h)), 'keine State-IDs an die Seite');
  assert.match(h.anlage.technik_link, /heizung\.rosenweg9\.ch/);
  const b = await (await GET('/heizung-r9', 'bewohner')).json();
  assert.equal(b.anlage.technik_link, null, 'Technik-HMI nur für die Technik');
});

// ─── Nur Register-States ────────────────────────────────────────────

test('ioBroker: nur States aus dem Register werden abgefragt', async () => {
  const urls = [];
  const fetchFn = async (url) => { urls.push(url); return { ok: true, json: async () => [{ id: heizung.werte[0].state, val: 61.4 }, { id: 'system.adapter.admin.0.alive', val: true }] }; };
  const r = await anlagen.holeIobroker(heizung, { fetchFn });
  assert.equal(urls.length, 1);
  const pfad = new URL(urls[0]).pathname;
  assert.match(pfad, /^\/getBulk\//);
  const abgefragt = decodeURIComponent(pfad.slice('/getBulk/'.length)).split(',');
  assert.deepEqual(abgefragt.sort(), [...new Set(heizung.werte.map(v => v.state))].sort());
  assert.equal(r.roh.toben, 61.4);
  assert.equal(r.roh.tunten, null);
  assert.ok(!('system.adapter.admin.0.alive' in r.roh), 'fremder State aus der Antwort wird nicht übernommen');
});

test('ioBroker: nicht erreichbar -> Status "keine-verbindung", kein Absturz', async () => {
  const { live } = neueApp({ holerFehler: true });
  const s = await live.snapshot('heizung-r9');
  assert.equal(s.verbunden, false);
  assert.equal(s.status, 'keine-verbindung');
  assert.equal(s.werte.toben.t, '–');
  const e = await anlagen.neuesLive({ register, holer: { iobroker: (a) => anlagen.holeIobroker(a, { fetchFn: async () => { throw new Error('ECONNREFUSED'); } }) } }).snapshot('heizung-r9');
  assert.equal(e.status, 'keine-verbindung');
});

// ─── Schalten ───────────────────────────────────────────────────────

test('Schalten: ohne Anmeldung 401, Bewohner und Präsident 403, nur Gruppe technik', async () => {
  const c = neueApp(); const s = c.app.listen(0, '127.0.0.1'); await new Promise(r => s.once('listening', r));
  const url = `http://127.0.0.1:${s.address().port}/api/anlagen/heizung-r9/schalten`;
  const p = (wer, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(wer ? { Authorization: `Bearer ${wer}` } : {}) }, body: JSON.stringify(body) });
  try {
    assert.equal((await p(null, { key: 'ww', wert: true })).status, 401);
    assert.equal((await p('bewohner', { key: 'ww', wert: true })).status, 403);
    assert.equal((await p('praesident', { key: 'ww', wert: true })).status, 403);
    assert.equal((await p('fremd', { key: 'ww', wert: true })).status, 403);
    assert.deepEqual(c.z.geschaltet, []);
    assert.deepEqual(c.z.protokoll, []);
  } finally { s.close(); }
});

test('Schalten: Technik nur schaltbare Werte, nur true/false', async () => {
  const c = neueApp(); const s = c.app.listen(0, '127.0.0.1'); await new Promise(r => s.once('listening', r));
  const url = `http://127.0.0.1:${s.address().port}/api/anlagen/heizung-r9/schalten`;
  const p = (body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer technik' }, body: JSON.stringify(body) });
  try {
    // Heizstab (heiz_hand, heiz_modus, heiz) bleibt nur Anzeige, auch freie State-IDs gehen nicht
    for (const key of ['heiz_hand', 'heiz_modus', 'heiz', 'toben', 'gibtsnicht', 'shelly.0.shellyplus1pm#cc7b5c822810#1.Relay0.Switch', '0_userdata.0.heizstab.mode']) {
      assert.equal((await p({ key, wert: true })).status, 403, key);
    }
    assert.equal((await p({ key: 'ww', wert: 'true' })).status, 400);
    assert.equal((await p({ key: 'ww', wert: 1 })).status, 400);
    assert.equal((await p({ key: 'ww' })).status, 400);
    assert.deepEqual(c.z.geschaltet, []);
    assert.deepEqual(c.z.protokoll, []);
  } finally { s.close(); }
});

test('Schalten: Technik schaltet Warmwasserpumpe und Lüfter, jede Schaltung steht im Protokoll', async () => {
  const c = neueApp(); const s = c.app.listen(0, '127.0.0.1'); await new Promise(r => s.once('listening', r));
  const url = `http://127.0.0.1:${s.address().port}/api/anlagen/heizung-r9/schalten`;
  const p = (body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer technik' }, body: JSON.stringify(body) });
  try {
    const r = await p({ key: 'ww', wert: false });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, key: 'ww', wert: false });
    assert.equal((await p({ key: 'luf', wert: true })).status, 200);
    assert.deepEqual(c.z.geschaltet, [['heizung-r9', 'ww', false], ['heizung-r9', 'luf', true]]);
    assert.equal(c.z.protokoll.length, 2);
    assert.deepEqual(c.z.protokoll[0], {
      wer: 'tina@example.ch', bereich: 'anlagen', aktion: 'geschaltet', ziel: 'heizung-r9 · ww', alt: 'EIN', neu: 'AUS', detail: 'Warmwasserpumpe',
    });
    assert.equal(c.z.protokoll[1].ziel, 'heizung-r9 · luf');
  } finally { s.close(); }
});

test('Schalten: Fehler der Anlage -> 502 und Protokoll "schalten-fehlgeschlagen"', async () => {
  const c = neueApp(); c.z.schalterFehler = true;
  const s = c.app.listen(0, '127.0.0.1'); await new Promise(r => s.once('listening', r));
  try {
    const r = await fetch(`http://127.0.0.1:${s.address().port}/api/anlagen/heizung-r9/schalten`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer technik' }, body: JSON.stringify({ key: 'ww', wert: true }) });
    assert.equal(r.status, 502);
    assert.equal(c.z.protokoll.length, 1);
    assert.equal(c.z.protokoll[0].aktion, 'schalten-fehlgeschlagen');
  } finally { s.close(); }
});

test('Schalten (ioBroker-Weg): nur /set/<Register-State>?value=, nie frei gewählt', async () => {
  const urls = [];
  const fetchFn = async (url) => { urls.push(url); return { ok: true }; };
  await anlagen.schalteIobroker(heizung, 'ww', true, { fetchFn });
  assert.equal(urls.length, 1);
  const u = new URL(urls[0]);
  assert.equal(u.pathname, '/set/' + encodeURIComponent('shelly.0.shellyplus1pm#cc7b5c822810#1.Relay0.Switch'));
  assert.equal(u.searchParams.get('value'), 'true');
  for (const [key, wert] of [['heiz_hand', true], ['toben', true], ['x', true], ['ww', 'true'], ['ww', 1]]) {
    await assert.rejects(anlagen.schalteIobroker(heizung, key, wert, { fetchFn }), /nicht schaltbar/);
  }
  assert.equal(urls.length, 1, 'kein weiterer Aufruf der Quelle');
  await assert.rejects(anlagen.schalteIobroker(heizung, 'ww', true, { fetchFn: async () => ({ ok: false, status: 500 }) }), /HTTP 500/);
});

test('nur ww und luf sind im Register schaltbar (Heizstab nur Anzeige)', () => {
  assert.deepEqual(heizung.werte.filter(v => v.schaltbar).map(v => v.key), ['ww', 'luf']);
  assert.equal(register.anlagen.flatMap(a => a.werte).filter(v => v.schaltbar).length, 2);
  const technik = anlagen.oeffentlich(heizung, PERSONEN.technik).werte.filter(v => v.schaltbar).map(v => v.key);
  assert.deepEqual(technik, ['ww', 'luf']);
  assert.deepEqual(anlagen.oeffentlich(heizung, PERSONEN.praesident).werte.filter(v => v.schaltbar), []);
  assert.deepEqual(anlagen.oeffentlich(heizung, PERSONEN.bewohner).werte.filter(v => v.schaltbar), []);
});

// ─── Datenschutz Solar ──────────────────────────────────────────────

test('Solar: nur erlaubte Collector-Abfragen, keine Wohnungs-/Hobbyraumzähler, keine kWh je Wohnung', async () => {
  const urls = [];
  const kwh = { energy_import_kwh: 123456.7, energy_export_kwh: 98765.4, energy_import_t1_kwh: 1, energy_export_t1_kwh: 2 };
  const antworten = {
    '/api/energy/solar-live': { production_w: 4700, grid_w: -1500, consumption_w: 3200, self_pct: 68, ueberschuss: { power_w: 240, online: true }, today: { production_wh: 31200, feed_in_wh: 12000 }, wohnungen: { power_w: 900, power_raw_w: 1200 }, ...kwh },
    '/api/energy/live/r9-allgemein': { power_w: 420, ...kwh },
    '/api/energy/live/r9-heizstab': { power_w: 2100, ...kwh },
    '/api/energy/today/r9-allgemein': { consumption_kwh: 5.5, ...kwh },
    '/api/energy/today/r9-heizstab': { consumption_kwh: 9.25, ...kwh },
    '/api/energy/ueberschuss-live': { eg1: { w: 150, online: true }, '2og3': { w: 90, online: true }, 'keller-neziri': { w: 0, online: false }, keller: { w: 5, online: true } },
  };
  const fetchFn = async (url) => {
    const p = new URL(url).pathname; urls.push(p);
    if (!(p in antworten)) return { ok: false, status: 404 };
    return { ok: true, json: async () => antworten[p] };
  };
  const { verbunden, roh } = await anlagen.holeEnergie(solar, { fetchFn });
  assert.equal(verbunden, true);
  assert.deepEqual([...new Set(urls)].sort(), [
    '/api/energy/live/r9-allgemein', '/api/energy/live/r9-heizstab', '/api/energy/solar-live',
    '/api/energy/today/r9-allgemein', '/api/energy/today/r9-heizstab', '/api/energy/ueberschuss-live']);
  assert.ok(!urls.some(u => /r9-(eg|1og|2og|keller)|\/meters|history|daily|rollup|consumption/.test(u)), 'kein Wohnungs-/Hobbyraumzähler');
  assert.equal(roh.prod, 4700); assert.equal(roh.netz, -1500); assert.equal(roh.allg, 420); assert.equal(roh.heizstab, 2100);
  assert.equal(roh.prod_heute, 31.2); assert.equal(roh.einsp_heute, 12); assert.equal(roh.allg_heute, 5.5); assert.equal(roh.heizstab_heute, 9.25);
  assert.equal(roh.u_summe, 240);
  assert.equal(roh.u_eg1, 150); assert.equal(roh.u_2og3, 90);
  assert.equal(roh.u_hobby, null, 'offline = leer');
  assert.equal(roh.wr1, null, 'Wechselrichter-Leistung gibt es in den Daten nicht -> leer, nicht erfunden');

  const a = anlagen.neuesLive({ register, holer: { energie: async (x) => anlagen.holeEnergie(x, { fetchFn }) } });
  const s = await a.snapshot('solar-r9');
  const text = JSON.stringify(s);
  // Zählerstände (Gesamtverbrauch) und Wohnungssummen dürfen nicht durchrutschen
  assert.doesNotMatch(text, /123456|98765|wohnungen|power_raw|energy_|import|export/i);
  assert.equal(s.werte.wr1.t, '–'); assert.equal(s.werte.wr2.t, '–');
  assert.equal(s.werte.prod.t, '4.70'); assert.equal(s.werte.prod_heute.t, '31.2');
  assert.equal(s.werte.netz.t, '1.50'); assert.equal(s.werte.netz.r, 'Einspeisung');
  assert.equal(s.werte.u_eg1.t, '0.15');
  for (const [k, v] of Object.entries(s.werte)) if (/^u_/.test(k)) assert.ok(solar.werte.find(x => x.key === k).einheit === 'kW', 'je Wohnung nur Leistung: ' + k);
  assert.deepEqual(Object.keys(s.werte).sort(), solar.werte.map(v => v.key).sort());
});

test('Solar: Collector nicht erreichbar -> keine Verbindung', async () => {
  const fetchFn = async () => { throw new Error('ECONNREFUSED'); };
  const r = await anlagen.holeEnergie(solar, { fetchFn });
  assert.equal(r.verbunden, false);
  const s = await anlagen.neuesLive({ register, holer: { energie: async () => r } }).snapshot('solar-r9');
  assert.equal(s.status, 'keine-verbindung');
});

test('Solar-Antwort der API enthält keine Wohnungs-/Hobbyraumzähler', async () => {
  const text = await (await GET('/solar-r9')).text();
  assert.doesNotMatch(text, /energy_|import|export|r9-eg|r9-1og|r9-2og|keller|neziri/i);
});

// ─── Salz ───────────────────────────────────────────────────────────

test('Salz: Werte aus lagerUebersicht, knapp -> Stufe', async () => {
  const salz = {
    ensureSchema: async () => {},
    lagerUebersicht: async () => [
      { schluessel: 'haus2', bestand_saecke: 1, knapp: false },
      { schluessel: 'haus9', bestand_saecke: 3, bestand_kg: 75, reichweite_wochen: 2.5, verbrauch_kg_woche: 30, naechster_sack: '2026-12-20', knapp: true },
    ],
  };
  const r = await anlagen.holeSalz(salzAnlage, { salz });
  assert.equal(r.stufe, 'warn');
  const { werte, stufe } = anlagen.werteBauen(salzAnlage, r.roh, r.stufe);
  assert.equal(stufe, 'warn');
  assert.equal(werte.bestand.t, '3'); assert.equal(werte.reichweite.t, '2.5'); assert.equal(werte.naechster.t, '20.12.2026');
});

// ─── Werte umrechnen ────────────────────────────────────────────────

test('wandle: kW-Faktor, Schalter, Gaswarner, Warnschwellen', () => {
  assert.deepEqual(anlagen.wandle({ typ: 'zahl', faktor: 0.001, dez: 2 }, 2100), { w: 2.1, t: '2.10', s: 'ok' });
  assert.equal(anlagen.wandle({ typ: 'zahl' }, null).t, '–');
  assert.equal(anlagen.wandle({ typ: 'zahl' }, 'abc').t, '–');
  assert.equal(anlagen.wandle({ typ: 'bool' }, 'true').t, 'EIN');
  assert.equal(anlagen.wandle({ typ: 'bool' }, 0).t, 'AUS');
  assert.equal(anlagen.wandle({ typ: 'gas' }, 'none').s, 'ok');
  assert.equal(anlagen.wandle({ typ: 'gas' }, 'mild').s, 'alarm');
  const kl = { typ: 'zahl', dez: 1, warn: { gelb: 40, rot: 45 } };
  assert.equal(anlagen.wandle(kl, 39.9).s, 'ok'); assert.equal(anlagen.wandle(kl, 40).s, 'warn'); assert.equal(anlagen.wandle(kl, 45).s, 'alarm');
  const netz = { typ: 'zahl', faktor: 0.001, dez: 2, abs: true, richtung: { neg: 'Einspeisung', pos: 'Bezug' } };
  assert.deepEqual([anlagen.wandle(netz, -1500).t, anlagen.wandle(netz, -1500).r], ['1.50', 'Einspeisung']);
  assert.equal(anlagen.wandle(netz, 800).r, 'Bezug');
});

test('Status der Anlage: Gasalarm macht die Heizung zu "alarm"', () => {
  const roh = { gas: 'mild', toben: 50 };
  assert.equal(anlagen.werteBauen(heizung, roh).stufe, 'alarm');
  assert.equal(anlagen.werteBauen(heizung, { gas: 'none', kl_t: 41 }).stufe, 'warn');
  assert.equal(anlagen.werteBauen(heizung, { gas: 'none' }).stufe, 'ok');
});

// ─── Live ───────────────────────────────────────────────────────────

test('Live: gleichzeitige Abfragen teilen sich eine Quellen-Abfrage', async () => {
  let n = 0;
  const live = anlagen.neuesLive({ register, holer: { iobroker: async () => { n++; await new Promise(r => setTimeout(r, 20)); return { verbunden: true, roh: {} }; } } });
  await Promise.all([live.snapshot('heizung-r9'), live.snapshot('heizung-r9'), live.snapshot('heizung-r9')]);
  assert.equal(n, 1);
});

test('Live: ein Takt für alle Zuschauer, Takt endet ohne Zuschauer', async () => {
  let n = 0;
  const live = anlagen.neuesLive({ register, taktMs: 25, holer: { iobroker: async () => { n++; return { verbunden: true, roh: {} }; } } });
  const a = [], b = [];
  const ab1 = live.abonnieren('heizung-r9', d => a.push(d));
  const ab2 = live.abonnieren('heizung-r9', d => b.push(d));
  await new Promise(r => setTimeout(r, 140));
  assert.ok(a.length >= 3 && b.length >= 3, `Zuschauer ${a.length}/${b.length}`);
  assert.ok(n <= a.length + 1, `Abfragen ${n} gemeinsam, nicht je Zuschauer`);
  assert.equal(live.anzahlHoerer(), 2);
  ab1(); ab2();
  assert.equal(live.anzahlHoerer(), 0);
  const vorher = n;
  await new Promise(r => setTimeout(r, 80));
  assert.equal(n, vorher, 'ohne Zuschauer keine Abfragen');
});

test('SSE: /live liefert event-stream mit Stand; Quelle weg -> Stand "keine-verbindung"', async () => {
  const c = neueApp({ holerFehler: true });
  const s = c.app.listen(0, '127.0.0.1'); await new Promise(r => s.once('listening', r));
  const ctl = new AbortController();
  try {
    const r = await fetch(`http://127.0.0.1:${s.address().port}/api/anlagen/heizung-r9/live`, { headers: { Authorization: 'Bearer bewohner' }, signal: ctl.signal });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    const rd = r.body.getReader(); const dec = new TextDecoder(); let puffer = '';
    while (!/event: stand\ndata: .*\n\n/.test(puffer)) { const x = await rd.read(); if (x.done) break; puffer += dec.decode(x.value); }
    const daten = JSON.parse(/data: (.*)\n/.exec(puffer)[1]);
    assert.equal(daten.id, 'heizung-r9');
    assert.equal(daten.status, 'keine-verbindung');
    assert.equal(daten.verbunden, false);
    ctl.abort();
    await new Promise(r => setTimeout(r, 60));
    assert.equal(c.live.anzahlHoerer(), 0, 'Zuschauer nach Abbruch abgemeldet');
  } finally { ctl.abort(); s.close(); }
});

// ─── Überschuss je Wohnung nur für Angemeldete ──────────────────────

const WOHNUNGS_KEYS = solar.werte.filter(v => /^u_(eg|1og|2og|hobby)/.test(v.key)).map(v => v.key);

test('Register: jeder Überschuss-Wert je Wohnung ist nur_angemeldet, die Summe offen', () => {
  assert.equal(WOHNUNGS_KEYS.length, 10);
  for (const k of WOHNUNGS_KEYS) assert.equal(solar.werte.find(v => v.key === k).nur_angemeldet, true, k);
  assert.ok(!solar.werte.find(v => v.key === 'u_summe').nur_angemeldet);
  const r = JSON.parse(JSON.stringify(register));
  delete r.anlagen.find(a => a.id === 'solar-r9').werte.find(v => v.key === 'u_eg1').nur_angemeldet;
  assert.match(anlagen.validiere(r).join('|'), /u_eg1: Überschuss je Wohnung in einer offenen Anlage braucht nur_angemeldet/);
});

test('Anonym: nur Summe, keine Werte je Wohnung (Anlage, Stand, Liste)', async () => {
  const j = await (await GET('/solar-r9')).json();
  assert.equal(j.anlage.mehr_nach_anmeldung, true);
  const keys = j.anlage.werte.map(v => v.key);
  assert.ok(keys.includes('u_summe'));
  for (const k of WOHNUNGS_KEYS) { assert.ok(!keys.includes(k), k); assert.ok(!(k in j.stand.werte), k); }
  assert.ok(j.stand.werte.u_summe);
  assert.doesNotMatch(JSON.stringify(j), /u_(eg|1og|2og|hobby)|"label":"Hobbyraum"|ueberschuss\//);
  const l = await (await GET('/', null)).json();
  assert.doesNotMatch(JSON.stringify(l), /u_(eg|1og|2og|hobby)/);
});

test('Angemeldet: Werte je Wohnung sind da', async () => {
  const j = await (await GET('/solar-r9', 'bewohner')).json();
  assert.equal(j.anlage.mehr_nach_anmeldung, false);
  for (const k of WOHNUNGS_KEYS) { assert.ok(j.anlage.werte.some(v => v.key === k), k); assert.ok(k in j.stand.werte, k); }
});

test('SSE: anonyme Hörer bekommen keine Werte je Wohnung, angemeldete schon (gemeinsamer Takt)', async () => {
  const c = neueApp(); const s = c.app.listen(0, '127.0.0.1'); await new Promise(r => s.once('listening', r));
  const url = `http://127.0.0.1:${s.address().port}/api/anlagen/solar-r9/live`;
  const lies = async (wer) => {
    const ctl = new AbortController();
    const r = await fetch(url, { headers: wer ? { Authorization: `Bearer ${wer}` } : {}, signal: ctl.signal });
    const rd = r.body.getReader(); const dec = new TextDecoder(); let p = '';
    while (!/event: stand\ndata: .*\n\n/.test(p)) { const x = await rd.read(); if (x.done) break; p += dec.decode(x.value); }
    ctl.abort();
    return p;
  };
  try {
    const [anon, mit] = await Promise.all([lies(null), lies('bewohner')]);
    assert.doesNotMatch(anon, /u_eg1|u_hobby|u_2og3/);
    assert.match(anon, /u_summe/);
    assert.match(mit, /u_eg1/); assert.match(mit, /u_hobby/);
  } finally { s.close(); }
});

// ─── freiwillige Anmeldung: fail-closed ─────────────────────────────

async function mitAuth(auth, fn) {
  const c = neueApp({ auth }); const s = c.app.listen(0, '127.0.0.1'); await new Promise(r => s.once('listening', r));
  const get = (pfad) => fetch(`http://127.0.0.1:${s.address().port}/api/anlagen${pfad}`, { headers: { Authorization: 'Bearer technik' } });
  try { await fn(get); } finally { s.close(); }
}

test('freiwillig: Middleware setzt user und lehnt dann mit 403 ab -> anonym', async () => {
  await mitAuth((req, res) => { req.user = PERSONEN.technik; req.auth = { art: 'konto' }; res.status(403).json({ error: 'gesperrt' }); }, async (get) => {
    const l = await get('/'); assert.equal(l.status, 200);
    assert.deepEqual((await l.json()).anlagen.map(a => a.id), ['solar-r9']);
    assert.equal((await get('/heizung-r9')).status, 401);
    const j = await (await get('/solar-r9')).json();
    assert.equal(j.anlage.mehr_nach_anmeldung, true);
  });
});

test('freiwillig: Middleware wirft (sync oder async) -> anonym', async () => {
  for (const auth of [(req) => { req.user = PERSONEN.technik; throw new Error('kaputt'); }, async (req) => { req.user = PERSONEN.technik; throw new Error('kaputt'); }]) {
    await mitAuth(auth, async (get) => {
      assert.deepEqual((await (await get('/')).json()).anlagen.map(a => a.id), ['solar-r9']);
      assert.equal((await get('/heizung-r9')).status, 401);
    });
  }
});

test('freiwillig: doppeltes next() läuft nur einmal weiter; next() zuerst = angemeldet', async () => {
  let aufrufe = 0;
  await mitAuth((req, res, next) => { req.user = PERSONEN.technik; next(); next(); res.status(500).json({}); }, async (get) => {
    const l = await get('/'); assert.equal(l.status, 200);
    assert.deepEqual((await l.json()).anlagen.map(a => a.id).sort(), ['enthaertung-r9', 'heizung-r9', 'solar-r9']);
    aufrufe++;
  });
  assert.equal(aufrufe, 1);
});
