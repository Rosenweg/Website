// ═══════════════════════════════════════════════════════════════════
// ZUGRIFFSPROTOKOLL IM NOC (Welle 4), nur lesen
// Plan: docs/plans/zugriffsprotokolle.md (Abschnitt 7)
//
//   GET /api/isp/noc/zugriffe              Datei-Zugriffe (Samba + Nextcloud)
//       ?von&bis (ISO, Standard letzte 7 Tage, höchstens 90 Tage zurück und 90 Tage lang)
//       &quelle&aktion&server&person&pfad (Teilwort)&limit (≤ 500)&weiter (Cursor)
//   GET /api/isp/noc/zugriffe/zeitleiste   eine Person über alle Protokolle
//       ?person=Teilwort | ?user_id=n, dazu von/bis wie oben
//
// Recht: angemeldet (authMiddleware) und Gruppe «technik». Bewusst ohne
// Präsident und ohne NOC-Token (kein /public/-Weg): wer wann welche Datei
// geändert hat, sieht nur die Technik (Entscheid Stefan 20.12.2026).
//
// Jeder Aufruf wird VOR der Abfrage in zugriffsprotokoll_aufrufe eingetragen
// (wer, wann, welche Ansicht, welche Filter, keine Ergebnisse). Die Tabelle
// hängt am Audit-Trigger, der Eintrag steht damit auch in audit_log, mit der
// E-Mail der suchenden Person (app.user_email, lib/db.js). Klappt das
// Eintragen nicht, gibt es keine Daten (500).
//
// Eingaben gehen nur als Parameter ($n) in die Abfragen. Einzige Ausnahme sind
// Spaltennamen von audit_log: die Tabelle wird von Hand gepflegt (nicht im
// Repo), ihre Spalten werden darum gelesen und nur aus einer festen Liste
// übernommen, nie aus der Anfrage.
// ═══════════════════════════════════════════════════════════════════
const { pool } = require('../lib/db');
const { isTechnik } = require('../lib/groups');
const { QUELLEN, AKTIONEN } = require('./zugriffe');

const TAG_MS = 24 * 60 * 60 * 1000;
const AUFBEWAHRUNG_TAGE = 90;
const STANDARD_TAGE = 7;
const MAX_LIMIT = 500;
const STANDARD_LIMIT = 100;
// Je Quelle in der Zeitleiste; zusammen höchstens MAX_LIMIT.
const ZEITLEISTE_JE_QUELLE = 300;

// ─── Schema ─────────────────────────────────────────────────────────
const SQL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS zugriffsprotokoll_aufrufe (
    id BIGSERIAL PRIMARY KEY,
    zeit TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_id INTEGER,
    email VARCHAR(255),
    ansicht VARCHAR(20) NOT NULL,
    filter JSONB NOT NULL DEFAULT '{}'::jsonb
  );
  CREATE INDEX IF NOT EXISTS idx_zugriffsprotokoll_aufrufe_zeit ON zugriffsprotokoll_aufrufe(zeit DESC);
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_proc WHERE proname='audit_trigger_fn')
       AND NOT EXISTS (SELECT 1 FROM information_schema.triggers WHERE trigger_name='zugriffsprotokoll_aufrufe_audit') THEN
      EXECUTE 'CREATE TRIGGER zugriffsprotokoll_aufrufe_audit AFTER INSERT OR UPDATE OR DELETE ON zugriffsprotokoll_aufrufe FOR EACH ROW EXECUTE FUNCTION audit_trigger_fn()';
    END IF;
  END $$;`;

async function schemaSicherstellen(db = pool) {
  await db.query(SQL_SCHEMA);
}

// ─── Recht ──────────────────────────────────────────────────────────
function nurTechnik(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Nicht angemeldet' });
  if (!isTechnik(req.user.groups || [])) return res.status(403).json({ error: 'Nur für Technik' });
  next();
}

// ─── Eingaben ───────────────────────────────────────────────────────
class Eingabefehler extends Error {}

const einzeln = (wert) => (Array.isArray(wert) ? wert[0] : wert);

function textParam(q, name, max) {
  const w = einzeln(q[name]);
  if (w === undefined || w === null) return null;
  const t = String(w).trim();
  if (!t) return null;
  if (t.length > max) throw new Eingabefehler(`${name} zu lang`);
  return t;
}

// Teilwort für ILIKE: %, _ und \ gelten wörtlich.
function teilwort(t) {
  return `%${t.replace(/[\\%_]/g, (z) => `\\${z}`)}%`;
}

// von/bis: Standard letzte 7 Tage. Älter als 90 Tage gibt es nicht (Aufräumjob),
// darum wird «von» dorthin geschoben statt abgewiesen.
function zeitraum(q, jetzt = Date.now()) {
  const lesen = (name) => {
    const t = textParam(q, name, 40);
    if (t === null) return null;
    const ms = Date.parse(t);
    if (!Number.isFinite(ms)) throw new Eingabefehler(`${name} ungültig`);
    return ms;
  };
  let bis = lesen('bis') ?? jetzt;
  if (bis > jetzt) bis = jetzt;
  let von = lesen('von') ?? bis - STANDARD_TAGE * TAG_MS;
  if (von > bis) throw new Eingabefehler('von liegt nach bis');
  const fruehestens = jetzt - AUFBEWAHRUNG_TAGE * TAG_MS;
  if (von < fruehestens) von = fruehestens;
  if (bis < von) bis = von;
  return { von: new Date(von).toISOString(), bis: new Date(bis).toISOString() };
}

function limitParam(q) {
  const t = textParam(q, 'limit', 6);
  if (t === null) return STANDARD_LIMIT;
  const n = Number(t);
  if (!Number.isInteger(n) || n < 1) throw new Eingabefehler('limit ungültig');
  return Math.min(n, MAX_LIMIT);
}

// Cursor «zeit|id» des letzten Eintrags der vorigen Seite.
function cursorLesen(q) {
  const t = textParam(q, 'weiter', 80);
  if (t === null) return null;
  const i = t.lastIndexOf('|');
  const zeit = Date.parse(t.slice(0, i));
  const id = t.slice(i + 1);
  if (i <= 0 || !Number.isFinite(zeit) || !/^\d{1,18}$/.test(id)) throw new Eingabefehler('weiter ungültig');
  return { zeit: new Date(zeit).toISOString(), id };
}

function filterLesen(q, jetzt = Date.now()) {
  const f = { ...zeitraum(q, jetzt), limit: limitParam(q) };
  const quelle = textParam(q, 'quelle', 16);
  if (quelle !== null) {
    if (!QUELLEN.has(quelle)) throw new Eingabefehler('quelle ungültig');
    f.quelle = quelle;
  }
  const aktion = textParam(q, 'aktion', 30);
  if (aktion !== null) {
    if (!AKTIONEN.has(aktion)) throw new Eingabefehler('aktion ungültig');
    f.aktion = aktion;
  }
  const server = textParam(q, 'server', 64);
  if (server !== null) {
    if (!/^[A-Za-z0-9._-]+$/.test(server)) throw new Eingabefehler('server ungültig');
    f.server = server;
  }
  const person = textParam(q, 'person', 128);
  if (person !== null) f.person = person;
  const pfad = textParam(q, 'pfad', 200);
  if (pfad !== null) f.pfad = pfad;
  const weiter = cursorLesen(q);
  if (weiter) f.weiter = weiter;
  return f;
}

// ─── Liste: SQL bauen ───────────────────────────────────────────────
// Liefert { sql, params }; Eingaben stehen nur in params.
function listeSql(f) {
  const params = [];
  const p = (wert) => { params.push(wert); return `$${params.length}`; };
  const wo = [`d.zeit >= ${p(f.von)}::timestamptz`, `d.zeit <= ${p(f.bis)}::timestamptz`];
  if (f.quelle) wo.push(`d.quelle = ${p(f.quelle)}`);
  if (f.aktion) wo.push(`d.aktion = ${p(f.aktion)}`);
  if (f.server) wo.push(`d.server = ${p(f.server)}`);
  if (f.person) {
    const m = p(teilwort(f.person));
    wo.push(`(d.konto ILIKE ${m} OR u.name ILIKE ${m} OR u.email ILIKE ${m} OR u.username ILIKE ${m})`);
  }
  if (f.pfad) {
    // Beide Spalten mit Trigramm-Index (zugriffe.js), damit ILIKE ihn nutzt.
    const m = p(teilwort(f.pfad));
    wo.push(`(d.pfad ILIKE ${m} OR d.pfad_neu ILIKE ${m})`);
  }
  if (f.weiter) wo.push(`(d.zeit, d.id) < (${p(f.weiter.zeit)}::timestamptz, ${p(f.weiter.id)}::bigint)`);
  const lim = p(f.limit + 1); // einer mehr: gibt es eine nächste Seite?
  const sql = `
    SELECT d.id, d.zeit, d.quelle, d.server, d.konto, d.user_id, u.name AS person_name, u.email AS person_email,
           d.ip, d.aktion, d.freigabe, d.pfad, d.pfad_neu, d.ergebnis, d.anzahl
      FROM datei_zugriffe d
      LEFT JOIN users u ON u.id = d.user_id
     WHERE ${wo.join('\n       AND ')}
     ORDER BY d.zeit DESC, d.id DESC
     LIMIT ${lim}`;
  return { sql, params };
}

// ─── Aufruf festhalten ──────────────────────────────────────────────
// Nur die Filter, nie Ergebnisse. Läuft über pool.query: authMiddleware hat
// auditCtx gesetzt, der Audit-Trigger schreibt die E-Mail mit.
async function aufrufFesthalten(db, req, ansicht, filter) {
  const u = req.user || {};
  const uid = Number.isInteger(u.user_id) ? u.user_id : (Number.isInteger(u.id) ? u.id : null);
  await db.query(
    'INSERT INTO zugriffsprotokoll_aufrufe (user_id, email, ansicht, filter) VALUES ($1, $2, $3, $4::jsonb)',
    [uid, String(u.email || '').toLowerCase().slice(0, 255) || null, ansicht, JSON.stringify(filter)],
  );
}

const fuersProtokoll = (f) => {
  const { limit, weiter, ...rest } = f; // Blättern ist kein neuer Suchbegriff
  return { ...rest, ...(weiter ? { seite: 'weiter' } : {}) };
};

function fehlerAntwort(res, err, wo) {
  if (err instanceof Eingabefehler) return res.status(400).json({ error: err.message });
  console.error(`[zugriffe-lesen] ${wo}:`, err.message);
  return res.status(500).json({ error: 'Fehler beim Laden des Zugriffsprotokolls' });
}

async function liste(req, res) {
  let f;
  try { f = filterLesen(req.query || {}); } catch (err) { return fehlerAntwort(res, err, 'filter'); }
  try {
    await aufrufFesthalten(pool, req, 'liste', fuersProtokoll(f));
  } catch (err) { return fehlerAntwort(res, err, 'festhalten'); }
  try {
    const { sql, params } = listeSql(f);
    const r = await pool.query(sql, params);
    const zeilen = r.rows.slice(0, f.limit);
    const letzte = zeilen[zeilen.length - 1];
    res.set('Cache-Control', 'no-store');
    res.json({
      eintraege: zeilen,
      weiter: r.rows.length > f.limit && letzte ? `${new Date(letzte.zeit).toISOString()}|${letzte.id}` : null,
      zeitraum: { von: f.von, bis: f.bis },
      aufbewahrung_tage: AUFBEWAHRUNG_TAGE,
    });
  } catch (err) { fehlerAntwort(res, err, 'liste'); }
}

// ─── Zeitleiste ─────────────────────────────────────────────────────
// audit_log ist nicht im Repo angelegt (von Hand, Trigger audit_trigger_fn).
// Die Spalten werden einmal gelesen und nur aus diesen Listen übernommen.
const AUDIT_KANDIDATEN = {
  zeit: ['changed_at', 'created_at', 'zeit', 'ts', 'timestamp', 'geaendert_am', 'erstellt_am'],
  person: ['user_email', 'changed_by', 'benutzer', 'email', 'username'],
  tabelle: ['table_name', 'tabelle', 'tbl'],
  aktion: ['action', 'operation', 'op', 'aktion'],
  datensatz: ['record_id', 'row_id', 'datensatz_id'],
};

let auditSpaltenCache = null;
async function auditSpalten(db) {
  if (!auditSpaltenCache) {
    auditSpaltenCache = db.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'audit_log'",
    ).then((r) => {
      const da = new Set(r.rows.map((z) => z.column_name));
      const s = {};
      for (const [rolle, namen] of Object.entries(AUDIT_KANDIDATEN)) s[rolle] = namen.find((n) => da.has(n)) || null;
      return s;
    }).catch((err) => { auditSpaltenCache = null; throw err; });
  }
  return auditSpaltenCache;
}
const qi = (name) => `"${name.replace(/"/g, '""')}"`;

// Person bestimmen: user_id, sonst Teilwort in Name/E-Mail/Konto.
// Mehrere Treffer → Auswahl zurück, keine Zeitleiste.
async function personFinden(db, q) {
  const uidText = textParam(q, 'user_id', 10);
  if (uidText !== null) {
    if (!/^\d+$/.test(uidText)) throw new Eingabefehler('user_id ungültig');
    const r = await db.query('SELECT id, name, email, username FROM users WHERE id = $1', [Number(uidText)]);
    return { suche: { user_id: Number(uidText) }, personen: r.rows };
  }
  const person = textParam(q, 'person', 128);
  if (person === null || person.length < 2) throw new Eingabefehler('person fehlt (mindestens 2 Zeichen)');
  const r = await db.query(
    `SELECT id, name, email, username FROM users
      WHERE name ILIKE $1 OR email ILIKE $1 OR username ILIKE $1
      ORDER BY (LOWER(username) = LOWER($2) OR LOWER(email) = LOWER($2)) DESC, name LIMIT 20`,
    [teilwort(person), person],
  );
  // Genauer Treffer auf Konto oder E-Mail geht vor (Klick in der Liste auf ein Konto).
  const genau = r.rows.filter((z) => [z.username, z.email].some((w) => w && w.toLowerCase() === person.toLowerCase()));
  return { suche: { person }, personen: genau.length === 1 ? genau : r.rows, text: person };
}

// Woran die Person in den Protokollen zu erkennen ist.
function kennung(person, text) {
  if (person) {
    return {
      user_id: person.id,
      konten: person.username ? [person.username.toLowerCase()] : [],
      emails: person.email ? [person.email.toLowerCase()] : [],
    };
  }
  // Unbekannt in users: wörtlich als Konto bzw. E-Mail (z. B. Dienstkonten im Samba-Log).
  const t = String(text || '').toLowerCase();
  return { user_id: null, konten: [t], emails: t.includes('@') ? [t] : [] };
}

const kurz = (t, n = 160) => (t == null ? null : String(t).replace(/\s+/g, ' ').slice(0, n));

function dateiZeile(z) {
  const ziel = z.aktion === 'umbenannt' && z.pfad_neu ? `${z.pfad || ''} → ${z.pfad_neu}` : (z.pfad || '');
  const detail = [z.server, z.freigabe && `Freigabe ${z.freigabe}`, z.anzahl > 1 && `${z.anzahl}×`, z.ergebnis === 'fehler' && 'fehlgeschlagen', z.ip]
    .filter(Boolean).join(' · ');
  return { zeit: z.zeit, quelle: z.quelle, aktion: z.aktion, ziel: kurz(ziel, 300), detail: kurz(detail) };
}

// Jede Quelle für sich: fehlt eine Tabelle oder Spalte, gibt es einen Hinweis statt eines Fehlers.
async function zeitleisteQuellen(db, k, f) {
  const eintraege = [];
  const hinweise = [];
  const anzahl = {};
  const lauf = async (name, fn) => {
    try {
      const zeilen = await fn();
      anzahl[name] = zeilen.length;
      eintraege.push(...zeilen);
    } catch (err) {
      anzahl[name] = 0;
      hinweise.push(`${name}: nicht lesbar`);
      console.warn(`[zugriffe-lesen] zeitleiste ${name}:`, err.message);
    }
  };

  await lauf('datei', async () => {
    if (k.user_id === null && !k.konten.length) return [];
    const r = await db.query(
      `SELECT zeit, quelle, server, aktion, freigabe, pfad, pfad_neu, ergebnis, anzahl, ip FROM datei_zugriffe
        WHERE zeit >= $1::timestamptz AND zeit <= $2::timestamptz
          AND (user_id = $3 OR LOWER(konto) = ANY($4::text[]))
        ORDER BY zeit DESC LIMIT $5`,
      [f.von, f.bis, k.user_id, k.konten, ZEITLEISTE_JE_QUELLE],
    );
    return r.rows.map(dateiZeile);
  });

  await lauf('email-archiv', async () => {
    const r = await db.query(
      `SELECT zeit, aktion, archive_id, detail, weg FROM email_archive_zugriffe
        WHERE zeit >= $1::timestamptz AND zeit <= $2::timestamptz
          AND (user_id = $3 OR LOWER(email) = ANY($4::text[]))
        ORDER BY zeit DESC LIMIT $5`,
      [f.von, f.bis, k.user_id, k.emails, ZEITLEISTE_JE_QUELLE],
    );
    return r.rows.map((z) => ({
      zeit: z.zeit, quelle: 'email-archiv', aktion: z.aktion,
      ziel: z.archive_id ? `Mail #${z.archive_id}` : null,
      detail: kurz([z.weg, z.detail].filter(Boolean).join(' · ')),
    }));
  });

  // audit_log: Änderungen, die die Person über die API gemacht hat (Trigger
  // schreibt die E-Mail bzw. pat:<id>). Änderungen an ssh_schluessel sind die
  // SSH-Schlüssel und Sitzungsschlüssel der Stationen → Quelle «ssh».
  await lauf('audit', async () => {
    if (!k.emails.length) return [];
    const s = await auditSpalten(db);
    if (!s.zeit || !s.person) throw new Error('audit_log: Spalten nicht erkannt');
    const sp = (rolle, als) => (s[rolle] ? `${qi(s[rolle])}::text AS ${als}` : `NULL::text AS ${als}`);
    const r = await db.query(
      `SELECT ${qi(s.zeit)} AS zeit, ${sp('tabelle', 'tabelle')}, ${sp('aktion', 'aktion')}, ${sp('datensatz', 'datensatz')}
         FROM audit_log
        WHERE ${qi(s.zeit)} >= $1::timestamptz AND ${qi(s.zeit)} <= $2::timestamptz
          AND LOWER(${qi(s.person)}) = ANY($3::text[])
        ORDER BY ${qi(s.zeit)} DESC LIMIT $4`,
      [f.von, f.bis, k.emails, ZEITLEISTE_JE_QUELLE],
    );
    return r.rows.map((z) => ({
      zeit: z.zeit,
      quelle: z.tabelle === 'ssh_schluessel' ? 'ssh' : 'audit',
      aktion: String(z.aktion || 'geaendert').toLowerCase(),
      ziel: kurz([z.tabelle, z.datensatz && `#${z.datensatz}`].filter(Boolean).join(' ')),
      detail: z.tabelle === 'zugriffsprotokoll_aufrufe' ? 'Zugriffsprotokoll angesehen' : null,
    }));
  });

  // SSH-Sitzungen an Stationen (ssh_sitzung): nur die laufenden, die Tabelle
  // vergisst eine Sitzung beim Abmelden. Ein Login-Verlauf für SSH existiert nicht.
  await lauf('ssh-sitzung', async () => {
    if (!k.konten.length) return [];
    const r = await db.query(
      `SELECT host, login, angemeldet_seit, zuletzt_gesehen FROM ssh_sitzung
        WHERE LOWER(login) = ANY($1::text[]) AND zuletzt_gesehen >= $2::timestamptz
        ORDER BY angemeldet_seit DESC LIMIT $3`,
      [k.konten, f.von, ZEITLEISTE_JE_QUELLE],
    );
    return r.rows.map((z) => ({
      zeit: z.angemeldet_seit, quelle: 'ssh', aktion: 'sitzung_offen', ziel: z.host,
      detail: z.zuletzt_gesehen ? `zuletzt gesehen ${new Date(z.zuletzt_gesehen).toISOString()}` : null,
    }));
  });

  eintraege.sort((a, b) => new Date(b.zeit) - new Date(a.zeit));
  return { eintraege: eintraege.slice(0, MAX_LIMIT), anzahl, hinweise, gekuerzt: eintraege.length > MAX_LIMIT };
}

async function zeitleiste(req, res) {
  const q = req.query || {};
  let f;
  try { f = zeitraum(q); } catch (err) { return fehlerAntwort(res, err, 'filter'); }
  // Suchbegriff vorab prüfen, damit auch ein ungültiger Aufruf nichts liest.
  let suche;
  try {
    const uid = textParam(q, 'user_id', 10);
    const person = textParam(q, 'person', 128);
    if (uid !== null && !/^\d+$/.test(uid)) throw new Eingabefehler('user_id ungültig');
    if (uid === null && (person === null || person.length < 2)) throw new Eingabefehler('person fehlt (mindestens 2 Zeichen)');
    suche = uid !== null ? { user_id: Number(uid) } : { person };
  } catch (err) { return fehlerAntwort(res, err, 'filter'); }
  try {
    await aufrufFesthalten(pool, req, 'zeitleiste', { ...suche, von: f.von, bis: f.bis });
  } catch (err) { return fehlerAntwort(res, err, 'festhalten'); }
  try {
    const p = await personFinden(pool, q);
    res.set('Cache-Control', 'no-store');
    if (p.personen.length > 1) {
      return res.json({ mehrdeutig: true, personen: p.personen, zeitraum: f, aufbewahrung_tage: AUFBEWAHRUNG_TAGE });
    }
    if (p.suche.user_id !== undefined && !p.personen.length) return res.status(404).json({ error: 'Person nicht gefunden' });
    const person = p.personen[0] || null;
    const z = await zeitleisteQuellen(pool, kennung(person, p.text), f);
    res.json({
      person: person || { name: null, konto: p.text },
      ...z,
      zeitraum: f,
      aufbewahrung_tage: AUFBEWAHRUNG_TAGE,
    });
  } catch (err) { fehlerAntwort(res, err, 'zeitleiste'); }
}

module.exports = {
  schemaSicherstellen, nurTechnik, liste, zeitleiste,
  // für Tests
  filterLesen, listeSql, zeitraum, teilwort, kennung, zeitleisteQuellen, Eingabefehler,
  _auditCacheLeeren: () => { auditSpaltenCache = null; },
  MAX_LIMIT, AUFBEWAHRUNG_TAGE,
};
