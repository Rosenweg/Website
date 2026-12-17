// ═══════════════════════════════════════════════════════════════════
// ROSENWEG-ACCESS-POINTS (OpenWrt) — /api/accesspoints
// ═══════════════════════════════════════════════════════════════════
// Für die Technik (Gruppe technik; angemeldet):
//   GET    /api/accesspoints              Liste
//   POST   /api/accesspoints              { name, modus:'tunnel'|'siedlung', anschluss? } -> Einmal-Code
//   POST   /api/accesspoints/:id/code     neuer Einmal-Code (Gerät neu anmelden, z. B. nach Zurücksetzen)
//   POST   /api/accesspoints/:id/sperren  Token ungültig, Tunnel weg
//   PATCH  /api/accesspoints/:id          { update_modus:'auto'|'halten', vorkoster:bool }
//   POST   /api/accesspoints/:id/aktualisieren  Abbild sofort statt nachts
// Für angemeldete Personen (Telefon-App):
//   GET    /api/accesspoints/meiner       { name } des Access Points, an dem das Gerät hängt, sonst 404
//   DELETE /api/accesspoints/:id          sperren und Eintrag entfernen
// Für das Gerät (ohne Konto):
//   POST   /api/accesspoints/anmelden     { code, public_key? } -> { token, vorgabe }
//   GET    /api/accesspoints/vorgabe      Bearer rw_ap_… -> { vorgabe, abbild }
//   Das Gerät meldet dabei (Kopfzeilen) X-Rosenweg-Abbild (Kennung aus /etc/rosenweg-abbild),
//   X-Rosenweg-Board (z. B. tplink,tl-wr902ac-v3) und X-Rosenweg-Bssid (eigene BSSIDs, Komma).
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
  CREATE UNIQUE INDEX IF NOT EXISTS accesspoints_token ON accesspoints (token_hash) WHERE token_hash IS NOT NULL;
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS dns_name TEXT;
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS verwaltung_ip INTEGER;
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS board TEXT;
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS bssids JSONB NOT NULL DEFAULT '[]';
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS abbild_kennung TEXT;
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS abbild_gemeldet_am TIMESTAMPTZ;
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS update_modus TEXT NOT NULL DEFAULT 'auto';
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS update_jetzt BOOLEAN NOT NULL DEFAULT false;
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS vorkoster BOOLEAN NOT NULL DEFAULT false;
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS dns_stand TEXT;
  ALTER TABLE accesspoints ADD COLUMN IF NOT EXISTS reserviert_mac TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS accesspoints_dns ON accesspoints (dns_name) WHERE dns_name IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS accesspoints_verwaltung ON accesspoints (verwaltung_ip) WHERE verwaltung_ip IS NOT NULL;
  CREATE TABLE IF NOT EXISTS accesspoint_abbild_freigaben (
    kennung TEXT PRIMARY KEY,
    erste_meldung TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    letzte_meldung TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    freigegeben_am TIMESTAMPTZ,
    durch TEXT
  );`;

const SPALTEN = ['name', 'modus', 'anschluss', 'status', 'code_hash', 'code_ablauf', 'token_hash', 'public_key',
  'wg_peer_id', 'netze', 'tunnel', 'vorgabe_hash', 'erstellt_von', 'angemeldet_am', 'letzter_abgleich_am', 'letzte_ip', 'gesperrt_am',
  'dns_name', 'verwaltung_ip', 'board', 'bssids', 'abbild_kennung', 'abbild_gemeldet_am', 'update_modus', 'update_jetzt', 'vorkoster',
  'dns_stand', 'reserviert_mac'];
const JSON_SPALTEN = new Set(['netze', 'tunnel', 'bssids']);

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
    async abbildStand() {
      await sicher();
      return (await pool.query('SELECT kennung, erste_meldung, letzte_meldung, freigegeben_am FROM accesspoint_abbild_freigaben ORDER BY letzte_meldung DESC LIMIT 5')).rows;
    },
    async freigaben() {
      await sicher();
      return new Set((await pool.query('SELECT kennung FROM accesspoint_abbild_freigaben WHERE freigegeben_am IS NOT NULL')).rows.map((r) => r.kennung));
    },
    // Vorkoster meldet sich mit `kennung`: Lauf mitzählen. Lücke > ap.FREIGABE_LUECKE_MS beginnt neu,
    // nach ap.FREIGABE_STABIL_MS ohne Lücke ist das Abbild freigegeben. -> true, wenn jetzt neu freigegeben.
    async freigeben(kennung, durch, jetzt) {
      await sicher();
      const r = await pool.query(`
        INSERT INTO accesspoint_abbild_freigaben AS f (kennung, erste_meldung, letzte_meldung, durch) VALUES ($1, $2::timestamptz, $2::timestamptz, $3)
        ON CONFLICT (kennung) DO UPDATE SET
          erste_meldung = CASE WHEN f.freigegeben_am IS NULL AND $2::timestamptz - f.letzte_meldung > make_interval(secs => $4::float8 / 1000.0)
                               THEN $2::timestamptz ELSE f.erste_meldung END,
          letzte_meldung = $2::timestamptz, durch = $3
        RETURNING freigegeben_am, erste_meldung`, [kennung, jetzt, durch, ap.FREIGABE_LUECKE_MS]);
      const z = r.rows[0];
      if (z.freigegeben_am || jetzt - new Date(z.erste_meldung) < ap.FREIGABE_STABIL_MS) return false;
      const u = await pool.query('UPDATE accesspoint_abbild_freigaben SET freigegeben_am = $2 WHERE kennung = $1 AND freigegeben_am IS NULL', [kennung, jetzt]);
      return u.rowCount > 0;
    },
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
  // Feste Adresse/Name/Abbild: alles optional, ohne Anbindung bleibt es einfach weg.
  const belegtLaden = deps.belegtLaden || (async () => []);
  const dnsSetzen = deps.dnsSetzen || (async () => ({ ok: false, grund: 'nicht verbunden' }));
  const dnsLoeschen = deps.dnsLoeschen || (async () => ({ ok: false, grund: 'nicht verbunden' }));
  // Zertifikat für <name>.ap.rosenweg4303.ch (lib/ap-zertifikat.js); ohne Anbindung kein «https».
  const zertifikatFuer = deps.zertifikatFuer || (async () => null);
  // Beim Sperren/Entfernen: Zertifikat widerrufen und löschen (der Schlüssel lag auf dem Gerät).
  const zertifikatWiderrufen = deps.zertifikatWiderrufen || (async () => {});
  const releasesLaden = deps.releasesLaden || (async () => []);
  const macZuIp = deps.macZuIp || (async () => null);
  const staLaden = deps.staLaden || (async () => null);
  const reservieren = deps.reservieren || (async () => ({ ok: false, grund: 'nicht verbunden' }));
  const reservierungLoesen = deps.reservierungLoesen || (async () => ({ ok: false, grund: 'nicht verbunden' }));
  const gatewayLaden = deps.gatewayLaden || (async () => null);
  // Neue VLANs ohne neue Anmeldung (Stefan 16.12.2026): Tunnel-APs, die hier freigegeben
  // sind, folgen der VLAN-Liste von wg-control (l2_alle). Erst nur der Testrouter.
  const vlansDynamisch = deps.vlansDynamisch || (() => false);
  // IPv6-Präfix von VLAN 9 kommt per Präfix-Delegation und kann wechseln: vom UniFi-Gateway lesen.
  // Ohne Antwort gilt das zuletzt gesehene, sonst der Standard aus lib/accesspoints.
  let praefixGemerkt = null;
  async function praefix6Holen() {
    try { const p = ap.praefix6AusGateway(await gatewayLaden()); if (p) praefixGemerkt = p; }
    catch (e) { console.error('[accesspoints] IPv6-Präfix:', e.message); }
    return praefixGemerkt;
  }
  const freigaben = async () => (speicher.freigaben ? speicher.freigaben() : new Set());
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

  /**
   * Fester Name und feste Adresse; einmal vergeben, bleiben sie. Der DNS-Eintrag wird bei jedem
   * Vergeben gesetzt; scheitert Cloudflare, steht es im Log und der nächste Abgleich versucht es neu.
   */
  async function verwaltungSichern(zeile) {
    if (!zeile) return zeile;
    let neu = zeile;
    if (!zeile.dns_name || !Number.isInteger(zeile.verwaltung_ip)) {
      const andere = await speicher.alle();
      let belegt = [];
      try { belegt = await belegtLaden(); } catch (e) {
        // Ohne Überblick keine Adresse vergeben: lieber später als doppelt.
        console.error('[accesspoints] belegte Adressen:', e.message);
        return zeile;
      }
      const nr = Number.isInteger(zeile.verwaltung_ip) ? zeile.verwaltung_ip : ap.freieEndziffer(belegt, andere);
      if (nr == null) { console.error('[accesspoints] kein freier Platz im Block für', zeile.name); return zeile; }
      neu = await speicher.aendern(zeile.id, { dns_name: zeile.dns_name || ap.dnsNameFuer(zeile, andere), verwaltung_ip: nr });
    }
    // DNS nur, wenn sich Name oder Adressen geändert haben (z. B. neues IPv6-Präfix).
    const v = ap.verwaltungBauen(neu, await praefix6Holen());
    if (v) {
      const soll = `${v.name} ${v.adresse.split('/')[0]} ${v.adresse6.split('/')[0]}`;
      if (neu.dns_stand !== soll) {
        try {
          const r = await dnsSetzen(v.name, v.adresse.split('/')[0], v.adresse6.split('/')[0]);
          if (r?.ok) neu = await speicher.aendern(neu.id, { dns_stand: soll });
          else console.error('[accesspoints] DNS', v.name, r?.grund || '');
        } catch (e) { console.error('[accesspoints] DNS', v.name, e.message); }
      }
    }
    return neu;
  }

  // Feste Adresse in UniFi auf die MAC des APs reservieren, damit DHCP sie nie einem anderen gibt,
  // auch wenn der AP gerade weg ist. Nur bei sicherer MAC (UniFi + Tunnel stimmen überein).
  async function reservierungSichern(zeile) {
    if (!zeile?.wg_peer_id || !Number.isInteger(zeile.verwaltung_ip)) return zeile;
    try {
      const sta = await staLaden();
      if (!sta) return zeile;
      const ip = `${ap.VERWALTUNG.netz4}.${zeile.verwaltung_ip}`;
      const an = sta.filter((c) => c.ip === ip);
      if (!an.length || (zeile.reserviert_mac && an.every((c) => String(c.mac).toLowerCase() === zeile.reserviert_mac))) return zeile;
      const l2 = await wgControl('GET', '/l2/geraete').catch(() => null);
      const mac = ap.reservierungsMac(zeile, sta, l2?.geraete);
      if (!mac || mac === zeile.reserviert_mac) return zeile;
      const r = await reservieren(mac, ip, zeile.dns_name || zeile.name);
      if (!r?.ok) { console.error('[accesspoints] Reservierung', zeile.name, r?.grund || ''); return zeile; }
      if (zeile.reserviert_mac) await reservierungLoesen(zeile.reserviert_mac, ip).catch((e) => console.error('[accesspoints] alte Reservierung', e.message));
      return await speicher.aendern(zeile.id, { reserviert_mac: mac });
    } catch (e) { console.error('[accesspoints] Reservierung', zeile.name, e.message); return zeile; }
  }

  /** Was das Gerät über sich meldet (Kopfzeilen), bereinigt. */
  function meldung(req) {
    const roh = (k) => String(req.headers[k] || '').trim();
    const kennung = roh('x-rosenweg-abbild').slice(0, 80);
    const board = roh('x-rosenweg-board');
    const bssids = roh('x-rosenweg-bssid').toLowerCase().split(',').map((s) => s.trim())
      .filter((s) => /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(s)).slice(0, 16);
    return {
      kennung: /^[\w .:+-]{1,80}$/.test(kennung) ? kennung : null,
      board: /^[a-z0-9,._-]{3,60}$/.test(board) ? board : null,
      bssids,
    };
  }

  /** Meldung speichern, Freigabe durch Vorkoster, «jetzt» zurücksetzen; -> {zeile, abbild}. */
  async function abbildAbgleich(req, zeile) {
    const m = meldung(req);
    const z = {};
    if (m.kennung && m.kennung !== zeile.abbild_kennung) { z.abbild_kennung = m.kennung; }
    if (m.kennung) z.abbild_gemeldet_am = new Date(jetzt());
    if (m.board && m.board !== zeile.board) z.board = m.board;
    if (m.bssids.length) z.bssids = m.bssids;
    let neu = Object.keys(z).length ? await speicher.aendern(zeile.id, z) : zeile;
    if (zeile.vorkoster && m.kennung && ap.ABBILD_MUSTER.test(m.kennung) && speicher.freigeben) {
      if (await speicher.freigeben(m.kennung, zeile.name, new Date(jetzt()))) {
        await vermerk(req, 'accesspoint-abbild-freigegeben', m.kennung, `Vorkoster ${zeile.name} lief damit 24 h ohne Unterbruch`);
      }
    }
    let releases = [];
    try { releases = await releasesLaden(); } catch (e) { console.error('[accesspoints] Releases:', e.message); }
    let abbild = ap.abbildWahl(neu, releases, await freigaben());
    if (neu.update_jetzt && abbild && m.kennung === abbild.kennung) {
      neu = await speicher.aendern(zeile.id, { update_jetzt: false });
      abbild = ap.abbildWahl(neu, releases, await freigaben());
    }
    // Hat das Gerät schon das gewünschte Abbild, gibt es nichts zu tun.
    if (abbild && m.kennung === abbild.kennung) abbild = null;
    return { zeile: neu, abbild };
  }

  // ── Telefon-App: an welchem Access Point hänge ich? ───────────────
  // Zuerst über die Adresse: Absender-IP -> MAC (UniFi) -> wg-control (gelernt auf dem VXLAN
  // eines Sondergeräts). Ohne Standort-Recht in der App. Schickt die App eine BSSID mit, gilt die auch.
  router.get('/meiner', auth, grenze('meiner', 120, (req) => req.user?.email || absenderIp(req)), async (req, res) => {
    try {
      const alle = await speicher.alle();
      let treffer = null;
      const mac = await macZuIp(absenderIp(req)).catch(() => null);
      if (mac) {
        const l2 = await wgControl('GET', '/l2/geraete').catch(() => null);
        const g = (l2?.geraete || []).find((x) => String(x.mac).toLowerCase() === String(mac).toLowerCase());
        if (g) treffer = alle.find((a) => a.wg_peer_id && a.wg_peer_id === g.peer_id && a.status === 'aktiv');
      }
      const bssid = String(req.query.bssid || '').toLowerCase();
      if (!treffer && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(bssid)) {
        treffer = alle.find((a) => a.status === 'aktiv' && Array.isArray(a.bssids) && a.bssids.includes(bssid));
      }
      if (!treffer || !treffer.dns_name) return res.status(404).json({ name: null });
      res.json({ name: treffer.dns_name });
    } catch (e) { fehler(res, e, 'meiner'); }
  });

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
          // Durch den Tunnel geht nur das Tunnelnetz selbst: der Hausverkehr läuft per VXLAN zu
          // 192.168.2.1. Ohne Angabe gäbe wg-control «alles» (0.0.0.0/0), das nimmt ein AP nie.
          peer = await wgControl('POST', '/peers', {
            name: ap.peerName(zeile), public_key: publicKey, vlans: 'alle', allowed_ips: ap.TUNNEL_NETZ,
            ...(vlansDynamisch(zeile) ? { l2_alle: true } : {}),
          });
        } catch (e) {
          console.error('[accesspoints] wg-control:', e.message);
          return res.status(502).json({ error: 'Der Tunnel konnte nicht angelegt werden. Bitte einen neuen Code holen.' });
        }
        netze = ap.netzeAusPeer(peer);
        const t = ap.tunnelAusConf(peer?.config);
        if (!peer?.id || !netze.length || !t || !t.dns || !t.erlaubt.length) {
          if (peer?.id) await peerWeg({ wg_peer_id: peer.id });
          console.error('[accesspoints] Antwort von wg-control unvollständig:', JSON.stringify({
            id: Boolean(peer?.id), netze: netze.length, tunnel: Boolean(t), dns: Boolean(t?.dns), erlaubt: t?.erlaubt?.length || 0 }));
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
      const mitVerwaltung = await verwaltungSichern(zeile);
      const stand = { ...mitVerwaltung, netze, tunnel };
      const praefix6 = await praefix6Holen();
      const vorgabe = ap.vorgabeBauen(stand, ppsk, { mitVorabSchluessel: true, vorabSchluessel: vorab, praefix6 });
      const ohneVorab = ap.vorgabeBauen(stand, ppsk, { praefix6 });
      await speicher.aendern(zeile.id, {
        status: 'aktiv', token_hash: ap.tokenHash(token), public_key: publicKey || null, wg_peer_id: peerId,
        netze, tunnel, vorgabe_hash: ap.vorgabeHash(ohneVorab), code_ablauf: null,
        angemeldet_am: new Date(jetzt()), letzter_abgleich_am: new Date(jetzt()), letzte_ip: absenderIp(req), gesperrt_am: null,
      });
      await vermerk(req, 'accesspoint-angemeldet', zeile.name,
        `${zeile.modus}, ${vorgabe.netze.length} Netze, ${vorgabe.ppsk.length} WLAN-Passwörter ausgeliefert, von ${absenderIp(req)}`);
      const nachher = { ...stand, ...(await speicher.nachId(zeile.id)) };
      const { abbild } = await abbildAbgleich(req, nachher);
      res.json({ token, vorgabe, abbild, https: await zertifikatFuer(nachher) });
    } catch (e) { fehler(res, e, 'anmelden'); }
  });

  // Tunnel-AP mit dynamischen VLANs: Netze frisch aus wg-control. Bei jedem Fehler bleibt
  // der gespeicherte Stand (nie mit leerer Liste antworten).
  async function netzeNachfuehren(zeile) {
    if (zeile.modus !== 'tunnel' || !zeile.wg_peer_id || !vlansDynamisch(zeile)) return zeile;
    try {
      const pfad = `/peers/${encodeURIComponent(zeile.wg_peer_id)}`;
      let peer = await wgControl('GET', pfad);
      if (peer?.id && peer.l2_alle !== true && Array.isArray(peer.l2_vlans)) {
        peer = await wgControl('PATCH', pfad, { l2_alle: true });
      }
      const netze = peer?.id ? ap.netzeAusPeer(peer) : [];
      if (!netze.length) return zeile;
      if (JSON.stringify(netze) === JSON.stringify(zeile.netze || [])) return zeile;
      await speicher.aendern(zeile.id, { netze });
      console.log(`[accesspoints] ${zeile.name}: Netze nachgefuehrt (${netze.length})`);
      return { ...zeile, netze };
    } catch (e) {
      console.warn('[accesspoints] Netze nachfuehren:', e.message);
      return zeile;
    }
  }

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
      const { zeile: gemeldet, abbild } = await abbildAbgleich(req, await reservierungSichern(await verwaltungSichern(await netzeNachfuehren(zeile))));
      const vorgabe = ap.vorgabeBauen(gemeldet, ppsk, { praefix6: await praefix6Holen() });
      if (!vorgabe.ppsk.length) return res.status(503).json({ error: 'Die WLAN-Passwörter sind im Moment nicht lesbar.' });
      const h = ap.vorgabeHash(vorgabe);
      const geaendert = h !== zeile.vorgabe_hash;
      await speicher.aendern(zeile.id, { letzter_abgleich_am: new Date(jetzt()), letzte_ip: absenderIp(req), vorgabe_hash: h });
      if (geaendert) {
        await vermerk(req, 'accesspoint-vorgabe-geaendert', zeile.name,
          `${vorgabe.netze.length} Netze, ${vorgabe.ppsk.length} WLAN-Passwörter neu ausgeliefert, an ${absenderIp(req)}`);
      }
      // Zertifikat neben der Vorgabe: eine Erneuerung ändert die Vorgabe nicht (kein WLAN-Umbau).
      res.json({ vorgabe, geaendert, abbild, https: await zertifikatFuer(gemeldet) });
    } catch (e) { fehler(res, e, 'vorgabe'); }
  });

  // ── Technik ──────────────────────────────────────────────────────
  router.get('/', technik, async (req, res) => {
    try {
      const accesspoints = (await speicher.alle()).map((z) => ap.fuerListe(z, jetzt()));
      let neuestes = null;
      try { neuestes = (await releasesLaden()).find((r) => ap.ABBILD_MUSTER.test(r.kennung))?.kennung || null; }
      catch (e) { console.error('[accesspoints] Releases:', e.message); }
      const laeufe = speicher.abbildStand ? await speicher.abbildStand() : [];
      res.json({ accesspoints, abbilder: { neuestes, laeufe, stabil_h: ap.FREIGABE_STABIL_MS / 3600e3 } });
    }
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
      const mitVerwaltung = await verwaltungSichern(zeile);
      res.status(201).json({ accesspoint: ap.fuerListe(mitVerwaltung, jetzt()), code: c.code, gueltig_bis: c.code_ablauf.toISOString() });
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

  router.patch('/:id', technik, async (req, res) => {
    try {
      const id = idAus(req);
      const zeile = id && await speicher.nachId(id);
      if (!zeile) return res.status(404).json({ error: 'Access Point nicht gefunden' });
      const z = {};
      if (req.body?.update_modus !== undefined) {
        if (!['auto', 'halten'].includes(req.body.update_modus)) return res.status(400).json({ error: 'update_modus: «auto» oder «halten»' });
        z.update_modus = req.body.update_modus;
      }
      if (req.body?.vorkoster !== undefined) z.vorkoster = req.body.vorkoster === true;
      if (!Object.keys(z).length) return res.status(400).json({ error: 'Nichts zu ändern' });
      const neu = await speicher.aendern(id, z);
      await vermerk(req, 'accesspoint-update-einstellung', zeile.name, JSON.stringify(z));
      res.json({ accesspoint: ap.fuerListe(neu, jetzt()) });
    } catch (e) { fehler(res, e, 'aendern'); }
  });

  router.post('/:id/aktualisieren', technik, async (req, res) => {
    try {
      const id = idAus(req);
      const zeile = id && await speicher.nachId(id);
      if (!zeile) return res.status(404).json({ error: 'Access Point nicht gefunden' });
      const neu = await speicher.aendern(id, { update_jetzt: true });
      await vermerk(req, 'accesspoint-aktualisieren', zeile.name, 'beim nächsten Abgleich statt nachts');
      res.json({ accesspoint: ap.fuerListe(neu, jetzt()), hinweis: 'Das Gerät holt das Abbild beim nächsten Abgleich.' });
    } catch (e) { fehler(res, e, 'aktualisieren'); }
  });

  async function sperren(req, zeile) {
    const tunnelWeg = await peerWeg(zeile);
    const neu = await speicher.aendern(zeile.id, {
      status: 'gesperrt', token_hash: null, code_hash: null, code_ablauf: null, gesperrt_am: new Date(jetzt()),
      wg_peer_id: tunnelWeg ? null : zeile.wg_peer_id,
    });
    // Das Token ist schon ungültig; ein Fehler beim Widerruf hält das Sperren nicht auf.
    try { await zertifikatWiderrufen(zeile); } catch (e) { console.error('[accesspoints] Zertifikat widerrufen:', e.message); }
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
      if (zeile.reserviert_mac) {
        try { const r = await reservierungLoesen(zeile.reserviert_mac, Number.isInteger(zeile.verwaltung_ip) ? `${ap.VERWALTUNG.netz4}.${zeile.verwaltung_ip}` : null); if (!r?.ok) console.error('[accesspoints] Reservierung weg', zeile.name, r?.grund || ''); }
        catch (e) { console.error('[accesspoints] Reservierung weg', zeile.name, e.message); }
      }
      if (zeile.dns_name) {
        try { const r = await dnsLoeschen(zeile.dns_name); if (!r?.ok) console.error('[accesspoints] DNS weg', zeile.dns_name, r?.grund || ''); }
        catch (e) { console.error('[accesspoints] DNS weg', zeile.dns_name, e.message); }
      }
      await vermerk(req, 'accesspoint-entfernt', zeile.name, 'Token ungültig, Tunnel entfernt, Eintrag gelöscht');
      res.json({ ok: true });
    } catch (e) { fehler(res, e, 'entfernen'); }
  });

  return router;
}

module.exports = { accesspointsRouter, pgSpeicher, SQL_TABELLE };
