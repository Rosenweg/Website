// Anlagen-Ansicht (Steuerung & Anlagen): Register, Rechte, Werte holen, Live.
//
// Das Register anlagen.json (Repo-Wurzel, im Image neben server.js) beschreibt
// jede Anlage: Name, Haus, erlaubte Gruppen, Quelle, Schema-Bilder und die
// Werte, die es von ihr gibt. Die Kern-API holt die Werte serverseitig:
//   quelle 'iobroker'  ioBroker simple-api (REST, Port 8087), nur die States
//                      aus dem Register; Schalten über /set/<state>
//   quelle 'energie'   Energie-Collector (solar-live, live/<zaehler>,
//                      ueberschuss-live), nur die Themen aus dem Register
//   quelle 'salz'      Salzvorrat (routes/salz.js lagerUebersicht)
// Die Seite spricht nie mit der Quelle; sie bekommt nur Werte, die im
// Register stehen, und nur von Anlagen, die ihre Gruppen sehen dürfen.
//
// DATENSCHUTZ (Entscheid Stefan 02.12.2026): Wohnungs- und Hobbyraumzähler
// werden nie abgefragt, keine kWh je Wohnung; von Wohnungen nur die Leistung der
// Überschuss-Verbraucher. Für Produktion, Netz, Allgemein und Heizstab sind
// Leistung und Tageswerte (kWh) erlaubt. validiere() lässt anderes nicht zu.
//
// Live: ein Abfrage-Takt je Anlage für alle Zuschauer gemeinsam (alle 3 s,
// nur solange jemand zusieht). Ist die Quelle nicht erreichbar, bleibt der
// Status "keine-verbindung" — kein Absturz, die Werte sind dann leer.
const fs = require('fs');
const path = require('path');

const IOBROKER_URL = () => (process.env.IOBROKER_API_URL || 'http://100.64.90.50:8087').replace(/\/+$/, '');
const COLLECTOR_URL = () => (process.env.ENERGY_COLLECTOR_URL || 'http://energy-collector:3001').replace(/\/+$/, '');
const TAKT_MS = 3000;
const QUELLEN = ['iobroker', 'energie', 'salz'];
const SALZ_FELDER = ['bestand_saecke', 'bestand_kg', 'reichweite_wochen', 'verbrauch_kg_woche', 'naechster_sack'];
const STUFEN = ['ok', 'warn', 'alarm'];

// ─── Register ───────────────────────────────────────────────────────

const REGISTER_PFADE = [
  path.join(__dirname, '..', 'anlagen.json'),
  path.join(__dirname, '..', '..', 'anlagen.json'),
];

// Erlaubte Themen der Quelle 'energie'. Nie Verbrauch (kWh), nie Wohnungszähler.
const THEMA_SOLAR = /^solar\/(production_w|grid_w|consumption_w|self_pct|feed_in_w|draw_w|wr[1-9]_w|today_production_kwh|today_feed_in_kwh|ueberschuss_w)$/;
const THEMA_ZAEHLER = /^meter\/(r\d+-(haupt|allgemein|heizstab|produktion))\/power_w$/;
// Tageswert in kWh: nur für Produktion/Netz/Allgemein/Heizstab (Entscheid Stefan 02.12.2026), nie für Wohnungs-/Hobbyraumzähler
const THEMA_TAG = /^meter\/(r\d+-(allgemein|heizstab))\/today_kwh$/;
const THEMA_UEBERSCHUSS = /^ueberschuss\/[a-z0-9]+(?:-[a-z0-9]+)*\/total_w$/;

/** Fehlerliste (leer = in Ordnung). */
function validiere(reg) {
  const f = [];
  if (!reg || !Array.isArray(reg.anlagen)) return ['anlagen fehlt'];
  const ids = new Set();
  for (const a of reg.anlagen) {
    const w = `Anlage ${a && a.id}`;
    if (!a || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(a.id || '')) { f.push(`${w}: id ungültig`); continue; }
    if (ids.has(a.id)) f.push(`${w}: doppelt`);
    ids.add(a.id);
    if (!a.name || !a.haus) f.push(`${w}: name/haus fehlt`);
    if (!QUELLEN.includes(a.quelle)) f.push(`${w}: quelle ungültig`);
    if (!(a.gruppen === null || a.gruppen === 'salz' || (Array.isArray(a.gruppen) && a.gruppen.every(g => typeof g === 'string' && g)))) f.push(`${w}: gruppen ungültig`);
    if (a.gruppen === 'salz' && a.quelle !== 'salz') f.push(`${w}: gruppen "salz" nur bei quelle salz`);
    if (Array.isArray(a.gruppen) && !a.gruppen.length) f.push(`${w}: gruppen leer (null = alle)`);
    const sc = a.schema;
    const bild = (s, n) => {
      if (!s || !/^\/img\/anlagen\/[a-z0-9-]+\.svg$/.test(s.datei || '') || !(s.breit > 0) || !(s.hoch > 0)) f.push(`${w}: ${n} ungültig`);
    };
    bild(sc, 'schema'); bild(sc && sc.hochformat, 'schema.hochformat');
    const keys = new Set();
    for (const v of a.werte || []) {
      const wv = `${w} Wert ${v && v.key}`;
      if (!v || !/^[a-z0-9_]+$/.test(v.key || '')) { f.push(`${wv}: key ungültig`); continue; }
      if (keys.has(v.key)) f.push(`${wv}: doppelt`);
      keys.add(v.key);
      if (!v.label) f.push(`${wv}: label fehlt`);
      if (a.quelle === 'iobroker' && !(typeof v.state === 'string' && /^[A-Za-z0-9_.#\-]+$/.test(v.state))) f.push(`${wv}: state ungültig`);
      if (a.quelle === 'energie') {
        const t = String(v.topic || '');
        if (!(THEMA_SOLAR.test(t) || THEMA_ZAEHLER.test(t) || THEMA_TAG.test(t) || THEMA_UEBERSCHUSS.test(t))) f.push(`${wv}: topic nicht erlaubt (keine Wohnungs-/Hobbyraumzähler, keine kWh je Wohnung)`);
      }
      // Überschuss je Wohnung/Hobbyraum nur für Angemeldete (Entscheid Stefan 02.12.2026): bei offenen Anlagen Pflichtfeld
      if (a.quelle === 'energie' && THEMA_UEBERSCHUSS.test(String(v.topic || '')) && a.gruppen === null && v.nur_angemeldet !== true) {
        f.push(`${wv}: Überschuss je Wohnung in einer offenen Anlage braucht nur_angemeldet: true`);
      }
      if (a.quelle === 'salz' && !SALZ_FELDER.includes(v.feld)) f.push(`${wv}: feld ungültig`);
      if (v.schaltbar && !(a.quelle === 'iobroker' && v.typ === 'bool')) f.push(`${wv}: schaltbar nur bei iobroker-Schaltern (typ bool)`);
    }
    for (const k of a.kurz || []) if (!keys.has(k)) f.push(`${w}: kurz "${k}" unbekannt`);
  }
  return f;
}

let registerCache = null;
function ladeRegister(pfade = REGISTER_PFADE) {
  if (registerCache && pfade === REGISTER_PFADE) return registerCache;
  for (const p of pfade) {
    let roh;
    try { roh = fs.readFileSync(p, 'utf8'); } catch { continue; }
    const reg = JSON.parse(roh);
    const fehler = validiere(reg);
    if (fehler.length) throw new Error(`anlagen.json ungültig: ${fehler.slice(0, 5).join('; ')}`);
    if (pfade === REGISTER_PFADE) registerCache = reg;
    return reg;
  }
  throw new Error('anlagen.json nicht gefunden');
}

// ─── Rechte ─────────────────────────────────────────────────────────

const klein = (gruppen) => (gruppen || []).map(g => String(g).toLowerCase());
const istTechnikGruppe = (gruppen) => klein(gruppen).includes('technik');
const istTechnikOderPraesident = (gruppen) => klein(gruppen).some(g => g === 'technik' || g === 'präsident' || g === 'praesident');

/**
 * Darf diese Person die Anlage sehen? user = null ohne Anmeldung.
 * salzDarf(user, lager) -> Promise<boolean> wird nur für gruppen "salz" gefragt.
 */
async function darfSehen(anlage, user, salzDarf) {
  if (anlage.gruppen === null) return true;
  if (!user) return false;
  if (user.isAdmin || istTechnikOderPraesident(user.groups)) return true;
  if (anlage.gruppen === 'salz') return salzDarf ? Boolean(await salzDarf(user, anlage.lager)) : false;
  const eigene = klein(user.groups);
  return anlage.gruppen.some(g => eigene.includes(String(g).toLowerCase()));
}

/** Schalten darf nur die Gruppe technik (nicht Präsident, nicht Bewohner). */
function darfSchalten(user) {
  return Boolean(user && istTechnikGruppe(user.groups));
}

// ─── Werte umrechnen ────────────────────────────────────────────────

const zuBool = (x) => x === true || x === 1 || String(x).toLowerCase() === 'true' || x === '1';
const istLeer = (x) => x === null || x === undefined || x === '';

/** Rohwert -> { w, t, s, r }: Wert, Anzeigetext, Stufe (ok|warn|alarm), Richtung. */
function wandle(def, roh) {
  const leer = { w: null, t: '–', s: null };
  if (istLeer(roh)) return leer;
  const typ = def.typ || 'zahl';
  if (typ === 'zahl') {
    let n = Number(roh);
    if (!Number.isFinite(n)) return leer;
    n = n * (def.faktor == null ? 1 : def.faktor);
    const dez = def.dez == null ? 1 : def.dez;
    const rund = Math.round(n * 10 ** dez) / 10 ** dez;
    const out = { w: rund, t: (def.abs ? Math.abs(rund) : rund).toFixed(dez), s: 'ok' };
    if (def.warn) {
      if (def.warn.rot != null && rund >= def.warn.rot) out.s = 'alarm';
      else if (def.warn.gelb != null && rund >= def.warn.gelb) out.s = 'warn';
    }
    if (def.richtung) out.r = rund < 0 ? def.richtung.neg : rund > 0 ? def.richtung.pos : null;
    return out;
  }
  if (typ === 'bool') {
    const b = zuBool(roh);
    return { w: b, t: (def.texte && def.texte[String(b)]) || (b ? 'EIN' : 'AUS'), s: null };
  }
  if (typ === 'gas') {
    const alarm = String(roh).toLowerCase() !== 'none';
    return { w: alarm, t: alarm ? 'ALARM' : 'NORMAL', s: alarm ? 'alarm' : 'ok' };
  }
  if (typ === 'datum') {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(roh));
    return m ? { w: `${m[1]}-${m[2]}-${m[3]}`, t: `${m[3]}.${m[2]}.${m[1]}`, s: null } : leer;
  }
  const s = String(roh);
  return { w: s, t: (def.texte && def.texte[s.toLowerCase()]) || s, s: null };
}

/** Alle Werte der Anlage aus dem Rohdaten-Objekt { key: roh } -> { key: {w,t,s,r} } und Gesamtstufe. */
function werteBauen(anlage, roh, zusatzStufe) {
  const werte = {};
  let stufe = 'ok';
  const rang = (s) => STUFEN.indexOf(s);
  for (const v of anlage.werte) {
    const x = wandle(v, roh[v.key]);
    werte[v.key] = x;
    if (x.s && rang(x.s) > rang(stufe)) stufe = x.s;
  }
  if (zusatzStufe && rang(zusatzStufe) > rang(stufe)) stufe = zusatzStufe;
  return { werte, stufe };
}

// ─── Quellen ────────────────────────────────────────────────────────

async function holeJson(fetchFn, url, opts = {}, ms = 4000) {
  const r = await fetchFn(url, { ...opts, signal: AbortSignal.timeout(ms), redirect: 'error' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** ioBroker: getBulk nur mit den States aus dem Register. Rückgabe { verbunden, roh }. */
async function holeIobroker(anlage, { fetchFn = fetch } = {}) {
  const states = [...new Set(anlage.werte.map(v => v.state))];
  const antwort = await holeJson(fetchFn, `${IOBROKER_URL()}/getBulk/${states.map(encodeURIComponent).join(',')}`);
  if (!Array.isArray(antwort)) throw new Error('getBulk: Antwort ungültig');
  const nachId = new Map();
  for (const e of antwort) if (e && typeof e === 'object' && typeof e.id === 'string' && 'val' in e) nachId.set(e.id, e.val);
  const roh = {};
  for (const v of anlage.werte) roh[v.key] = nachId.has(v.state) ? nachId.get(v.state) : null;
  return { verbunden: true, roh };
}

/** ioBroker schalten: GET /set/<state>?value=true|false. Nur Register-State, nur bool. */
async function schalteIobroker(anlage, key, wert, { fetchFn = fetch } = {}) {
  const v = anlage.werte.find(x => x.key === key);
  if (!v || !v.schaltbar || v.typ !== 'bool' || typeof wert !== 'boolean') throw new Error('nicht schaltbar');
  const r = await fetchFn(`${IOBROKER_URL()}/set/${encodeURIComponent(v.state)}?value=${wert ? 'true' : 'false'}`,
    { signal: AbortSignal.timeout(4000), redirect: 'error' });
  if (!r.ok) throw new Error(`ioBroker HTTP ${r.status}`);
}

/** Energie-Collector: nur die Themen aus dem Register, nur Leistung. */
async function holeEnergie(anlage, { fetchFn = fetch } = {}) {
  const kopf = process.env.ENERGY_ADMIN_API_KEY ? { Authorization: `Bearer ${process.env.ENERGY_ADMIN_API_KEY}` } : {};
  const hole = (pfad) => holeJson(fetchFn, `${COLLECTOR_URL()}/api/energy${pfad}`, { headers: kopf });
  const themen = anlage.werte.map(v => v.topic);
  const flach = {};
  let verbunden = false;

  if (themen.some(t => t.startsWith('solar/'))) {
    try {
      const s = await hole(`/solar-live?anlage=${encodeURIComponent(anlage.energie_anlage || 'r9')}`);
      verbunden = true;
      for (const t of themen.filter(x => x.startsWith('solar/'))) {
        const feld = t.slice('solar/'.length);
        // wr<n>_w gibt es in den Collector-Daten (noch) nicht -> bleibt leer, wird "–"
        if (s && typeof s[feld] === 'number') flach[t] = s[feld];
      }
      // Tageswerte aus solar-live (Wh -> kWh); nur Produktion und Einspeisung
      if (s && s.today) {
        if (typeof s.today.production_wh === 'number') flach['solar/today_production_kwh'] = s.today.production_wh / 1000;
        if (typeof s.today.feed_in_wh === 'number') flach['solar/today_feed_in_kwh'] = s.today.feed_in_wh / 1000;
      }
      // Summe aller Überschuss-Verbraucher (ohne Aufteilung auf Wohnungen)
      if (s && s.ueberschuss && s.ueberschuss.online !== false && typeof s.ueberschuss.power_w === 'number') flach['solar/ueberschuss_w'] = s.ueberschuss.power_w;
    } catch (e) { console.warn('[anlagen] solar-live:', e.message); }
  }
  for (const t of themen.filter(x => THEMA_ZAEHLER.test(x))) {
    const id = THEMA_ZAEHLER.exec(t)[1];
    try {
      const m = await hole(`/live/${encodeURIComponent(id)}`);
      verbunden = true;
      if (m && typeof m.power_w === 'number') flach[t] = m.power_w;   // nur Leistung, nie kWh
    } catch (e) { console.warn(`[anlagen] live/${id}:`, e.message); }
  }
  for (const t of themen.filter(x => THEMA_TAG.test(x))) {
    const id = THEMA_TAG.exec(t)[1];
    try {
      const m = await hole(`/today/${encodeURIComponent(id)}`);
      verbunden = true;
      if (m && m.consumption_kwh != null && Number.isFinite(Number(m.consumption_kwh))) flach[t] = Number(m.consumption_kwh);   // nur der Tageswert
    } catch (e) { console.warn(`[anlagen] today/${id}:`, e.message); }
  }
  if (themen.some(t => THEMA_UEBERSCHUSS.test(t))) {
    try {
      const u = await hole('/ueberschuss-live');   // { <wohnung>: { w, online } }, nur Leistung
      verbunden = true;
      for (const t of themen.filter(x => THEMA_UEBERSCHUSS.test(x))) {
        const e = u && u[t.split('/')[1]];
        if (e && e.online !== false && typeof e.w === 'number') flach[t] = e.w;
      }
    } catch (e) { console.warn('[anlagen] ueberschuss-live:', e.message); }
  }
  const roh = {};
  for (const v of anlage.werte) roh[v.key] = flach[v.topic] === undefined ? null : flach[v.topic];
  return { verbunden, roh };
}

/** Salz: Lager aus lagerUebersicht(). salz = Modul routes/salz.js (oder Attrappe). */
async function holeSalz(anlage, { salz } = {}) {
  const mod = salz || require('../routes/salz');
  await mod.ensureSchema();
  const lager = (await mod.lagerUebersicht()).find(l => l.schluessel === anlage.lager);
  if (!lager) return { verbunden: true, roh: {}, stufe: null };
  const roh = {};
  for (const v of anlage.werte) roh[v.key] = lager[v.feld] === undefined ? null : lager[v.feld];
  // Noch nie gebucht = noch nicht in Betrieb: keine Warnung (wie salz.html)
  const stufe = lager.knapp ? (lager.bestand_saecke <= 0 ? 'alarm' : 'warn') : 'ok';
  return { verbunden: true, roh, stufe };
}

// ─── Live-Verwaltung ────────────────────────────────────────────────

const STATUS_TEXT = { ok: 'OK', warn: 'Achtung', alarm: 'Alarm', 'keine-verbindung': 'Keine Verbindung' };

/**
 * Ein Abfrage-Takt je Anlage für alle Zuschauer. holer = { iobroker, energie, salz }:
 * async (anlage) -> { verbunden, roh, stufe? }; für Tests austauschbar.
 */
function neuesLive({ register, holer, taktMs = TAKT_MS, jetzt = () => Date.now() } = {}) {
  const reg = register || ladeRegister();
  const quellen = { iobroker: holeIobroker, energie: holeEnergie, salz: holeSalz, ...(holer || {}) };
  const byId = new Map(reg.anlagen.map(a => [a.id, a]));
  const stand = new Map();        // id -> { ts, daten } letzter Stand
  const laufend = new Map();      // id -> Promise (gemeinsame Abfrage)
  const hoerer = new Map();       // id -> { set:Set<fn>, timer }

  async function abfragen(id) {
    const a = byId.get(id);
    let verbunden = false, roh = {}, zusatz = null;
    try {
      const r = await quellen[a.quelle](a);
      verbunden = Boolean(r.verbunden); roh = r.roh || {}; zusatz = r.stufe || null;
    } catch (e) {
      console.warn(`[anlagen] ${id}: Quelle nicht erreichbar: ${e.message}`);
    }
    const { werte, stufe } = verbunden ? werteBauen(a, roh, zusatz) : werteBauen(a, {}, null);
    const status = verbunden ? stufe : 'keine-verbindung';
    const daten = { id, ts: new Date(jetzt()).toISOString(), verbunden, status, status_text: STATUS_TEXT[status], werte };
    stand.set(id, { ts: jetzt(), daten });
    return daten;
  }

  /** Aktueller Stand; höchstens alle taktMs/2 neu abgefragt, gleichzeitige Aufrufe teilen sich die Abfrage. */
  function snapshot(id) {
    const s = stand.get(id);
    if (s && jetzt() - s.ts < taktMs / 2) return Promise.resolve(s.daten);
    if (!laufend.has(id)) laufend.set(id, abfragen(id).finally(() => laufend.delete(id)));
    return laufend.get(id);
  }

  /** Zuschauer anmelden; fn(daten) bei jedem Takt. Rückgabe: abmelden(). */
  function abonnieren(id, fn) {
    let h = hoerer.get(id);
    if (!h) {
      h = { set: new Set(), timer: null };
      hoerer.set(id, h);
      const tick = () => snapshot(id).then(d => { for (const f of [...h.set]) f(d); }).catch(() => {});
      h.timer = setInterval(tick, taktMs);
      if (h.timer.unref) h.timer.unref();
    }
    h.set.add(fn);
    snapshot(id).then(fn).catch(() => {});
    return () => {
      h.set.delete(fn);
      if (!h.set.size) { clearInterval(h.timer); hoerer.delete(id); }
    };
  }

  /** Nach einem Schalten sofort neu abfragen. */
  function vergessen(id) { stand.delete(id); }

  return { snapshot, abonnieren, vergessen, anzahlHoerer: () => [...hoerer.values()].reduce((n, h) => n + h.set.size, 0) };
}

// ─── Sicht für die Seite ────────────────────────────────────────────

/** Dürfen Werte mit nur_angemeldet gezeigt werden? (user = null ohne Anmeldung) */
const sichtbarFuer = (v, user) => !v.nur_angemeldet || Boolean(user);

/** Stand ohne die Werte, die diese Person nicht sehen darf (gemeinsamer Takt, Filter je Zuschauer). */
function standFuer(anlage, daten, user) {
  if (user || !anlage.werte.some(v => v.nur_angemeldet)) return daten;
  const werte = {};
  for (const v of anlage.werte) if (sichtbarFuer(v, user) && v.key in daten.werte) werte[v.key] = daten.werte[v.key];
  return { ...daten, werte };
}

/** Register-Eintrag für die Seite: ohne State-IDs/Themen/Felder der Quelle. */
function oeffentlich(anlage, user) {
  const schalten = darfSchalten(user);
  return {
    id: anlage.id, name: anlage.name, haus: anlage.haus, haus_name: anlage.haus_name || anlage.haus,
    beschreibung: anlage.beschreibung || '', schema: anlage.schema,
    technik_link: user && istTechnikGruppe(user.groups) ? anlage.technik_link || null : null,
    mehr_nach_anmeldung: !user && anlage.werte.some(v => v.nur_angemeldet),
    werte: anlage.werte.filter(v => sichtbarFuer(v, user)).map(v => ({
      key: v.key, label: v.label, einheit: v.einheit || '', typ: v.typ || 'zahl', gruppe: v.gruppe || null,
      dez: v.dez == null ? 1 : v.dez, an_ab: v.an_ab == null ? null : v.an_ab, hinweis: v.hinweis || null,
      schaltbar: Boolean(v.schaltbar && schalten),
    })),
    kurz: (anlage.kurz || []).filter(k => sichtbarFuer(anlage.werte.find(v => v.key === k), user)),
  };
}

/** Eine Zeile der Übersicht: Status und Kurzwerte. */
function listenZeile(anlage, daten, user) {
  return {
    id: anlage.id, name: anlage.name, haus: anlage.haus, haus_name: anlage.haus_name || anlage.haus,
    status: daten.status, status_text: daten.status_text, verbunden: daten.verbunden,
    kurz: (anlage.kurz || []).filter(k => sichtbarFuer(anlage.werte.find(v => v.key === k), user)).map(k => {
      const v = anlage.werte.find(x => x.key === k);
      const w = daten.werte[k];
      return { key: k, label: v.label, t: w.t, einheit: v.einheit || '', r: w.r || null };
    }),
  };
}

module.exports = {
  validiere, ladeRegister, darfSehen, darfSchalten, wandle, werteBauen, neuesLive, oeffentlich, listenZeile, standFuer,
  holeIobroker, holeEnergie, holeSalz, schalteIobroker, istTechnikGruppe, TAKT_MS, STATUS_TEXT,
};
