// Android-Dauertest im NOC: Annahme der Läufe aus CT 149, Lesen fürs Cockpit.
// Keine Meldungen an die Technik mehr (Entscheid Stefan 5.12.2026): nur NOC.
//
//   POST /api/isp/noc/android-dauertest          CT 149 (X-Dauertest-Token, Absender-IP)
//   GET  /api/isp/noc/public/android-dauertest   NOC (X-Noc-Token)  | ohne public: angemeldet
//   GET  /api/isp/noc/public/android-dauertest/:kennung/schirmbild
//        (image/png; mit ?als=json als {kennung, typ, daten: base64} für die Rosenweg-ISP-App)
const { pool } = require('../lib/db');
const { geheimnisGleich } = require('../lib/utils');
const ad = require('../lib/android-dauertest');

const TOKEN = process.env.ANDROID_DAUERTEST_TOKEN || '';
// Nur von diesen Adressen (direkt an die API, nicht über den Proxy). Leer = nicht prüfen.
const IPS = (process.env.ANDROID_DAUERTEST_IPS ?? '100.64.2.69').split(/[\s,]+/).filter(Boolean);

async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS android_dauertest (
      kennung VARCHAR(40) PRIMARY KEY,
      name VARCHAR(80) NOT NULL,
      paket VARCHAR(120) NOT NULL,
      version VARCHAR(40),
      ok BOOLEAN NOT NULL,
      grund TEXT,
      dauer_s INTEGER,
      zeit TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      rot_in_folge INTEGER NOT NULL DEFAULT 0,
      alarmiert BOOLEAN NOT NULL DEFAULT FALSE,
      schirmbild BYTEA
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS android_dauertest_still (
      id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      gemeldet_fuer TIMESTAMPTZ
    )`);
}

function absender(req) {
  return String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

async function annehmen(req, res) {
  if (!TOKEN) return res.status(503).json({ error: 'ANDROID_DAUERTEST_TOKEN nicht gesetzt' });
  if (!geheimnisGleich(req.headers['x-dauertest-token'], TOKEN)) return res.status(403).json({ error: 'Token ungueltig' });
  if (IPS.length && !IPS.includes(absender(req))) {
    console.warn(`[android-dauertest] POST von ${absender(req)} abgewiesen`);
    return res.status(403).json({ error: 'Absender nicht zugelassen' });
  }
  const e = ad.eingabePruefen(req.body);
  if (e.fehler) return res.status(400).json({ error: e.fehler });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const a of e.apps) {
      const v = (await client.query(
        'SELECT version, rot_in_folge FROM android_dauertest WHERE kennung = $1 FOR UPDATE', [a.kennung])).rows[0] || null;
      const b = ad.bewerten(v, a);
      await client.query(`
        INSERT INTO android_dauertest (kennung, name, paket, version, ok, grund, dauer_s, zeit, rot_in_folge, alarmiert, schirmbild)
        VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8, $9, $10)
        ON CONFLICT (kennung) DO UPDATE SET name = $2, paket = $3, version = $4, ok = $5, grund = $6,
          dauer_s = $7, zeit = NOW(), rot_in_folge = $8, alarmiert = $9, schirmbild = COALESCE($10, android_dauertest.schirmbild)`,
        [a.kennung, a.name, a.paket, b.version, a.ok, a.grund, a.dauer_s, b.rot_in_folge, false, a.schirmbild]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[android-dauertest] speichern:', err.message);
    return res.status(500).json({ error: 'Speichern fehlgeschlagen' });
  } finally { client.release(); }

  res.json({ ok: true, apps: e.apps.length });
}

async function lesen(req, res) {
  try {
    const r = await pool.query(`SELECT kennung, name, paket, version, ok, grund, dauer_s, zeit, rot_in_folge,
                                       schirmbild IS NOT NULL AS hat_schirmbild FROM android_dauertest`);
    const z = ad.zusammenfassung(r.rows);
    res.json(req.nocOffen ? ad.oeffentlich(z) : z);
  } catch (e) {
    console.warn('[android-dauertest] lesen:', e.message);
    res.status(500).json({ error: 'Android-Dauertest nicht lesbar' });
  }
}

async function schirmbild(req, res) {
  if (req.nocOffen) return res.status(403).json({ error: 'nur mit Token' });
  try {
    const r = await pool.query('SELECT schirmbild FROM android_dauertest WHERE kennung = $1', [String(req.params.kennung || '')]);
    const b = r.rows[0]?.schirmbild;
    if (!b) return res.status(404).json({ error: 'kein Schirmbild' });
    if (req.query?.als === 'json') return res.set('Cache-Control', 'no-store').json(ad.schirmbildJson(req.params.kennung, b));
    res.set('Content-Type', 'image/png').set('Cache-Control', 'no-store').send(b);
  } catch (e) {
    console.warn('[android-dauertest] schirmbild:', e.message);
    res.status(500).json({ error: 'Schirmbild nicht lesbar' });
  }
}

// Nur noch das Schema; die Prüfung "kein Lauf seit 3 h" mit Meldung gibt es nicht mehr
// (das NOC zeigt einen alten Stand grau).
function starten() {
  ensureSchema().catch(e => console.error('[android-dauertest] Schema:', e.message));
}

module.exports = { annehmen, lesen, schirmbild, ensureSchema, starten };
