// ═══════════════════════════════════════════════════════════════════
// ROSENWEG-ACCESS-POINTS (OpenWrt) — /api/accesspoints
// ═══════════════════════════════════════════════════════════════════
// Für die Technik (Gruppe technik; angemeldet):
//   GET    /api/accesspoints              Liste
//   POST   /api/accesspoints              { name, modus:'tunnel'|'siedlung', anschluss? } -> Einmal-Code
//   POST   /api/accesspoints/:id/code     neuer Einmal-Code (Gerät neu anmelden, z. B. nach Zurücksetzen)
//   POST   /api/accesspoints/:id/sperren  Token ungültig, Tunnel weg
//   DELETE /api/accesspoints/:id          sperren und Eintrag entfernen
// Für das Gerät (ohne Konto):
//   POST   /api/accesspoints/anmelden     { code, public_key? } -> { token, vorgabe }
//   GET    /api/accesspoints/vorgabe      Bearer rw_ap_… -> { vorgabe }
//
// Was dahinter steht und warum, beschreibt lib/accesspoints.js.
const express = require('express');
const ap = require('../lib/accesspoints');

const SQL_TABELLE = `
  CREATE TABLE IF NOT EXISTS accesspoints (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    modus TEXT NOT NULL,
    anschluss TEXT,
    status TEXT NOT NULL DEFAULT 'wartet',
    code_hash TEXT,
    code_ablauf TIMESTAMPTZ,
    token_hash TEXT,
    public_key TEXT,
    wg_peer_id TEXT,
    netze JSONB NOT NULL DEFAULT '[]',
    tunnel JSONB,
    vorgabe_hash TEXT,
    erstellt_von TEXT,
    erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    angemeldet_am TIMESTAMPTZ,
    letzter_abgleich_am TIMESTAMPTZ,
    letzte_ip TEXT,
    gesperrt_am TIMESTAMPTZ
  );
  CREATE UNIQUE INDEX IF NOT EXISTS accesspoints_token ON accesspoints (token_hash) WHERE token_hash IS NOT NULL;`;

const SPALTEN = ['name', 'modus', 'anschluss', 'status', 'code_hash', 'code_ablauf', 'token_hash', 'public_key',
  'wg_peer_id', 'netze', 'tunnel', 'vorgabe_hash', 'erstellt_von', 'angemeldet_am', 'letzter_abgleich_am', 'letzte_ip', 'gesperrt_am'];
const JSON_SPALTEN = new Set(['netze', 'tunnel']);

/** Die Tabelle. Tests geben stattdessen einen Speicher im Arbeitsspeicher mit. */
function pgSpeicher(pool) {
  let bereit = null;
  const sicher = () => (bereit ||= pool.query(SQL_TABELLE).catch((e) => { bereit = null; throw e; }));
  const wert = (k, v) => (JSON_SPALTEN.has(k) && v != null ? JSON.stringify(v) : v);
  return {
    async alle() { await sicher(); return (await pool.query('SELECT * FROM accesspoints ORDER BY name, id')).rows; },
    async nachId(id) { await sicher(); return (await pool.query('SELECT * FROM accesspoints WHERE id = $1', [id])).rows[0] || null; },
    async nachToken(h) { await sicher(); return (await pool.query('SELECT * FROM accesspoints WHERE token_hash = $1', [h])).rows[0] || null; },
    async anlegen(z) {
      await sicher();
      const k = SPALTEN.filter((s) => z[s] !== undefined);
      const r = await pool.query(
        `INSERT INTO accesspoints (${k.join(', ')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        k.map((s) => wert(s, z[s])));
      return r.rows[0];
    },
    async aendern(id, z) {
      await sicher();
      const k = SPALTEN.filter((s) => z[s] !== undefined);
      if (!k.length) return this.nachId(id);
      const r = await pool.query(
        `UPDATE accesspoints SET ${k.map((s, i) => `${s} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
        [id, ...k.map((s) => wert(s, z[s]))]);
      return r.rows[0] || null;
    },
    /** Den Code einlösen: genau eine Anfrage gewinnt. -> Zeile oder null. */
    async codeEinloesen(h, jetzt) {
      await sicher();
      const r = await pool.query(
        `UPDATE accesspoints SET code_hash = NULL
          WHERE code_hash = $1 AND code_ablauf > $2 AND status <> 'gesperrt' RETURNING *`, [h, jetzt]);
      return r.rows[0] || null;
    },
    async entfernen(id) { await sicher(); await pool.query('DELETE FROM accesspoints WHERE id = $1', [id]); },
  };
}

/**
 * deps: speicher, authMiddleware, rateLimitGuard, wgControl(methode, pfad, body), ppskLaden(),
 *       protokoll(req, eintrag), jetzt() – alle für Tests ersetzbar. wgControl und ppskLaden
 *       gibt server.js mit (dort liegen Token und UniFi-Zugang).
 */
function accesspointsRouter(deps = {}) {
  const router = express.Router();
  const auth = deps.authMiddleware || require('../middleware/auth').authMiddleware;
  const absenderIp = deps.absenderIp || require('../middleware/auth').absenderIp;
  const rateLimitGuard = deps.rateLimitGuard || (() => ({ ok: true }));
  const speicher = deps.speicher || pgSpeicher(require('../lib/db').pool);
  const wgControl = deps.wgControl || (async () => { throw new Error('wg-control nicht verbunden'); });
  const ppskLaden = deps.ppskLaden || (async () => { throw new Error('UniFi nicht verbunden'); });
  const jetzt = deps.jetzt || (() => Date.now());
  const protokoll = deps.protokoll || (async (req, eintrag) => {
    const { pool } = require('../lib/db');
    return require('../lib/admin-protokoll').eintragen(pool, null, req, eintrag);
  });
  const vermerk = async (req, aktion, ziel, detail) => {
    try { await protokoll(req, { bereich: 'isp', aktion, ziel, detail }); } catch (e) { console.error('[accesspoints] Protokoll:', e.message); }
  };

  const grenze = (name, max, schluessel) => (req, res, next) => {
    const r = rateLimitGuard(`ap-${name}`, schluessel(req), max, 60 * 60 * 1000);
    if (r.ok) return next();
    if (r.retryAfter) res.set('Retry-After', String(r.retryAfter));
    return res.status(429).json({ error: 'Zu viele Anfragen — bitte später erneut.' });
  };
  const fehler = (res, e, wo) => {
    console.error(`[accesspoints] ${wo}:`, e.message);
    res.status(500).json({ error: 'Interner Fehler' });
  };
  const nurTechnik = (req, res, next) => {
    const gruppen = (req.user?.groups || []).map((g) => String(g).toLowerCase());
    if (gruppen.includes('technik')) return next();
    return res.status(403).json({ error: 'Nur für die Technik' });
  };
  const technik = [auth, nurTechnik];
  const idAus = (req) => (/^\d{1,9}$/.test(String(req.params.id)) ? Number(req.params.id) : null);

  /** Tunnel bei wg-control zurückziehen. Ein Fehler hält das Sperren nicht auf, steht aber im Log. */
  async function peerWeg(zeile) {
    if (!zeile?.wg_peer_id) return true;
    try { await wgControl('DELETE', `/peers/${encodeURIComponent(zeile.wg_peer_id)}`); return true; }
    catch (e) { console.error('[accesspoints] Tunnel nicht entfernt:', e.message); return false; }
  }

  // ── Gerät: anmelden ──────────────────────────────────────────────
  // Steht VOR den Routen mit :id, damit «anmelden» und «vorgabe» nie als Nummer gelesen werden.
  router.post('/anmelden', grenze('anmelden', 10, (req) => absenderIp(req)), async (req, res) => {
    try {
      const code = req.body?.code;
      const publicKey = req.body?.public_key;
      if (!ap.codeOk(code)) return res.status(400).json({ error: 'Code ungültig' });

      const zeile = await speicher.codeEinloesen(ap.codeHash(code), new Date(jetzt()));
      if (!zeile) return res.status(403).json({ error: 'Code unbekannt oder abgelaufen' });
      // Ab hier ist der Code verbraucht. Geht etwas schief, braucht es einen neuen (Technik-Seite).

      let netze = [];
      let tunnel = null;
      let peerId = null;
      let vorab = null;
      if (zeile.modus === 'tunnel') {
        if (!ap.wgSchluesselOk(publicKey)) {
          return res.status(400).json({ error: 'Öffentlicher Tunnel-Schlüssel fehlt oder ist ungültig. Bitte einen neuen Code holen.' });
        }
        await peerWeg(zeile); // neu angemeldetes Gerät: der alte Tunnel gilt nicht mehr
        let peer;
        try {
          peer = await wgControl('POST', '/peers', { name: ap.peerName(zeile), public_key: publicKey, vlans: 'alle' });
        } catch (e) {
          console.error('[accesspoints] wg-control:', e.message);
          return res.status(502).json({ error: 'Der Tunnel konnte nicht angelegt werden. Bitte einen neuen Code holen.' });
        }
        netze = ap.netzeAusPeer(peer);
        const t = ap.tunnelAusConf(peer?.config);
        if (!peer?.id || !netze.length || !t || !t.dns || !t.erlaubt.length) {
          if (peer?.id) await peerWeg({ wg_peer_id: peer.id });
          console.error('[accesspoints] Antwort von wg-control unvollständig');
          return res.status(502).json({ error: 'Der Tunnel konnte nicht angelegt werden. Bitte einen neuen Code holen.' });
        }
        peerId = String(peer.id);
        vorab = t.vorab_schluessel;
        // Der Vorab-Schlüssel wird nicht gespeichert: das Gerät bekommt ihn genau einmal, wg-control kennt ihn ohnehin.
        tunnel = { server_schluessel: t.server_schluessel, endpunkt: t.endpunkt, port: t.port, erlaubt: t.erlaubt, dns: t.dns };
      }

      let ppsk;
      try { ppsk = await ppskLaden(); } catch (e) {
        if (peerId) await peerWeg({ wg_peer_id: peerId });
        console.error('[accesspoints] UniFi:', e.message);
        return res.status(503).json({ error: 'Die WLAN-Passwörter sind im Moment nicht lesbar. Bitte einen neuen Code holen.' });
      }

      const token = ap.neuesToken();
      const stand = { ...zeile, netze, tunnel };
      const vorgabe = ap.vorgabeBauen(stand, ppsk, { mitVorabSchluessel: true, vorabSchluessel: vorab });
      const ohneVorab = ap.vorgabeBauen(stand, ppsk);
      await speicher.aendern(zeile.id, {
        status: 'aktiv', token_hash: ap.tokenHash(token), public_key: publicKey || null, wg_peer_id: peerId,
        netze, tunnel, vorgabe_hash: ap.vorgabeHash(ohneVorab), code_ablauf: null,
        angemeldet_am: new Date(jetzt()), letzter_abgleich_am: new Date(jetzt()), letzte_ip: absenderIp(req), gesperrt_am: null,
      });
      await vermerk(req, 'accesspoint-angemeldet', zeile.name,
        `${zeile.modus}, ${vorgabe.netze.length} Netze, ${vorgabe.ppsk.length} WLAN-Passwörter ausgeliefert, von ${absenderIp(req)}`);
      res.json({ token, vorgabe });
    } catch (e) { fehler(res, e, 'anmelden'); }
  });

  // ── Gerät: Vorgabe abgleichen ────────────────────────────────────
  router.get('/vorgabe', grenze('vorgabe-ip', 120, (req) => absenderIp(req)), async (req, res) => {
    try {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!ap.istToken(token)) return res.status(401).json({ error: 'Nicht angemeldet' });
      const zeile = await speicher.nachToken(ap.tokenHash(token));
      if (!zeile || zeile.status !== 'aktiv') return res.status(401).json({ error: 'Nicht angemeldet' });
      const r = rateLimitGuard('ap-vorgabe', String(zeile.id), 30, 60 * 60 * 1000);
      if (!r.ok) { if (r.retryAfter) res.set('Retry-After', String(r.retryAfter)); return res.status(429).json({ error: 'Zu viele Anfragen — bitte später erneut.' }); }

      let ppsk;
      try { ppsk = await ppskLaden(); } catch (e) {
        console.error('[accesspoints] UniFi:', e.message);
        // Lieber keine Antwort als eine leere Liste: das Gerät behält dann seinen Stand.
        return res.status(503).json({ error: 'Die WLAN-Passwörter sind im Moment nicht lesbar.' });
      }
      const vorgabe = ap.vorgabeBauen(zeile, ppsk);
      if (!vorgabe.ppsk.length) return res.status(503).json({ error: 'Die WLAN-Passwörter sind im Moment nicht lesbar.' });
      const h = ap.vorgabeHash(vorgabe);
      const geaendert = h !== zeile.vorgabe_hash;
      await speicher.aendern(zeile.id, { letzter_abgleich_am: new Date(jetzt()), letzte_ip: absenderIp(req), vorgabe_hash: h });
      if (geaendert) {
        await vermerk(req, 'accesspoint-vorgabe-geaendert', zeile.name,
          `${vorgabe.netze.length} Netze, ${vorgabe.ppsk.length} WLAN-Passwörter neu ausgeliefert, an ${absenderIp(req)}`);
      }
      res.json({ vorgabe, geaendert });
    } catch (e) { fehler(res, e, 'vorgabe'); }
  });

  // ── Technik ──────────────────────────────────────────────────────
  router.get('/', technik, async (req, res) => {
    try { res.json({ accesspoints: (await speicher.alle()).map((z) => ap.fuerListe(z, jetzt())) }); }
    catch (e) { fehler(res, e, 'liste'); }
  });

  const neuerCodeFuer = () => {
    const code = ap.neuerCode();
    return { code, code_hash: ap.codeHash(code), code_ablauf: new Date(jetzt() + ap.CODE_GUELTIG_MS) };
  };

  router.post('/', technik, grenze('anlegen', 20, (req) => req.user?.email || req.ip), async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      const modus = req.body?.modus;
      const anschluss = req.body?.anschluss;
      if (!ap.nameOk(name)) return res.status(400).json({ error: 'Name: 3 bis 60 Zeichen (Buchstaben, Ziffern, Leerzeichen, . _ - Klammern)' });
      if (!ap.modusOk(modus)) return res.status(400).json({ error: 'Betriebsart muss «tunnel» oder «siedlung» sein' });
      if (modus === 'siedlung' && !ap.anschlussOk(anschluss)) return res.status(400).json({ error: 'Für die Siedlung braucht es den Anschluss, z. B. «eth0»' });
      const c = neuerCodeFuer();
      const zeile = await speicher.anlegen({
        name, modus, anschluss: modus === 'siedlung' ? anschluss : null, status: 'wartet',
        code_hash: c.code_hash, code_ablauf: c.code_ablauf, erstellt_von: String(req.user?.email || '').toLowerCase() || null, netze: [],
      });
      await vermerk(req, 'accesspoint-angelegt', name, `${modus}${modus === 'siedlung' ? `, Anschluss ${anschluss}` : ''}`);
      res.status(201).json({ accesspoint: ap.fuerListe(zeile, jetzt()), code: c.code, gueltig_bis: c.code_ablauf.toISOString() });
    } catch (e) { fehler(res, e, 'anlegen'); }
  });

  router.post('/:id/code', technik, grenze('code', 20, (req) => req.user?.email || req.ip), async (req, res) => {
    try {
      const id = idAus(req);
      const zeile = id && await speicher.nachId(id);
      if (!zeile) return res.status(404).json({ error: 'Access Point nicht gefunden' });
      if (zeile.status === 'gesperrt') return res.status(409).json({ error: 'Dieser Access Point ist gesperrt. Bitte einen neuen anlegen.' });
      const c = neuerCodeFuer();
      const neu = await speicher.aendern(id, { code_hash: c.code_hash, code_ablauf: c.code_ablauf });
      await vermerk(req, 'accesspoint-code', zeile.name, 'neuer Einmal-Code ausgestellt');
      res.json({ accesspoint: ap.fuerListe(neu, jetzt()), code: c.code, gueltig_bis: c.code_ablauf.toISOString() });
    } catch (e) { fehler(res, e, 'code'); }
  });

  async function sperren(req, zeile) {
    const tunnelWeg = await peerWeg(zeile);
    const neu = await speicher.aendern(zeile.id, {
      status: 'gesperrt', token_hash: null, code_hash: null, code_ablauf: null, gesperrt_am: new Date(jetzt()),
      wg_peer_id: tunnelWeg ? null : zeile.wg_peer_id,
    });
    return { neu, tunnelWeg };
  }

  router.post('/:id/sperren', technik, async (req, res) => {
    try {
      const id = idAus(req);
      const zeile = id && await speicher.nachId(id);
      if (!zeile) return res.status(404).json({ error: 'Access Point nicht gefunden' });
      const { neu, tunnelWeg } = await sperren(req, zeile);
      await vermerk(req, 'accesspoint-gesperrt', zeile.name, tunnelWeg ? 'Token ungültig, Tunnel entfernt' : 'Token ungültig; der Tunnel konnte NICHT entfernt werden');
      res.json({
        accesspoint: ap.fuerListe(neu, jetzt()), tunnel_entfernt: tunnelWeg,
        hinweis: 'Die WLAN-Passwörter, die das Gerät kannte, bleiben gültig, bis sie in UniFi geändert werden.',
      });
    } catch (e) { fehler(res, e, 'sperren'); }
  });

  router.delete('/:id', technik, async (req, res) => {
    try {
      const id = idAus(req);
      const zeile = id && await speicher.nachId(id);
      if (!zeile) return res.status(404).json({ error: 'Access Point nicht gefunden' });
      const { tunnelWeg } = await sperren(req, zeile);
      // Bleibt der Tunnel stehen, bleibt auch die Zeile: sonst wüsste niemand mehr, welcher Peer dazugehört.
      if (!tunnelWeg) return res.status(502).json({ error: 'Gesperrt, aber der Tunnel konnte nicht entfernt werden. Bitte später erneut löschen.' });
      await speicher.entfernen(id);
      await vermerk(req, 'accesspoint-entfernt', zeile.name, 'Token ungültig, Tunnel entfernt, Eintrag gelöscht');
      res.json({ ok: true });
    } catch (e) { fehler(res, e, 'entfernen'); }
  });

  return router;
}

module.exports = { accesspointsRouter, pgSpeicher, SQL_TABELLE };
