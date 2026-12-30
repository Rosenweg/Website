// ─── Karten-Anmeldung an den Stationen (Entscheid Stefan 30.12.2026) ────────
//
// Karte an den Leser einer Station -> die Person ist angemeldet. Die Station
// schickt Karten-UID und CSR mit ihrem Stationstoken; hier werden Karte (live in
// UniFi Access) und Konto geprüft, dann stellt die Ausgabestelle auf den DCs
// (ad-dc/karten-ausweis) ein Zertifikat für fünf Minuten aus. Damit holt die
// Station ihr Kerberos-Ticket. Kein Passwort wird gelesen oder gesetzt.
//
// Ohne KARTEN_AUSWEIS_SECRET ist die Funktion aus (Notausschalter).
const crypto = require('crypto');
const ak = require('./appkarte');

const ROLLEN = new Set(['desktop', 'laptop']);
// Ein Ticket lebt höchstens sieben Tage (erneuerbar); so lange gilt ein Eintrag als offen
const OFFEN_TAGE = 7;
const secret = () => process.env.KARTEN_AUSWEIS_SECRET || '';
const adressen = () => (process.env.KARTEN_AUSWEIS_URLS || 'http://100.64.2.30:8447,http://100.64.2.57:8447')
  .split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);

const eingerichtet = () => secret().length >= 32;

/** body {uid, csr} -> { ok:true, uid, csr } | { ok:false } */
function anfragePruefen(body) {
  const uid = ak.kartenUid(body?.uid);
  const csr = body?.csr;
  if (!uid || typeof csr !== 'string' || csr.length > 6000
    || !/^-----BEGIN CERTIFICATE REQUEST-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE REQUEST-----\n?$/.test(csr)) return { ok: false };
  return { ok: true, uid, csr };
}

const antwortGueltig = (j) => !!j && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(j.benutzer || '')
  && [j.zertifikat, j.ca].every(p => typeof p === 'string' && p.startsWith('-----BEGIN CERTIFICATE-----'));

/**
 * Zertifikat holen: erster DC, bei Störung der zweite. Eine Absage (403) gilt,
 * sonst fragte man nach jeder abgelehnten Person doppelt. Wirft nie.
 * -> { ok:true, benutzer, zertifikat, ca } | { ok:false, grund, stoerung }
 */
async function ausweisHolen({ email, csr, station }, { fetchImpl = fetch, timeoutMs = 6000 } = {}) {
  let grund = 'nicht-erreichbar';
  for (const url of adressen()) {
    const rumpf = JSON.stringify({ email, csr, station, zeit: Date.now() / 1000, nonce: crypto.randomBytes(16).toString('hex') });
    try {
      const r = await fetchImpl(`${url}/ausweis`, {
        method: 'POST', body: rumpf, signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', 'X-Signatur': crypto.createHmac('sha256', secret()).update(rumpf).digest('hex') },
      });
      const j = await r.json().catch(() => null);
      if (r.ok && antwortGueltig(j)) return { ok: true, benutzer: j.benutzer, zertifikat: j.zertifikat, ca: j.ca };
      grund = String(j?.grund || `http-${r.status}`).slice(0, 40);
      // Uhr, Unterschrift, Adresse und Bremse betreffen diesen DC, nicht die Person
      if (r.status === 403 && !['zeit', 'signatur', 'adresse', 'gebremst'].includes(grund)) return { ok: false, grund, stoerung: false };
    } catch (e) { grund = e?.name === 'TimeoutError' ? 'zeitueberschreitung' : 'nicht-erreichbar'; }
    console.warn(`[stations-karte] Ausgabestelle ${url}: ${grund}`);
  }
  return { ok: false, grund, stoerung: true };
}

function erstelle({ pool, karteNachschlagen, kartenProtokollieren, absenderIp, holen = ausweisHolen }) {
  let bereit = null;
  const tabellen = () => (bereit ??= pool.query(`
    CREATE TABLE IF NOT EXISTS station_karten_anmeldungen (
      id BIGSERIAL PRIMARY KEY, station_id TEXT NOT NULL, benutzer TEXT NOT NULL, email TEXT NOT NULL,
      access_karten_token TEXT, karte_anzeige TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      entzogen_at TIMESTAMPTZ, entzogen_grund TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ska_station ON station_karten_anmeldungen(station_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_ska_karte ON station_karten_anmeldungen(access_karten_token) WHERE entzogen_at IS NULL;
    CREATE TABLE IF NOT EXISTS station_karten_versuche (
      id BIGSERIAL PRIMARY KEY, station_id TEXT NOT NULL, uid_hash TEXT NOT NULL,
      erfolg BOOLEAN NOT NULL, grund TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_skv_zeit ON station_karten_versuche(created_at);
  `).catch(e => { bereit = null; throw e; }));

  async function versuch(station, uidHash, erfolg, grund) {
    await pool.query('INSERT INTO station_karten_versuche (station_id, uid_hash, erfolg, grund) VALUES ($1,$2,$3,$4)',
      [station, uidHash, erfolg, grund]);
    if (Math.random() < 0.02) {
      pool.query("DELETE FROM station_karten_versuche WHERE created_at < NOW() - INTERVAL '90 days'").catch(() => {});
      pool.query("DELETE FROM station_karten_anmeldungen WHERE created_at < NOW() - INTERVAL '90 days'").catch(() => {});
    }
  }

  // Eigene Zählung, nicht die der Apps: Stationen im Haus teilen sich eine Absender-IP.
  // Je Station statt je IP, sonst dieselben Grenzen (lib/appkarte.js).
  async function gebremst(station, uidHash) {
    const z = (await pool.query(`
      SELECT COUNT(*) FILTER (WHERE NOT erfolg AND station_id = $1) AS geraet, COUNT(*) FILTER (WHERE station_id = $1) AS alle,
             COUNT(*) FILTER (WHERE NOT erfolg AND uid_hash = $2) AS uid, COUNT(*) FILTER (WHERE NOT erfolg) AS global
        FROM station_karten_versuche
       WHERE created_at > NOW() - make_interval(mins => $3::int) AND grund IS DISTINCT FROM 'stoerung'
         AND (grund IS NULL OR grund NOT LIKE 'gebremst%')`, [station, uidHash, ak.GRENZEN.fensterMin])).rows[0] || {};
    return ak.gebremst({ geraetFehl: +z.geraet, ipAlle: +z.alle, uidFehl: +z.uid, globalFehl: +z.global });
  }

  /** POST /api/stations/:id/karte (nach stationAuth) */
  async function anmelden(req, res) {
    res.set('Cache-Control', 'no-store');
    const st = req.station;
    if (!eingerichtet()) return res.status(503).json({ error: 'Die Karten-Anmeldung ist nicht eingeschaltet.', grund: 'aus' });
    if (!ROLLEN.has(st.role)) return res.status(403).json({ error: 'Für dieses Gerät nicht vorgesehen.', grund: 'rolle' });
    const p = anfragePruefen(req.body);
    if (!p.ok) return res.status(400).json({ error: 'Karte nicht lesbar', grund: 'anfrage' });
    const uidHash = ak.hash(p.uid);
    const stoerung = () => res.status(502).json({ error: 'Die Kartenprüfung ist gerade nicht erreichbar.', grund: 'stoerung' });
    try {
      await tabellen();
      const bremse = await gebremst(st.id, uidHash);
      if (bremse) {
        await versuch(st.id, uidHash, false, `gebremst:${bremse}`);
        return res.status(429).json({ error: 'Zu viele Versuche. Bitte in einer Viertelstunde nochmals.', grund: 'gebremst' });
      }
      let n;
      try { n = await karteNachschlagen(p.uid); } catch (e) {
        console.error('[stations-karte] Kartenprüfung:', e.message);
        await versuch(st.id, uidHash, false, 'stoerung');
        return stoerung();
      }
      const person = n.assigned ? n.person : null;
      const anzeige = n.display_id || p.uid.slice(-6);
      let grund = !n.found ? 'unbekannt' : !n.assigned ? 'gesperrt' : !person?.email ? 'ohne-person' : null;
      let konto = null;
      if (!grund) {
        konto = (await pool.query('SELECT email, active FROM users WHERE LOWER(email) = $1 ORDER BY id LIMIT 1',
          [person.email.toLowerCase()])).rows[0];
        grund = !konto ? 'kein-konto' : konto.active === false ? 'konto-inaktiv' : null;
      }
      const email = konto ? String(konto.email).toLowerCase() : person?.email;
      let a = null;
      if (!grund) {
        a = await holen({ email, csr: p.csr, station: st.id });
        if (!a.ok) grund = a.stoerung ? 'stoerung' : `ad:${a.grund}`;
      }
      const protokoll = (erfolg, detail) => kartenProtokollieren('stations-anmeldung', { displayId: anzeige, email, name: person?.name,
        durch: `Station ${st.id} (${absenderIp(req)})`, erfolg, detail });
      if (grund) {
        await versuch(st.id, uidHash, false, grund);
        await protokoll(false, grund === 'stoerung' ? `stoerung: ${a.grund}` : grund);
        if (grund === 'stoerung') return stoerung();
        // Nach aussen immer dieselbe Antwort: sie soll nicht verraten, ob es die Karte gibt
        return res.status(403).json({ error: 'Diese Karte ist nicht bekannt oder gesperrt.', grund: 'abgelehnt' });
      }
      // Zuerst eintragen, dann ausliefern: ohne Eintrag erreichte ein Kartenentzug die Station nicht
      await pool.query(`INSERT INTO station_karten_anmeldungen (station_id, benutzer, email, access_karten_token, karte_anzeige)
                        VALUES ($1,$2,$3,$4,$5)`, [st.id, a.benutzer, email, n.karte?.token || null, n.display_id || null]);
      await versuch(st.id, uidHash, true, 'ok');
      await protokoll(true, `Konto ${a.benutzer}`);
      return res.json({ ok: true, benutzer: a.benutzer, name: person.name || a.benutzer, zertifikat: a.zertifikat, ca: a.ca });
    } catch (e) {
      console.error('[stations-karte] anmelden:', e.message);
      return res.status(500).json({ error: 'Anmelden fehlgeschlagen', grund: 'stoerung' });
    }
  }

  /** Karte entzogen: ihre Anmeldungen markieren; die Stationen erfahren es mit dem Lebenszeichen. -> Anzahl */
  async function karteEntzogen({ token, anzeige } = {}, grund = 'karte entzogen') {
    if (!token && !anzeige) return 0;
    await tabellen();
    const r = await pool.query(`UPDATE station_karten_anmeldungen SET entzogen_at = NOW(), entzogen_grund = $3
        WHERE entzogen_at IS NULL AND (access_karten_token = $1 OR (access_karten_token IS NULL AND karte_anzeige = $2))`,
      [token ? String(token) : null, anzeige ? String(anzeige) : null, String(grund).slice(0, 200)]);
    if (r.rowCount) console.log(`[stations-karte] ${grund}: ${r.rowCount} Stations-Anmeldung(en) entzogen`);
    return r.rowCount || 0;
  }

  /**
   * Wessen Karten-Sitzung auf dieser Station muss weg? Nur wenn die JÜNGSTE
   * Karten-Anmeldung der Person dort entzogen ist: mit einer neuen Karte gilt es nicht mehr.
   * -> [{ benutzer, seit }] seit = Epoch-Sekunden der Anmeldung
   */
  async function entzogeneBenutzer(stationId) {
    if (!eingerichtet()) return [];
    await tabellen();
    const r = await pool.query(`SELECT benutzer, EXTRACT(EPOCH FROM created_at)::bigint AS seit FROM (
        SELECT DISTINCT ON (benutzer) benutzer, created_at, entzogen_at FROM station_karten_anmeldungen
         WHERE station_id = $1 AND created_at > NOW() - make_interval(days => $2::int)
         ORDER BY benutzer, created_at DESC, id DESC) j WHERE entzogen_at IS NOT NULL`, [stationId, OFFEN_TAGE]);
    return r.rows.map(z => ({ benutzer: z.benutzer, seit: Number(z.seit) }));
  }

  return { anmelden, karteEntzogen, entzogeneBenutzer };
}

module.exports = { erstelle, eingerichtet, anfragePruefen, ausweisHolen, ROLLEN };
