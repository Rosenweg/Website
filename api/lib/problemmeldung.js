// «Problem melden» aus den Rosenweg-Apps: reine Logik (Plan docs/plans/problem-melden.md,
// Server-Welle 1, Entscheide Stefan 20.12.2026). Die Routen (routes/app-problem.js) machen
// Anmeldung, Mengengrenze und Datenbank.
//
// Vertrag (so baut die App): POST /api/apps/problem, JSON höchstens 512 KB
//   { paket, version, version_code, plattform, os_version, geraet, sprache, zeitzone, zeit,
//     angemeldet, netz: { tunnel, ipv4, ipv6 }, anmeldung: { weg, gestartet_um, ruecksprung, fehler },
//     browser: { paket, version }, beschreibung (≤ 2000 Zeichen), log (≤ 200 KB Text) }
// Nur paket ist Pflicht und muss im Apps-Register stehen. Unbekannte Felder werden
// ignoriert; bekannte Felder mit falschem Typ oder zu lang -> Fehler (400). null = fehlt.

const { PAKET_RE, nachPaket } = require('./appregister');

const MAX_BODY = '512kb';
const MAX_BESCHREIBUNG = 2000;          // Zeichen
const MAX_LOG = 200 * 1024;             // Bytes (UTF-8)
const AUFBEWAHRUNG_TAGE = 90;
const GRENZE_IP = 5;                    // je IP und Stunde
const GRENZE_GESAMT = 100;              // alle zusammen je Stunde
const FENSTER_MS = 60 * 60 * 1000;

const STEUER = /[\u0000-\u001f\u007f]/g;
const STEUER_LOG = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;   // \t \n \r bleiben
const BROWSER_PAKET_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+){1,8}$/;

// Kurze Textfelder: Name -> höchstens Zeichen
const TEXTE = { version: 40, plattform: 30, os_version: 80, geraet: 100, sprache: 35, zeitzone: 64, zeit: 40 };

class Fehler extends Error {}
const nein = (m) => { throw new Fehler(m); };

function text(v, feld, max) {
  if (v == null) return null;
  if (typeof v !== 'string') nein(`${feld}: Text erwartet`);
  const s = v.replace(STEUER, ' ').trim();
  if (s.length > max) nein(`${feld}: höchstens ${max} Zeichen`);
  return s || null;
}

function ja(v, feld) {
  if (v == null) return null;
  if (typeof v !== 'boolean') nein(`${feld}: true oder false erwartet`);
  return v;
}

function objekt(v, feld) {
  if (v == null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) nein(`${feld}: Objekt erwartet`);
  return v;
}

// Was trotz Filter in der App nicht in die Datenbank soll (Plan Abschnitt 3): Tokens und Codes.
// Zweite Sicherung, der eigentliche Filter steht in der App.
function logSaeubern(s) {
  return s
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[entfernt]')
    .replace(/rw_(app|pat)_[A-Za-z0-9_-]{8,}/g, 'rw_$1_[entfernt]')
    .replace(/((?:access|refresh|id)_token["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[entfernt]')
    .replace(/([?&](?:code|code_verifier|state|token)=)[^&\s"']+/gi, '$1[entfernt]');
}

/**
 * Rosenweg Telefon 1.14.0 und alle Apps mit commons-rosenweg cloud 0.19.0 schicken den Kopf
 * verschachtelt: { kopf: { paket, version, … }, beschreibung, log }. Ohne das wurde jeder
 * Bericht mit «paket fehlt» abgewiesen (gefunden 21.12.2026). Beide Formen gelten; steht
 * paket oben, bleibt alles wie es ist.
 */
function flach(b) {
  const k = b.kopf;
  if (b.paket != null || k == null || typeof k !== 'object' || Array.isArray(k)) return b;
  return { ...k, beschreibung: b.beschreibung, log: b.log };
}

/**
 * Body der App -> { meldung } oder { fehler }. registerSuchen(paket) -> Eintrag oder null
 * (Standard: lib/appregister.js nachPaket).
 */
function eingabePruefen(body, { registerSuchen = nachPaket } = {}) {
  try {
    const roh = objekt(body, 'Anfrage') || nein('Anfrage: JSON-Objekt erwartet');
    const b = flach(roh);
    const paket = text(b.paket, 'paket', 120);
    if (!paket) nein('paket fehlt');
    if (!PAKET_RE.test(paket)) nein('paket: ungültiger Paketname');
    if (!registerSuchen(paket)) nein('paket: keine Rosenweg-App');

    const m = { paket };
    for (const [feld, max] of Object.entries(TEXTE)) m[feld] = text(b[feld], feld, max);
    if (b.version_code != null) {
      if (!Number.isInteger(b.version_code) || b.version_code < 0 || b.version_code > 2 ** 31 - 1) {
        nein('version_code: ganze Zahl erwartet');
      }
      m.version_code = b.version_code;
    } else m.version_code = null;
    m.angemeldet = ja(b.angemeldet, 'angemeldet');

    const netz = objekt(b.netz, 'netz');
    m.netz = netz ? { tunnel: ja(netz.tunnel, 'netz.tunnel'), ipv4: ja(netz.ipv4, 'netz.ipv4'), ipv6: ja(netz.ipv6, 'netz.ipv6') } : null;

    const an = objekt(b.anmeldung, 'anmeldung');
    m.anmeldung = an ? {
      weg: text(an.weg, 'anmeldung.weg', 40),
      gestartet_um: text(an.gestartet_um, 'anmeldung.gestartet_um', 40),
      ruecksprung: ja(an.ruecksprung, 'anmeldung.ruecksprung'),
      fehler: text(an.fehler, 'anmeldung.fehler', 1000),
    } : null;

    const br = objekt(b.browser, 'browser');
    if (br) {
      const bp = text(br.paket, 'browser.paket', 120);
      if (bp && !BROWSER_PAKET_RE.test(bp)) nein('browser.paket: ungültiger Paketname');
      m.browser = { paket: bp, version: text(br.version, 'browser.version', 60) };
    } else m.browser = null;

    if (b.beschreibung != null && typeof b.beschreibung !== 'string') nein('beschreibung: Text erwartet');
    const beschreibung = (b.beschreibung || '').replace(STEUER_LOG, ' ').trim();
    if ([...beschreibung].length > MAX_BESCHREIBUNG) nein(`beschreibung: höchstens ${MAX_BESCHREIBUNG} Zeichen`);
    m.beschreibung = beschreibung || null;

    if (b.log != null && typeof b.log !== 'string') nein('log: Text erwartet');
    if (Buffer.byteLength(b.log || '', 'utf8') > MAX_LOG) nein('log: höchstens 200 KB');
    m.log = logSaeubern((b.log || '').replace(STEUER_LOG, ' ')) || null;
    return { meldung: m };
  } catch (e) {
    if (e instanceof Fehler) return { fehler: e.message };
    throw e;
  }
}

/** Alles ausser Beschreibung und Log fürs Feld kopf_json. */
function kopf(m, appKopf) {
  const { beschreibung, log, ...rest } = m;
  const k = { ...rest };
  const a = String(appKopf || '').replace(STEUER, ' ').trim().slice(0, 140);
  if (a) k.x_rosenweg_app = a;
  return k;
}

/** Filter der NOC-Liste aus der Anfrage: { paket, status } (status offen|erledigt|alle). */
function filterLesen(q = {}) {
  const paket = typeof q.paket === 'string' && PAKET_RE.test(q.paket) ? q.paket : null;
  const status = ['offen', 'erledigt', 'alle'].includes(q.status) ? q.status : 'offen';
  return { paket, status };
}

module.exports = {
  eingabePruefen, kopf, filterLesen, logSaeubern,
  MAX_BODY, MAX_BESCHREIBUNG, MAX_LOG, AUFBEWAHRUNG_TAGE, GRENZE_IP, GRENZE_GESAMT, FENSTER_MS,
};
