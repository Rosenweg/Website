// ═══════════════════════════════════════════════════════════════════
// ANLAGEN-ANSICHT (Steuerung & Anlagen) — GET /api/anlagen …
// ═══════════════════════════════════════════════════════════════════
//   GET  /api/anlagen              Liste der Anlagen, die die Person sehen darf (Status + Kurzwerte)
//   GET  /api/anlagen/:id          Register-Eintrag (ohne Quell-Adressen) + aktueller Stand
//   GET  /api/anlagen/:id/live     Server-Sent Events, alle 3 s ein Stand (gemeinsamer Abfrage-Takt)
//   POST /api/anlagen/:id/schalten { key, wert:true|false } — nur Gruppe technik, nur schaltbare
//                                  Werte, mit Eintrag im Verwaltungs-Protokoll (admin_protokoll)
// Anmeldung freiwillig: Anlagen mit gruppen:null (Solar) sieht jeder, alle
// anderen nur die Gruppen aus dem Register (lib/anlagen.js). Das Register ist
// die einzige Liste dessen, was gelesen und geschaltet werden darf.
const express = require('express');
const anlagen = require('../lib/anlagen');

const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_HOERER = 300;

/**
 * deps (alle optional, für Tests): register, live, authMiddleware, salzDarf,
 * protokoll(req, eintrag), schalten(anlage, key, wert), kartenVermerk, rateLimitGuard.
 */
function anlagenRouter(deps = {}) {
  const router = express.Router();
  const register = deps.register || anlagen.ladeRegister();
  const live = deps.live || anlagen.neuesLive({ register });
  const byId = new Map(register.anlagen.map(a => [a.id, a]));
  const auth = deps.authMiddleware || require('../middleware/auth').authMiddleware;
  const rateLimitGuard = deps.rateLimitGuard || (() => ({ ok: true }));

  const salzDarf = deps.salzDarf || (async (user, lagerSchluessel) => {
    const salz = require('../routes/salz');
    const { pool } = require('../lib/db');
    await salz.ensureSchema();
    const r = await pool.query('SELECT id, schluessel, bewohner_gruppen FROM salz_lager WHERE aktiv');
    const erlaubt = await salz.erlaubteLager(user, r.rows);
    return r.rows.some(l => l.schluessel === lagerSchluessel && erlaubt.has(l.id));
  });
  const protokoll = deps.protokoll || (async (req, eintrag) => {
    const { pool } = require('../lib/db');
    return require('../lib/admin-protokoll').eintragen(pool, null, req, eintrag);
  });
  const schalten = deps.schalten || ((a, key, wert) => anlagen.schalteIobroker(a, key, wert));
  const kartenVermerk = deps.kartenVermerk || ((req, res, next) => {
    try { require('../lib/kartenadmin').mitKarteProtokollieren(req, res, next); } catch { next(); }
  });

  const grenze = (name, max, ms = 60 * 60 * 1000) => (req, res, next) => {
    const r = rateLimitGuard(`anlagen-${name}`, req.user?.email || req.ip, max, ms);
    if (r.ok) return next();
    if (r.retryAfter) res.set('Retry-After', String(r.retryAfter));
    return res.status(429).json({ error: 'Zu viele Anfragen — bitte später erneut.' });
  };

  // Anmeldung freiwillig, fail-closed: angemeldet gilt nur, wenn authMiddleware
  // selbst next() aufruft. Lehnt sie ab (status/json/end/send) oder wirft sie,
  // wird die Anfrage anonym behandelt und alles, was die Middleware gesetzt hat, geleert.
  // Ein ungültiges Token ist damit kein 401 (die offene Solaranlage bleibt sichtbar).
  function freiwillig(req, res, next) {
    req.user = null;
    if (!req.headers.authorization) return next();
    let fertig = false;
    const weiter = (angemeldet) => {
      if (fertig) return;
      fertig = true;
      if (!angemeldet) { req.user = null; for (const k of ['auth', 'pat', 'appKarte', 'anlage']) delete req[k]; }
      next();
    };
    const ersatz = {
      statusCode: 200,
      status() { weiter(false); return ersatz; }, json() { weiter(false); return ersatz; }, end() { weiter(false); return ersatz; },
      send() { weiter(false); return ersatz; }, sendStatus() { weiter(false); return ersatz; }, redirect() { weiter(false); return ersatz; },
      set() { return ersatz; }, setHeader() { return ersatz; }, header() { return ersatz; }, once() { return ersatz; }, on() { return ersatz; },
    };
    try {
      Promise.resolve(auth(req, ersatz, () => weiter(true))).catch(() => weiter(false));
    } catch { weiter(false); }
  }

  const fehler = (res, e, wo) => {
    console.error(`[anlagen] ${wo}:`, e.message);
    res.status(500).json({ error: 'Interner Fehler' });
  };

  /** Anlage laden und Recht prüfen: 404 unbekannt, 401 ohne Anmeldung, 403 fehlende Gruppe. */
  async function anlageZugriff(req, res, next) {
    const id = String(req.params.id || '');
    const a = ID_RE.test(id) ? byId.get(id) : null;
    if (!a) return res.status(404).json({ error: 'Anlage nicht gefunden' });
    try {
      if (!(await anlagen.darfSehen(a, req.user, salzDarf))) {
        return res.status(req.user ? 403 : 401).json({ error: req.user ? 'Für diese Anlage sind Sie nicht freigeschaltet.' : 'Bitte anmelden.' });
      }
    } catch (e) { return fehler(res, e, 'rechte'); }
    req.anlagenEintrag = a;
    next();
  }

  router.get('/', freiwillig, grenze('lesen', 1200), async (req, res) => {
    try {
      const sichtbar = [];
      for (const a of register.anlagen) if (await anlagen.darfSehen(a, req.user, salzDarf)) sichtbar.push(a);
      const zeilen = await Promise.all(sichtbar.map(async a => anlagen.listenZeile(a, anlagen.standFuer(a, await live.snapshot(a.id), req.user), req.user)));
      res.json({ anlagen: zeilen, angemeldet: Boolean(req.user) });
    } catch (e) { fehler(res, e, 'liste'); }
  });

  router.get('/:id', freiwillig, anlageZugriff, grenze('lesen', 1200), async (req, res) => {
    try {
      res.json({ anlage: anlagen.oeffentlich(req.anlagenEintrag, req.user), stand: anlagen.standFuer(req.anlagenEintrag, await live.snapshot(req.anlagenEintrag.id), req.user) });
    } catch (e) { fehler(res, e, 'anlage'); }
  });

  router.get('/:id/live', freiwillig, anlageZugriff, grenze('live', 240), (req, res) => {
    if (live.anzahlHoerer() >= MAX_HOERER) return res.status(503).json({ error: 'Zu viele Zuschauer — bitte später erneut.' });
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 5000\n\n');
    const senden = (daten) => { if (!res.writableEnded) res.write(`event: stand\ndata: ${JSON.stringify(anlagen.standFuer(req.anlagenEintrag, daten, req.user))}\n\n`); };
    const ab = live.abonnieren(req.anlagenEintrag.id, senden);
    const ende = () => ab();
    req.on('close', ende);
    res.on('error', ende);
  });

  router.post('/:id/schalten', auth, express.json({ limit: '2kb' }), kartenVermerk, anlageZugriff, grenze('schalten', 60), async (req, res) => {
    const a = req.anlagenEintrag;
    if (!anlagen.darfSchalten(req.user)) return res.status(403).json({ error: 'Schalten ist der Technik vorbehalten.' });
    const key = String(req.body?.key || '');
    const wert = req.body?.wert;
    const v = a.werte.find(x => x.key === key);
    if (!v || !v.schaltbar) return res.status(403).json({ error: 'Dieser Wert ist nicht schaltbar.' });
    if (typeof wert !== 'boolean') return res.status(400).json({ error: 'wert: true oder false' });
    let alt = null;
    try { alt = (await live.snapshot(a.id)).werte[key]?.t ?? null; } catch { /* egal */ }
    const text = (b) => (v.texte && v.texte[String(b)]) || (b ? 'EIN' : 'AUS');
    try {
      await schalten(a, key, wert);
    } catch (e) {
      console.error(`[anlagen] Schalten ${a.id}/${key}:`, e.message);
      await protokoll(req, { bereich: 'anlagen', aktion: 'schalten-fehlgeschlagen', ziel: `${a.id} · ${key}`, alt, neu: text(wert), detail: v.label })
        .catch(pe => console.error('[anlagen] Protokoll:', pe.message));
      return res.status(502).json({ error: 'Die Anlage hat nicht geantwortet.' });
    }
    await protokoll(req, { bereich: 'anlagen', aktion: 'geschaltet', ziel: `${a.id} · ${key}`, alt, neu: text(wert), detail: v.label })
      .catch(pe => console.error('[anlagen] Protokoll:', pe.message));
    live.vergessen(a.id);
    res.json({ ok: true, key, wert });
  });

  return router;
}

module.exports = { anlagenRouter };
