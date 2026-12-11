// Schaltbare Geräte (Shelly, später Tuya-Entfeuchter) für Rosenweg Anlagen «Geräte».
//
// Anlass (Stefan 11.12.2026): Auf den geteilten Rosenweg-Telefonen lassen sich die
// Hersteller-Apps nicht nutzen (Anmeldung bei jedem Personenwechsel). Die Kern-API
// spricht deshalb selbst im Hausnetz mit den Geräten; die Apps sehen nur die API.
//
// Register geraete.json (Repo-Wurzel, im Image neben server.js): id, name, haus, ort,
// typ, quelle, host, kanal, gruppen. Nur Geräte aus dem Register werden abgefragt und
// geschaltet. Rechte: wer in einer der gruppen ist, darf sehen, schalten und Zeitpläne
// pflegen; Technik darf immer.
//
//   quelle 'shelly2'  Shelly Gen2/Pro, lokale RPC (Shelly.GetStatus/GetConfig, Switch.Set …),
//                     Digest-Anmeldung (SHA-256, Benutzer admin) mit SHELLY_PASSWORT,
//                     ohne Passwort, wenn das Gerät keines verlangt. Alle Komponenten
//                     (Eingänge, Add-on-Fühler, BTHome, Skripte …) werden selbst erkannt
//                     (lib/geraete-komponenten.js, Entscheid 11.12.2026 «voll unterstützen»).
//   quelle 'iobroker' nur lesen aus ioBroker shelly.0 (Feld iobroker = Geräte-Präfix):
//                     Batteriegeräte (H&T, Tür/Fenster), die schlafen, und Gen1 (Gas).
//   quelle 'ble'      BLU-Sensor (Feld mac): zuerst als BTHome-Gerät an einem Shelly
//                     aus dem Register, sonst aus ioBroker shelly.0.ble.<mac>.
//
// typ 'schalter' (Hauptschalter = Switch kanal, Zeitpläne) oder 'sensor' (nur Werte).
// ausblenden: Liste von Komponenten-Schlüsseln (z. B. "script:1"), die nicht gezeigt werden.
//
// Zeitpläne liegen in Postgres (geraete_zeitplaene) und laufen hier im Takt (Europe/Zurich).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const k = require('./geraete-komponenten');

const QUELLEN = ['shelly2', 'iobroker', 'ble'];
const TYPEN = ['schalter', 'sensor'];
const STAND_MS = 3000;
const CONFIG_MS = 5 * 60 * 1000;
const IOB_RE = /^shelly\.0\.[A-Za-z0-9#:_-]+(\.[A-Za-z0-9#:_-]+)*$/;
const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const IOBROKER_URL = () => (process.env.IOBROKER_API_URL || 'http://100.64.90.50:8087').replace(/\/+$/, '');
const ZEITPLAENE_MAX = 20;
const ZONE = 'Europe/Zurich';
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const HOST_RE = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(:\d{1,5})?$/;

// ─── Register ───────────────────────────────────────────────────────

const REGISTER_PFADE = [
  path.join(__dirname, '..', 'geraete.json'),
  path.join(__dirname, '..', '..', 'geraete.json'),
];

function validiere(reg) {
  const f = [];
  if (!reg || !Array.isArray(reg.geraete)) return ['geraete fehlt'];
  const ids = new Set();
  for (const g of reg.geraete) {
    const w = `Gerät ${g && g.id}`;
    if (!g || !ID_RE.test(g.id || '')) { f.push(`${w}: id ungültig`); continue; }
    if (ids.has(g.id)) f.push(`${w}: doppelt`);
    ids.add(g.id);
    if (!g.name || !g.haus) f.push(`${w}: name/haus fehlt`);
    if (!TYPEN.includes(g.typ)) f.push(`${w}: typ ungültig`);
    if (!QUELLEN.includes(g.quelle)) f.push(`${w}: quelle ungültig`);
    if (g.quelle === 'shelly2' && !HOST_RE.test(String(g.host || ''))) f.push(`${w}: host ungültig`);
    if (g.quelle === 'iobroker' && !IOB_RE.test(String(g.iobroker || ''))) f.push(`${w}: iobroker ungültig`);
    if (g.quelle === 'ble' && !MAC_RE.test(String(g.mac || ''))) f.push(`${w}: mac ungültig (klein, mit :)`);
    if (g.typ === 'schalter' && g.quelle !== 'shelly2') f.push(`${w}: schalter nur mit quelle shelly2`);
    if (g.typ === 'schalter' && (!Number.isInteger(g.kanal) || g.kanal < 0 || g.kanal > 3)) f.push(`${w}: kanal ungültig`);
    if (g.ausblenden !== undefined && !(Array.isArray(g.ausblenden) && g.ausblenden.every(x => typeof x === 'string'))) f.push(`${w}: ausblenden ungültig`);
    if (!Array.isArray(g.gruppen) || !g.gruppen.length || !g.gruppen.every(x => typeof x === 'string' && x)) f.push(`${w}: gruppen ungültig`);
  }
  return f;
}

function ladeRegister() {
  for (const p of REGISTER_PFADE) {
    if (!fs.existsSync(p)) continue;
    const reg = JSON.parse(fs.readFileSync(p, 'utf8'));
    const f = validiere(reg);
    if (f.length) throw new Error('geraete.json: ' + f.join('; '));
    return reg;
  }
  throw new Error('geraete.json nicht gefunden');
}

// ─── Rechte ─────────────────────────────────────────────────────────

const klein = (gruppen) => (gruppen || []).map(g => String(g).toLowerCase());
const istTechnik = (user) => Boolean(user && klein(user.groups).includes('technik'));

/** Sehen = schalten = Zeitpläne pflegen (Entscheid 11.12.2026: Rechte pro Gerät über Gruppen). */
function darf(geraet, user) {
  if (!user) return false;
  if (istTechnik(user)) return true;
  const eigene = klein(user.groups);
  return geraet.gruppen.some(g => eigene.includes(String(g).toLowerCase()));
}

// ─── Shelly Gen2: RPC mit Digest-Anmeldung ──────────────────────────

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function digestKopf(www, { methode, uri, passwort }) {
  const teil = (k) => { const m = new RegExp(`${k}="?([^",]+)"?`).exec(www); return m ? m[1] : ''; };
  const realm = teil('realm'), nonce = teil('nonce');
  const nc = '00000001', cnonce = crypto.randomBytes(8).toString('hex');
  const ha1 = sha256(`admin:${realm}:${passwort}`);
  const ha2 = sha256(`${methode}:${uri}`);
  const antwort = sha256(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
  return `Digest username="admin", realm="${realm}", nonce="${nonce}", uri="${uri}", algorithm=SHA-256, ` +
    `response="${antwort}", qop=auth, nc=${nc}, cnonce="${cnonce}"`;
}

/** Ein RPC-Aufruf (GET /rpc/<methode>?…). Folgt nie Weiterleitungen. */
async function shellyRpc(geraet, methode, params = {}, { fetchFn = fetch, passwort = process.env.SHELLY_PASSWORT || '' } = {}) {
  if (!HOST_RE.test(String(geraet.host))) throw new Error('ungültiger Host');
  const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  const uri = `/rpc/${methode}${q ? '?' + q : ''}`;
  const url = `http://${geraet.host}${uri}`;
  const opt = () => ({ signal: AbortSignal.timeout(4000), redirect: 'error', headers: {} });
  let r = await fetchFn(url, opt());
  if (r.status === 401) {
    const www = r.headers.get('www-authenticate') || '';
    if (!passwort || !/digest/i.test(www)) throw new Error('Gerät verlangt ein Passwort');
    const o = opt();
    o.headers.Authorization = digestKopf(www, { methode: 'GET', uri, passwort });
    r = await fetchFn(url, o);
  }
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// Konfiguration (Namen, BTHome-Adressen) ändert selten: 5 min merken.
const configSpeicher = new Map(); // host -> { zeit, config }
async function shellyConfig(geraet, opt) {
  const e = configSpeicher.get(geraet.host);
  if (e && Date.now() - e.zeit < CONFIG_MS) return e.config;
  const config = await shellyRpc(geraet, 'Shelly.GetConfig', {}, opt);
  configSpeicher.set(geraet.host, { zeit: Date.now(), config });
  return config;
}

/** Hauptschalter (kanal) aus den Komponenten. */
function hauptschalter(geraet, komponenten) {
  if (geraet.typ !== 'schalter') return { an: null, leistung_w: null };
  const s = komponenten.find(x => x.key === `switch:${geraet.kanal}`);
  return { an: s ? s.an : null, leistung_w: s ? s.leistung_w : null };
}

async function holeShelly(geraet, opt) {
  const [status, config] = await Promise.all([shellyRpc(geraet, 'Shelly.GetStatus', {}, opt), shellyConfig(geraet, opt)]);
  const komponenten = k.ausShelly(status, config);
  return { ...hauptschalter(geraet, komponenten), komponenten, ueber: 'shelly' };
}

async function iobJson(pfad, fetchFn = fetch) {
  const r = await fetchFn(IOBROKER_URL() + pfad, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!r.ok) throw new Error('ioBroker HTTP ' + r.status);
  return r.json();
}

// State-Liste je Präfix 10 min merken (neue States kommen selten dazu).
const iobListe = new Map(); // praefix -> { zeit, ids }
async function holeIobroker(praefix, { fetchFn = fetch } = {}) {
  if (!IOB_RE.test(praefix)) throw new Error('ungültiger ioBroker-Präfix');
  let e = iobListe.get(praefix);
  if (!e || Date.now() - e.zeit > 10 * 60 * 1000) {
    const objekte = await iobJson(`/objects?pattern=${encodeURIComponent(praefix + '.*')}&type=state`, fetchFn);
    e = { zeit: Date.now(), ids: Object.keys(objekte || {}).filter(id => id.startsWith(praefix + '.')) };
    iobListe.set(praefix, e);
  }
  const rel = (id) => id.slice(praefix.length + 1);
  const gesucht = e.ids.filter(id => k.ausIobroker({ [rel(id)]: { val: null } }).length);
  if (!gesucht.length) return { an: null, leistung_w: null, komponenten: [], ueber: 'iobroker' };
  const bulk = await iobJson('/getBulk/' + gesucht.map(encodeURIComponent).join(','), fetchFn);
  const states = {};
  for (const s of Array.isArray(bulk) ? bulk : []) if (s && gesucht.includes(s.id)) states[rel(s.id)] = { val: s.val, ts: s.ts };
  return { an: null, leistung_w: null, komponenten: k.ausIobroker(states), ueber: 'iobroker' };
}

/**
 * Stand eines Geräts. ctx.shellyStaende(): Stände aller Shelly im Register (für BLE über BTHome).
 */
async function standHolen(geraet, opt = {}, ctx = {}) {
  if (geraet.quelle === 'shelly2') return holeShelly(geraet, opt);
  if (geraet.quelle === 'iobroker') return holeIobroker(geraet.iobroker, opt);
  // ble: zuerst BTHome an einem Shelly (Entscheid «beides»), sonst ioBroker.
  const staende = ctx.shellyStaende ? await ctx.shellyStaende() : [];
  for (const { geraet: shelly, stand } of staende) {
    const dev = (stand.komponenten || []).find(x => x.art === 'ble-geraet' && x.adresse === geraet.mac);
    if (!dev) continue;
    const sensoren = stand.komponenten.filter(x => x.art === 'messwert' && x.ble === geraet.mac);
    return { an: null, leistung_w: null, komponenten: [dev, ...sensoren], ueber: `bthome:${shelly.id}` };
  }
  return holeIobroker(`shelly.0.ble.${geraet.mac}`, opt);
}

async function setzen(geraet, an, opt) {
  await shellyRpc(geraet, 'Switch.Set', { id: geraet.kanal, on: an ? 'true' : 'false' }, opt);
}

/** Komponente bedienen (nur shelly2). -> { ok } | { fehler, status } */
async function bedienen(geraet, komponente, body, user, opt) {
  const b = k.befehl(komponente, body);
  if (b.fehler) return { fehler: b.fehler, status: 400 };
  if (b.nurTechnik && !istTechnik(user)) return { fehler: 'Nur Technik darf Skripte starten oder stoppen.', status: 403 };
  await shellyRpc(geraet, b.methode, b.params, opt);
  return { ok: true };
}

// ─── Stand mit kurzem Zwischenspeicher ──────────────────────────────

function neuerStand({ holen = standHolen, ms = STAND_MS, jetzt = () => Date.now(), register = null } = {}) {
  const speicher = new Map(); // id -> { zeit, stand, laeuft }
  const shellyStaende = () => Promise.all((register ? register.geraete : [])
    .filter(x => x.quelle === 'shelly2')
    .map(async x => ({ geraet: x, stand: await lesen(x) })));
  async function lesen(geraet) {
    const e = speicher.get(geraet.id);
    if (e && e.stand && jetzt() - e.zeit < ms) return e.stand;
    if (e && e.laeuft) return e.laeuft;
    const laeuft = holen(geraet, {}, { shellyStaende })
      .then(s => ({ komponenten: [], ...s, erreichbar: true }))
      .catch(() => ({ an: null, leistung_w: null, komponenten: [], erreichbar: false }))
      .then(stand => { speicher.set(geraet.id, { zeit: jetzt(), stand }); return stand; });
    speicher.set(geraet.id, { ...(e || {}), laeuft });
    return laeuft;
  }
  return { lesen, vergessen: (id) => speicher.delete(id) };
}

/** Sichtbare Komponenten: ohne ausgeblendete, Skripte nur für Technik; mit bedienbar. */
function komponentenFuer(geraet, stand, user) {
  const aus = new Set(geraet.ausblenden || []);
  const technik = istTechnik(user);
  const shelly = geraet.quelle === 'shelly2';
  return (stand.komponenten || [])
    .filter(x => !aus.has(x.key) && (x.art !== 'skript' || technik))
    .map(x => ({ ...x, bedienbar: shelly && k.BEDIENBAR.includes(x.art) && (x.art === 'skript' ? technik : darf(geraet, user)) }));
}

function zeile(geraet, stand, user) {
  return {
    id: geraet.id, name: geraet.name, haus: geraet.haus, ort: geraet.ort || null, typ: geraet.typ,
    an: stand.an, leistung_w: stand.leistung_w, erreichbar: stand.erreichbar,
    darf_schalten: geraet.typ === 'schalter' && darf(geraet, user),
    // Komponente des Hauptschalters (an/leistung_w oben), damit die App sie nicht doppelt zeigt
    hauptschalter: geraet.typ === 'schalter' ? `switch:${geraet.kanal}` : null,
    ueber: stand.ueber || null,
    komponenten: komponentenFuer(geraet, stand, user),
  };
}

// ─── Zeitpläne ──────────────────────────────────────────────────────

const SQL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS geraete_zeitplaene (
    id SERIAL PRIMARY KEY,
    geraet TEXT NOT NULL,
    tage SMALLINT[] NOT NULL,
    zeit TEXT NOT NULL,
    aktion TEXT NOT NULL,
    aktiv BOOLEAN NOT NULL DEFAULT true,
    zuletzt TEXT,
    erstellt_von TEXT,
    geaendert TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS geraete_zeitplaene_geraet ON geraete_zeitplaene (geraet);`;

/** Prüft und normalisiert einen Zeitplan aus der Anfrage. -> { wert } | { fehler } */
function zeitplanPruefen(b) {
  const tage = Array.isArray(b?.tage) ? [...new Set(b.tage)].sort() : null;
  if (!tage || !tage.length || !tage.every(t => Number.isInteger(t) && t >= 1 && t <= 7)) return { fehler: 'tage: Liste aus 1 (Montag) bis 7 (Sonntag).' };
  const zeit = String(b?.zeit || '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(zeit)) return { fehler: 'zeit: HH:MM' };
  if (!['an', 'aus'].includes(b?.aktion)) return { fehler: 'aktion: an oder aus' };
  const aktiv = b?.aktiv === undefined ? true : b.aktiv;
  if (typeof aktiv !== 'boolean') return { fehler: 'aktiv: true oder false' };
  return { wert: { tage, zeit, aktion: b.aktion, aktiv } };
}

const zeitplanAus = (r) => ({ id: r.id, tage: r.tage.map(Number), zeit: r.zeit, aktion: r.aktion, aktiv: r.aktiv });

/** Wochentag (1 = Montag), HH:MM und Datum in Zürich. */
function zuerichJetzt(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('de-CH', {
    timeZone: ZONE, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map(x => [x.type, x.value]));
  const tage = { Mo: 1, Di: 2, Mi: 3, Do: 4, Fr: 5, Sa: 6, So: 7 };
  return { tag: tage[p.weekday.replace('.', '')], zeit: `${p.hour}:${p.minute}`, datum: `${p.year}-${p.month}-${p.day}` };
}

/**
 * Ein Takt: fällige Zeitpläne ausführen (einmal je Minute, auch wenn der Takt öfter läuft).
 * Verpasste Minuten (API stand still) werden nicht nachgeholt.
 */
async function zeitplaeneTakt({ pool, register, setzenFn = setzen, protokoll = async () => {}, jetzt = new Date(), log = console }) {
  const z = zuerichJetzt(jetzt);
  const marke = `${z.datum} ${z.zeit}`;
  const r = await pool.query(
    `SELECT * FROM geraete_zeitplaene WHERE aktiv AND zeit = $1 AND $2 = ANY(tage) AND (zuletzt IS NULL OR zuletzt <> $3)`,
    [z.zeit, z.tag, marke]);
  const byId = new Map(register.geraete.map(g => [g.id, g]));
  let ausgefuehrt = 0;
  for (const zp of r.rows) {
    const g = byId.get(zp.geraet);
    await pool.query('UPDATE geraete_zeitplaene SET zuletzt = $1 WHERE id = $2', [marke, zp.id]);
    if (!g) continue;
    const an = zp.aktion === 'an';
    try {
      await setzenFn(g, an);
      ausgefuehrt++;
      await protokoll({ bereich: 'geraete', aktion: 'zeitplan', ziel: g.id, neu: an ? 'EIN' : 'AUS', detail: `${g.name} · Zeitplan ${zp.id}`, art: 'zeitplan' });
    } catch (e) {
      log.error(`[geraete] Zeitplan ${zp.id} (${g.id}):`, e.message);
      await protokoll({ bereich: 'geraete', aktion: 'zeitplan-fehlgeschlagen', ziel: g.id, neu: an ? 'EIN' : 'AUS', detail: `${g.name} · Zeitplan ${zp.id}`, art: 'zeitplan' });
    }
  }
  return ausgefuehrt;
}

module.exports = {
  ZEITPLAENE_MAX, SQL_SCHEMA, ID_RE,
  validiere, ladeRegister, darf, istTechnik, digestKopf, shellyRpc, standHolen, setzen, bedienen,
  holeIobroker, neuerStand, zeile, komponentenFuer, zeitplanPruefen, zeitplanAus, zuerichJetzt, zeitplaeneTakt,
};
