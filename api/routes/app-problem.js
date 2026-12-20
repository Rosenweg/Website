// «Problem melden» aus den Rosenweg-Apps (Plan docs/plans/problem-melden.md, Server-Welle 1).
//
//   POST /api/apps/problem                          App, mit oder ohne Anmeldung -> 201 { id }
//   GET  /api/isp/noc/problemmeldungen              NOC/ISP-Admin, nur Technik (?paket=&status=offen|erledigt|alle)
//   GET  /api/isp/noc/problemmeldungen/:id          ein Bericht samt Log, nur Technik
//   POST /api/isp/noc/problemmeldungen/:id/erledigt { erledigt: true|false }, nur Technik
//
// Entscheide Stefan 20.12.2026: Senden ohne Anmeldung erlaubt (gerade beim Anmeldefehler),
// mit Mengengrenze (5 je IP und Stunde, 100 gesamt), nur Pakete aus dem Apps-Register;
// Berichte nur ins NOC, keine WhatsApp-Meldung; nach 90 Tagen gelöscht (Datenschutzerklärung).
//
// Anmeldung freiwillig: Authorization: Bearer <Token> mit einem Token der Authentik-Anwendung
// rosenweg-apps (lib/auth.js validateAppToken) oder einer Karten-/QR-Sitzung rw_app_
// (routes/app-karte.js karteZugangPruefen) - dieselben Prüfungen wie im authMiddleware.
// Ist das Token ungültig oder abgelaufen, geht die Meldung trotzdem an, nur ohne Person
// (sonst käme ausgerechnet der Bericht über die kaputte Anmeldung nie an).
// Die Abhängigkeiten kommen von server.js herein, damit die Tests ohne Datenbank laufen.
const pm = require('../lib/problemmeldung');

const ID_RE = /^[1-9][0-9]{0,9}$/;

function appProblemRoutes(app, deps) {
  const {
    pool, rateLimitGuard, authMiddleware, isTechnik, absenderIp,
    validateAppToken, istAppToken, karteZugangPruefen, taeglichUm, registerSuchen,
  } = deps;

  let schema = null;
  function schemaSicherstellen() {
    if (!schema) {
      schema = (async () => {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS app_problemmeldungen (
            id SERIAL PRIMARY KEY,
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            paket VARCHAR(120) NOT NULL,
            version VARCHAR(40),
            plattform VARCHAR(30),
            geraet VARCHAR(100),
            angemeldet BOOLEAN,
            beschreibung TEXT,
            kopf_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            log_text TEXT,
            ip VARCHAR(64),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            erledigt_at TIMESTAMPTZ,
            erledigt_von VARCHAR(255)
          )`);
        await pool.query('CREATE INDEX IF NOT EXISTS app_problemmeldungen_zeit ON app_problemmeldungen (created_at)');
      })().catch((e) => { schema = null; throw e; });
    }
    return schema;
  }

  // Person hinter dem (freiwilligen) Token, sonst null. Nie ein Fehler an die App.
  async function personAusToken(req) {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token || token.length > 4096) return null;
    try {
      if (token.startsWith('rw_app_')) {
        const k = await karteZugangPruefen(pool, token, absenderIp(req), { methode: 'POST', pfad: 'apps/problem' });
        return k && !k.gesperrt ? k.user : null;
      }
      if (istAppToken(token)) {
        const u = await validateAppToken(token, absenderIp(req));
        return u && !u.gebremst ? u : null;
      }
    } catch (e) {
      console.warn('[app-problem] Anmeldung:', e.message);
    }
    return null;
  }

  app.post('/api/apps/problem', async (req, res) => {
    const ip = absenderIp(req);
    if (!rateLimitGuard('app-problem-ip', ip, pm.GRENZE_IP, pm.FENSTER_MS).ok
        || !rateLimitGuard('app-problem', 'alle', pm.GRENZE_GESAMT, pm.FENSTER_MS).ok) {
      return res.status(429).json({ error: 'Zu viele Problemmeldungen — bitte in einer Stunde nochmals versuchen.' });
    }
    const e = pm.eingabePruefen(req.body, registerSuchen ? { registerSuchen } : undefined);
    if (e.fehler) return res.status(400).json({ error: e.fehler });
    const m = e.meldung;
    try {
      const person = await personAusToken(req);
      await schemaSicherstellen();
      const r = await pool.query(
        `INSERT INTO app_problemmeldungen (user_id, paket, version, plattform, geraet, angemeldet, beschreibung, kopf_json, log_text, ip)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [person?.id ?? person?.user_id ?? null, m.paket, m.version, m.plattform, m.geraet, m.angemeldet,
          m.beschreibung, JSON.stringify(pm.kopf(m, req.headers['x-rosenweg-app'])), m.log, String(ip).slice(0, 64)]);
      const id = r.rows[0].id;
      // Ins Journal nur Kennnummer, App und ob angemeldet - keine Personendaten, kein Log
      console.log(`[app-problem] Meldung #${id}: ${m.paket} ${m.version || '?'}${person ? ' (angemeldet)' : ''}`);
      res.status(201).json({ id });
    } catch (err) {
      console.error('[app-problem] speichern:', err.message);
      res.status(500).json({ error: 'Meldung konnte nicht gespeichert werden' });
    }
  });

  function nurTechnik(req, res, next) {
    if (!isTechnik(req.user?.groups || [])) return res.status(403).json({ error: 'Nur für Technik' });
    return next();
  }

  app.get('/api/isp/noc/problemmeldungen', authMiddleware, nurTechnik, async (req, res) => {
    const f = pm.filterLesen(req.query);
    const bed = [];
    const werte = [];
    if (f.paket) { werte.push(f.paket); bed.push(`p.paket = $${werte.length}`); }
    if (f.status === 'offen') bed.push('p.erledigt_at IS NULL');
    if (f.status === 'erledigt') bed.push('p.erledigt_at IS NOT NULL');
    try {
      await schemaSicherstellen();
      const r = await pool.query(
        `SELECT p.id, p.paket, p.version, p.plattform, p.geraet, p.angemeldet,
                LEFT(p.beschreibung, 200) AS beschreibung, p.created_at, p.erledigt_at, p.erledigt_von,
                u.name AS person_name, u.email AS person_email, octet_length(COALESCE(p.log_text, '')) AS log_bytes
           FROM app_problemmeldungen p LEFT JOIN users u ON u.id = p.user_id
          ${bed.length ? 'WHERE ' + bed.join(' AND ') : ''}
          ORDER BY p.created_at DESC LIMIT 500`, werte);
      const pakete = await pool.query(
        'SELECT paket, COUNT(*)::int AS anzahl, COUNT(*) FILTER (WHERE erledigt_at IS NULL)::int AS offen FROM app_problemmeldungen GROUP BY paket ORDER BY paket');
      res.set('Cache-Control', 'no-store').json({
        meldungen: r.rows, pakete: pakete.rows, filter: f, aufbewahrung_tage: pm.AUFBEWAHRUNG_TAGE,
      });
    } catch (err) {
      console.error('[app-problem] Liste:', err.message);
      res.status(500).json({ error: 'Problemmeldungen nicht lesbar' });
    }
  });

  app.get('/api/isp/noc/problemmeldungen/:id', authMiddleware, nurTechnik, async (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: 'Ungültige Kennnummer' });
    try {
      await schemaSicherstellen();
      const r = await pool.query(
        `SELECT p.*, u.name AS person_name, u.email AS person_email
           FROM app_problemmeldungen p LEFT JOIN users u ON u.id = p.user_id WHERE p.id = $1`, [Number(req.params.id)]);
      if (!r.rows[0]) return res.status(404).json({ error: 'Meldung nicht gefunden' });
      res.set('Cache-Control', 'no-store').json({ meldung: r.rows[0] });
    } catch (err) {
      console.error('[app-problem] Bericht:', err.message);
      res.status(500).json({ error: 'Meldung nicht lesbar' });
    }
  });

  app.post('/api/isp/noc/problemmeldungen/:id/erledigt', authMiddleware, nurTechnik, async (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: 'Ungültige Kennnummer' });
    const erledigt = req.body?.erledigt === undefined ? true : req.body.erledigt;
    if (typeof erledigt !== 'boolean') return res.status(400).json({ error: 'erledigt: true oder false erwartet' });
    try {
      await schemaSicherstellen();
      const r = await pool.query(
        `UPDATE app_problemmeldungen SET erledigt_at = ${erledigt ? 'NOW()' : 'NULL'}, erledigt_von = $2
          WHERE id = $1 RETURNING id, erledigt_at, erledigt_von`,
        [Number(req.params.id), erledigt ? String(req.user.email || req.user.name || '').slice(0, 255) : null]);
      if (!r.rows[0]) return res.status(404).json({ error: 'Meldung nicht gefunden' });
      res.json(r.rows[0]);
    } catch (err) {
      console.error('[app-problem] erledigt:', err.message);
      res.status(500).json({ error: 'Speichern fehlgeschlagen' });
    }
  });

  // Aufbewahrung 90 Tage (Entscheid 20.12.2026), täglicher Lauf wie die übrigen Aufräumläufe
  async function aufraeumen() {
    try {
      await schemaSicherstellen();
      const r = await pool.query(
        `DELETE FROM app_problemmeldungen WHERE created_at < NOW() - make_interval(days => $1)`, [pm.AUFBEWAHRUNG_TAGE]);
      if (r.rowCount) console.log(`[app-problem] ${r.rowCount} Problemmeldung(en) nach ${pm.AUFBEWAHRUNG_TAGE} Tagen gelöscht`);
      return r.rowCount;
    } catch (err) {
      console.error('[app-problem] Aufräumen:', err.message);
      return 0;
    }
  }
  if (taeglichUm) taeglichUm(2, 40, aufraeumen, { name: 'Problemmeldungen-Aufraeumen' });

  return { aufraeumen, schemaSicherstellen };
}

module.exports = { appProblemRoutes };
