// ═══════════════════════════════════════════════════════════════════
// GERÄTE (Rosenweg Anlagen «Geräte») — Shelly voll, Sensoren, Zeitpläne
// ═══════════════════════════════════════════════════════════════════
//   GET    /api/geraete                        sichtbare Geräte mit Stand und Komponenten
//   GET    /api/geraete/:id                    ein Gerät mit Komponenten und Zeitplänen
//   POST   /api/geraete/:id/schalten           { an: bool }  (Hauptschalter, nur typ schalter)
//   POST   /api/geraete/:id/komponenten/:key   schalter { an } · licht { an?, helligkeit? }
//                                              rollladen { aktion: auf|zu|stopp|position, position? }
//                                              skript { laufen }  (Skripte nur Technik)
//   GET    /api/geraete/:id/zeitplaene
//   POST   /api/geraete/:id/zeitplaene          { tage:[1..7], zeit:"HH:MM", aktion:"an"|"aus", aktiv }
//   PUT    /api/geraete/:id/zeitplaene/:zid
//   DELETE /api/geraete/:id/zeitplaene/:zid
// Anmeldung Pflicht. Sehen = schalten = Zeitpläne pflegen: Gruppen aus geraete.json,
// Technik immer (lib/geraete.js). Jedes Schalten und jede Zeitplan-Änderung steht
// im Verwaltungs-Protokoll (admin_protokoll, bereich 'geraete').
const express = require('express');
const g = require('../lib/geraete');

/**
 * deps (alle optional, für Tests): register, pool, stand, setzen(geraet, an),
 * authMiddleware, protokoll(req, eintrag), rateLimitGuard, kartenVermerk.
 */
function geraeteRouter(deps = {}) {
  const router = express.Router();
  const register = deps.register || g.ladeRegister();
  const byId = new Map(register.geraete.map(x => [x.id, x]));
  const pool = deps.pool || require('../lib/db').pool;
  const stand = deps.stand || g.neuerStand({ register });
  const bedienen = deps.bedienen || ((geraet, komp, body, user) => g.bedienen(geraet, komp, body, user));
  const setzen = deps.setzen || ((geraet, an) => g.setzen(geraet, an));
  const auth = deps.authMiddleware || require('../middleware/auth').authMiddleware;
  const rateLimitGuard = deps.rateLimitGuard || (() => ({ ok: true }));
  const protokoll = deps.protokoll || ((req, eintrag) => require('../lib/admin-protokoll').eintragen(pool, null, req, eintrag));
  const kartenVermerk = deps.kartenVermerk || ((req, res, next) => {
    try { require('../lib/kartenadmin').mitKarteProtokollieren(req, res, next); } catch { next(); }
  });

  let schema = null;
  const bereit = () => {
    if (!schema) schema = pool.query(g.SQL_SCHEMA).catch(e => { schema = null; throw e; });
    return schema;
  };

  const grenze = (name, max, ms = 60 * 60 * 1000) => (req, res, next) => {
    const r = rateLimitGuard(`geraete-${name}`, req.user?.email || req.ip, max, ms);
    if (r.ok) return next();
    if (r.retryAfter) res.set('Retry-After', String(r.retryAfter));
    return res.status(429).json({ error: 'Zu viele Anfragen — bitte später erneut.' });
  };
  const fehler = (res, e, wo) => {
    console.error(`[geraete] ${wo}:`, e.message);
    res.status(500).json({ error: 'Interner Fehler' });
  };
  const protokollieren = (req, eintrag) => Promise.resolve(protokoll(req, { bereich: 'geraete', ...eintrag }))
    .catch(e => console.error('[geraete] Protokoll:', e.message));

  /** Gerät laden und Recht prüfen: 404 unbekannt oder nicht freigeschaltet (verrät nichts). */
  function geraetZugriff(req, res, next) {
    const id = String(req.params.id || '');
    const x = g.ID_RE.test(id) ? byId.get(id) : null;
    if (!x || !g.darf(x, req.user)) return res.status(404).json({ error: 'Gerät nicht gefunden' });
    req.geraet = x;
    next();
  }

  async function zeitplaene(id) {
    await bereit();
    const r = await pool.query('SELECT * FROM geraete_zeitplaene WHERE geraet = $1 ORDER BY zeit, id', [id]);
    return r.rows.map(g.zeitplanAus);
  }
  const zpText = (z) => `${z.aktion === 'an' ? 'EIN' : 'AUS'} ${z.zeit} Tage ${z.tage.join(',')}${z.aktiv ? '' : ' (pausiert)'}`;

  router.get('/', auth, grenze('lesen', 1200), async (req, res) => {
    try {
      const sichtbar = register.geraete.filter(x => g.darf(x, req.user));
      const geraete = await Promise.all(sichtbar.map(async x => g.zeile(x, await stand.lesen(x), req.user)));
      res.json({ geraete });
    } catch (e) { fehler(res, e, 'liste'); }
  });

  router.get('/:id', auth, geraetZugriff, grenze('lesen', 1200), async (req, res) => {
    try {
      const geraet = g.zeile(req.geraet, await stand.lesen(req.geraet), req.user);
      geraet.zeitplaene = await zeitplaene(req.geraet.id);
      res.json({ geraet });
    } catch (e) { fehler(res, e, 'geraet'); }
  });

  router.post('/:id/schalten', auth, express.json({ limit: '1kb' }), kartenVermerk, geraetZugriff, grenze('schalten', 120), async (req, res) => {
    const x = req.geraet;
    if (x.typ !== 'schalter') return res.status(400).json({ error: 'Dieses Gerät hat keinen Schalter.' });
    const an = req.body?.an;
    if (typeof an !== 'boolean') return res.status(400).json({ error: 'an: true oder false' });
    let alt = null;
    try { const s = await stand.lesen(x); alt = s.an === null ? null : (s.an ? 'EIN' : 'AUS'); } catch { /* egal */ }
    try {
      await setzen(x, an);
    } catch (e) {
      console.error(`[geraete] Schalten ${x.id}:`, e.message);
      await protokollieren(req, { aktion: 'schalten-fehlgeschlagen', ziel: x.id, alt, neu: an ? 'EIN' : 'AUS', detail: x.name });
      return res.status(502).json({ error: 'Das Gerät hat nicht geantwortet.' });
    }
    stand.vergessen(x.id);
    await protokollieren(req, { aktion: 'geschaltet', ziel: x.id, alt, neu: an ? 'EIN' : 'AUS', detail: x.name });
    res.json({ ok: true, an });
  });

  router.post('/:id/komponenten/:key', auth, express.json({ limit: '1kb' }), kartenVermerk, geraetZugriff, grenze('schalten', 120), async (req, res) => {
    const x = req.geraet;
    const key = String(req.params.key || '');
    if (x.quelle !== 'shelly2' || !require('../lib/geraete-komponenten').KEY_RE.test(key)) return res.status(404).json({ error: 'Komponente nicht gefunden' });
    let komp;
    try {
      komp = g.komponentenFuer(x, await stand.lesen(x), req.user).find(c => c.key === key);
    } catch (e) { return fehler(res, e, 'komponente'); }
    if (!komp) return res.status(404).json({ error: 'Komponente nicht gefunden' });
    const body = req.body || {};
    const text = () => require('../lib/geraete-komponenten').befehlText(komp, body);
    let r;
    try {
      r = await bedienen(x, komp, body, req.user);
    } catch (e) {
      console.error(`[geraete] Bedienen ${x.id} ${key}:`, e.message);
      await protokollieren(req, { aktion: 'bedienen-fehlgeschlagen', ziel: `${x.id}/${key}`, neu: text(), detail: `${x.name} · ${komp.name}` });
      return res.status(502).json({ error: 'Das Gerät hat nicht geantwortet.' });
    }
    if (r.fehler) return res.status(r.status || 400).json({ error: r.fehler });
    stand.vergessen(x.id);
    await protokollieren(req, { aktion: 'bedient', ziel: `${x.id}/${key}`, neu: text(), detail: `${x.name} · ${komp.name}` });
    res.json({ ok: true });
  });

  router.get('/:id/zeitplaene', auth, geraetZugriff, grenze('lesen', 1200), async (req, res) => {
    try { res.json({ zeitplaene: await zeitplaene(req.geraet.id) }); } catch (e) { fehler(res, e, 'zeitplaene'); }
  });

  router.post('/:id/zeitplaene', auth, express.json({ limit: '2kb' }), geraetZugriff, grenze('aendern', 120), async (req, res) => {
    if (req.geraet.typ !== 'schalter') return res.status(400).json({ error: 'Dieses Gerät hat keinen Schalter.' });
    const p = g.zeitplanPruefen(req.body);
    if (p.fehler) return res.status(400).json({ error: p.fehler });
    try {
      await bereit();
      const n = (await pool.query('SELECT count(*)::int AS n FROM geraete_zeitplaene WHERE geraet = $1', [req.geraet.id])).rows[0].n;
      if (n >= g.ZEITPLAENE_MAX) return res.status(400).json({ error: `Höchstens ${g.ZEITPLAENE_MAX} Zeitpläne je Gerät.` });
      const r = await pool.query(
        `INSERT INTO geraete_zeitplaene (geraet, tage, zeit, aktion, aktiv, erstellt_von) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [req.geraet.id, p.wert.tage, p.wert.zeit, p.wert.aktion, p.wert.aktiv, req.user.email || null]);
      const z = g.zeitplanAus(r.rows[0]);
      await protokollieren(req, { aktion: 'zeitplan-neu', ziel: req.geraet.id, neu: zpText(z), detail: req.geraet.name });
      res.status(201).json({ zeitplan: z });
    } catch (e) { fehler(res, e, 'zeitplan-neu'); }
  });

  const zid = (req) => { const n = Number(req.params.zid); return Number.isInteger(n) && n > 0 ? n : null; };

  router.put('/:id/zeitplaene/:zid', auth, express.json({ limit: '2kb' }), geraetZugriff, grenze('aendern', 120), async (req, res) => {
    const id = zid(req);
    const p = g.zeitplanPruefen(req.body);
    if (!id) return res.status(404).json({ error: 'Zeitplan nicht gefunden' });
    if (p.fehler) return res.status(400).json({ error: p.fehler });
    try {
      await bereit();
      const alt = (await pool.query('SELECT * FROM geraete_zeitplaene WHERE id = $1 AND geraet = $2', [id, req.geraet.id])).rows[0];
      if (!alt) return res.status(404).json({ error: 'Zeitplan nicht gefunden' });
      const r = await pool.query(
        `UPDATE geraete_zeitplaene SET tage = $1, zeit = $2, aktion = $3, aktiv = $4, geaendert = NOW() WHERE id = $5 RETURNING *`,
        [p.wert.tage, p.wert.zeit, p.wert.aktion, p.wert.aktiv, id]);
      const z = g.zeitplanAus(r.rows[0]);
      await protokollieren(req, { aktion: 'zeitplan-geaendert', ziel: req.geraet.id, alt: zpText(g.zeitplanAus(alt)), neu: zpText(z), detail: req.geraet.name });
      res.json({ zeitplan: z });
    } catch (e) { fehler(res, e, 'zeitplan-aendern'); }
  });

  router.delete('/:id/zeitplaene/:zid', auth, geraetZugriff, grenze('aendern', 120), async (req, res) => {
    const id = zid(req);
    if (!id) return res.status(404).json({ error: 'Zeitplan nicht gefunden' });
    try {
      await bereit();
      const r = await pool.query('DELETE FROM geraete_zeitplaene WHERE id = $1 AND geraet = $2 RETURNING *', [id, req.geraet.id]);
      if (!r.rows[0]) return res.status(404).json({ error: 'Zeitplan nicht gefunden' });
      await protokollieren(req, { aktion: 'zeitplan-geloescht', ziel: req.geraet.id, alt: zpText(g.zeitplanAus(r.rows[0])), detail: req.geraet.name });
      res.json({ ok: true });
    } catch (e) { fehler(res, e, 'zeitplan-loeschen'); }
  });

  return router;
}

/** Zeitplan-Takt starten (alle 20 s; jede Minute wird höchstens einmal ausgeführt). */
function zeitplaeneStarten({ pool = require('../lib/db').pool, register = g.ladeRegister(), ms = 20000 } = {}) {
  const protokoll = (eintrag) => require('../lib/admin-protokoll').eintragen(pool, null, { user: { name: 'Zeitplan' }, auth: { art: 'zeitplan' } }, eintrag);
  let laeuft = false;
  const takt = async () => {
    if (laeuft) return;
    laeuft = true;
    try {
      await pool.query(g.SQL_SCHEMA);
      await g.zeitplaeneTakt({ pool, register, protokoll });
    } catch (e) { console.error('[geraete] Zeitplan-Takt:', e.message); }
    finally { laeuft = false; }
  };
  const t = setInterval(takt, ms);
  t.unref?.();
  return () => clearInterval(t);
}

module.exports = { geraeteRouter, zeitplaeneStarten };
