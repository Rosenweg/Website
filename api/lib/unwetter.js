// Amtliche Unwetterwarnungen für den Rosenweg (4303 Kaiseraugst) – Push an Rosenweg Wetter.
// Entscheide Stefan 22.12.2026: Push für amtliche Warnungen, Stufe in der App wählbar (Vorgabe 3),
// Gefahrenarten einzeln, Warnung in der Meldung mitschicken (öffentlich, nichts Persönliches),
// Nachtruhe wählbar für Stufe 1–3 (Vorgabe aus), ab Stufe 4 immer. Doku: docs/unwetter.md.
//
// Schalter: UNWETTER=1 schaltet Abruf und Versand ein. Vorgabe AUS – der Code darf ausgerollt
// sein, bevor MeteoSchweiz die offenen Fragen beantwortet hat (Mail-Entwurf 22.12.2026).
//
// Quellen (austauschbar, je einzeln wählbar über UNWETTER_QUELLEN):
//   meteoalarm       Wetterwarnungen von MeteoSchweiz über den MeteoAlarm-Feed (EUMETNET), CAP 1.2.
//                    MeteoSchweiz selbst hat in den Open Data keine Warnungen (geprüft 22.12.2026).
//                    Pflichten (meteoalarm.org Terms): Quelle nennen, Ausgabezeit, Link auf
//                    meteoalarm.org, Text unverändert, Verzug im Mittel < 5 min, nie > 10 min.
//   bafu-hochwasser  Hochwasserwarnkarte BAFU (opendata.swiss «hochwasserwarnkarte»), Stufe 1–5,
//                    Flussabschnitte (Hochrhein) und Regionen.
//   bafu-waldbrand   Waldbrandgefahr BAFU (opendata.swiss «waldbrandgefahrenwarnung»), Stufe 1–5
//                    je Warnregion (für Kaiseraugst: Kanton Aargau).
//
// Aufbau wie lib/wetter-ersatz.js: reine Funktionen (lesen, Fläche, Stufe) und eine Fabrik
// `erstelle({ speicher, abruf, melden, ... })` – Tests laufen ohne Netz und ohne Postgres.
'use strict';

const APP = 'ch.rosenweg4303.wetter';

/** Gefahrenarten der App (Schlüssel bleiben fest; Reihenfolge = Anzeige). */
const ARTEN = Object.freeze([
  { key: 'sturm', name: 'Sturm, Wind' },
  { key: 'gewitter', name: 'Gewitter' },
  { key: 'regen', name: 'Regen, Starkregen' },
  { key: 'schnee', name: 'Schnee, Glätte' },
  { key: 'hitze', name: 'Hitze' },
  { key: 'kaelte', name: 'Kälte, Frost' },
  { key: 'hochwasser', name: 'Hochwasser' },
  { key: 'waldbrand', name: 'Waldbrand' },
  { key: 'andere', name: 'Andere (Nebel, Lawinen …)' },
]);
const ART_KEYS = new Set(ARTEN.map(a => a.key));

// MeteoAlarm awareness_type (Nummer vorne) -> unsere Art
const MA_TYP = {
  1: 'sturm', 2: 'schnee', 3: 'gewitter', 4: 'andere', 5: 'hitze', 6: 'kaelte', 7: 'andere',
  8: 'waldbrand', 9: 'andere', 10: 'regen', 12: 'hochwasser', 13: 'regen',
};

const QUELLEN_NAMEN = {
  meteoalarm: 'MeteoSchweiz (über MeteoAlarm)',
  'bafu-hochwasser': 'BAFU Hochwasserwarnkarte',
  'bafu-waldbrand': 'BAFU Waldbrandgefahr',
};

const MIN = 60 * 1000;
const ENTWARN_MIN = 10;   // "fehlt" gibt frühestens nach so vielen Minuten eine Entwarnung
// Grenzen (Durchsicht Website#472): Antwortgrösse, Einträge, Textlängen, Push
const GRENZE = Object.freeze({
  bytes: 5 * 1024 * 1024,   // eine Antwort höchstens 5 MB
  eintraege: 3000,           // Atom-Einträge je Feed
  eintragZeichen: 200000,   // ein Atom-Eintrag (Polygone)
  treffer: 20,              // Warnungen am Ort je Quelle und Lauf
  id: 200,                  // Kennung einer Meldung
  titel: 300, text: 4000, region: 200, sprachen: 6, meldungen: 50,
  pushJeStunde: 6,          // Warn-Push je Person und Stunde (Stufe 4/5 ausgenommen)
  polygone: 50,             // Polygone je Feed-Eintrag
  features: 5000,           // BAFU: Features je Datei
});
/** Eine Grenze ist überschritten: Quelle bleibt beim letzten Stand und das NOC zeigt sofort rot */
/** Antwort da, aber unlesbar (abgeschnitten, kaputter Eintrag): Quelle eingefroren -> NOC sofort rot */
class InhaltFehler extends Error {}
/** Eine Grenze ist überschritten: ebenso eingefroren, NOC sofort rot */
class GrenzFehler extends InhaltFehler {}
/** Lesefehler (auch TypeError, SyntaxError aus JSON.parse) als InhaltFehler weitergeben */
function alsInhalt(name, f) {
  try { return f(); } catch (e) { throw e instanceof InhaltFehler ? e : new InhaltFehler(`${name}: ${e.message || e}`); }
}
const kuerzen = (v, n) => { const t = String(v ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const crypto = require('node:crypto');
/** Kettenschlüssel höchstens ~80 Zeichen (geht als Zusatz in die Meldung, Grenze 120) */
function ketteAus(name, id) {
  const roh = String(id || '');
  const teil = roh.length > 64 ? crypto.createHash('sha256').update(roh).digest('hex').slice(0, 32) : roh;
  return `${name}:${teil}`;
}

function konfig(env = process.env) {
  const n = (k, d) => { const v = Number(env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
  const liste = (k, d) => String(env[k] ?? d).split(/[,;|]/).map(s => s.trim()).filter(Boolean);
  return {
    an: env.UNWETTER === '1',
    quellen: liste('UNWETTER_QUELLEN', 'meteoalarm,bafu-hochwasser,bafu-waldbrand').filter(q => Object.hasOwn(QUELLEN_NAMEN, q)),
    // Ort: wie lib/sonne_mond.dart der Wetter-App (Rosenweg, Kaiseraugst)
    breite: n('UNWETTER_BREITE', 47.535),
    laenge: n('UNWETTER_LAENGE', 7.726),
    intervallMin: Math.max(1, Math.min(n('UNWETTER_INTERVALL_MIN', 3), 5)),   // MeteoAlarm: Verzug < 5 min; nie öfter als jede Minute
    bafuMin: n('UNWETTER_BAFU_MIN', 10),
    timeoutMs: n('UNWETTER_TIMEOUT_MS', 15000),
    meteoalarmUrl: String(env.UNWETTER_METEOALARM_URL || 'https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-switzerland'),
    hochwasserUrl: String(env.UNWETTER_HOCHWASSER_URL || 'https://data.geo.admin.ch/ch.bafu.hydroweb-warnkarte_national/ch.bafu.hydroweb-warnkarte_national_de.json'),
    // Flussabschnitte am Rosenweg (Name wie in der Warnkarte). Die Grenze der beiden
    // Hochrhein-Abschnitte ist die Ergolz-Mündung in Augst – darum beide.
    hochwasserAbschnitte: liste('UNWETTER_HOCHWASSER_ABSCHNITTE',
      'Rhein von Mündung Aare bis Mündung Ergolz|Rhein von Mündung Ergolz bis Basel'),
    waldbrandUrl: String(env.UNWETTER_WALDBRAND_URL || 'https://data.geo.admin.ch/ch.bafu.gefahren-waldbrand_warnung/gefahren-waldbrand_warnung/gefahren-waldbrand_warnung_2056.geojson'),
    abStufeQuelle: 2,   // Stufe 1 = keine oder geringe Gefahr: nie eine Warnung
  };
}

// ─── Hilfen: XML, Zeit, Fläche ──────────────────────────────────────────

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/** CDATA-Hüllen entfernen, linear (indexOf statt Regex) */
function ohneCdata(s) {
  const t = String(s);
  if (!t.includes('<![CDATA[')) return t;
  let aus = '', i = 0;
  for (;;) {
    const a = t.indexOf('<![CDATA[', i);
    if (a < 0) return aus + t.slice(i);
    const e = t.indexOf(']]>', a + 9);
    if (e < 0) return aus + t.slice(i);   // ungeschlossen: unverändert lassen
    aus += t.slice(i, a) + t.slice(a + 9, e);
    i = e + 3;
  }
}
function entschluesseln(s) {
  return ohneCdata(s)
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const c = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isInteger(c) && c >= 0 && c <= 0x10FFFF ? String.fromCodePoint(c) : m;
      }
      return ENT[e.toLowerCase()] ?? m;
    });
}
/**
 * Alle Inhalte von <tag>…</tag> (ohne Attribute-Auswertung), roh.
 * streng: fehlendes Ende oder mehr als [hoechstens] Blöcke -> werfen (nichts still weglassen).
 */
function bloecke(xml, tag, hoechstens = Infinity, { streng = false } = {}) {
  // linear (indexOf), nie Regex über das ganze Dokument: ungeschlossene Tags dürfen die API nicht blockieren
  const t = String(xml), auf = `<${tag}`, zu = `</${tag}>`;
  const aus = [];
  let i = 0;
  for (;;) {
    const a = t.indexOf(auf, i);
    if (a < 0) break;
    const nach = t[a + auf.length];
    if (nach !== '>' && nach !== ' ' && nach !== '\t' && nach !== '\n' && nach !== '\r' && nach !== '/') { i = a + auf.length; continue; }
    if (aus.length >= hoechstens) {
      if (streng) throw new Error(`mehr als ${hoechstens} <${tag}>`);
      break;
    }
    const kopfEnde = t.indexOf('>', a);
    if (kopfEnde < 0) { if (streng) throw new Error(`<${tag}> ohne Ende`); break; }
    if (t[kopfEnde - 1] === '/') { aus.push(''); i = kopfEnde + 1; continue; }   // <tag/>
    const e = t.indexOf(zu, kopfEnde + 1);
    if (e < 0) { if (streng) throw new Error(`<${tag}> ohne Ende`); break; }   // Ende fehlt: aufhören statt weitersuchen
    aus.push(t.slice(kopfEnde + 1, e));
    i = e + zu.length;
  }
  return aus;
}
// Rohblock vor dem Entschlüsseln kürzen: die Ersetzungen laufen so nie über riesige Texte
const MAX_ROH = 20000;
function feld(xml, tag) {
  const b = bloecke(xml, tag, 1);
  return b.length ? entschluesseln(b[0].slice(0, MAX_ROH)).trim() : '';
}

function zeit(s) {
  const t = Date.parse(String(s || ''));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** "22.12.2026 08:17" (Schweizer Ortszeit) -> ISO */
function ortszeit(s) {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{1,2}):(\d{2})/.exec(String(s || '').trim());
  if (!m) return null;
  const utc = Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]);
  // Versatz Europe/Zurich zu dieser Zeit (MEZ/MESZ)
  const teile = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zurich', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(utc));
  const g = Object.fromEntries(teile.map(p => [p.type, p.value]));
  const alsOrt = Date.UTC(+g.year, +g.month - 1, +g.day, +g.hour % 24, +g.minute);
  return new Date(utc - (alsOrt - utc)).toISOString();
}

/** Minuten seit Mitternacht in Europe/Zurich */
function ortsMinuten(ms) {
  const teile = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zurich', hour12: false, hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(ms));
  const g = Object.fromEntries(teile.map(p => [p.type, p.value]));
  return (+g.hour % 24) * 60 + +g.minute;
}

/** WGS84 -> LV95 (swisstopo, Näherungsformeln, ~1 m genau) */
function lv95(breite, laenge) {
  const p = (breite * 3600 - 169028.66) / 10000;
  const l = (laenge * 3600 - 26782.5) / 10000;
  const e = 2600072.37 + 211455.93 * l - 10938.51 * l * p - 0.36 * l * p * p - 44.54 * l ** 3;
  const n = 1200147.07 + 308807.95 * p + 3745.25 * l * l + 76.63 * p * p - 194.56 * l * l * p + 119.79 * p ** 3;
  return [e, n];
}

/** Punkt [x,y] im Ring [[x,y],…] (Strahlverfahren) */
function imRing(pt, ring) {
  const [x, y] = pt;
  let drin = false;
  if (!Array.isArray(ring)) return false;
  const r = ring.filter(p => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) drin = !drin;
  }
  return drin;
}
/** GeoJSON Polygon/MultiPolygon (mit Löchern) */
function inGeometrie(pt, g) {
  if (!g) return false;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return polys.some(rings => Array.isArray(rings) && rings.length && imRing(pt, rings[0]) && !rings.slice(1).some(r => imRing(pt, r)));
}
/** CAP-Polygon "lat,lon lat,lon …" -> Ring [[lon,lat],…] */
function capRing(text) {
  return String(text || '').trim().split(/\s+/).map(p => p.split(',').map(Number))
    .filter(p => p.length === 2 && p.every(Number.isFinite)).map(([la, lo]) => [lo, la]);
}

// ─── MeteoAlarm (CAP) ───────────────────────────────────────────────────

/** <link …> eines Eintrags (linear) */
function linkTags(e) {
  const aus = [];
  let i = 0;
  while (aus.length < 20) {
    const a = e.indexOf('<link', i);
    if (a < 0) break;
    const b = e.indexOf('>', a);
    if (b < 0 || b - a > 2000) break;
    aus.push(e.slice(a, b + 1));
    i = b + 1;
  }
  return aus;
}

/**
 * Adresse einer CAP-Meldung aus dem Feed: nur https und nur der Host des Feeds
 * (kein Abruf beliebiger Adressen, die im Feed stehen). Sonst null.
 */
function capAdresse(roh, erlaubterHost) {
  try {
    const u = new URL(roh);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    if (erlaubterHost && u.host !== erlaubterHost) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Atom-Feed -> [{ id, capUrl, polygone: [ring], typ }] (je CAP-Meldung zusammengefasst) */
function atomLesen(xml, { erlaubterHost = null } = {}) {
  const t = String(xml || '');
  // Abgeschnittene oder fremde Antwort (Fehlerseite) nie als "keine Warnungen" lesen:
  // sonst gäbe es eine falsche Entwarnung. Werfen -> letzter Stand bleibt.
  if (!/<feed[\s>]/.test(t) || !/<\/feed>\s*$/.test(t)) throw new Error('MeteoAlarm: Feed unvollständig');
  // Grenzen nie still: ein weggelassener Eintrag könnte der am Rosenweg sein (= falsche Entwarnung).
  // Darum werfen -> letzter Stand bleibt, NOC zeigt den Fehler.
  const je = new Map();
  const eintraege = (() => {
    try { return bloecke(t, 'entry', GRENZE.eintraege, { streng: true }); } catch (e) { throw new GrenzFehler(`MeteoAlarm: ${e.message}`); }
  })();
  for (const e of eintraege) {
    if (e.length > GRENZE.eintragZeichen) throw new GrenzFehler(`MeteoAlarm: Eintrag über ${GRENZE.eintragZeichen} Zeichen`);
    const id = feld(e, 'cap:identifier');
    if (!id) throw new Error('MeteoAlarm: Eintrag ohne cap:identifier');
    if (id.length > GRENZE.id) throw new GrenzFehler(`MeteoAlarm: Kennung über ${GRENZE.id} Zeichen`);
    const st = feld(e, 'cap:status');
    if (st && st !== 'Actual') continue;   // ausdrücklich Test, Übung, Entwurf: gewollt weggelassen
    const x = je.get(id) || { id, capUrl: null, polygone: [], typ: feld(e, 'cap:message_type') };
    for (const l of linkTags(e)) {
      if (/type="application\/cap\+xml"/.test(l)) {
        const h = /href="([^"]{1,500})"/.exec(l);
        if (h) x.capUrl = capAdresse(entschluesseln(h[1]), erlaubterHost);
      }
    }
    let polys;
    try { polys = bloecke(e, 'cap:polygon', GRENZE.polygone, { streng: true }); } catch (f) { throw new GrenzFehler(`MeteoAlarm: ${f.message}`); }
    for (const p of polys) { const r = capRing(p); if (r.length >= 3) x.polygone.push(r); }
    je.set(id, x);
  }
  return [...je.values()];
}

/**
 * MeteoSchweiz-Stufe aus awareness_level ("2; yellow; Moderate"), sonst aus severity.
 * MeteoAlarm kennt nur 4 Farben (1 grün … 4 rot). ANNAHME bis zur Antwort von MeteoSchweiz
 * (Mail-Entwurf 22.12.2026): die Zahl vorne = MeteoSchweiz-Stufe 1–4; Stufe 5 ist im Feed nicht
 * von 4 zu unterscheiden und kommt hier als 4 an (ab Stufe 4 wird ohnehin immer gemeldet).
 */
function capStufe(level, severity) {
  const n = parseInt(String(level || '').trim(), 10);
  const s = Number.isFinite(n) ? n : ({ Minor: 1, Moderate: 2, Severe: 3, Extreme: 4 }[String(severity || '')] || 0);
  return Math.max(0, Math.min(5, s));
}

/** CAP-Meldung -> normierte Warnung (ohne Prüfung des Gebiets) */
function capLesen(xml, url = null) {
  const x = String(xml || '');
  // Unlesbar (abgeschnitten, Fehlerseite) ist nicht "keine Warnung": werfen, letzter Stand bleibt
  if (!/<alert[\s>]/.test(x) || !/<\/alert>\s*$/.test(x)) throw new Error('CAP: Meldung unvollständig');
  const id = feld(x, 'identifier');
  const status = feld(x, 'status');
  if (!id || !status) throw new Error('CAP: Kennung oder Status fehlt');
  if (id.length > GRENZE.id) throw new Error('CAP: Kennung zu lang');
  if (status !== 'Actual') return null;   // ausdrücklich Test, Exercise, System, Draft: nie melden
  const msgType = feld(x, 'msgType');
  const bezuege = feld(x, 'references').split(/\s+/).slice(0, GRENZE.meldungen).map(r => r.split(',')[1]).filter(b => b && b.length <= GRENZE.id);
  let infos;
  try { infos = bloecke(x, 'info', 20, { streng: true }); } catch (e) { throw new GrenzFehler(`CAP: ${e.message}`); }
  const texte = {};
  let stufe = 0, art = 'andere', beginn = null, ende = null, region = '', severity = '';
  for (const info of infos) {
    const sprache = feld(info, 'language').slice(0, 2).toLowerCase() || 'en';
    const params = {};
    let ps;
    try { ps = bloecke(info, 'parameter', 50, { streng: true }); } catch (e) { throw new GrenzFehler(`CAP: ${e.message}`); }
    for (const p of ps) params[feld(p, 'valueName')] = feld(p, 'value');
    severity = feld(info, 'severity') || severity;
    stufe = Math.max(stufe, capStufe(params.awareness_level, severity));
    const typ = parseInt(String(params.awareness_type || ''), 10);
    if (MA_TYP[typ]) art = MA_TYP[typ];
    beginn = zeit(feld(info, 'onset') || feld(info, 'effective')) || beginn;
    ende = zeit(feld(info, 'expires')) || ende;
    region = kuerzen(feld(bloecke(info, 'area', 1)[0] || '', 'areaDesc'), GRENZE.region) || region;
    // Unverändert übernehmen (MeteoSchweiz/MeteoAlarm: Inhalt nicht verändern); gekürzt wird nur,
    // was jede vernünftige Länge sprengt – das Original bleibt über den Link erreichbar.
    if (Object.keys(texte).length >= GRENZE.sprachen && !texte[sprache]) continue;
    texte[sprache] = {
      ereignis: kuerzen(feld(info, 'event'), GRENZE.titel),
      titel: kuerzen(feld(info, 'headline'), GRENZE.titel),
      beschreibung: kuerzen(feld(info, 'description'), GRENZE.text),
      empfehlung: kuerzen(feld(info, 'instruction'), GRENZE.text),
      auswirkungen: kuerzen(params.impacts || '', GRENZE.text),
    };
  }
  return {
    quelle: 'meteoalarm', id, bezuege, aufgehoben: msgType === 'Cancel',
    art, stufe, beginn, ende, ausgegeben: zeit(feld(x, 'sent')), region, texte,
    url: url || null, link: 'https://meteoalarm.org/',
  };
}

function quelleMeteoalarm(cfg, holen) {
  const punkt = [cfg.laenge, cfg.breite];
  const erlaubterHost = new URL(cfg.meteoalarmUrl).host;
  const caps = new Map();   // CAP-Kennung -> Warnung (Meldungen ändern sich nie; Update = neue Kennung)
  let letzte = null;        // { etag, liste }
  return {
    name: 'meteoalarm',
    /** -> { liste, frisch }: frisch = die Quelle hat jetzt geantwortet (200 oder 304) */
    async holen() {
      const r = await holen(cfg.meteoalarmUrl, { etag: letzte?.etag });
      let eintraege;
      if (r.status === 304 && letzte) eintraege = letzte.liste;
      else {
        if (r.status !== 200) throw new Error(`MeteoAlarm HTTP ${r.status}`);
        eintraege = alsInhalt('MeteoAlarm', () => atomLesen(r.text, { erlaubterHost }));
        letzte = { etag: r.etag || null, liste: eintraege };
      }
      const hier = eintraege.filter(e => e.polygone.some(ring => imRing(punkt, ring)));
      if (hier.length > GRENZE.treffer) throw new GrenzFehler(`MeteoAlarm: ${hier.length} Meldungen am Ort – mehr als ${GRENZE.treffer}, nichts übernommen`);
      const aus = [];
      for (const e of hier) {
        let w = caps.get(e.id);
        if (caps.has(e.id) && !w) continue;   // schon geholt, Status nicht Actual: nicht jedes Mal neu holen
        if (!w) {
          // Meldung am Ort ohne (gültige) Adresse: nicht still weglassen (wäre eine Entwarnung)
          if (!e.capUrl) throw new InhaltFehler('MeteoAlarm: Meldung am Ort ohne gültige CAP-Adresse (nur https, Host des Feeds)');
          const c = await holen(e.capUrl, {});
          if (c.status !== 200) throw new Error(`MeteoAlarm CAP HTTP ${c.status}`);
          w = alsInhalt('MeteoAlarm CAP', () => capLesen(c.text, e.capUrl));   // wirft bei Unlesbarem -> ganze Quelle bleibt beim letzten Stand
          caps.set(e.id, w);                // null = Status nicht Actual, merken
          if (!w) continue;
        }
        aus.push(w);
      }
      // Zwischenspeicher nur für Meldungen, die noch im Feed stehen
      const imFeed = new Set(eintraege.map(e => e.id));
      for (const k of caps.keys()) if (!imFeed.has(k)) caps.delete(k);
      return { liste: aus, frisch: true };
    },
  };
}

// ─── BAFU: Hochwasser und Waldbrand ─────────────────────────────────────

// vorher kürzen: die Ersetzung läuft so nie über riesige Texte
const ohneHtml = (s) => entschluesseln(String(s || '').slice(0, 2000).replace(/<[^<>]{0,200}>/g, '')).trim();

/** Hochwasserwarnkarte (GeoJSON LV95) -> Warnungen am Rosenweg */
function featuresPruefen(json, name) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.features) || (json.type && json.type !== 'FeatureCollection')) {
    throw new Error(`${name}: Antwort ohne Features`);
  }
  if (json.features.length > GRENZE.features) throw new GrenzFehler(`${name}: mehr als ${GRENZE.features} Features`);
  return json.features;
}

function hochwasserLesen(json, cfg) {
  const features = featuresPruefen(json, 'Hochwasser');
  const pt = lv95(cfg.breite, cfg.laenge);
  const ausgegeben = ortszeit(json?.creation_time);
  const abschnitte = new Set(cfg.hochwasserAbschnitte.map(s => s.toLowerCase()));
  const aus = [];
  // kein try/catch je Feature: ein unlesbares Feature könnte das am Rosenweg sein -> werfen, letzter Stand bleibt
  for (const f of features) {
    const p = f?.properties || {};
    const name = (/<b>([^<]{1,300})<\/b>/.exec(String(p.description || '').slice(0, 2000)) || [])[1]?.trim() || '';
    const typ = String(p['w-type'] || '');
    const passt = typ === 'River' ? abschnitte.has(name.toLowerCase())
      : typ === 'Region' ? inGeometrie(pt, f.geometry) : false;
    if (!passt) continue;
    const stufe = parseInt(String(p['ws-class'] || '').split('.')[1], 10);
    if (!Number.isFinite(stufe)) continue;
    const text = ohneHtml(p.text);
    aus.push({
      quelle: 'bafu-hochwasser', id: kuerzen(`bafu-hochwasser:${p.ID ?? name}`, 80), bezuege: [], aufgehoben: false,
      art: 'hochwasser', stufe, beginn: null, ende: null, ausgegeben, region: kuerzen(name, GRENZE.region),
      texte: { de: { ereignis: 'Hochwasser', titel: kuerzen(`${name}: ${text}`, GRENZE.titel), beschreibung: kuerzen(text, GRENZE.text), empfehlung: '', auswirkungen: '' } },
      url: 'https://www.hydrodaten.admin.ch/de/hochwasserkarte', link: 'https://www.hydrodaten.admin.ch/de/hochwasserkarte',
    });
  }
  return aus;
}

/** Waldbrandgefahr (GeoJSON LV95) -> Warnung der Region am Rosenweg */
function waldbrandLesen(json, cfg) {
  const features = featuresPruefen(json, 'Waldbrand');
  const pt = lv95(cfg.breite, cfg.laenge);
  const aus = [];
  for (const f of features) {
    const p = f?.properties || {};
    if (!inGeometrie(pt, f?.geometry)) continue;
    const stufe = Number(p.level);
    if (!Number.isFinite(stufe)) continue;
    const texte = {};
    for (const s of ['de', 'fr', 'it', 'en']) {
      if (!p[`title_${s}`] && !p[`name_${s}`]) continue;
      texte[s] = { ereignis: s === 'de' ? 'Waldbrandgefahr' : '', titel: kuerzen(`${p[`name_${s}`] || ''}: ${p[`title_${s}`] || ''}`.trim(), GRENZE.titel),
        beschreibung: kuerzen(p[`title_${s}`] || '', GRENZE.text), empfehlung: '', auswirkungen: '' };
    }
    aus.push({
      quelle: 'bafu-waldbrand', id: kuerzen(`bafu-waldbrand:${p.region_id ?? p.name_de}`, 80), bezuege: [], aufgehoben: false,
      art: 'waldbrand', stufe, beginn: zeit(p.valid_from), ende: null, ausgegeben: zeit(p.valid_from),
      region: kuerzen(p.name_de || '', GRENZE.region), texte,
      url: 'https://map.geo.admin.ch/?layers=ch.bafu.gefahren-waldbrand_warnung', link: 'https://map.geo.admin.ch/?layers=ch.bafu.gefahren-waldbrand_warnung',
    });
  }
  return aus;
}

function quelleBafu(name, url, lesen, cfg, holen, uhr) {
  let letzte = null;   // { modified, liste, um }
  return {
    name,
    /** -> { liste, frisch }: aus dem Zwischenspeicher (seltener als alle bafuMin geholt) ist nicht frisch */
    async holen() {
      if (letzte && uhr() - letzte.um < cfg.bafuMin * MIN) return { liste: letzte.liste, frisch: false };
      const r = await holen(url, { modified: letzte?.modified });
      if (r.status === 304 && letzte) { letzte.um = uhr(); return { liste: letzte.liste, frisch: true }; }
      if (r.status !== 200) throw new Error(`${name} HTTP ${r.status}`);
      const liste = alsInhalt(name, () => lesen(JSON.parse(r.text), cfg));
      letzte = { modified: r.modified || null, liste, um: uhr() };
      return { liste, frisch: true };
    },
  };
}

/** Antwortkörper lesen, Abbruch über [grenze] Bytes */
async function koerperLesen(r, grenze) {
  const laenge = Number(r.headers.get('content-length'));
  if (Number.isFinite(laenge) && laenge > grenze) throw new Error(`Antwort zu gross (${laenge} Bytes)`);
  if (!r.body) return '';
  const teile = [];
  let n = 0;
  for await (const t of r.body) {
    n += t.length;
    if (n > grenze) throw new Error(`Antwort zu gross (> ${grenze} Bytes)`);
    teile.push(t);
  }
  return Buffer.concat(teile.map(t => Buffer.from(t))).toString('utf8');
}

/** Abruf mit Zeitlimit und bedingter Anfrage -> { status, text, etag, modified } */
function abrufErstellen(timeoutMs) {
  return async (url, { etag, modified } = {}) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const headers = { 'User-Agent': 'Rosenweg-Wetter/1 (+https://www.rosenweg4303.ch)' };
      if (etag) headers['If-None-Match'] = etag;
      if (modified) headers['If-Modified-Since'] = modified;
      // keine Weiterleitungen (Ziel bliebe ungeprüft), Antwort höchstens GRENZE.bytes
      const r = await fetch(url, { headers, signal: ac.signal, redirect: 'error' });
      let text = '';
      if (r.status === 200) text = await koerperLesen(r, GRENZE.bytes);
      else await r.body?.cancel().catch(() => {});
      return { status: r.status, text, etag: r.headers.get('etag'), modified: r.headers.get('last-modified') };
    } finally {
      clearTimeout(t);
    }
  };
}

// ─── Wahl je Person ─────────────────────────────────────────────────────

const WAHL_VORGABE = Object.freeze({ ab_stufe: 3, arten: null, ruhe: false, ruhe_von: '22:00', ruhe_bis: '07:00' });
const UHRZEIT = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Eingabe der App prüfen -> { wahl } | { fehler } */
function wahlPruefen(b) {
  const x = b && typeof b === 'object' ? b : {};
  const ab = Number(x.ab_stufe ?? WAHL_VORGABE.ab_stufe);
  if (!Number.isInteger(ab) || ab < 1 || ab > 5) return { fehler: 'ab_stufe: 1–5' };
  let arten = x.arten ?? null;
  if (arten !== null) {
    if (!Array.isArray(arten) || arten.some(a => !ART_KEYS.has(String(a)))) return { fehler: 'arten: unbekannte Gefahrenart' };
    arten = [...new Set(arten.map(String))];
    if (arten.length === ART_KEYS.size) arten = null;   // alle = Vorgabe (neue Arten kommen dann von selbst dazu)
  }
  const ruhe = x.ruhe === true;
  const von = String(x.ruhe_von ?? WAHL_VORGABE.ruhe_von), bis = String(x.ruhe_bis ?? WAHL_VORGABE.ruhe_bis);
  if (!UHRZEIT.test(von) || !UHRZEIT.test(bis)) return { fehler: 'ruhe_von/ruhe_bis: HH:MM' };
  return { wahl: { ab_stufe: ab, arten, ruhe, ruhe_von: von, ruhe_bis: bis } };
}

const minutenAus = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
/** Gilt gerade die Nachtruhe der Person? (über Mitternacht möglich) */
function inRuhe(wahl, jetzt) {
  if (!wahl?.ruhe) return false;
  const v = minutenAus(wahl.ruhe_von), b = minutenAus(wahl.ruhe_bis), m = ortsMinuten(jetzt);
  if (v === b) return false;
  return v < b ? m >= v && m < b : m >= v || m < b;
}

/** Soll diese Person die Warnung jetzt bekommen? Ab Stufe 4 zählt die Nachtruhe nicht. */
function sollMelden(wahl, w, jetzt) {
  const x = { ...WAHL_VORGABE, ...(wahl || {}) };
  if (w.stufe < x.ab_stufe) return false;
  if (Array.isArray(x.arten) && !x.arten.includes(w.art)) return false;
  if (w.stufe <= 3 && inRuhe(x, jetzt)) return false;
  return true;
}

// ─── Auswertung und Versand ─────────────────────────────────────────────

/**
 * Hat push-melden die Meldung abgegeben? ({personen, fcm, mqtt}) – mindestens eine Person und ein
 * Weg. push-melden kennt keine Zustellung je Person: erreicht ein Weg einen Teil, gilt es für alle
 * (ein Gerät ohne Netz holt die Warnung mit der regelmässigen Abfrage der App).
 */
function angenommen(r) {
  if (!r || typeof r !== 'object') return true;   // Test-Attrappen ohne Rückgabe
  return Number(r.personen) > 0 && Number(r.fcm || 0) + Number(r.mqtt || 0) > 0;
}

/**
 * speicher: siehe speicherPg() (Postgres) bzw. die Attrappe in den Tests.
 * melden({ uids, app, art, zusatz }) -> Promise (lib/push-melden.js)
 */
function erstelle({ speicher, melden, abruf = null, quellen = null, cfg = konfig(), uhr = Date.now, log = console } = {}) {
  const holen = abruf || abrufErstellen(cfg.timeoutMs);
  const alleQuellen = quellen || cfg.quellen.map(q => q === 'meteoalarm' ? quelleMeteoalarm(cfg, holen)
    : q === 'bafu-hochwasser' ? quelleBafu(q, cfg.hochwasserUrl, hochwasserLesen, cfg, holen, uhr)
      : quelleBafu(q, cfg.waldbrandUrl, waldbrandLesen, cfg, holen, uhr));
  const stand = Object.fromEntries(alleQuellen.map(q => [q.name, { ok: null, um: null, fehler: null, seit: null, grenze: false, inhalt: false }]));
  let laeuft = false;
  let bereit = null;
  const fehlt = new Map();      // kette -> { n: frische Abrufe in Folge ohne die Warnung, seit: ms erster davon }
  const gesendetUm = new Map(); // user_id -> [ms] Warn-Push der letzten Stunde (Stufe < 4)
  let gedrosselt = 0;           // Personen, die im letzten Lauf wegen der Obergrenze warten

  const vorbereiten = () => (bereit ||= speicher.schema().catch((e) => { bereit = null; throw e; }));

  /** Eine Quelle auswerten -> Änderungen in der Datenbank */
  async function quelleAuswerten(name, { liste, frisch }, jetzt) {
    if (liste.length > GRENZE.treffer) throw new GrenzFehler(`${name}: ${liste.length} Warnungen am Ort – mehr als ${GRENZE.treffer}, nichts übernommen`);
    const aktiv = new Map();   // kette -> zusammengefasste Warnung
    for (const w of liste) {
      if (w.aufgehoben) {
        const k = await speicher.ketteFuer([w.id, ...w.bezuege]);
        if (k) aktiv.set(k, null);   // ausdrücklich aufgehoben
        continue;
      }
      if (w.stufe < cfg.abStufeQuelle) continue;
      if (w.ende && Date.parse(w.ende) <= jetzt) continue;
      const kette = (await speicher.ketteFuer([w.id, ...w.bezuege]))
        || (w.bezuege[0] ? ketteAus(name, w.bezuege[0]) : w.id.startsWith(`${name}:`) && w.id.length <= 80 ? w.id : ketteAus(name, w.id.replace(`${name}:`, '')));
      const alt = aktiv.get(kette);
      if (alt === null) continue;   // in diesem Lauf aufgehoben
      if (!alt || (w.ausgegeben || '') >= (alt.ausgegeben || '')) {
        aktiv.set(kette, { ...w, kette, stufe: Math.max(w.stufe, alt?.stufe || 0), meldungen: [...new Set([...(alt?.meldungen || []), w.id])] });
      } else {
        alt.stufe = Math.max(alt.stufe, w.stufe);
        alt.meldungen = [...new Set([...alt.meldungen, w.id])];
      }
    }
    const bisher = (await speicher.offene()).filter(r => r.quelle === name);
    const aenderungen = { neu: 0, hoeher: 0, entwarnt: 0 };
    for (const [kette, w] of aktiv) {
      if (!w) continue;
      fehlt.delete(kette);
      const r = await speicher.speichern(w, jetzt);   // -> 'neu' | 'hoeher' | 'wieder' | 'gleich'
      if (r === 'neu') aenderungen.neu += 1;
      if (r === 'hoeher') aenderungen.hoeher += 1;
      if (r !== 'gleich') log.log(`[unwetter] ${r}: ${kette} Stufe ${w.stufe} (${w.art}, ${w.region})`);
    }
    for (const r of bisher) {
      if (aktiv.get(r.kette)) continue;
      // Aufgehoben (Cancel) oder abgelaufen: sofort. Nur "fehlt": erst nach zwei FRISCHEN Abrufen
      // (Quelle hat geantwortet, nicht Zwischenspeicher) UND mindestens ENTWARN_MIN Minuten seit dem
      // ersten – ein einzelner leerer Abruf gibt so nie allein eine Entwarnung.
      const aufgehoben = aktiv.has(r.kette);
      const abgelaufen = r.ende && Date.parse(r.ende) <= jetzt;
      if (!aufgehoben && !abgelaufen) {
        const f = fehlt.get(r.kette) || { n: 0, seit: jetzt };
        if (frisch) f.n += 1;
        fehlt.set(r.kette, f);
        if (f.n < 2 || jetzt - f.seit < ENTWARN_MIN * MIN) continue;
      }
      fehlt.delete(r.kette);
      await speicher.entwarnen(r.kette, jetzt);
      aenderungen.entwarnt += 1;
      log.log(`[unwetter] Entwarnung: ${r.kette}`);
    }
    return aenderungen;
  }

  /** Personen benachrichtigen: neue/höhere Warnungen nach Wahl, Entwarnungen */
  async function verteilen(jetzt) {
    const offene = (await speicher.offene()).filter(w => !w.ende || Date.parse(w.ende) > jetzt);
    for (const w of (await speicher.offene())) {
      if (w.ende && Date.parse(w.ende) <= jetzt) await speicher.entwarnen(w.kette, jetzt);   // abgelaufen
    }
    const gesendet = { warnungen: 0, entwarnungen: 0 };
    if (offene.length) {
      const personen = await speicher.personen();   // [{ id, wahl }]
      const zu = await speicher.zustellungen(offene.map(w => w.kette));   // Map kette -> Map uid -> stufe
      gedrosselt = 0;
      const stunde = jetzt - 60 * MIN;
      for (const [u, l] of gesendetUm) { const k = l.filter(t => t > stunde); k.length ? gesendetUm.set(u, k) : gesendetUm.delete(u); }
      for (const w of offene.sort((a, b) => b.stufe - a.stufe)) {
        const schon = zu.get(w.kette) || new Map();
        let uids = personen.filter(p => sollMelden(p.wahl, w, jetzt) && !((schon.get(p.id) ?? 0) >= w.stufe)).map(p => p.id);
        // Obergrenze je Person und Stunde (Stufe 4/5 immer): Wartende kommen im nächsten Lauf dran
        if (w.stufe < 4) {
          const vorher = uids.length;
          uids = uids.filter(u => (gesendetUm.get(u)?.length || 0) < GRENZE.pushJeStunde);
          gedrosselt += vorher - uids.length;
        }
        if (!uids.length) continue;
        // erst senden, dann merken: bricht etwas dazwischen ab, kommt die Warnung lieber doppelt als gar nicht.
        // Hat kein Weg (FCM, eigene Verbindung) die Meldung angenommen, nicht merken: nächster Lauf versucht es wieder.
        const r = await melden({ uids, app: APP, art: 'unwetter', zusatz: { warnung: w.kette, stufe: w.stufe, gefahr: w.art, quelle: w.quelle } });
        if (!angenommen(r)) { log.warn(`[unwetter] ${w.kette}: Meldung von keinem Weg angenommen, nächster Lauf versucht es wieder`); continue; }
        await speicher.zugestellt(w.kette, uids, w.stufe, jetzt);
        if (w.stufe < 4) for (const u of uids) gesendetUm.set(u, [...(gesendetUm.get(u) || []), jetzt]);
        gesendet.warnungen += uids.length;
      }
    }
    for (const { kette, uids } of await speicher.offeneEntwarnungen()) {
      const r = await melden({ uids, app: APP, art: 'unwetter-ende', zusatz: { warnung: kette } });
      if (!angenommen(r)) continue;
      await speicher.entwarnungGemeldet(kette, uids);
      gesendet.entwarnungen += uids.length;
    }
    return gesendet;
  }

  /** Ein Durchgang: alle Quellen holen, auswerten, verteilen. Läuft nie doppelt. */
  async function lauf() {
    if (laeuft) return null;
    laeuft = true;
    const jetzt = uhr();
    try {
      await vorbereiten();
      // Quelle aus UNWETTER_QUELLEN genommen: ihre offenen Warnungen enden (sonst blieben sie ewig)
      const namen = new Set(alleQuellen.map(q => q.name));
      for (const w of await speicher.offene()) {
        if (!namen.has(w.quelle)) { await speicher.entwarnen(w.kette, jetzt); log.log(`[unwetter] Quelle ${w.quelle} aus: ${w.kette} beendet`); }
      }
      for (const q of alleQuellen) {
        const s = stand[q.name];
        try {
          const r = await q.holen();   // { liste, frisch } (eigene Quellen dürfen eine Liste geben = frisch)
          await quelleAuswerten(q.name, Array.isArray(r) ? { liste: r, frisch: true } : r, jetzt);
          Object.assign(s, { ok: true, um: new Date(jetzt).toISOString(), fehler: null, seit: null, grenze: false, inhalt: false });
        } catch (e) {
          // Quelle weg: letzter Stand bleibt stehen (weder neu noch Entwarnung)
          if (s.ok !== false) s.seit = new Date(jetzt).toISOString();
          Object.assign(s, { ok: false, fehler: String(e.message || e).slice(0, 200), grenze: e instanceof GrenzFehler, inhalt: e instanceof InhaltFehler });
          log.warn(`[unwetter] ${q.name}: ${s.fehler}`);
        }
      }
      const g = await verteilen(jetzt);
      if (gedrosselt) log.warn(`[unwetter] Obergrenze: ${gedrosselt} Meldungen warten (höchstens ${GRENZE.pushJeStunde} je Person und Stunde unter Stufe 4)`);
      await speicher.aufraeumen(jetzt);
      return { ...g, gedrosselt };
    } finally {
      laeuft = false;
    }
  }

  /** Aktive Warnungen für die Apps (öffentlich) */
  async function aktiv() {
    if (!cfg.an) return [];
    await vorbereiten();
    const jetzt = uhr();
    return (await speicher.offene())
      .filter(w => !w.ende || Date.parse(w.ende) > jetzt)
      .sort((a, b) => b.stufe - a.stufe || String(a.beginn || '').localeCompare(String(b.beginn || '')))
      .map(w => ({
        id: w.kette, quelle: w.quelle, quelle_name: QUELLEN_NAMEN[w.quelle] || w.quelle,
        herausgeber: w.quelle === 'meteoalarm' ? 'MeteoSchweiz' : 'BAFU',
        art: w.art, stufe: w.stufe, beginn: w.beginn, ende: w.ende, ausgegeben: w.ausgegeben,
        region: w.region, texte: w.texte, url: w.url, link: w.link,
      }));
  }

  /** Stand der Quellen (NOC): ok, Zeit, Fehler, ausgefallen seit. oeffentlich: ohne Fehlertext. */
  // rot: Antwort unlesbar oder Grenze überschritten (sofort – die Quelle ist eingefroren, bis jemand nachsieht) oder über 30 min weg
  function quellenStand({ oeffentlich = false } = {}) {
    return Object.entries(stand).map(([name, s]) => {
      const langeWeg = s.ok === false && s.seit ? uhr() - Date.parse(s.seit) > 30 * MIN : false;
      return { name, titel: QUELLEN_NAMEN[name], ...s,
        fehler: oeffentlich ? undefined : s.fehler,
        grenze: s.ok === false && s.grenze === true,
        inhalt: s.ok === false && s.inhalt === true,   // Antwort da, aber unlesbar (inkl. Grenze)
        lange_weg: langeWeg,
        rot: s.ok === false && (s.inhalt === true || s.grenze === true || langeWeg) };
    });
  }

  /** Für das NOC: an, Quellen, gedrosselte Meldungen im letzten Lauf */
  function nocStand({ oeffentlich = false } = {}) {
    return { an: cfg.an, quellen: cfg.an ? quellenStand({ oeffentlich }) : [], gedrosselt: cfg.an ? gedrosselt : 0 };
  }

  return { lauf, aktiv, verteilen, quellenStand, nocStand, vorbereiten, cfg, speicher };
}

// ─── Postgres ───────────────────────────────────────────────────────────

/** Speicher in Postgres. `vorher`: z. B. pushGeraete.ensureSchema (push_geraete muss bestehen). */
function speicherPg(pool, { app = APP, vorher = null } = {}) {
  const zeile = (r) => r && ({
    kette: r.kette, quelle: r.quelle, art: r.art, stufe: r.stufe,
    beginn: r.beginn ? new Date(r.beginn).toISOString() : null,
    ende: r.ende ? new Date(r.ende).toISOString() : null,
    ausgegeben: r.ausgegeben ? new Date(r.ausgegeben).toISOString() : null,
    region: r.region, texte: r.texte || {}, url: r.url, link: r.link, meldungen: r.meldungen || [],
  });
  return {
    async schema() {
      if (vorher) await vorher(pool);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS unwetter_warnungen (
          kette TEXT PRIMARY KEY,
          quelle TEXT NOT NULL,
          art TEXT NOT NULL,
          stufe INTEGER NOT NULL,
          beginn TIMESTAMPTZ,
          ende TIMESTAMPTZ,
          ausgegeben TIMESTAMPTZ,
          region TEXT,
          texte JSONB NOT NULL DEFAULT '{}',
          url TEXT,
          link TEXT,
          meldungen TEXT[] NOT NULL DEFAULT '{}',
          erstmals TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          geaendert TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          entwarnt_um TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS unwetter_warnungen_offen ON unwetter_warnungen (quelle) WHERE entwarnt_um IS NULL;
        CREATE INDEX IF NOT EXISTS unwetter_warnungen_meldungen ON unwetter_warnungen USING GIN (meldungen);
        CREATE TABLE IF NOT EXISTS unwetter_zustellung (
          kette TEXT NOT NULL REFERENCES unwetter_warnungen(kette) ON DELETE CASCADE,
          user_id INTEGER NOT NULL,
          stufe INTEGER NOT NULL,
          gemeldet_um TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          entwarnt_gemeldet BOOLEAN NOT NULL DEFAULT FALSE,
          PRIMARY KEY (kette, user_id)
        );
        CREATE TABLE IF NOT EXISTS wetter_warn_wahl (
          user_id INTEGER PRIMARY KEY,
          ab_stufe INTEGER NOT NULL DEFAULT 3 CHECK (ab_stufe BETWEEN 1 AND 5),
          arten TEXT[],
          ruhe BOOLEAN NOT NULL DEFAULT FALSE,
          ruhe_von TEXT NOT NULL DEFAULT '22:00',
          ruhe_bis TEXT NOT NULL DEFAULT '07:00',
          geaendert TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );`);
    },
    async ketteFuer(ids) {
      const r = await pool.query(`/* unwetter:kette */ SELECT kette FROM unwetter_warnungen WHERE meldungen && $1::text[] OR kette = ANY($1::text[]) ORDER BY erstmals LIMIT 1`, [ids]);
      return r.rows[0]?.kette || null;
    },
    async offene() {
      const r = await pool.query(`/* unwetter:offen */ SELECT * FROM unwetter_warnungen WHERE entwarnt_um IS NULL`);
      return r.rows.map(zeile);
    },
    /** -> 'neu' (auch: über 60 min nach der Entwarnung wieder da) | 'hoeher' | 'wieder' (innert 60 min) | 'gleich' */
    async speichern(w, jetzt) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const alt = (await c.query(`SELECT stufe, entwarnt_um FROM unwetter_warnungen WHERE kette = $1 FOR UPDATE`, [w.kette])).rows[0];
        const werte = [w.kette, w.quelle, w.art, w.stufe, w.beginn, w.ende, w.ausgegeben, w.region, JSON.stringify(w.texte || {}), w.url, w.link, w.meldungen || [], new Date(jetzt)];
        let ergebnis = 'gleich';
        if (!alt) {
          await c.query(`INSERT INTO unwetter_warnungen (kette, quelle, art, stufe, beginn, ende, ausgegeben, region, texte, url, link, meldungen, erstmals, geaendert)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$13)`, werte);
          ergebnis = 'neu';
        } else {
          if (alt.entwarnt_um && jetzt - new Date(alt.entwarnt_um).getTime() > 60 * MIN) {
            // lange vorbei: neue Warnung, alle bekommen sie wieder
            await c.query(`DELETE FROM unwetter_zustellung WHERE kette = $1`, [w.kette]);
            ergebnis = 'neu';
          } else if (alt.entwarnt_um) {
            // innert 60 Minuten wieder da. Wer das «Ende» schon bekam, glaubt an eine Entwarnung: Zustellung
            // löschen -> bekommt die Warnung neu (auch Stufe 4). Wer noch kein «Ende» bekam, bleibt ohne Push
            // (ausser höher); seine spätere Entwarnung kommt wie gewohnt.
            await c.query(`/* unwetter:wieder */ DELETE FROM unwetter_zustellung WHERE kette = $1 AND entwarnt_gemeldet`, [w.kette]);
            ergebnis = w.stufe > alt.stufe ? 'hoeher' : 'wieder';
          } else if (w.stufe > alt.stufe) ergebnis = 'hoeher';
          await c.query(`UPDATE unwetter_warnungen SET quelle=$2, art=$3, stufe=$4, beginn=$5, ende=$6, ausgegeben=$7, region=$8, texte=$9::jsonb,
              url=$10, link=$11,
              -- alt -> neu gespeichert; ohne Doppel; nur die ${GRENZE.meldungen} zuletzt genannten bleiben (Reihenfolge bleibt alt -> neu)
              meldungen=(SELECT ARRAY(SELECT m FROM (SELECT m, max(o) AS o FROM unnest(meldungen || $12::text[]) WITH ORDINALITY AS t(m, o)
                GROUP BY m ORDER BY max(o) DESC LIMIT ${GRENZE.meldungen}) neueste ORDER BY o)),
              geaendert=$13, entwarnt_um=NULL WHERE kette=$1`, werte);
        }
        await c.query('COMMIT');
        return ergebnis;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
    async entwarnen(kette, jetzt) {
      await pool.query(`/* unwetter:entwarnen */ UPDATE unwetter_warnungen SET entwarnt_um = $2 WHERE kette = $1 AND entwarnt_um IS NULL`, [kette, new Date(jetzt)]);
    },
    /** Personen mit Wetter-App: Push-Gerät angemeldet oder Wahl gespeichert -> [{ id, wahl }] */
    async personen() {
      const r = await pool.query(`/* unwetter:personen */
        SELECT u.id, w.ab_stufe, w.arten, w.ruhe, w.ruhe_von, w.ruhe_bis
          FROM users u LEFT JOIN wetter_warn_wahl w ON w.user_id = u.id
         WHERE u.active IS NOT FALSE
           AND (w.user_id IS NOT NULL OR EXISTS (SELECT 1 FROM push_geraete p WHERE p.user_id = u.id AND p.app = $1))`, [app]);
      return r.rows.map(z => ({ id: Number(z.id), wahl: z.ab_stufe == null ? null
        : { ab_stufe: z.ab_stufe, arten: z.arten, ruhe: z.ruhe, ruhe_von: z.ruhe_von, ruhe_bis: z.ruhe_bis } }));
    },
    async zustellungen(ketten) {
      const r = await pool.query(`/* unwetter:zustellungen */ SELECT kette, user_id, stufe FROM unwetter_zustellung WHERE kette = ANY($1::text[])`, [ketten]);
      const m = new Map();
      for (const z of r.rows) { if (!m.has(z.kette)) m.set(z.kette, new Map()); m.get(z.kette).set(Number(z.user_id), z.stufe); }
      return m;
    },
    async zugestellt(kette, uids, stufe, jetzt) {
      await pool.query(`/* unwetter:zugestellt */ INSERT INTO unwetter_zustellung (kette, user_id, stufe, gemeldet_um)
          SELECT $1, unnest($2::int[]), $3, $4
          ON CONFLICT (kette, user_id) DO UPDATE SET stufe = GREATEST(unwetter_zustellung.stufe, EXCLUDED.stufe), gemeldet_um = EXCLUDED.gemeldet_um`,
      [kette, uids, stufe, new Date(jetzt)]);
    },
    async offeneEntwarnungen() {
      const r = await pool.query(`/* unwetter:entwarnungen */ SELECT z.kette, array_agg(z.user_id) AS uids FROM unwetter_zustellung z
          JOIN unwetter_warnungen w USING (kette) WHERE w.entwarnt_um IS NOT NULL AND NOT z.entwarnt_gemeldet GROUP BY z.kette`);
      return r.rows.map(z => ({ kette: z.kette, uids: z.uids.map(Number) }));
    },
    async entwarnungGemeldet(kette, uids) {
      await pool.query(`/* unwetter:entwarnt-gemeldet */ UPDATE unwetter_zustellung SET entwarnt_gemeldet = TRUE WHERE kette = $1 AND user_id = ANY($2::int[])`, [kette, uids]);
    },
    async aufraeumen(jetzt) {
      await pool.query(`/* unwetter:aufraeumen */ DELETE FROM unwetter_warnungen WHERE entwarnt_um < $1`, [new Date(jetzt - 30 * 24 * 60 * MIN)]);
    },
    async wahlLesen(uid) {
      const r = await pool.query(`/* unwetter:wahl */ SELECT ab_stufe, arten, ruhe, ruhe_von, ruhe_bis FROM wetter_warn_wahl WHERE user_id = $1`, [uid]);
      return r.rows[0] || null;
    },
    async wahlSchreiben(uid, w) {
      await pool.query(`/* unwetter:wahl-schreiben */ INSERT INTO wetter_warn_wahl (user_id, ab_stufe, arten, ruhe, ruhe_von, ruhe_bis, geaendert)
          VALUES ($1,$2,$3,$4,$5,$6,NOW())
          ON CONFLICT (user_id) DO UPDATE SET ab_stufe=EXCLUDED.ab_stufe, arten=EXCLUDED.arten, ruhe=EXCLUDED.ruhe,
            ruhe_von=EXCLUDED.ruhe_von, ruhe_bis=EXCLUDED.ruhe_bis, geaendert=NOW()`,
      [uid, w.ab_stufe, w.arten, w.ruhe, w.ruhe_von, w.ruhe_bis]);
    },
  };
}

module.exports = {
  APP, ARTEN, QUELLEN_NAMEN, GRENZE, ketteAus, WAHL_VORGABE, konfig, erstelle, speicherPg, abrufErstellen,
  // reine Funktionen (Tests)
  atomLesen, capAdresse, bloecke, capLesen, capStufe, hochwasserLesen, waldbrandLesen, lv95, imRing, inGeometrie, capRing,
  angenommen, ortszeit, ortsMinuten, wahlPruefen, inRuhe, sollMelden, quelleMeteoalarm, quelleBafu,
};
