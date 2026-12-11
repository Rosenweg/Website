// node --test api/test/geraete.test.js
// Geräte (lib/geraete.js, routes/geraete.js, geraete.json): Rechte pro Gerät, Schalten
// mit Protokoll, Zeitpläne, Digest-Anmeldung der Shelly, Zeitplan-Takt in Zürcher Zeit.
// Ohne Netz und ohne Datenbank: Geräte, Anmeldung und Postgres sind Attrappen.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const g = require('../lib/geraete');
const { geraeteRouter } = require('../routes/geraete');

const register = g.ladeRegister();

const PERSONEN = {
  technik: { email: 'tina@example.ch', name: 'Tina', groups: ['technik'] },
  r9: { email: 'bea@example.ch', name: 'Bea', groups: ['r9-bewohner'] },
  fremd: { email: 'fritz@example.ch', name: 'Fritz', groups: ['stweg5-bewohner'] },
  praesident: { email: 'paul@example.ch', name: 'Paul', groups: ['praesident'], isAdmin: true },
};
function authAttrappe(req, res, next) {
  const t = String(req.headers.authorization || '').replace('Bearer ', '');
  if (!PERSONEN[t]) return res.status(401).json({ error: 'Nicht authentifiziert' });
  req.user = PERSONEN[t];
  next();
}

/** Mini-Postgres für genau die Abfragen von routes/geraete.js und zeitplaeneTakt. */
function poolAttrappe() {
  const zeilen = [];
  let naechste = 1;
  return {
    zeilen,
    async query(sql, p = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('CREATE')) return { rows: [] };
      if (s.startsWith('SELECT count(*)')) return { rows: [{ n: zeilen.filter(z => z.geraet === p[0]).length }] };
      if (s.startsWith('SELECT * FROM geraete_zeitplaene WHERE geraet')) return { rows: zeilen.filter(z => z.geraet === p[0]) };
      if (s.startsWith('SELECT * FROM geraete_zeitplaene WHERE id')) return { rows: zeilen.filter(z => z.id === p[0] && z.geraet === p[1]) };
      if (s.startsWith('SELECT * FROM geraete_zeitplaene WHERE aktiv')) {
        return { rows: zeilen.filter(z => z.aktiv && z.zeit === p[0] && z.tage.includes(p[1]) && z.zuletzt !== p[2]) };
      }
      if (s.startsWith('INSERT INTO geraete_zeitplaene')) {
        const z = { id: naechste++, geraet: p[0], tage: p[1], zeit: p[2], aktion: p[3], aktiv: p[4], erstellt_von: p[5], zuletzt: null };
        zeilen.push(z);
        return { rows: [z] };
      }
      if (s.startsWith('UPDATE geraete_zeitplaene SET tage')) {
        const z = zeilen.find(x => x.id === p[4]);
        Object.assign(z, { tage: p[0], zeit: p[1], aktion: p[2], aktiv: p[3] });
        return { rows: [z] };
      }
      if (s.startsWith('UPDATE geraete_zeitplaene SET zuletzt')) { zeilen.find(x => x.id === p[1]).zuletzt = p[0]; return { rows: [] }; }
      if (s.startsWith('DELETE FROM geraete_zeitplaene')) {
        const i = zeilen.findIndex(x => x.id === p[0] && x.geraet === p[1]);
        return { rows: i < 0 ? [] : zeilen.splice(i, 1) };
      }
      throw new Error('unbekannte Abfrage: ' + s);
    },
  };
}

function aufbau({ erreichbar = true, setzenFehler = false } = {}) {
  const geschaltet = [];
  const protokoll = [];
  const pool = poolAttrappe();
  const zustand = new Map();
  const stand = g.neuerStand({
    holen: async (x) => { if (!erreichbar) throw new Error('weg'); return { an: zustand.get(x.id) ?? false, leistung_w: 12.5 }; },
  });
  const app = express();
  app.use('/api/geraete', geraeteRouter({
    register, pool, stand, authMiddleware: authAttrappe,
    kartenVermerk: (req, res, next) => next(),
    setzen: async (x, an) => { if (setzenFehler) throw new Error('weg'); geschaltet.push([x.id, an]); zustand.set(x.id, an); },
    protokoll: async (req, e) => { protokoll.push({ wer: req.user?.email, ...e }); },
  }));
  const server = app.listen(0);
  const basis = `http://127.0.0.1:${server.address().port}/api/geraete`;
  const rufe = async (pfad, { wer, methode = 'GET', body } = {}) => {
    const r = await fetch(basis + pfad, {
      method: methode,
      headers: { ...(wer ? { Authorization: `Bearer ${wer}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return { rufe, geschaltet, protokoll, pool, schliessen: () => server.close() };
}

test('Register ist gültig, Shelly-Geräte in R9-Technik und R2', () => {
  assert.deepEqual(g.validiere(register), []);
  assert.ok(register.geraete.length >= 4);
  assert.ok(register.geraete.filter(x => x.typ === 'schalter').every(x => x.quelle === 'shelly2'));
  assert.deepEqual(g.validiere({ geraete: [{ id: 'x', name: 'X', haus: 'R9', typ: 'sensor', quelle: 'iobroker', iobroker: 'javascript.0.x', gruppen: ['a'] }] }), ['Gerät x: iobroker ungültig']);
  assert.deepEqual(g.validiere({ geraete: [{ id: 'x', name: 'X', haus: 'R9', typ: 'sensor', quelle: 'ble', mac: '3C:2E:F5:A8:42:24', gruppen: ['a'] }] }), ['Gerät x: mac ungültig (klein, mit :)']);
  assert.deepEqual(g.validiere({ geraete: [{ id: 'x', name: 'X', haus: 'R9', typ: 'schalter', quelle: 'ble', mac: '3c:2e:f5:a8:42:24', kanal: 0, gruppen: ['a'] }] }), ['Gerät x: schalter nur mit quelle shelly2']);
  assert.deepEqual(g.validiere({ geraete: [{ id: 'x', name: 'X', haus: 'R9', typ: 'schalter', quelle: 'shelly2', host: 'evil/pfad', kanal: 0, gruppen: ['a'] }] }), ['Gerät x: host ungültig']);
  assert.ok(g.validiere({ geraete: [{ id: 'x', name: 'X', haus: 'R9', typ: 'schalter', quelle: 'shelly2', host: '1.2.3.4', kanal: 0, gruppen: [] }] }).length);
});

test('Liste: Anmeldung Pflicht, jede Person sieht nur ihre Geräte, Technik alle', async () => {
  const a = aufbau();
  try {
    assert.equal((await a.rufe('/')).status, 401);
    const t = await a.rufe('/', { wer: 'technik' });
    assert.equal(t.json.geraete.length, register.geraete.length);
    const r9 = await a.rufe('/', { wer: 'r9' });
    assert.ok(r9.json.geraete.length > 0);
    assert.ok(r9.json.geraete.every(x => x.haus === 'R9' && x.darf_schalten === (x.typ === 'schalter')));
    assert.ok(r9.json.geraete.some(x => x.typ === 'sensor'));
    assert.equal(r9.json.geraete[0].leistung_w, 12.5);
    assert.equal((await a.rufe('/', { wer: 'fremd' })).json.geraete.length, 0);
    // Präsident ist nicht automatisch dabei (nur Technik darf alles)
    assert.equal((await a.rufe('/', { wer: 'praesident' })).json.geraete.length, 0);
  } finally { a.schliessen(); }
});

test('Schalten: Recht, Protokoll, 404 für Fremde, 502 wenn das Gerät nicht antwortet', async () => {
  const a = aufbau();
  try {
    const r = await a.rufe('/luefter-heizungsraum-r9/schalten', { wer: 'r9', methode: 'POST', body: { an: true } });
    assert.equal(r.status, 200);
    assert.deepEqual(a.geschaltet, [['luefter-heizungsraum-r9', true]]);
    assert.equal(a.protokoll[0].aktion, 'geschaltet');
    assert.equal(a.protokoll[0].neu, 'EIN');
    assert.equal(a.protokoll[0].wer, 'bea@example.ch');
    assert.equal((await a.rufe('/luefter-heizungsraum-r9', { wer: 'r9' })).json.geraet.an, true);
    assert.equal((await a.rufe('/luefter-heizungsraum-r9/schalten', { wer: 'fremd', methode: 'POST', body: { an: false } })).status, 404);
    assert.equal((await a.rufe('/licht-elektro-r2/schalten', { wer: 'r9', methode: 'POST', body: { an: true } })).status, 404);
    assert.equal((await a.rufe('/luefter-heizungsraum-r9/schalten', { wer: 'r9', methode: 'POST', body: { an: 'ja' } })).status, 400);
    assert.equal((await a.rufe('/gibt-es-nicht/schalten', { wer: 'technik', methode: 'POST', body: { an: true } })).status, 404);
    assert.equal(a.geschaltet.length, 1);
  } finally { a.schliessen(); }
  const b = aufbau({ setzenFehler: true });
  try {
    const r = await b.rufe('/heizkessel-r9/schalten', { wer: 'technik', methode: 'POST', body: { an: false } });
    assert.equal(r.status, 502);
    assert.equal(b.protokoll[0].aktion, 'schalten-fehlgeschlagen');
  } finally { b.schliessen(); }
});

test('Nicht erreichbares Gerät: erreichbar false, kein Absturz', async () => {
  const a = aufbau({ erreichbar: false });
  try {
    const r = await a.rufe('/', { wer: 'technik' });
    assert.equal(r.status, 200);
    assert.ok(r.json.geraete.every(x => x.erreichbar === false && x.an === null));
  } finally { a.schliessen(); }
});

test('Zeitpläne: anlegen, prüfen, ändern, löschen, Grenze, Protokoll', async () => {
  const a = aufbau();
  try {
    const u = '/heizkessel-r9/zeitplaene';
    for (const body of [{ tage: [], zeit: '06:00', aktion: 'an' }, { tage: [8], zeit: '06:00', aktion: 'an' },
      { tage: [1], zeit: '24:00', aktion: 'an' }, { tage: [1], zeit: '06:00', aktion: 'toggle' }, { tage: [1], zeit: '06:00', aktion: 'an', aktiv: 'ja' }]) {
      assert.equal((await a.rufe(u, { wer: 'r9', methode: 'POST', body })).status, 400, JSON.stringify(body));
    }
    const neu = await a.rufe(u, { wer: 'r9', methode: 'POST', body: { tage: [5, 1, 1], zeit: '06:30', aktion: 'an' } });
    assert.equal(neu.status, 201);
    assert.deepEqual(neu.json.zeitplan, { id: neu.json.zeitplan.id, tage: [1, 5], zeit: '06:30', aktion: 'an', aktiv: true });
    const id = neu.json.zeitplan.id;
    assert.equal((await a.rufe(u, { wer: 'fremd' })).status, 404);
    const geaendert = await a.rufe(`${u}/${id}`, { wer: 'r9', methode: 'PUT', body: { tage: [1], zeit: '07:00', aktion: 'aus', aktiv: false } });
    assert.equal(geaendert.json.zeitplan.zeit, '07:00');
    assert.equal((await a.rufe(`/luefter-heizungsraum-r9/zeitplaene/${id}`, { wer: 'r9', methode: 'PUT', body: { tage: [1], zeit: '07:00', aktion: 'aus' } })).status, 404);
    assert.equal((await a.rufe('/heizkessel-r9', { wer: 'r9' })).json.geraet.zeitplaene.length, 1);
    assert.equal((await a.rufe(`${u}/${id}`, { wer: 'r9', methode: 'DELETE' })).status, 200);
    assert.equal((await a.rufe(`${u}/${id}`, { wer: 'r9', methode: 'DELETE' })).status, 404);
    assert.deepEqual(a.protokoll.map(p => p.aktion), ['zeitplan-neu', 'zeitplan-geaendert', 'zeitplan-geloescht']);
    for (let i = 0; i < g.ZEITPLAENE_MAX; i++) await a.rufe(u, { wer: 'technik', methode: 'POST', body: { tage: [1], zeit: '05:00', aktion: 'an' } });
    assert.equal((await a.rufe(u, { wer: 'technik', methode: 'POST', body: { tage: [1], zeit: '05:00', aktion: 'an' } })).status, 400);
  } finally { a.schliessen(); }
});

test('Zürcher Zeit: Wochentag und Uhrzeit, auch über die Sommerzeit', () => {
  assert.deepEqual(g.zuerichJetzt(new Date('2026-12-14T05:30:00Z')), { tag: 1, zeit: '06:30', datum: '2026-12-14' });
  assert.deepEqual(g.zuerichJetzt(new Date('2026-07-05T21:59:00Z')), { tag: 7, zeit: '23:59', datum: '2026-07-05' });
});

test('Zeitplan-Takt: fällige Pläne einmal je Minute, nur aktive, nur am richtigen Tag', async () => {
  const pool = poolAttrappe();
  pool.zeilen.push(
    { id: 1, geraet: 'heizkessel-r9', tage: [1], zeit: '06:30', aktion: 'an', aktiv: true, zuletzt: null },
    { id: 2, geraet: 'heizkessel-r9', tage: [2], zeit: '06:30', aktion: 'aus', aktiv: true, zuletzt: null },
    { id: 3, geraet: 'luefter-heizungsraum-r9', tage: [1], zeit: '06:30', aktion: 'aus', aktiv: false, zuletzt: null },
    { id: 4, geraet: 'nicht-mehr-im-register', tage: [1], zeit: '06:30', aktion: 'an', aktiv: true, zuletzt: null },
  );
  const geschaltet = [], protokoll = [];
  const lauf = (d) => g.zeitplaeneTakt({ pool, register, jetzt: new Date(d), setzenFn: async (x, an) => geschaltet.push([x.id, an]), protokoll: async (e) => protokoll.push(e) });
  assert.equal(await lauf('2026-12-14T05:30:05Z'), 1);
  assert.equal(await lauf('2026-12-14T05:30:45Z'), 0); // gleiche Minute: nicht nochmals
  assert.deepEqual(geschaltet, [['heizkessel-r9', true]]);
  assert.equal(protokoll[0].aktion, 'zeitplan');
  assert.equal(await lauf('2026-12-21T05:30:10Z'), 1); // eine Woche später wieder
});

test('Shelly-Digest: Antwort nach RFC 7616 (SHA-256), Passwort nur im Hash', async () => {
  const www = 'Digest qop="auth", realm="shellyplus1pm-x", nonce="123", algorithm=SHA-256';
  const kopf = g.digestKopf(www, { methode: 'GET', uri: '/rpc/Switch.GetStatus?id=0', passwort: 'geheim' });
  const teil = (k) => new RegExp(`${k}="?([^",]+)"?`).exec(kopf)[1];
  const h = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const erwartet = h(`${h('admin:shellyplus1pm-x:geheim')}:123:${teil('nc')}:${teil('cnonce')}:auth:${h('GET:/rpc/Switch.GetStatus?id=0')}`);
  assert.equal(teil('response'), erwartet);
  assert.ok(!kopf.includes('geheim'));

  // Ablauf: erst 401 mit Digest, dann mit Anmeldung; ohne Passwort klarer Fehler
  const aufrufe = [];
  const fetchFn = async (url, opt) => {
    aufrufe.push(opt.headers.Authorization || null);
    if (!opt.headers.Authorization) return { status: 401, ok: false, headers: { get: () => www } };
    return { status: 200, ok: true, json: async () => ({ output: true, apower: 33.33 }) };
  };
  const geraet = register.geraete[0];
  assert.deepEqual(await g.shellyRpc(geraet, 'Switch.GetStatus', { id: 0 }, { fetchFn, passwort: 'geheim' }), { output: true, apower: 33.33 });
  assert.equal(aufrufe.length, 2);
  await assert.rejects(g.shellyRpc(geraet, 'Switch.GetStatus', { id: 0 }, { fetchFn, passwort: '' }), /Passwort/);
  await assert.rejects(g.shellyRpc({ ...geraet, host: 'a/b' }, 'Switch.GetStatus', {}, { fetchFn }), /Host/);
});

// ─── Shelly voll: Komponenten, ioBroker, BLE, Bedienen ─────────────────────

const k = require('../lib/geraete-komponenten');

// Gekürzt nach echtem Stand Heizkessel R9 + Pro1PM R2 (11.12.2026), dazu BTHome und Licht/Rollladen.
const SHELLY_STATUS = {
  sys: { uptime: 1 }, wifi: {}, bthome: {},
  'switch:0': { id: 0, output: false, apower: 0, aenergy: { total: 63271 }, temperature: { tC: 61.6 } },
  'input:0': { id: 0, state: true },
  'temperature:100': { id: 100, tC: 53.9 },
  'temperature:101': { id: 101, tC: 51.3 },
  'script:1': { id: 1, running: true },
  'script:2': { id: 2, running: false, errors: ['error'] },
  'light:0': { id: 0, output: true, brightness: 40 },
  'cover:0': { id: 0, state: 'stopped', current_pos: 70 },
  'bthomedevice:200': { id: 200, rssi: -71, battery: 99, last_updated_ts: 1796993340 },
  'bthomesensor:200': { id: 200, value: 1, last_updated_ts: 1796993340 },
  'bthomesensor:201': { id: 201, value: 22.94, last_updated_ts: 1796993340 },
};
const SHELLY_CONFIG = {
  'switch:0': { name: 'Heizkessel' }, 'temperature:100': { name: 'Heizkessel oben' }, 'temperature:101': { name: 'Heizkessel unten' },
  'script:1': { name: 'iobroker-ble' }, 'script:2': { name: 'Tür Süd' },
  'bthomedevice:200': { name: 'Tür Keller', addr: '3C:2E:F5:A8:42:24' },
  'bthomesensor:200': { name: 'Fenster', addr: '3c:2e:f5:a8:42:24', obj_id: 0x2d },
  'bthomesensor:201': { addr: '3c:2e:f5:a8:42:24', obj_id: 0x02 },
};

test('Komponenten: Shelly-Stand wird vollständig erkannt (Schalter, Eingang, Add-on, Licht, Rollladen, BTHome, Skripte)', () => {
  const l = k.ausShelly(SHELLY_STATUS, SHELLY_CONFIG);
  const by = Object.fromEntries(l.map(x => [x.key, x]));
  assert.deepEqual(by['switch:0'], { key: 'switch:0', name: 'Heizkessel', art: 'schalter', an: false, leistung_w: 0, energie_kwh: 63.271, temperatur_c: 61.6 });
  assert.equal(by['input:0'].art, 'eingang');
  assert.equal(by['input:0'].zustand, true);
  assert.equal(by['input:0'].name, 'Eingang 0');
  assert.deepEqual([by['temperature:100'].name, by['temperature:100'].wert, by['temperature:100'].einheit], ['Heizkessel oben', 53.9, '°C']);
  assert.equal(by['light:0'].helligkeit, 40);
  assert.equal(by['cover:0'].position, 70);
  assert.equal(by['bthomedevice:200'].adresse, '3c:2e:f5:a8:42:24');
  assert.equal(by['bthomesensor:200'].groesse, 'fenster');
  assert.equal(by['bthomesensor:200'].ble_geraet, 'bthomedevice:200');
  assert.equal(by['bthomesensor:201'].groesse, 'temperatur');
  assert.equal(by['script:2'].fehler, 'error');
  assert.ok(!('sys' in by) && !('bthome' in by));
  assert.equal(l[0].art, 'schalter'); // Reihenfolge: Bedienbares zuerst
  assert.equal(l[l.length - 1].art, 'skript');
});

test('Komponenten: Skripte nur für Technik, ausblenden wirkt, bedienbar je Recht', () => {
  const geraet = { ...register.geraete.find(x => x.id === 'heizkessel-r9'), ausblenden: ['cover:0'] };
  const stand = { an: false, leistung_w: 0, erreichbar: true, komponenten: k.ausShelly(SHELLY_STATUS, SHELLY_CONFIG) };
  const r9 = g.zeile(geraet, stand, PERSONEN.r9).komponenten;
  assert.ok(!r9.some(x => x.art === 'skript'));
  assert.ok(!r9.some(x => x.key === 'cover:0'));
  assert.equal(r9.find(x => x.key === 'switch:0').bedienbar, true);
  assert.equal(r9.find(x => x.key === 'input:0').bedienbar, false);
  const t = g.zeile(geraet, stand, PERSONEN.technik).komponenten;
  assert.equal(t.find(x => x.key === 'script:1').bedienbar, true);
  assert.equal(g.zeile(geraet, stand, PERSONEN.r9).hauptschalter, 'switch:0');
  assert.equal(g.zeile(register.geraete.find(x => x.typ === 'sensor'), stand, PERSONEN.technik).hauptschalter, null);
});

test('Komponenten: Befehle je Art, ungültige Werte abgelehnt', () => {
  assert.deepEqual(k.befehl({ key: 'switch:1', art: 'schalter' }, { an: true }), { methode: 'Switch.Set', params: { id: 1, on: true } });
  assert.deepEqual(k.befehl({ key: 'light:0', art: 'licht' }, { helligkeit: 30 }), { methode: 'Light.Set', params: { id: 0, brightness: 30 } });
  assert.ok(k.befehl({ key: 'light:0', art: 'licht' }, { helligkeit: 300 }).fehler);
  assert.deepEqual(k.befehl({ key: 'cover:0', art: 'rollladen' }, { aktion: 'position', position: 20 }), { methode: 'Cover.GoToPosition', params: { id: 0, pos: 20 } });
  assert.ok(k.befehl({ key: 'cover:0', art: 'rollladen' }, { aktion: 'weg' }).fehler);
  assert.equal(k.befehl({ key: 'script:1', art: 'skript' }, { laufen: false }).methode, 'Script.Stop');
  assert.ok(k.befehl({ key: 'input:0', art: 'eingang' }, {}).fehler);
});

test('ioBroker: nur bekannte Messwerte des Geräts, Präfix geprüft', async () => {
  const P = 'shelly.0.ble.0c:ef:f6:02:eb:ba';
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    if (url.includes('/objects?')) return { ok: true, json: async () => ({ [`${P}.battery`]: {}, [`${P}.temperature`]: {}, [`${P}.rssi`]: {}, [`${P}.humidity`]: {} }) };
    return { ok: true, json: async () => [
      { id: `${P}.battery`, val: 100, ts: 1796993340000 }, { id: `${P}.temperature`, val: 23, ts: 1796993340000 },
      { id: `${P}.humidity`, val: 35, ts: 1796993340000 }, { id: 'shelly.0.fremd.x', val: 1 }] };
  };
  const s = await g.holeIobroker(P, { fetchFn });
  assert.deepEqual(s.komponenten.map(x => [x.groesse, x.wert]), [['batterie', 100], ['feuchte', 35], ['temperatur', 23]]);
  assert.ok(!urls[1].includes('rssi'));
  await assert.rejects(g.holeIobroker('system.adapter.admin', { fetchFn }), /Präfix/);
  const gas = k.ausIobroker({ 'Gas.AlarmState': { val: 'none' }, 'Gas.Concentration': { val: 0 }, 'Sys.lat': { val: 47.5 } });
  assert.deepEqual(gas.map(x => x.groesse), ['gas_alarm', 'gas']);
  assert.equal(k.ausIobroker({ window: { val: 1 } })[0].wert, true);
  const ht = k.ausIobroker({ 'DevicePower0.BatteryPercent': { val: 0 }, 'DevicePower0.ExternalPower': { val: true }, 'Temperature0.Celsius': { val: 23.4 } });
  assert.deepEqual(ht.map(x => x.groesse), ['netzbetrieb', 'temperatur']);
});

test('BLE: zuerst BTHome an einem Shelly, sonst ioBroker', async () => {
  const ble = register.geraete.find(x => x.quelle === 'ble' && x.mac === '3c:2e:f5:a8:42:24');
  const shelly = register.geraete.find(x => x.id === 'licht-elektro-r2');
  const mitBthome = { komponenten: k.ausShelly(SHELLY_STATUS, SHELLY_CONFIG) };
  const s = await g.standHolen(ble, {}, { shellyStaende: async () => [{ geraet: shelly, stand: mitBthome }] });
  assert.equal(s.ueber, 'bthome:licht-elektro-r2');
  assert.deepEqual(s.komponenten.map(x => x.key), ['bthomedevice:200', 'bthomesensor:200', 'bthomesensor:201']);
  const urls = [];
  const fetchFn = async (url) => { urls.push(url); return { ok: true, json: async () => (url.includes('/objects?') ? {} : []) }; };
  const r = await g.standHolen(ble, { fetchFn }, { shellyStaende: async () => [{ geraet: shelly, stand: { komponenten: [] } }] });
  assert.equal(r.ueber, 'iobroker');
  assert.ok(decodeURIComponent(urls[0]).includes('shelly.0.ble.3c:2e:f5:a8:42:24.*'));
});

test('Komponenten bedienen: Recht, Skripte nur Technik, Sensor ohne Schalter, Protokoll', async () => {
  const bedient = [];
  const protokoll = [];
  const stand = g.neuerStand({ register, holen: async (x) => (x.quelle === 'shelly2'
    ? { an: false, leistung_w: 0, komponenten: k.ausShelly(SHELLY_STATUS, SHELLY_CONFIG) }
    : { an: null, leistung_w: null, komponenten: [] }) });
  const app = express();
  app.use('/api/geraete', geraeteRouter({
    register, pool: poolAttrappe(), stand, authMiddleware: authAttrappe, kartenVermerk: (req, res, next) => next(),
    bedienen: async (x, komp, body, user) => {
      const b = k.befehl(komp, body);
      if (b.fehler) return { fehler: b.fehler, status: 400 };
      if (b.nurTechnik && !g.istTechnik(user)) return { fehler: 'nur Technik', status: 403 };
      bedient.push([x.id, b.methode, b.params]);
      return { ok: true };
    },
    protokoll: async (req, e) => { protokoll.push(e); },
  }));
  const server = app.listen(0);
  const basis = `http://127.0.0.1:${server.address().port}/api/geraete`;
  const post = async (pfad, wer, body) => (await fetch(basis + pfad, { method: 'POST', headers: { Authorization: `Bearer ${wer}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status;
  try {
    assert.equal(await post('/heizkessel-r9/komponenten/light:0', 'r9', { helligkeit: 10 }), 200);
    assert.deepEqual(bedient[0], ['heizkessel-r9', 'Light.Set', { id: 0, brightness: 10 }]);
    assert.equal(protokoll[0].aktion, 'bedient');
    assert.equal(protokoll[0].ziel, 'heizkessel-r9/light:0');
    assert.equal(await post('/heizkessel-r9/komponenten/script:1', 'r9', { laufen: false }), 404); // Skript für Bewohner unsichtbar
    assert.equal(await post('/heizkessel-r9/komponenten/script:1', 'technik', { laufen: false }), 200);
    assert.equal(await post('/heizkessel-r9/komponenten/input:0', 'r9', {}), 400);
    assert.equal(await post('/heizkessel-r9/komponenten/light:0', 'fremd', { an: true }), 404);
    assert.equal(await post('/heizkessel-r9/komponenten/..%2Fx', 'technik', { an: true }), 404);
    assert.equal(await post('/klima-heizungsraum-r9/komponenten/switch:0', 'technik', { an: true }), 404);
    assert.equal(await post('/klima-heizungsraum-r9/schalten', 'technik', { an: true }), 400);
    assert.equal(await post('/klima-heizungsraum-r9/zeitplaene', 'technik', { tage: [1], zeit: '06:00', aktion: 'an' }), 400);
    assert.equal(bedient.length, 2);
  } finally { server.close(); }
});
