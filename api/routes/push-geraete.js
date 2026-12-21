// ═══════════════════════════════════════════════════════════════════
// Push-Geraete: FCM-Token der Rosenweg-Apps je Person (Entscheid 08.12.2026)
// ═══════════════════════════════════════════════════════════════════
//   POST   /api/me/push-geraete   { app, token, geraet? }   Geraet anmelden (bzw. Token erneuern)
//   DELETE /api/me/push-geraete   { app, token }            abmelden (eigenes Handy abgemeldet,
//                                                            geteiltes Telefon: Person abgemeldet)
// Eine Zeile je (Token, Person, App): wer ein fremdes Token kennt, kann es der
// anderen Person nicht wegnehmen. Am geteilten Telefon bekommt jede Person ihre
// eigene Zeile; beim Abmelden loescht die App ihre. Ausweise und Grenzen wie bei
// den App-Daten (lib/app-daten.js zugriffVerweigert): nur die eigene App.
//
// benachrichtigen(): Datennachricht an alle Geraete der Person fuer diese App,
// ausser dem ausloesenden. Senden: lib/fcm.js (je App ein Firebase-Projekt).
// Ohne FCM-Schluessel fuer die App (fcm.aktiv false) antwortet POST 503
// { code: 'fcm_not_configured' }: die App nimmt dann ihre eigene Verbindung.

const ad = require('../lib/app-daten');

const TOKEN = /^[A-Za-z0-9_:\-.]{20,4096}$/;
const JE_PERSON_UND_APP = 20;

const schemaVersprechen = new WeakMap();
function ensureSchema(pool) {
  if (!schemaVersprechen.has(pool)) {
    schemaVersprechen.set(pool, pool.query(`
      CREATE TABLE IF NOT EXISTS push_geraete (
        token TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        app TEXT NOT NULL,
        geraet TEXT,
        angemeldet TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (token, user_id, app)
      );
      CREATE INDEX IF NOT EXISTS push_geraete_person ON push_geraete (user_id, app);
      -- Nachfassen (lib/app-daten-push.js): bestaetigter Stand des Geraets, letzte Meldung
      ALTER TABLE push_geraete ADD COLUMN IF NOT EXISTS stand BIGINT;
      ALTER TABLE push_geraete ADD COLUMN IF NOT EXISTS gemeldet_um TIMESTAMPTZ;
      ALTER TABLE push_geraete ADD COLUMN IF NOT EXISTS versuche INTEGER NOT NULL DEFAULT 0;
    `).catch((e) => { schemaVersprechen.delete(pool); throw e; }));
  }
  return schemaVersprechen.get(pool);
}

async function anmelden(pool, { userId, app, token, geraet }) {
  await ensureSchema(pool);
  await pool.query(
    `/* push:anmelden */ INSERT INTO push_geraete (token, user_id, app, geraet, angemeldet)
       VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (token, user_id, app) DO UPDATE SET geraet = EXCLUDED.geraet, angemeldet = NOW()`, [token, userId, app, geraet]);
  // Nur die juengsten behalten (alte Installationen, die nie abgemeldet wurden)
  await pool.query(
    `/* push:kuerzen */ DELETE FROM push_geraete WHERE user_id = $1 AND app = $2 AND token NOT IN (
       SELECT token FROM push_geraete WHERE user_id = $1 AND app = $2 ORDER BY angemeldet DESC LIMIT $3)`,
    [userId, app, JE_PERSON_UND_APP]);
}

async function abmelden(pool, { userId, app, token }) {
  await ensureSchema(pool);
  const r = await pool.query(
    `/* push:abmelden */ DELETE FROM push_geraete WHERE token = $1 AND user_id = $2 AND app = $3`, [token, userId, app]);
  return r.rowCount;
}

/** Datennachricht an die Geraete der Person (ohne [ausser]). Fehler nur ins Log. */
async function benachrichtigen({ pool, fcm, userId, app, daten, ausser = null, log = console }) {
  if (!fcm || !fcm.aktiv(app)) return 0;
  await ensureSchema(pool);
  const r = await pool.query(
    `/* push:ziele */ SELECT token FROM push_geraete WHERE user_id = $1 AND app = $2 AND token IS DISTINCT FROM $3`,
    [userId, app, ausser]);
  let gesendet = 0;
  await Promise.all(r.rows.map(async ({ token }) => {
    try {
      const a = await fcm.senden(app, { token }, daten);
      if (a.ok) gesendet += 1;
      if (a.tot) await pool.query(`/* push:tot */ DELETE FROM push_geraete WHERE token = $1`, [token]);
    } catch (e) {
      log.warn(`[push] ${app}: ${e.message}`);
    }
  }));
  return gesendet;
}

function pushGeraeteRoutes(app, { pool, authMiddleware, fcm = null }) {
  const pruefen = (req, res) => {
    res.set('Cache-Control', 'no-store');
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const name = String(b.app || '').toLowerCase();
    if (!ad.appGueltig(name)) { res.status(400).json({ error: 'App unbekannt (erwartet ch.rosenweg4303.<name>)' }); return null; }
    if (typeof b.token !== 'string' || !TOKEN.test(b.token)) { res.status(400).json({ error: 'Token ungültig' }); return null; }
    const nein = ad.zugriffVerweigert(req, name);
    if (nein) { res.status(403).json({ error: nein }); return null; }
    return { userId: ad.benutzerId(req), app: name, token: b.token, geraet: ad.geraetName(b.geraet) };
  };

  app.post('/api/me/push-geraete', authMiddleware, async (req, res) => {
    const p = pruefen(req, res);
    if (!p) return;
    // Kein FCM-Schluessel fuer diese App: nicht anmelden, die App nimmt ihre eigene
    // Verbindung (rosenweg-basis RosenwegPush, Messenger store_api nichtEingerichtet,
    // Uhr UhrPush: 503 = kein FCM). 200 hiesse "FCM geht", die Meldungen kaemen nie an.
    if (fcm && !fcm.aktiv(p.app)) {
      return res.status(503).json({ error: 'fcm not configured', code: 'fcm_not_configured' });
    }
    try {
      await anmelden(pool, p);
      res.json({ ok: true });
    } catch (e) {
      console.error('[push] anmelden:', e.message);
      res.status(500).json({ error: 'Interner Fehler' });
    }
  });

  app.delete('/api/me/push-geraete', authMiddleware, async (req, res) => {
    const p = pruefen(req, res);
    if (!p) return;
    try {
      res.json({ ok: true, entfernt: await abmelden(pool, p) });
    } catch (e) {
      console.error('[push] abmelden:', e.message);
      res.status(500).json({ error: 'Interner Fehler' });
    }
  });
}

module.exports = { pushGeraeteRoutes, anmelden, abmelden, benachrichtigen, ensureSchema };
