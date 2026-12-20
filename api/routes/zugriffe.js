// ═══════════════════════════════════════════════════════════════════
// DATEI-ZUGRIFFE (Fileserver Samba + Nextcloud), Welle 1
// Plan: docs/plans/zugriffsprotokolle.md (Abschnitte 3, 6, 7)
//
// Entscheide Stefan 20.12.2026:
//  - Samba: nur Änderungen (anlegen, ändern, umbenennen, löschen, Ordner),
//    kein Öffnen/Lesen. Nextcloud: admin_audit (Anmeldungen, Freigaben, …).
//  - Ablage hier in der API-Datenbank, 90 Tage (Aufräumjob in server.js),
//    lesen darf nur die Technik (Ansicht im NOC: routes/zugriffe-lesen.js).
//  - Keine Inhalte, keine Passwörter, keine Tokens, keine Link-Geheimnisse.
//
//   POST /api/intern/zugriffe    zugriff-sammler auf CT 104/106/206
//        Authorization: Bearer <Token>  (ZUGRIFF_SAMMLER_TOKENS, je Server eins)
//        Body {eintraege:[…], verloren?:n}, höchstens 1000 Einträge.
//        Ungültige Einträge werden einzeln abgewiesen (Antwort abgewiesen:[{index, fehler}]).
//
// Der Servername kommt aus dem Token, nie aus dem Body: ein Sammler kann so
// nicht im Namen eines anderen Servers schreiben. Token und Body-Inhalte
// werden nie geloggt.
// ═══════════════════════════════════════════════════════════════════
const express = require('express');
const net = require('net');
const { pool } = require('../lib/db');
const { geheimnisGleich } = require('../lib/utils');

const MAX_EINTRAEGE = 1000;
// 1000 Einträge mit je zwei langen Pfaden passen knapp hinein; mehr ist ein Fehler im Sammler.
const MAX_BODY = '3mb';

const QUELLEN = new Set(['samba', 'nextcloud']);
const AKTIONEN = new Set([
  'angelegt', 'geaendert', 'umbenannt', 'geloescht', 'ordner_angelegt', 'ordner_geloescht',
  'wiederhergestellt', 'anmeldung', 'anmeldung_fehlgeschlagen', 'freigabe_angelegt',
  'freigabe_geaendert', 'freigabe_entfernt', 'konto_geaendert', 'app_geaendert',
]);
const ERGEBNISSE = new Set(['ok', 'fehler']);
const FELDER = new Set(['zeit', 'quelle', 'konto', 'ip', 'aktion', 'freigabe', 'pfad', 'pfad_neu', 'ergebnis', 'anzahl']);
const LAENGE = { konto: 128, freigabe: 80, pfad: 1024, pfad_neu: 1024 };

// ─── Schema ─────────────────────────────────────────────────────────
const SQL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS datei_zugriffe (
    id BIGSERIAL PRIMARY KEY,
    zeit TIMESTAMPTZ NOT NULL,
    quelle VARCHAR(16) NOT NULL CHECK (quelle IN ('samba', 'nextcloud')),
    server VARCHAR(64) NOT NULL,
    konto VARCHAR(128),
    user_id INTEGER,
    ip VARCHAR(64),
    aktion VARCHAR(30) NOT NULL,
    freigabe VARCHAR(80),
    pfad TEXT,
    pfad_neu TEXT,
    ergebnis VARCHAR(10) NOT NULL DEFAULT 'ok',
    anzahl INTEGER NOT NULL DEFAULT 1,
    empfangen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_datei_zugriffe_zeit ON datei_zugriffe(zeit DESC);
  CREATE INDEX IF NOT EXISTS idx_datei_zugriffe_konto ON datei_zugriffe(konto, zeit DESC);`;

// pg_trgm für die Pfadsuche (Teilwort). Fehlt die Erweiterung oder darf der
// DB-Benutzer sie nicht anlegen, geht es ohne Index weiter (Suche dann langsamer).
// Eigene Anweisungen ausserhalb einer Transaktion, damit ein Fehler nichts mitreisst.
async function schemaSicherstellen(db = pool) {
  await db.query(SQL_SCHEMA);
  try {
    await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    await db.query('CREATE INDEX IF NOT EXISTS idx_datei_zugriffe_pfad_trgm ON datei_zugriffe USING gin (pfad gin_trgm_ops)');
    // Pfadsuche im NOC sucht auch im neuen Namen (umbenannt), Welle 4
    await db.query('CREATE INDEX IF NOT EXISTS idx_datei_zugriffe_pfad_neu_trgm ON datei_zugriffe USING gin (pfad_neu gin_trgm_ops)');
  } catch (err) {
    console.warn('[zugriffe] pg_trgm nicht verfügbar, Pfadsuche ohne Index:', err.message);
  }
}

// ─── Dienst-Token ───────────────────────────────────────────────────
// ZUGRIFF_SAMMLER_TOKENS="fs-106:abc…,fs-206:def…,nextcloud-104:ghi…"
function tokensLesen(roh = process.env.ZUGRIFF_SAMMLER_TOKENS || '') {
  const liste = [];
  for (const teil of String(roh).split(',')) {
    const t = teil.trim();
    const i = t.indexOf(':');
    if (i <= 0 || i === t.length - 1) continue;
    const server = t.slice(0, i).trim();
    const token = t.slice(i + 1).trim();
    if (/^[A-Za-z0-9._-]{1,64}$/.test(server) && token.length >= 16) liste.push({ server, token });
  }
  return liste;
}

// Vergleicht gegen ALLE Tokens (kein frühes Ende), damit die Laufzeit nicht verrät, welches passte.
function serverZuToken(eingabe, liste) {
  let treffer = null;
  for (const { server, token } of liste) {
    if (geheimnisGleich(eingabe, token) && !treffer) treffer = server;
  }
  return treffer;
}

function bearer(req) {
  const h = String(req.headers.authorization || '');
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

// Vor dem Body-Parser: ohne gültiges Token wird nichts eingelesen.
function tokenPruefen(req, res, next) {
  const liste = tokensLesen();
  if (!liste.length) return res.status(503).json({ error: 'ZUGRIFF_SAMMLER_TOKENS nicht gesetzt' });
  const server = serverZuToken(bearer(req), liste);
  if (!server) return res.status(401).json({ error: 'Unauthorized' });
  req.zugriffServer = server;
  next();
}

// ─── Eingabe prüfen ─────────────────────────────────────────────────
const STEUERZEICHEN = /[\u0000-\u001f\u007f]/g;

function text(wert, feld, pflicht) {
  if (wert === undefined || wert === null || wert === '') {
    return pflicht ? { fehler: `${feld} fehlt` } : { wert: null };
  }
  if (typeof wert !== 'string') return { fehler: `${feld} ist kein Text` };
  if (wert.length > LAENGE[feld]) return { fehler: `${feld} zu lang` };
  // Pfade können unter Linux Steuerzeichen enthalten; ersetzt statt abgewiesen,
  // damit ein einzelner seltsamer Dateiname nicht den ganzen Stapel blockiert.
  return { wert: wert.replace(STEUERZEICHEN, '?') };
}

function eintragPruefen(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return { fehler: 'kein Objekt' };
  for (const k of Object.keys(e)) if (!FELDER.has(k)) return { fehler: `unbekanntes Feld ${k.slice(0, 30)}` };

  if (typeof e.zeit !== 'string' || e.zeit.length > 40) return { fehler: 'zeit fehlt' };
  const ms = Date.parse(e.zeit);
  if (!Number.isFinite(ms)) return { fehler: 'zeit ungültig' };
  if (ms > Date.now() + 60 * 60 * 1000) return { fehler: 'zeit liegt in der Zukunft' };

  if (!QUELLEN.has(e.quelle)) return { fehler: 'quelle ungültig' };
  if (!AKTIONEN.has(e.aktion)) return { fehler: 'aktion ungültig' };

  const ergebnis = e.ergebnis === undefined ? 'ok' : e.ergebnis;
  if (!ERGEBNISSE.has(ergebnis)) return { fehler: 'ergebnis ungültig' };

  let ip = null;
  if (e.ip !== undefined && e.ip !== null && e.ip !== '') {
    if (typeof e.ip !== 'string' || e.ip.length > 64 || !net.isIP(e.ip)) return { fehler: 'ip ungültig' };
    ip = e.ip;
  }

  let anzahl = 1;
  if (e.anzahl !== undefined) {
    if (!Number.isInteger(e.anzahl) || e.anzahl < 1 || e.anzahl > 1000000) return { fehler: 'anzahl ungültig' };
    anzahl = e.anzahl;
  }

  const konto = text(e.konto, 'konto', false);
  const freigabe = text(e.freigabe, 'freigabe', false);
  const pfad = text(e.pfad, 'pfad', false);
  const pfadNeu = text(e.pfad_neu, 'pfad_neu', e.aktion === 'umbenannt');
  for (const t of [konto, freigabe, pfad, pfadNeu]) if (t.fehler) return { fehler: t.fehler };
  if (pfadNeu.wert !== null && e.aktion !== 'umbenannt') return { fehler: 'pfad_neu nur bei umbenannt' };

  return {
    eintrag: {
      zeit: new Date(ms).toISOString(), quelle: e.quelle, konto: konto.wert, ip, aktion: e.aktion,
      freigabe: freigabe.wert, pfad: pfad.wert, pfad_neu: pfadNeu.wert, ergebnis, anzahl,
    },
  };
}

// Ganzer Stapel: { eintraege, abgewiesen, verloren } oder { status, fehler }.
// Fehler im Body selbst weisen den Stapel ab (400/413). Ein fehlerhafter
// einzelner Eintrag dagegen nicht: die gültigen werden angenommen, die
// ungültigen mit Index zurückgemeldet. Sonst schickt der Sammler denselben
// Stapel endlos wieder. Meldungen nennen nur Index und Feld, nie den Inhalt.
function stapelPruefen(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, fehler: 'Body fehlt' };
  for (const k of Object.keys(body)) {
    if (k !== 'eintraege' && k !== 'verloren') return { status: 400, fehler: 'unbekanntes Feld im Body' };
  }
  if (!Array.isArray(body.eintraege)) return { status: 400, fehler: 'eintraege fehlt' };
  if (body.eintraege.length > MAX_EINTRAEGE) return { status: 413, fehler: `höchstens ${MAX_EINTRAEGE} Einträge je Stapel` };

  let verloren = 0;
  if (body.verloren !== undefined) {
    if (!Number.isInteger(body.verloren) || body.verloren < 0 || body.verloren > 1e9) return { status: 400, fehler: 'verloren ungültig' };
    verloren = body.verloren;
  }

  const eintraege = [];
  const abgewiesen = [];
  for (let i = 0; i < body.eintraege.length; i++) {
    const p = eintragPruefen(body.eintraege[i]);
    if (p.fehler) abgewiesen.push({ index: i, fehler: p.fehler });
    else eintraege.push(p.eintrag);
  }
  return { eintraege, abgewiesen, verloren };
}

// ─── Konto → user_id ────────────────────────────────────────────────
// users.username ist der AD-Anmeldename (sAMAccountName), beim Anmelden
// gesetzt; Vergleich ohne Gross-/Kleinschreibung wie in
// GET /api/benutzer/:login/einstellungen. Unbekannt → null.
async function kontenZuordnen(db, konten) {
  const namen = [...new Set(konten.filter(Boolean).map((k) => k.toLowerCase()))];
  const map = new Map();
  if (!namen.length) return map;
  const r = await db.query(
    'SELECT DISTINCT ON (LOWER(username)) LOWER(username) AS konto, id FROM users WHERE LOWER(username) = ANY($1::text[]) ORDER BY LOWER(username), id',
    [namen],
  );
  for (const z of r.rows) map.set(z.konto, z.id);
  return map;
}

const SPALTEN = ['zeit', 'quelle', 'server', 'konto', 'user_id', 'ip', 'aktion', 'freigabe', 'pfad', 'pfad_neu', 'ergebnis', 'anzahl'];

async function eintragen(db, server, eintraege) {
  if (!eintraege.length) return 0;
  const ids = await kontenZuordnen(db, eintraege.map((e) => e.konto));
  const werte = [];
  const zeilen = eintraege.map((e, i) => {
    const z = { ...e, server, user_id: e.konto ? (ids.get(e.konto.toLowerCase()) ?? null) : null };
    for (const s of SPALTEN) werte.push(z[s]);
    const b = i * SPALTEN.length;
    return `(${SPALTEN.map((_, j) => `$${b + j + 1}`).join(', ')})`;
  });
  const r = await db.query(`INSERT INTO datei_zugriffe (${SPALTEN.join(', ')}) VALUES ${zeilen.join(', ')}`, werte);
  return r.rowCount;
}

// ─── Route ──────────────────────────────────────────────────────────
async function annehmen(req, res) {
  if (!req.zugriffServer) return res.status(401).json({ error: 'Unauthorized' });
  const p = stapelPruefen(req.body);
  if (p.fehler) return res.status(p.status).json({ error: p.fehler });
  if (p.verloren > 0) console.warn(`[zugriffe] ${req.zugriffServer}: ${p.verloren} Einträge verloren gemeldet`);
  if (p.abgewiesen.length) console.warn(`[zugriffe] ${req.zugriffServer}: ${p.abgewiesen.length} Einträge abgewiesen`);
  try {
    const n = await eintragen(pool, req.zugriffServer, p.eintraege);
    const antwort = { ok: true, eingetragen: n };
    if (p.abgewiesen.length) antwort.abgewiesen = p.abgewiesen;
    res.json(antwort);
  } catch (err) {
    console.error('[zugriffe] speichern:', err.message);
    res.status(500).json({ error: 'Speichern fehlgeschlagen' });
  }
}

const router = express.Router();
// Eigener Body-Parser mit eigener Grenze, erst nach dem Token. Deshalb wird der
// Router in server.js vor dem globalen express.json() eingehängt.
router.post('/', tokenPruefen, express.json({ limit: MAX_BODY }), annehmen);
// Fehler des Parsers (zu gross, kein JSON) ohne Body-Inhalt beantworten.
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  const status = err.type === 'entity.too.large' ? 413 : (err.status >= 400 && err.status < 500 ? err.status : 400);
  res.status(status).json({ error: status === 413 ? 'Stapel zu gross' : 'Body ungültig' });
});

module.exports = router;
module.exports.schemaSicherstellen = schemaSicherstellen;
module.exports.tokensLesen = tokensLesen;
module.exports.serverZuToken = serverZuToken;
module.exports.stapelPruefen = stapelPruefen;
module.exports.eintragen = eintragen;
module.exports.MAX_EINTRAEGE = MAX_EINTRAEGE;
module.exports.QUELLEN = QUELLEN;
module.exports.AKTIONEN = AKTIONEN;
