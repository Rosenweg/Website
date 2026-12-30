// ─── Karten-Anmeldung an den Stationen (Entscheid Stefan 30.12.2026) ────────
//
// Karte an den Leser einer Station -> die Person ist angemeldet. Die Station
// schickt Karten-UID und CSR mit ihrem Stationstoken; hier werden Karte (live in
// UniFi Access) und Konto geprüft, dann stellt die Ausgabestelle auf den DCs
// (ad-dc/karten-ausweis) ein Zertifikat für fünf Minuten aus. Damit holt die
// Station ihr Kerberos-Ticket. Kein Passwort wird gelesen oder gesetzt.
//
// Ohne KARTEN_AUSWEIS_SECRET werden keine Zertifikate mehr geholt (Notausschalter);
// der Entzug laufender Sitzungen wirkt weiter.
const crypto = require('crypto');
const ak = require('./appkarte');

const ROLLEN = new Set(['desktop', 'laptop']);
// Ein Ticket lebt höchstens sieben Tage (erneuerbar); so lange gilt ein Eintrag als offen
const OFFEN_TAGE = 7;
// So oft wird die Karte hinter einer offenen Anmeldung live nachgesehen (mit dem Lebenszeichen)
const NACHSEHEN_MIN = 10;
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

const mac = (text) => crypto.createHmac('sha256', secret()).update(text).digest('hex');
const unterschriftGleich = (a, b) => /^[0-9a-f]{64}$/.test(a || '')
  && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const antwortGueltig = (j) => !!j && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(j.benutzer || '')
  && typeof j.zertifikat === 'string' && j.zertifikat.startsWith('-----BEGIN CERTIFICATE-----');

/**
 * Zertifikat holen: erster DC, bei Störung der zweite. Eine Absage (403) gilt,
 * sonst fragte man nach jeder abgelehnten Person doppelt. Wirft nie.
 * Die Antwort zählt nur mit gültiger Unterschrift über unsere Nonce.
 * -> { ok:true, benutzer, zertifikat } | { ok:false, grund, stoerung }
 */
async function ausweisHolen({ email, csr, station }, { fetchImpl = fetch, timeoutMs = 6000 } = {}) {
  let grund = 'nicht-erreichbar';
  for (const url of adressen()) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const rumpf = JSON.stringify({ email, csr, station, zeit: Date.now() / 1000, nonce });
    try {
      const r = await fetchImpl(`${url}/ausweis`, {
        method: 'POST', body: rumpf, signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', 'X-Signatur': mac(rumpf) },
      });
      const text = await r.text();
      let j = null;
      try { j = JSON.parse(text); } catch { /* kein JSON */ }
      const echt = unterschriftGleich(r.headers.get('x-signatur'), mac(`${nonce}.${text}`));
      if (r.ok && !echt) grund = 'antwort-ohne-unterschrift';
      else if (r.ok && antwortGueltig(j)) return { ok: true, benutzer: j.benutzer, zertifikat: j.zertifikat };
      else grund = String(j?.grund || `http-${r.status}`).slice(0, 40);
      // Uhr, Unterschrift, Adresse und Bremse betreffen diesen DC, nicht die Person
      if (r.status === 403 && echt && !['zeit', 'signatur', 'adresse', 'gebremst'].includes(grund)) return { ok: false, grund, stoerung: false };
    } catch (e) { grund = e?.name === 'TimeoutError' ? 'zeitueberschreitung' : 'nicht-erreichbar'; }
    console.warn(`[stations-karte] Ausgabestelle ${url}: ${grund}`);
  }
  return { ok: false, grund, stoerung: true };
}

function erstelle({ pool, karteNachschlagen, accessKarteLive, accessKartenBesitzerId, kartenProtokollieren, absenderIp, holen = ausweisHolen }) {
  let bereit = null;
  const tabellen = () => (bereit ??= pool.query(`
    CREATE TABLE IF NOT EXISTS station_karten_anmeldungen (
      id BIGSERIAL PRIMARY KEY, station_id TEXT NOT NULL, benutzer TEXT NOT NULL, email TEXT NOT NULL,
      access_karten_token TEXT, karte_anzeige TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      access_user_id TEXT, geprueft_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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

  const karteGilt = (k, besitzer) => !!k && String(k.status || '').toLowerCase() === 'assigned'
    && !!besitzer && String(accessKartenBesitzerId(k) || '') === String(besitzer);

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
    // Gesperrte Stationen weist schon stationAuth ab; hier nochmals, damit es nicht an einer Stelle hängt
    if (st.status === 'gesperrt') return res.status(403).json({ error: 'Diese Station ist gesperrt.', grund: 'station-gesperrt' });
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
      // Zuerst eintragen, dann die Karte nochmals live ansehen, dann ausliefern. So trifft ein
      // Entzug währenddessen entweder den Eintrag oder diese zweite Prüfung, nie keins von beiden.
      const id = (await pool.query(`INSERT INTO station_karten_anmeldungen
          (station_id, benutzer, email, access_karten_token, karte_anzeige, access_user_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [st.id, a.benutzer, email, n.karte?.token || null, n.display_id || null, accessKartenBesitzerId(n.karte)])).rows[0].id;
      let nochGueltig = null;
      try { nochGueltig = karteGilt(await accessKarteLive(n.karte.token), accessKartenBesitzerId(n.karte)); } catch (e) {
        console.error('[stations-karte] zweite Kartenprüfung:', e.message);
      }
      const offen = (await pool.query(`SELECT 1 FROM station_karten_anmeldungen a JOIN stations s ON s.id = a.station_id
          WHERE a.id = $1 AND a.entzogen_at IS NULL AND s.revoked_at IS NULL AND s.status <> 'gesperrt'`, [id])).rows.length > 0;
      if (!nochGueltig || !offen) {
        await pool.query('DELETE FROM station_karten_anmeldungen WHERE id = $1', [id]);
        const wieso = nochGueltig === null ? 'stoerung' : 'waehrenddessen-entzogen';
        await versuch(st.id, uidHash, false, wieso);
        await protokoll(false, wieso);
        if (nochGueltig === null) return stoerung();
        return res.status(403).json({ error: 'Diese Karte ist nicht bekannt oder gesperrt.', grund: 'abgelehnt' });
      }
      await versuch(st.id, uidHash, true, 'ok');
      await protokoll(true, `Konto ${a.benutzer}`);
      // anmeldung: Kennung, mit der die Station einen späteren Entzug genau zuordnet
      return res.json({ ok: true, anmeldung: String(id), benutzer: a.benutzer, name: person.name || a.benutzer, zertifikat: a.zertifikat });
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
   * Karten hinter offenen Anmeldungen live prüfen: direkt in UniFi Access entzogene Karten und
   * gesperrte Konten meldet uns niemand. Access nicht erreichbar heisst unbekannt, nicht entzogen.
   */
  async function nachsehen(stationId) {
    const faellig = (await pool.query(`UPDATE station_karten_anmeldungen SET geprueft_at = NOW()
        WHERE station_id = $1 AND entzogen_at IS NULL AND created_at > NOW() - make_interval(days => $2::int)
          AND geprueft_at < NOW() - make_interval(mins => $3::int)
        RETURNING id, email, access_karten_token, access_user_id`, [stationId, OFFEN_TAGE, NACHSEHEN_MIN])).rows;
    const karten = new Map();
    for (const z of faellig) {
      let grund = null;
      const u = (await pool.query('SELECT active FROM users WHERE LOWER(email) = $1 ORDER BY id LIMIT 1', [z.email])).rows[0];
      if (!u || u.active === false) grund = 'Konto gesperrt';
      else if (z.access_karten_token) {
        try {
          if (!karten.has(z.access_karten_token)) karten.set(z.access_karten_token, await accessKarteLive(z.access_karten_token));
          if (!karteGilt(karten.get(z.access_karten_token), z.access_user_id)) grund = 'Karte in UniFi Access entzogen';
        } catch (e) { console.warn('[stations-karte] Nachsehen, Access:', e.message); }
      }
      if (grund) {
        await pool.query('UPDATE station_karten_anmeldungen SET entzogen_at = NOW(), entzogen_grund = $2 WHERE id = $1 AND entzogen_at IS NULL', [z.id, grund]);
        console.log(`[stations-karte] Station ${stationId}: ${grund}`);
      }
    }
  }

  /**
   * Wessen Karten-Sitzung auf dieser Station muss weg? Nur wenn die JÜNGSTE
   * Karten-Anmeldung der Person dort entzogen ist: mit einer neuen Karte gilt es nicht mehr.
   * -> [{ benutzer, anmeldung }]
   */
  async function entzogeneBenutzer(stationId) {
    await tabellen();
    // Im Hintergrund: das Ergebnis reist mit dem nächsten Lebenszeichen, dieses wartet nicht auf Access
    nachsehen(stationId).catch(e => console.error('[stations-karte] Nachsehen:', e.message));
    const r = await pool.query(`SELECT benutzer, id::text AS anmeldung FROM (
        SELECT DISTINCT ON (benutzer) id, benutzer, created_at, entzogen_at FROM station_karten_anmeldungen
         WHERE station_id = $1 AND created_at > NOW() - make_interval(days => $2::int)
         ORDER BY benutzer, created_at DESC, id DESC) j WHERE entzogen_at IS NOT NULL`, [stationId, OFFEN_TAGE]);
    return r.rows.map(z => ({ benutzer: z.benutzer, anmeldung: z.anmeldung }));
  }

  return { anmelden, karteEntzogen, entzogeneBenutzer, nachsehen };
}

module.exports = { erstelle, eingerichtet, anfragePruefen, ausweisHolen, ROLLEN };
