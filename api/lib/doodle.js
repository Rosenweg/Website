// ─────────────────────────────────────────────────────────────────────────
// Sitzungs-Doodle: Terminumfragen für Sitzungen.
//   - Anlegen: jede:r eingeloggte Mitglied (Authentik ODER E-Mail-Code-Session)
//   - Mitstimmen: Mitglieder + pro Umfrage eingeladene externe E-Mails
//     (z.B. Verwaltung) via E-Mail-Code (wie Reklamationen)
//   - Pro Terminvorschlag: Ja / Vielleicht / Nein; Ersteller gibt Optionen vor,
//     kann optional erlauben, dass Teilnehmer eigene Optionen ergänzen.
// Auth: Bearer-Token. Mitglieder = sessions-Tabelle (Authentik/OTP). Externe =
// eigene doodle_sessions (per E-Mail-Code). Beide landen in req.actor.
// ─────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const { pool } = require('./db');
const { loggedSendMail, MAIL_FROM } = require('./mail');
const { otpAusstellen, otpPruefen, ausstellenErlaubt, globalErlaubt, ipErlaubt, OTP_FEHLER } = require('./otp');
const projekteRechte = require('./projekte-rechte');
const { getUserPermissions } = require('./auth');

const SITE_URL = process.env.SITE_URL || 'https://www.rosenweg4303.ch';
const pollUrl = (id) => `${SITE_URL}/sitzungs-doodle.html` + (id ? `?poll=${id}` : '');
const isAdminGroups = (groups) => (groups || []).some(g => ['technik', 'präsident', 'praesident'].includes(String(g).toLowerCase()));
// Laenge begrenzen: E-Mail-Adressen haben hoechstens 254 Zeichen; laengere Eingaben
// sind Angriffe und duerfen nicht in Regex/DB-Abfragen laufen.
const normEmail = (e) => (typeof e === 'string' ? e : String(e || '')).trim().toLowerCase().slice(0, 254);
const validEmail = (e) => /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(e);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const VOTE_VALUES = ['ja', 'vielleicht', 'nein'];

async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS doodle_polls (
      id SERIAL PRIMARY KEY,
      creator_email VARCHAR(255),
      creator_name  VARCHAR(255),
      titel         VARCHAR(255) NOT NULL,
      beschreibung  TEXT,
      ort           VARCHAR(255),
      allow_add_options BOOLEAN NOT NULL DEFAULT false,
      status        VARCHAR(20) NOT NULL DEFAULT 'offen',   -- offen | geschlossen
      final_option_id INTEGER,
      deadline      TIMESTAMPTZ,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS doodle_options (
      id SERIAL PRIMARY KEY,
      poll_id    INTEGER REFERENCES doodle_polls(id) ON DELETE CASCADE,
      label      VARCHAR(255) NOT NULL,
      starts_at  TIMESTAMPTZ,
      sort_order INTEGER DEFAULT 0,
      added_by   VARCHAR(255),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS doodle_votes (
      id SERIAL PRIMARY KEY,
      poll_id     INTEGER REFERENCES doodle_polls(id) ON DELETE CASCADE,
      option_id   INTEGER REFERENCES doodle_options(id) ON DELETE CASCADE,
      voter_email VARCHAR(255) NOT NULL,
      voter_name  VARCHAR(255),
      wert        VARCHAR(12) NOT NULL DEFAULT 'ja',
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(option_id, voter_email)
    );
    CREATE TABLE IF NOT EXISTS doodle_invites (
      id SERIAL PRIMARY KEY,
      poll_id    INTEGER REFERENCES doodle_polls(id) ON DELETE CASCADE,
      email      VARCHAR(255) NOT NULL,
      name       VARCHAR(255),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(poll_id, email)
    );
    CREATE TABLE IF NOT EXISTS doodle_sessions (
      token      VARCHAR(64) PRIMARY KEY,
      email      VARCHAR(255) NOT NULL,
      name       VARCHAR(255),
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_doodle_options_poll ON doodle_options(poll_id, sort_order, id);
    CREATE INDEX IF NOT EXISTS idx_doodle_votes_poll   ON doodle_votes(poll_id);
    CREATE INDEX IF NOT EXISTS idx_doodle_invites_poll ON doodle_invites(poll_id);
    CREATE INDEX IF NOT EXISTS idx_doodle_invites_mail ON doodle_invites(LOWER(email));
    ALTER TABLE doodle_polls ADD COLUMN IF NOT EXISTS stweg INTEGER;
    ALTER TABLE doodle_polls ADD COLUMN IF NOT EXISTS project_slug VARCHAR(120);
    ALTER TABLE doodle_polls ADD COLUMN IF NOT EXISTS gremium VARCHAR(120);
    ALTER TABLE doodle_polls ADD COLUMN IF NOT EXISTS public_token VARCHAR(40);
    ALTER TABLE doodle_options ADD COLUMN IF NOT EXISTS tz_ok BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE doodle_options ALTER COLUMN tz_ok SET DEFAULT true;
    CREATE TABLE IF NOT EXISTS doodle_einladungen_log (
      id SERIAL PRIMARY KEY,
      absender   VARCHAR(255) NOT NULL,
      anzahl     INTEGER NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_doodle_einl_log ON doodle_einladungen_log(absender, created_at);
  `);
  // Altlast bis Okt. 2026: der Browser schickte "2026-11-05T19:00" ohne Zone, der
  // Server (UTC) speicherte daraus 19:00 UTC. Verschoben wird nur, wo das Label
  // die UTC-Uhrzeit zeigt und nicht die Zürcher — dann ist der Fehler belegt.
  await pool.query(`
    UPDATE doodle_options
       SET starts_at = (starts_at AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Zurich'
     WHERE tz_ok = false AND starts_at IS NOT NULL
       AND label LIKE '%' || to_char(starts_at AT TIME ZONE 'UTC', 'HH24:MI') || '%'
       AND label NOT LIKE '%' || to_char(starts_at AT TIME ZONE 'Europe/Zurich', 'HH24:MI') || '%'`);
  await pool.query('UPDATE doodle_options SET tz_ok = true WHERE tz_ok = false');
  // Fristen wurden als Mitternacht UTC gespeichert -> Ende des Tages in Zürich
  await pool.query(`
    UPDATE doodle_polls
       SET deadline = (((deadline AT TIME ZONE 'UTC')::date + TIME '23:59:59') AT TIME ZONE 'Europe/Zurich')
     WHERE deadline IS NOT NULL AND deadline = date_trunc('day', deadline AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`);
}

// Zeitangabe ohne Zone ("2026-11-05T19:00", "2026-11-05") gilt als Zürcher Ortszeit;
// mit Zone (ISO mit Z/+01:00) wird sie unverändert übernommen.
function zurichOffsetMs(utcMs) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Zurich', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utcMs;
}
function parseZurich(s, endOfDay) {
  if (!s) return null;
  const str = String(s).trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) { const d = new Date(str); return isNaN(d) ? null : d; }
  const wall = m[4] != null
    ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
    : Date.UTC(+m[1], m[2] - 1, +m[3], endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0);
  let t = wall - zurichOffsetMs(wall);
  t = wall - zurichOffsetMs(t); // Sommerzeit-Wechsel
  return new Date(t);
}
const deadlinePassed = (deadline) => !!deadline && new Date(deadline) < new Date();
// Pseudo-Absender (telefonisch erfasst / öffentlicher Link) bekommen keine Mail
const isRealEmail = (e) => /^[^\s@:]+@[^\s@]+\.[^\s@]+$/.test(String(e || ''));

// ── Actor-Auflösung: Mitglied (sessions) ODER externer Code-Voter (doodle_sessions)
async function resolveActor(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const s = await pool.query(
    `SELECT u.email, u.name, u.role, u.groups_json
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > NOW() AND u.active IS NOT FALSE`, [token]); // deaktivierte Konten wie in authMiddleware
  if (s.rows[0]) {
    let groups = []; try { groups = JSON.parse(s.rows[0].groups_json || '[]'); } catch { /* */ }
    return {
      email: normEmail(s.rows[0].email), name: s.rows[0].name, token, groups,
      isMember: true, isAdmin: s.rows[0].role === 'admin' || isAdminGroups(groups),
    };
  }
  const d = await pool.query('SELECT email, name FROM doodle_sessions WHERE token = $1 AND expires_at > NOW()', [token]);
  if (d.rows[0]) {
    const email = normEmail(d.rows[0].email);
    // Bekanntes aktives Mitglied? -> volle Mitgliederrechte auch via E-Mail-Code
    // (z.B. auf der PWA, wo SSO umstaendlich ist). Code wurde an die Mail zugestellt,
    // also ist der Besitz nachgewiesen. Reine Eingeladene (nur doodle_invites) bleiben Gast.
    const u = await pool.query('SELECT name, role, groups_json FROM users WHERE LOWER(email) = $1 AND active = true LIMIT 1', [email]);
    if (u.rows[0]) {
      let groups = []; try { groups = JSON.parse(u.rows[0].groups_json || '[]'); } catch { /* */ }
      return { email, name: d.rows[0].name || u.rows[0].name, token, groups, isMember: true, isAdmin: u.rows[0].role === 'admin' || isAdminGroups(groups) };
    }
    return { email, name: d.rows[0].name, token, groups: [], isMember: false, isAdmin: false };
  }
  return null;
}
function doodleAuth(req, res, next) {
  resolveActor(req).then(a => { if (!a) return res.status(401).json({ error: 'Nicht angemeldet' }); req.actor = a; next(); })
    .catch(e => { console.error('[doodle] auth', e.message); res.status(500).json({ error: 'Auth-Fehler' }); });
}
function memberOnly(req, res, next) {
  if (!req.actor || !req.actor.isMember) return res.status(403).json({ error: 'Nur für eingeloggte Mitglieder' });
  next();
}

// Darf diese E-Mail einen Code bekommen? -> Name (string|null) wenn erlaubt, sonst undefined
async function emailAllowed(email) {
  const p = await pool.query('SELECT name FROM personen WHERE LOWER(email) = $1 LIMIT 1', [email]);
  if (p.rows[0]) return p.rows[0].name || null;
  const u = await pool.query('SELECT name FROM users WHERE LOWER(email) = $1 AND active = true LIMIT 1', [email]);
  if (u.rows[0]) return u.rows[0].name || null;
  const i = await pool.query('SELECT name FROM doodle_invites WHERE LOWER(email) = $1 ORDER BY id DESC LIMIT 1', [email]);
  if (i.rows[0]) return i.rows[0].name || null;
  return undefined;
}

// ── Projekt-Umfragen (D2, Entscheid Stefan 28.11.2026): eine Umfrage mit
// project_slug sehen nur, wer das Projekt lesen darf (lib/projekte-rechte.js
// projektLesen: Eigentuemer, Ausschuss, Verwaltung der STWEG, Technik/Praesident),
// dazu wer sie angelegt hat oder eingeladen ist. Mieter sehen sie nicht.
// Liefert die lesbaren Projekt-Kuerzel (null = alle).
async function lesbareProjektSlugs(actor) {
  if (!actor || !actor.isMember) return [];
  if (actor.isAdmin) return null;
  let perm;
  try { perm = (await getUserPermissions(actor.groups || []))['projekte']; } catch { perm = undefined; }
  const r = await pool.query('SELECT slug, stweg FROM projects');
  return projekteRechte.lesbareProjekte(actor.groups || [], perm, r.rows).map(p => p.slug);
}
// SQL-Bedingung fuer Umfragen eines Mitglieds (params wird ergaenzt)
function projektBedingung(slugs, email, params) {
  if (slugs === null) return 'TRUE';
  params.push(slugs); const iS = params.length;
  params.push(email); const iE = params.length;
  return `(p.project_slug IS NULL OR p.project_slug = ANY($${iS}::text[]) OR LOWER(p.creator_email) = $${iE}
           OR p.id IN (SELECT poll_id FROM doodle_invites WHERE LOWER(email) = $${iE}))`;
}

// Zugriff auf eine Umfrage? Mitglieder, ausser bei Umfragen eines Projekts, das
// sie nicht lesen duerfen (D2); Externe nur wenn eingeladen.
async function canAccessPoll(actor, pollId) {
  const inv = await pool.query('SELECT 1 FROM doodle_invites WHERE poll_id = $1 AND LOWER(email) = $2 LIMIT 1', [pollId, actor.email]);
  if (inv.rows.length > 0) return true;
  if (!actor.isMember) return false;
  const pr = await pool.query('SELECT project_slug, creator_email FROM doodle_polls WHERE id = $1', [pollId]);
  const poll = pr.rows[0];
  if (!poll || !poll.project_slug) return true;
  if (normEmail(poll.creator_email) === actor.email) return true;
  const slugs = await lesbareProjektSlugs(actor);
  return slugs === null || slugs.includes(poll.project_slug);
}

// Codes: lib/otp.js (Zähler in der DB, 8 Stellen, an den Zweck 'doodle' gebunden).
// Einladungsmails gehen ueber den eigenen Mailserver an beliebige Adressen: je Umfrage
// und je Konto und Tag begrenzen (sonst Massenversand/Phishing ueber MAIL_FROM).
const EINLADUNGEN_JE_UMFRAGE = 50;
const EINLADUNGEN_JE_TAG = 100;
// Zaehler in der DB (nicht im RAM): ueberlebt Neustarts und gilt fuer alle Prozesse.
// Ein Statement prueft und bucht zugleich; Fehler -> nicht erlaubt (fail-safe).
async function einladungenErlaubt(email, anzahl) {
  const key = String(email || '').toLowerCase();
  if (!anzahl) return true;
  try {
    const r = await pool.query(
      `INSERT INTO doodle_einladungen_log (absender, anzahl)
       SELECT $1, $2 WHERE (SELECT COALESCE(SUM(anzahl), 0) FROM doodle_einladungen_log
                             WHERE absender = $1 AND created_at > NOW() - INTERVAL '24 hours') + $2 <= $3
       RETURNING id`, [key, anzahl, EINLADUNGEN_JE_TAG]);
    pool.query("DELETE FROM doodle_einladungen_log WHERE created_at < NOW() - INTERVAL '2 days'").catch(() => {});
    return r.rows.length > 0;
  } catch (e) {
    console.warn('[doodle] Einladungs-Zaehler:', e.message);
    return false;
  }
}

function mountDoodle({ app }) {
  initSchema()
    .then(() => console.log('[doodle] Sitzungs-Doodle aktiv'))
    .catch(e => console.error('[doodle] initSchema:', e.message));

  // ── E-Mail-Code anfordern ────────────────────────────────────────────────
  app.post('/api/doodle/code', async (req, res) => {
    const email = normEmail(req.body?.email);
    if (!validEmail(email)) return res.status(400).json({ error: 'Ungültige E-Mail' });
    // Vor der Antwort nur das Limit je Client-IP; global erst nach der Prüfung (S4-3-1).
    if (!ipErlaubt(req)) return res.status(429).json({ error: 'Zu viele Anfragen — bitte in 10 Minuten erneut.' });
    // Immer dieselbe Antwort, und zwar SOFORT: Prüfung, Code und Mailversand laufen
    // danach im Hintergrund — weder Inhalt noch Laufzeit noch ein SMTP-Fehler verraten,
    // ob die Adresse eingeladen ist. Das Limit je Adresse zählt nur bekannte Adressen.
    res.json({ ok: true });
    try {
      const name = await emailAllowed(email);
      if (name === undefined) return;
      if (!globalErlaubt('doodle')) { console.warn('[doodle] code: globales Limit erreicht, Code verworfen'); return; }
      if (!ausstellenErlaubt(email, 'doodle')) { console.warn('[doodle] code: Limit je Adresse erreicht'); return; }
      const code = await otpAusstellen(email, 'doodle');
      await loggedSendMail({
        from: MAIL_FROM, to: email,
        subject: 'Ihr Code für die Terminumfrage – Rosenweg',
        html: `<div style="font-family:sans-serif;max-width:480px">
          <p>Ihr Anmeldecode für die Sitzungs-Terminumfrage:</p>
          <p style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:16px 0">${code}</p>
          <p style="color:#666">Gültig für 10 Minuten. Falls Sie das nicht angefordert haben, ignorieren Sie diese E-Mail.</p>
        </div>`,
      }, 'doodle-code');
    } catch (e) { console.error('[doodle] code', e); }
  });

  // ── Code verifizieren -> doodle_session-Token ────────────────────────────
  app.post('/api/doodle/verify', async (req, res) => {
    try {
      const email = normEmail(req.body?.email);
      const code = String(req.body?.code || '').trim();
      if (!validEmail(email) || !code) return res.status(400).json({ error: 'E-Mail und Code erforderlich' });
      const pruefung = await otpPruefen(email, code, 'doodle');
      if (!pruefung.ok) return res.status(pruefung.grund === 'gesperrt' ? 429 : 400).json({ error: OTP_FEHLER[pruefung.grund] });
      let name = await emailAllowed(email); if (name === undefined) name = null;
      const token = crypto.randomBytes(32).toString('hex');
      await pool.query('INSERT INTO doodle_sessions (token, email, name, expires_at) VALUES ($1,$2,$3,$4)',
        [token, email, name, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)]);
      res.json({ ok: true, token, voter: { email, name } });
    } catch (e) { console.error('[doodle] verify', e); res.status(500).json({ error: 'Fehler' }); }
  });

  // ── Wer bin ich? ─────────────────────────────────────────────────────────
  app.get('/api/doodle/me', doodleAuth, (req, res) => {
    res.json({ email: req.actor.email, name: req.actor.name, isMember: req.actor.isMember, isAdmin: req.actor.isAdmin });
  });

  // ── Nächster Termin: abgeleitet aus abgeschlossenen Umfragen mit fixem,
  //    zukünftigem Termin (kein separater Termin-Datensatz nötig). ──────────
  app.get('/api/doodle/next', doodleAuth, async (req, res) => {
    try {
      const conds = ["p.status = 'geschlossen'", 'p.final_option_id IS NOT NULL', 'o.starts_at IS NOT NULL', 'o.starts_at >= NOW()'];
      const params = [];
      // Gaeste (nur eingeladen) sehen wie in /polls nur ihre eigenen Umfragen,
      // sonst verriete /next Titel, Ort und Termin fremder Sitzungen.
      if (!req.actor.isMember) { params.push(req.actor.email); conds.push(`p.id IN (SELECT poll_id FROM doodle_invites WHERE LOWER(email) = $${params.length})`); }
      else conds.push(projektBedingung(await lesbareProjektSlugs(req.actor), req.actor.email, params)); // D2
      if (req.query.project) { params.push(String(req.query.project)); conds.push(`p.project_slug = $${params.length}`); }
      if (req.query.stweg) { params.push(parseInt(req.query.stweg, 10)); conds.push(`p.stweg = $${params.length}`); }
      if (req.query.gremium) { params.push(String(req.query.gremium)); conds.push(`p.gremium = $${params.length}`); }
      const r = await pool.query(
        `SELECT p.id, p.titel, p.ort, o.label, o.starts_at
           FROM doodle_polls p JOIN doodle_options o ON o.id = p.final_option_id
          WHERE ${conds.join(' AND ')}
          ORDER BY o.starts_at ASC LIMIT 1`, params);
      res.json({ next: r.rows[0] || null });
    } catch (e) { console.error('[doodle] next', e); res.status(500).json({ error: 'Fehler' }); }
  });

  // ── Projekte fürs Zuordnungs-Dropdown (auch für Code-Mitglieder) ─────────
  // Nur Projekte, die das Mitglied lesen darf (D2): Mieter bekommen keine Titel.
  app.get('/api/doodle/projects', doodleAuth, memberOnly, async (req, res) => {
    try {
      const r = await pool.query("SELECT slug, title FROM projects WHERE COALESCE(status,'aktiv') != 'archiviert' ORDER BY title");
      const slugs = await lesbareProjektSlugs(req.actor);
      res.json({ projekte: slugs === null ? r.rows : r.rows.filter(p => slugs.includes(p.slug)) });
    } catch (e) { res.status(500).json({ error: 'Fehler' }); }
  });

  // ── Umfragen-Liste ───────────────────────────────────────────────────────
  app.get('/api/doodle/polls', doodleAuth, async (req, res) => {
    try {
      const a = req.actor;
      const conds = [], params = [];
      if (!a.isMember) { params.push(a.email); conds.push(`p.id IN (SELECT poll_id FROM doodle_invites WHERE LOWER(email) = $${params.length})`); }
      else conds.push(projektBedingung(await lesbareProjektSlugs(a), a.email, params)); // D2
      if (req.query.stweg) { params.push(parseInt(req.query.stweg, 10)); conds.push(`p.stweg = $${params.length}`); }
      if (req.query.project) { params.push(String(req.query.project)); conds.push(`p.project_slug = $${params.length}`); }
      if (req.query.gremium) { params.push(String(req.query.gremium)); conds.push(`p.gremium = $${params.length}`); }
      params.push(a.email); const meIdx = params.length;
      const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
      const r = await pool.query(
        `SELECT p.id, p.titel, p.ort, p.status, p.deadline, p.created_at, p.creator_name, p.final_option_id,
                p.stweg, p.project_slug, p.gremium,
                (SELECT label FROM doodle_options fo WHERE fo.id = p.final_option_id) AS final_label,
                (SELECT starts_at FROM doodle_options fo WHERE fo.id = p.final_option_id) AS final_starts_at,
                (SELECT COUNT(*) FROM doodle_options o WHERE o.poll_id = p.id) AS options_count,
                (SELECT COUNT(DISTINCT voter_email) FROM doodle_votes v WHERE v.poll_id = p.id) AS voters_count,
                EXISTS(SELECT 1 FROM doodle_votes v WHERE v.poll_id = p.id AND LOWER(v.voter_email) = $${meIdx}) AS i_voted
           FROM doodle_polls p ${where}
          ORDER BY (p.status = 'offen') DESC, p.created_at DESC LIMIT 300`, params);
      res.json({ polls: r.rows, me: { email: a.email, name: a.name, isMember: a.isMember, isAdmin: a.isAdmin } });
    } catch (e) { console.error('[doodle] list', e); res.status(500).json({ error: 'Fehler' }); }
  });

  // ── Umfrage anlegen (nur Mitglieder) ─────────────────────────────────────
  app.post('/api/doodle/polls', doodleAuth, memberOnly, async (req, res) => {
    const client = await pool.connect();
    try {
      const b = req.body || {};
      const titel = String(b.titel || '').trim().slice(0, 255);
      if (!titel) return res.status(400).json({ error: 'Titel erforderlich' });
      const options = Array.isArray(b.options) ? b.options
        .map(o => ({ label: String(o.label || '').trim().slice(0, 255), starts_at: o.starts_at || null }))
        .filter(o => o.label) : [];
      if (options.length < 1) return res.status(400).json({ error: 'Mindestens ein Terminvorschlag erforderlich' });
      const invites = Array.isArray(b.invites) ? b.invites
        .map(i => (typeof i === 'string' ? { email: normEmail(i), name: null } : { email: normEmail(i.email), name: i.name || null }))
        .filter(i => validEmail(i.email)) : [];
      // Einladungen versenden Mails ueber den eigenen Server -> begrenzen.
      if (invites.length > EINLADUNGEN_JE_UMFRAGE) return res.status(400).json({ error: `Höchstens ${EINLADUNGEN_JE_UMFRAGE} Einladungen je Umfrage` });
      if (!(await einladungenErlaubt(req.actor.email, invites.length))) return res.status(429).json({ error: 'Zu viele Einladungen heute — bitte morgen weiter.' });
      const beschreibung = b.beschreibung ? String(b.beschreibung).trim().slice(0, 4000) : null;
      const ort = b.ort ? String(b.ort).trim().slice(0, 255) : null;
      const deadline = parseZurich(b.deadline, true);
      const allowAdd = !!b.allow_add_options;
      const stweg = Number.isFinite(parseInt(b.stweg, 10)) ? parseInt(b.stweg, 10) : null;
      const projectSlug = b.project_slug ? String(b.project_slug).trim().slice(0, 120) : null;
      const gremium = b.gremium ? String(b.gremium).trim().slice(0, 120) : null;
      // D2: einem Projekt zuordnen nur, wer es lesen darf
      if (projectSlug) {
        const slugs = await lesbareProjektSlugs(req.actor);
        if (slugs !== null && !slugs.includes(projectSlug)) return res.status(403).json({ error: 'Dieses Projekt dürfen Sie nicht lesen' });
      }

      await client.query('BEGIN');
      const pr = await client.query(
        `INSERT INTO doodle_polls (creator_email, creator_name, titel, beschreibung, ort, allow_add_options, deadline, stweg, project_slug, gremium)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [req.actor.email, req.actor.name, titel, beschreibung, ort, allowAdd, deadline, stweg, projectSlug, gremium]);
      const pollId = pr.rows[0].id;
      for (let i = 0; i < options.length; i++) {
        const o = options[i];
        await client.query('INSERT INTO doodle_options (poll_id, label, starts_at, sort_order, tz_ok) VALUES ($1,$2,$3,$4,true)',
          [pollId, o.label, parseZurich(o.starts_at), i]);
      }
      for (const inv of invites) {
        await client.query('INSERT INTO doodle_invites (poll_id, email, name) VALUES ($1,$2,$3) ON CONFLICT (poll_id, email) DO NOTHING',
          [pollId, inv.email, inv.name]);
      }
      await client.query('COMMIT');

      // Einladungs-Mails (best effort, ausserhalb der Transaktion)
      for (const inv of invites) {
        loggedSendMail({
          from: MAIL_FROM, to: inv.email,
          subject: `Terminumfrage: ${titel} – bitte abstimmen`,
          html: `<div style="font-family:sans-serif;max-width:560px">
            <p>Hallo${inv.name ? ' ' + esc(inv.name) : ''},</p>
            <p>${esc(req.actor.name || 'Die Rosenweg-Gemeinschaft')} lädt Sie zu einer Terminumfrage ein:</p>
            <p style="font-size:18px;font-weight:bold">${esc(titel)}</p>
            ${ort ? `<p>📍 ${esc(ort)}</p>` : ''}
            ${beschreibung ? `<p>${esc(beschreibung)}</p>` : ''}
            <p><a href="${pollUrl(pollId)}" style="display:inline-block;background:#0f766e;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Jetzt abstimmen</a></p>
            <p style="color:#666;font-size:13px">Beim Öffnen melden Sie sich einfach mit dieser E-Mail-Adresse an — Sie erhalten dann einen kurzen Code per Mail.</p>
          </div>`,
        }, 'doodle-invite').catch(e => console.warn('[doodle] invite-mail', e.message));
      }
      res.json({ ok: true, poll_id: pollId });
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { /* */ }
      console.error('[doodle] create', e); res.status(500).json({ error: 'Fehler beim Anlegen' });
    } finally { client.release(); }
  });

  // ── Umfrage-Details + Ergebnisse ─────────────────────────────────────────
  app.get('/api/doodle/polls/:id', doodleAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'Ungültige ID' });
      if (!(await canAccessPoll(req.actor, id))) return res.status(403).json({ error: 'Kein Zugriff auf diese Umfrage' });
      const pr = await pool.query('SELECT * FROM doodle_polls WHERE id = $1', [id]);
      const poll = pr.rows[0];
      if (!poll) return res.status(404).json({ error: 'Nicht gefunden' });
      const opts = await pool.query('SELECT id, label, starts_at, sort_order, added_by FROM doodle_options WHERE poll_id = $1 ORDER BY sort_order, id', [id]);
      const votes = await pool.query('SELECT option_id, voter_email, voter_name, wert FROM doodle_votes WHERE poll_id = $1', [id]);
      const canManage = req.actor.isMember && (req.actor.isAdmin || normEmail(poll.creator_email) === req.actor.email);
      // Browser-Kennungen öffentlicher Stimmen sind Geheimnisse — nur Verwaltende sehen sie
      if (!canManage) votes.rows.forEach(v => {
        if (/^public:[a-f0-9]{32}$/.test(v.voter_email)) v.voter_email = 'public:' + crypto.createHash('sha256').update(v.voter_email).digest('hex').slice(0, 12);
        // Fremde E-Mail-Adressen (auch eingeladener Externer) sieht nur, wer
        // die Umfrage verwaltet. Ein stabiles Kürzel hält die Zeilen zusammen.
        else if (normEmail(v.voter_email) !== req.actor.email) v.voter_email = 'person:' + crypto.createHash('sha256').update(normEmail(v.voter_email)).digest('hex').slice(0, 12);
      });
      if (!canManage) opts.rows.forEach(o => { if (o.added_by && normEmail(o.added_by) !== req.actor.email) o.added_by = 'ergänzt'; });
      const out = {
        poll: {
          id: poll.id, titel: poll.titel, beschreibung: poll.beschreibung, ort: poll.ort,
          allow_add_options: poll.allow_add_options, status: poll.status, final_option_id: poll.final_option_id,
          deadline: poll.deadline, creator_name: poll.creator_name, created_at: poll.created_at,
          stweg: poll.stweg, project_slug: poll.project_slug, gremium: poll.gremium,
        },
        options: opts.rows,
        votes: votes.rows,
        me: { email: req.actor.email, name: req.actor.name, isMember: req.actor.isMember, canManage },
      };
      if (canManage) {
        const inv = await pool.query('SELECT email, name FROM doodle_invites WHERE poll_id = $1 ORDER BY id', [id]);
        out.invites = inv.rows;
        out.poll.public_token = poll.public_token;
      }
      res.json(out);
    } catch (e) { console.error('[doodle] detail', e); res.status(500).json({ error: 'Fehler' }); }
  });

  // ── Abstimmen (+ optional eigene Optionen ergänzen) ──────────────────────
  app.post('/api/doodle/polls/:id/vote', doodleAuth, async (req, res) => {
    const client = await pool.connect();
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'Ungültige ID' });
      if (!(await canAccessPoll(req.actor, id))) return res.status(403).json({ error: 'Kein Zugriff' });
      const pr = await pool.query('SELECT id, status, allow_add_options, deadline FROM doodle_polls WHERE id = $1', [id]);
      const poll = pr.rows[0];
      if (!poll) return res.status(404).json({ error: 'Nicht gefunden' });
      if (poll.status !== 'offen') return res.status(409).json({ error: 'Diese Umfrage ist geschlossen' });
      if (deadlinePassed(poll.deadline)) return res.status(409).json({ error: 'Die Abstimm-Frist ist abgelaufen' });

      const b = req.body || {};
      const voterName = (b.name ? String(b.name).trim().slice(0, 255) : null) || req.actor.name || null;
      const votes = b.votes && typeof b.votes === 'object' ? { ...b.votes } : {};
      // new_option_votes[i] gehört zu new_options[i] (die IDs entstehen erst hier)
      const newOptVotes = Array.isArray(b.new_option_votes) ? b.new_option_votes : [];
      const newOptions = (poll.allow_add_options && Array.isArray(b.new_options))
        ? b.new_options.map((l, i) => ({ label: String(l || '').trim().slice(0, 255), wert: newOptVotes[i] }))
          .filter(o => o.label).slice(0, 20) : [];

      await client.query('BEGIN');
      // neue Optionen anlegen
      const newIds = [];
      if (newOptions.length) {
        const mx = await client.query('SELECT COALESCE(MAX(sort_order), -1) AS m FROM doodle_options WHERE poll_id = $1', [id]);
        let so = (mx.rows[0].m | 0) + 1;
        for (const o of newOptions) {
          const r = await client.query('INSERT INTO doodle_options (poll_id, label, sort_order, added_by) VALUES ($1,$2,$3,$4) RETURNING id',
            [id, o.label, so++, req.actor.email]);
          newIds.push(r.rows[0].id);
          if (o.wert) votes[r.rows[0].id] = o.wert;
        }
      }
      // gültige Options-IDs dieser Umfrage
      const valid = await client.query('SELECT id FROM doodle_options WHERE poll_id = $1', [id]);
      const validSet = new Set(valid.rows.map(r => r.id));
      // Stimmen dieses Voters ersetzen
      if (b.name) await client.query('UPDATE doodle_sessions SET name = $1 WHERE token = $2', [voterName, req.actor.token]).catch(() => {});
      await client.query('DELETE FROM doodle_votes WHERE poll_id = $1 AND LOWER(voter_email) = $2', [id, req.actor.email]);
      for (const [optId, wert] of Object.entries(votes)) {
        const oid = parseInt(optId, 10);
        if (!validSet.has(oid) || !VOTE_VALUES.includes(wert)) continue;
        await client.query(
          'INSERT INTO doodle_votes (poll_id, option_id, voter_email, voter_name, wert) VALUES ($1,$2,$3,$4,$5)',
          [id, oid, req.actor.email, voterName, wert]);
      }
      await client.query('COMMIT');
      res.json({ ok: true, new_option_ids: newIds });
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { /* */ }
      console.error('[doodle] vote', e); res.status(500).json({ error: 'Fehler beim Abstimmen' });
    } finally { client.release(); }
  });

  // ── Umfrage verwalten: schliessen / Termin festlegen / wieder öffnen ──────
  app.put('/api/doodle/polls/:id', doodleAuth, memberOnly, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'Ungültige ID' });
      const pr = await pool.query('SELECT * FROM doodle_polls WHERE id = $1', [id]);
      const poll = pr.rows[0];
      if (!poll) return res.status(404).json({ error: 'Nicht gefunden' });
      if (!req.actor.isAdmin && normEmail(poll.creator_email) !== req.actor.email)
        return res.status(403).json({ error: 'Nur Ersteller:in oder Admin' });
      const b = req.body || {};
      const sets = [], params = [];
      let newStatus = poll.status, newFinal = poll.final_option_id;
      if (b.status && ['offen', 'geschlossen'].includes(b.status)) { newStatus = b.status; params.push(b.status); sets.push(`status = $${params.length}`); }
      if ('final_option_id' in b) {
        let fid = b.final_option_id == null ? null : parseInt(b.final_option_id, 10);
        if (fid != null) { const ck = await pool.query('SELECT 1 FROM doodle_options WHERE id = $1 AND poll_id = $2', [fid, id]); if (!ck.rows[0]) fid = null; }
        newFinal = fid; params.push(fid); sets.push(`final_option_id = $${params.length}`);
      }
      if (typeof b.titel === 'string' && b.titel.trim()) { params.push(b.titel.trim().slice(0, 255)); sets.push(`titel = $${params.length}`); }
      if ('public' in b) {
        if (b.public) { if (!poll.public_token) { params.push(crypto.randomBytes(16).toString('hex')); sets.push(`public_token = $${params.length}`); } }
        else { sets.push('public_token = NULL'); }
      }
      if (!sets.length) return res.json({ ok: true });
      params.push(id);
      await pool.query(`UPDATE doodle_polls SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${params.length}`, params);

      // Termin neu festgelegt (beim Schliessen oder nachträglich): Teilnehmer informieren
      const terminNeu = newStatus === 'geschlossen' && newFinal != null
        && (poll.status !== 'geschlossen' || newFinal !== poll.final_option_id);
      if (terminNeu) {
        const fo = await pool.query('SELECT label, starts_at FROM doodle_options WHERE id = $1 AND poll_id = $2', [newFinal, id]);
        const label = fo.rows[0]?.label;
        if (label) {
          const rec = await pool.query(
            `SELECT DISTINCT LOWER(email) AS email FROM (
               SELECT voter_email AS email FROM doodle_votes WHERE poll_id = $1
               UNION SELECT email FROM doodle_invites WHERE poll_id = $1
             ) t WHERE email IS NOT NULL`, [id]);
          for (const r of rec.rows.filter(x => isRealEmail(x.email))) {
            loggedSendMail({
              from: MAIL_FROM, to: r.email,
              subject: `Termin steht fest: ${poll.titel}`,
              html: `<div style="font-family:sans-serif;max-width:560px">
                <p>Der Termin für <b>${esc(poll.titel)}</b> steht fest:</p>
                <p style="font-size:18px;font-weight:bold">${esc(label)}</p>
                ${poll.ort ? `<p>📍 ${esc(poll.ort)}</p>` : ''}
                <p><a href="${pollUrl(id)}">Zur Umfrage</a></p>
              </div>`,
            }, 'doodle-result').catch(e => console.warn('[doodle] result-mail', e.message));
          }
        }
      }
      res.json({ ok: true });
    } catch (e) { console.error('[doodle] update', e); res.status(500).json({ error: 'Fehler' }); }
  });

  // ── Umfrage löschen (Ersteller/Admin) ────────────────────────────────────
  app.delete('/api/doodle/polls/:id', doodleAuth, memberOnly, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const pr = await pool.query('SELECT creator_email FROM doodle_polls WHERE id = $1', [id]);
      if (!pr.rows[0]) return res.status(404).json({ error: 'Nicht gefunden' });
      if (!req.actor.isAdmin && normEmail(pr.rows[0].creator_email) !== req.actor.email)
        return res.status(403).json({ error: 'Nur Ersteller:in oder Admin' });
      await pool.query('DELETE FROM doodle_polls WHERE id = $1', [id]);
      res.json({ ok: true });
    } catch (e) { console.error('[doodle] delete', e); res.status(500).json({ error: 'Fehler' }); }
  });

  // ── Verwaltung (nur Ersteller:in/Admin) ──────────────────────────────────
  async function ownerCheck(req, id) {
    const r = await pool.query('SELECT creator_email, titel, ort FROM doodle_polls WHERE id = $1', [id]);
    const poll = r.rows[0];
    if (!poll) return { err: 404 };
    if (!req.actor.isAdmin && normEmail(poll.creator_email) !== req.actor.email) return { err: 403 };
    return { poll };
  }

  // Externe einladen (E-Mail) + Einladungsmail
  app.post('/api/doodle/polls/:id/invites', doodleAuth, memberOnly, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const { poll, err } = await ownerCheck(req, id);
      if (err) return res.status(err).json({ error: err === 404 ? 'Nicht gefunden' : 'Nur Ersteller:in/Admin' });
      const email = normEmail(req.body?.email);
      if (!validEmail(email)) return res.status(400).json({ error: 'Ungültige E-Mail' });
      const name = req.body?.name ? String(req.body.name).trim().slice(0, 255) : null;
      const anz = await pool.query('SELECT COUNT(*)::int AS n FROM doodle_invites WHERE poll_id = $1', [id]);
      if ((anz.rows[0]?.n || 0) >= EINLADUNGEN_JE_UMFRAGE) return res.status(400).json({ error: `Höchstens ${EINLADUNGEN_JE_UMFRAGE} Einladungen je Umfrage` });
      if (!(await einladungenErlaubt(req.actor.email, 1))) return res.status(429).json({ error: 'Zu viele Einladungen heute — bitte morgen weiter.' });
      await pool.query('INSERT INTO doodle_invites (poll_id, email, name) VALUES ($1,$2,$3) ON CONFLICT (poll_id, email) DO UPDATE SET name = COALESCE(EXCLUDED.name, doodle_invites.name)', [id, email, name]);
      loggedSendMail({
        from: MAIL_FROM, to: email,
        subject: `Terminumfrage: ${poll.titel} – bitte abstimmen`,
        html: `<div style="font-family:sans-serif;max-width:560px"><p>Hallo${name ? ' ' + esc(name) : ''},</p>
          <p>Sie sind zu einer Terminumfrage eingeladen:</p><p style="font-size:18px;font-weight:bold">${esc(poll.titel)}</p>
          ${poll.ort ? `<p>📍 ${esc(poll.ort)}</p>` : ''}
          <p><a href="${pollUrl(id)}" style="display:inline-block;background:#0f766e;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Jetzt abstimmen</a></p>
          <p style="color:#666;font-size:13px">Melden Sie sich mit dieser E-Mail-Adresse an — Sie bekommen einen kurzen Code per Mail.</p></div>`,
      }, 'doodle-invite').catch(e => console.warn('[doodle] invite-mail', e.message));
      res.json({ ok: true });
    } catch (e) { console.error('[doodle] add-invite', e); res.status(500).json({ error: 'Fehler' }); }
  });

  // Einladung entfernen
  app.delete('/api/doodle/polls/:id/invites', doodleAuth, memberOnly, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const { err } = await ownerCheck(req, id);
      if (err) return res.status(err).json({ error: 'Kein Zugriff' });
      await pool.query('DELETE FROM doodle_invites WHERE poll_id = $1 AND LOWER(email) = $2', [id, normEmail(req.body?.email)]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: 'Fehler' }); }
  });

  // Telefonische Rückmeldung von Hand erfassen (Name + Stimmen)
  app.post('/api/doodle/polls/:id/manual-vote', doodleAuth, memberOnly, async (req, res) => {
    const client = await pool.connect();
    try {
      const id = parseInt(req.params.id, 10);
      const { err } = await ownerCheck(req, id);
      if (err) { return res.status(err).json({ error: 'Kein Zugriff' }); }
      const name = String(req.body?.name || '').trim().slice(0, 255);
      if (!name) { return res.status(400).json({ error: 'Name erforderlich' }); }
      const votes = req.body?.votes && typeof req.body.votes === 'object' ? req.body.votes : {};
      const key = 'hand:' + name.toLowerCase().replace(/\s+/g, '_');
      const valid = new Set((await pool.query('SELECT id FROM doodle_options WHERE poll_id = $1', [id])).rows.map(r => r.id));
      await client.query('BEGIN');
      await client.query('DELETE FROM doodle_votes WHERE poll_id = $1 AND voter_email = $2', [id, key]);
      for (const [oid, wert] of Object.entries(votes)) {
        const o = parseInt(oid, 10);
        if (!valid.has(o) || !VOTE_VALUES.includes(wert)) continue;
        await client.query('INSERT INTO doodle_votes (poll_id, option_id, voter_email, voter_name, wert) VALUES ($1,$2,$3,$4,$5)', [id, o, key, name, wert]);
      }
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (e) { try { await client.query('ROLLBACK'); } catch { /* */ } console.error('[doodle] manual-vote', e); res.status(500).json({ error: 'Fehler' }); }
    finally { client.release(); }
  });

  // Teilnehmer (alle seine Stimmen) entfernen
  app.delete('/api/doodle/polls/:id/voter', doodleAuth, memberOnly, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const { err } = await ownerCheck(req, id);
      if (err) return res.status(err).json({ error: 'Kein Zugriff' });
      await pool.query('DELETE FROM doodle_votes WHERE poll_id = $1 AND LOWER(voter_email) = $2', [id, normEmail(req.body?.voter_email)]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: 'Fehler' }); }
  });

  // ── Öffentlicher Link (ohne Login, nur Name) — per public_token ──────────
  // Jeder Browser schickt eine zufällige Kennung (X-Doodle-Voter); daran hängen
  // seine Stimmen, nicht am Namen — sonst überschreibt ein gleicher Name fremde Stimmen.
  const publicVoterKey = (req) => {
    const v = String(req.headers['x-doodle-voter'] || '');
    return /^[a-f0-9]{32}$/.test(v) ? 'public:' + v : null;
  };
  app.get('/api/doodle/public/:id', async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const t = String(req.query.t || '');
      const pr = await pool.query('SELECT * FROM doodle_polls WHERE id = $1', [id]);
      const poll = pr.rows[0];
      if (!poll || !poll.public_token || poll.public_token !== t) return res.status(404).json({ error: 'Link ungültig oder deaktiviert' });
      const opts = await pool.query('SELECT id, label, starts_at, sort_order FROM doodle_options WHERE poll_id = $1 ORDER BY sort_order, id', [id]);
      const votes = await pool.query('SELECT option_id, voter_email, voter_name, wert FROM doodle_votes WHERE poll_id = $1', [id]);
      const me = publicVoterKey(req);
      const mine = {};
      // voter: Zeilenschlüssel ohne E-Mail-Adressen (die bleiben intern)
      const keys = [...new Set(votes.rows.map(v => v.voter_email))];
      votes.rows.forEach(v => { if (me && v.voter_email === me) mine[v.option_id] = v.wert; });
      res.json({
        poll: { id: poll.id, titel: poll.titel, beschreibung: poll.beschreibung, ort: poll.ort, status: poll.status, final_option_id: poll.final_option_id, deadline: poll.deadline, allow_add_options: poll.allow_add_options },
        options: opts.rows,
        votes: votes.rows.map(v => ({ option_id: v.option_id, voter: keys.indexOf(v.voter_email), voter_name: v.voter_name, wert: v.wert })),
        mine,
      });
    } catch (e) { console.error('[doodle] public-get', e); res.status(500).json({ error: 'Fehler' }); }
  });

  const pubRate = new Map();
  app.post('/api/doodle/public/:id/vote', async (req, res) => {
    const client = await pool.connect();
    try {
      const id = parseInt(req.params.id, 10);
      const t = String(req.query.t || '');
      const pr = await pool.query('SELECT status, public_token, allow_add_options, deadline FROM doodle_polls WHERE id = $1', [id]);
      const poll = pr.rows[0];
      if (!poll || !poll.public_token || poll.public_token !== t) { return res.status(404).json({ error: 'Link ungültig' }); }
      if (poll.status !== 'offen') { return res.status(409).json({ error: 'Diese Umfrage ist geschlossen' }); }
      if (deadlinePassed(poll.deadline)) { return res.status(409).json({ error: 'Die Abstimm-Frist ist abgelaufen' }); }
      const name = String(req.body?.name || '').trim().slice(0, 120);
      if (!name) { return res.status(400).json({ error: 'Bitte Namen angeben' }); }
      const key = publicVoterKey(req);
      if (!key) { return res.status(400).json({ error: 'Bitte Seite neu laden' }); }
      // X-Forwarded-For von rechts lesen und nur die eigenen Proxy-Hops
      // (Edge/Frontends 100.64.2.x, Docker, localhost) ueberspringen: der ganze
      // Header war frei waehlbar und jede Variante ein neuer Zaehler.
      // Zusaetzlich je Umfrage, damit wechselnde Absender nicht unbegrenzt
      // Stimmen und Optionen anlegen.
      const kette = [...String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean), req.socket?.remoteAddress || ''];
      const proxyHop = (a) => /^(::ffff:)?(100\.64\.2\.|127\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) || a === '::1';
      let ip = kette[0] || '';
      for (let i = kette.length - 1; i >= 0; i -= 1) if (kette[i] && !proxyHop(kette[i])) { ip = kette[i]; break; }
      const now = Date.now();
      if (pubRate.size > 10000) for (const [k, v] of pubRate) if (!v.some(x => now - x < 60000)) pubRate.delete(k);
      const arr = (pubRate.get(ip) || []).filter(x => now - x < 60000);
      const arrPoll = (pubRate.get('poll:' + id) || []).filter(x => now - x < 60000);
      if (arr.length >= 30 || arrPoll.length >= 120) { return res.status(429).json({ error: 'Zu viele Anfragen — kurz warten.' }); }
      arr.push(now); pubRate.set(ip, arr);
      arrPoll.push(now); pubRate.set('poll:' + id, arrPoll);
      const votes = req.body?.votes && typeof req.body.votes === 'object' ? req.body.votes : {};
      const newOptions = (poll.allow_add_options && Array.isArray(req.body?.new_options)) ? req.body.new_options.map(l => String(l || '').trim().slice(0, 255)).filter(Boolean).slice(0, 10) : [];
      await client.query('BEGIN');
      if (newOptions.length) {
        const mx = await client.query('SELECT COALESCE(MAX(sort_order), -1) AS m FROM doodle_options WHERE poll_id = $1', [id]);
        let so = (mx.rows[0].m | 0) + 1;
        for (const label of newOptions) await client.query('INSERT INTO doodle_options (poll_id, label, sort_order, added_by) VALUES ($1,$2,$3,$4)', [id, label, so++, key]);
      }
      const valid = new Set((await client.query('SELECT id FROM doodle_options WHERE poll_id = $1', [id])).rows.map(r => r.id));
      await client.query('DELETE FROM doodle_votes WHERE poll_id = $1 AND voter_email = $2', [id, key]);
      for (const [oid, wert] of Object.entries(votes)) {
        const o = parseInt(oid, 10);
        if (!valid.has(o) || !VOTE_VALUES.includes(wert)) continue;
        await client.query('INSERT INTO doodle_votes (poll_id, option_id, voter_email, voter_name, wert) VALUES ($1,$2,$3,$4,$5)', [id, o, key, name, wert]);
      }
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (e) { try { await client.query('ROLLBACK'); } catch { /* */ } console.error('[doodle] public-vote', e); res.status(500).json({ error: 'Fehler' }); }
    finally { client.release(); }
  });
}

module.exports = { mountDoodle };
