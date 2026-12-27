// Meldungen an die Gruppe Technik im Rosenweg Messenger (Entscheid Stefan 27.12.2026: zweiter
// Kanal neben WhatsApp). Gegenstück: message-store/system.js im Repo rosenweg-messenger.
//
// Jede Meldung steht zuerst in messenger_meldungen und geht dann sofort hinaus. Scheitert das,
// versucht es der Lauf alle 30 s erneut, höchstens MAX_ALTER_H lang (wie die WhatsApp-Outbox:
// eine Flut veralteter Alarme nach einem Ausfall hilft niemandem).
// Die Kennung wird je Meldung einmal gewürfelt; der message-store nimmt dieselbe nur einmal an,
// darum ergibt Wiederholen nie eine zweite Nachricht.
//
// Schlüssel (schluessel) = fester Name eines Vorgangs, z. B. "zaehler:r9-haupt". Bei der
// Entwarnung nimmt erledigt(schluessel) alle offenen Meldungen dazu zurück; sie verschwinden
// still. Eine neue Meldung zum selben Schlüssel (Erinnerung) ersetzt nach ihrer Zustellung die
// früheren. Rauch, Gas und Wasser bekommen nie einen Schlüssel.
//
// Aus, solange MESSENGER_SYSTEM_URL oder MESSENGER_SERVICE_SECRET fehlt.
const crypto = require('crypto');

const KONTEXT = 'rosenweg-messenger-system-v1';
const MAX_ALTER_H = 6;
const TEXT_MAX = 3500;
const LAUF_MS = 30 * 1000;
const VERSPAETET_MS = 10 * 60 * 1000;

// Antworten, die jede Meldung träfen (Schlüssel falsch, Weg oder Dienst weg): Lauf abbrechen.
// Alles andere, z. B. 500, kann an dieser einen Meldung liegen und hält die übrigen nicht auf.
const TRIFFT_ALLE = new Set([401, 403, 404, 408, 429, 502, 503, 504]);

const b64u = (x) => Buffer.from(x).toString('base64url');

/** Unterschriebener Auftrag (JWT HS256, 60 s). Der Schlüssel ist abgeleitet, nie das Geheimnis selbst. */
function auftragToken(inhalt, serviceSecret, jetztSek = Math.floor(Date.now() / 1000)) {
  const schluessel = crypto.createHmac('sha256', String(serviceSecret)).update(KONTEXT).digest();
  const kopf = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const rumpf = b64u(JSON.stringify({
    ...inhalt, iss: 'rosenweg-api', aud: 'rosenweg-messenger-system', iat: jetztSek, exp: jetztSek + 60,
  }));
  return `${kopf}.${rumpf}.${crypto.createHmac('sha256', schluessel).update(`${kopf}.${rumpf}`).digest('base64url')}`;
}

/** WhatsApp-Auszeichnung (*fett*, `Code`) weg: der Messenger zeigt reinen Text. */
function ohneWhatsappFormat(text) {
  return String(text || '')
    .replace(/(^|[\s(„«])\*([^*\n]+)\*(?=$|[\s.,:;!?)“»·])/gm, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1');
}

function erstelle({ pool, url, serviceSecret, holen = fetch, jetzt = () => Date.now(), log = console }) {
  const basis = String(url || '').replace(/\/+$/, '');
  const aktiv = !!(basis && serviceSecret);
  let schema = null;
  let laeuft = null;
  let nochmal = false;
  let wegSeit = null;       // Date: seit wann /healthz nicht gut ist
  let allgemeinSeit = null; // Date: seit wann das Senden so scheitert, dass es jede Meldung trifft

  function bereit() {
    if (!schema) {
      schema = pool.query(`
        CREATE TABLE IF NOT EXISTS messenger_meldungen (
          nr              BIGSERIAL PRIMARY KEY,
          id              UUID NOT NULL UNIQUE,
          text            TEXT,                      -- nur bis zur Zustellung, danach NULL
          schluessel      TEXT,
          source_type     TEXT,
          status          TEXT NOT NULL DEFAULT 'wartet', -- wartet | gesendet | verworfen
          versuche        INTEGER NOT NULL DEFAULT 0,
          fehler          TEXT,
          erstellt_am     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          gesendet_am     TIMESTAMPTZ,
          erledigt_am     TIMESTAMPTZ,               -- Entwarnung: soll zurückgenommen werden
          zurueck_am      TIMESTAMPTZ                -- im Messenger zurückgenommen
        );
        -- letzte Ablehnung betraf nur diese Meldung; bei 'verworfen': noch darauf hinzuweisen
        ALTER TABLE messenger_meldungen ADD COLUMN IF NOT EXISTS einzeln BOOLEAN NOT NULL DEFAULT false;
        CREATE INDEX IF NOT EXISTS idx_messenger_meldungen_offen ON messenger_meldungen (nr) WHERE status = 'wartet';
        CREATE INDEX IF NOT EXISTS idx_messenger_meldungen_schluessel ON messenger_meldungen (schluessel) WHERE erledigt_am IS NULL;
      `).catch((e) => { schema = null; throw e; });
    }
    return schema;
  }

  // -> { ok } | { ok:false, abgelehnt, nurDiese, fehler }. abgelehnt = Inhalt ungültig, Wiederholen
  // sinnlos; nurDiese = später erneut versuchen, die anderen trotzdem senden.
  async function schicken(inhalt) {
    let fehler;
    try {
      const r = await holen(`${basis}/intern/system`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: auftragToken(inhalt, serviceSecret, Math.floor(jetzt() / 1000)) }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const j = await r.json().catch(() => null);
      if (r.ok && j?.ok === true) { allgemeinSeit = null; return { ok: true }; }
      // Der Store hat den Auftrag geprüft: Weg und Schlüssel stimmen
      if (!r.ok && !TRIFFT_ALLE.has(r.status)) allgemeinSeit = null;
      if (r.status === 400) return { ok: false, abgelehnt: true, fehler: `HTTP 400 ${j?.error || ''}`.trim() };
      fehler = `HTTP ${r.status} ${j?.error || ''}`.trim();
      if (!r.ok && !TRIFFT_ALLE.has(r.status)) return { ok: false, nurDiese: true, fehler };
    } catch (e) { fehler = e.message; }
    if (!allgemeinSeit) allgemeinSeit = new Date(jetzt());
    return { ok: false, fehler };
  }

  async function einLauf() {
    await bereit();
    const alt = await pool.query(
      `UPDATE messenger_meldungen SET status = 'verworfen', text = NULL, fehler = COALESCE(fehler, '') || ' (zu alt)'
        WHERE status = 'wartet' AND erstellt_am < NOW() - make_interval(hours => $1::int)`, [MAX_ALTER_H]);
    if (alt.rowCount) log.warn(`[messenger-system] ${alt.rowCount} Meldung(en) nach ${MAX_ALTER_H} h verworfen`);

    const offen = await pool.query(
      `SELECT id FROM messenger_meldungen WHERE status = 'wartet' AND erledigt_am IS NULL ORDER BY nr LIMIT 50`);
    for (const { id } of offen.rows) {
      // Versuch VOR dem Senden zählen: kommt die Entwarnung dazwischen, weiss erledigt(),
      // dass die Meldung schon draussen sein kann.
      const r = await pool.query(
        `UPDATE messenger_meldungen SET versuche = versuche + 1
          WHERE id = $1 AND status = 'wartet' AND erledigt_am IS NULL RETURNING text, erstellt_am`, [id]);
      const m = r.rows[0];
      if (!m) continue;
      const seit = new Date(m.erstellt_am);
      const vorspann = jetzt() - seit.getTime() > VERSPAETET_MS
        ? `(verspätet, Meldung von ${seit.toLocaleTimeString('de-CH', { timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit' })})\n` : '';
      const a = await schicken({ art: 'melden', id, text: vorspann + m.text });
      if (a.ok) {
        // Zugestellt; frühere Meldungen zum selben Vorgang sind damit ersetzt (Rücknahme unten)
        await pool.query(
          `WITH neu AS (UPDATE messenger_meldungen SET status = 'gesendet', gesendet_am = NOW(), text = NULL, fehler = NULL
                         WHERE id = $1 RETURNING nr, schluessel)
           UPDATE messenger_meldungen a SET erledigt_am = NOW(),
                  status = CASE WHEN a.versuche = 0 THEN 'verworfen' ELSE a.status END,
                  text = CASE WHEN a.versuche = 0 THEN NULL ELSE a.text END
             FROM neu WHERE a.schluessel = neu.schluessel AND a.nr < neu.nr AND a.erledigt_am IS NULL`, [id]);
        continue;
      }
      log.warn(`[messenger-system] Meldung ${id}: ${a.fehler}`);
      await pool.query(
        `UPDATE messenger_meldungen SET fehler = $2, status = CASE WHEN $3 THEN 'verworfen' ELSE status END,
                text = CASE WHEN $3 THEN NULL ELSE text END, einzeln = $4 WHERE id = $1`,
        [id, String(a.fehler).slice(0, 300), !!a.abgelehnt, !!(a.abgelehnt || a.nurDiese)]);
      if (!a.abgelehnt && !a.nurDiese) return; // trifft alle: nächster Lauf
    }

    const weg = await pool.query(
      `SELECT id FROM messenger_meldungen
        WHERE erledigt_am IS NOT NULL AND zurueck_am IS NULL AND versuche > 0 ORDER BY nr LIMIT 200`);
    if (weg.rows.length) {
      const ids = weg.rows.map((x) => x.id);
      const a = await schicken({ art: 'zuruecknehmen', ids });
      if (a.ok) {
        await pool.query(`UPDATE messenger_meldungen SET zurueck_am = NOW(), text = NULL,
                                 status = CASE WHEN status = 'wartet' THEN 'verworfen' ELSE status END
                           WHERE id = ANY($1::uuid[])`, [ids]);
      } else log.warn(`[messenger-system] Zurücknehmen: ${a.fehler}`);
    }

    // Aufräumen. Offene Vorgänge (Schlüssel ohne Entwarnung) bleiben, sonst liesse sich ihre
    // Meldung später nicht mehr zurücknehmen.
    await pool.query(
      `DELETE FROM messenger_meldungen WHERE erstellt_am < NOW() - INTERVAL '30 days'
         AND status <> 'wartet' AND (schluessel IS NULL OR zurueck_am IS NOT NULL OR versuche = 0)`);
  }

  /** Alles Offene senden. Nie zwei Läufe zugleich; wer während eines Laufs ruft, löst einen weiteren aus. */
  function lauf() {
    if (!aktiv) return Promise.resolve();
    if (laeuft) { nochmal = true; return laeuft; }
    laeuft = (async () => {
      do { nochmal = false; await einLauf(); } while (nochmal);
    })().catch((e) => log.warn('[messenger-system]', e.message)).finally(() => { laeuft = null; });
    return laeuft;
  }

  /** Meldung einreihen und gleich losschicken (ohne darauf zu warten). -> angenommen? Wirft nie. */
  async function melden({ text, sourceType = null, schluessel = null }) {
    if (!aktiv) return false;
    const rein = ohneWhatsappFormat(text).slice(0, TEXT_MAX);
    if (!rein.trim()) return false;
    try {
      await bereit();
      await pool.query(
        'INSERT INTO messenger_meldungen (id, text, schluessel, source_type) VALUES ($1, $2, $3, $4)',
        [crypto.randomUUID(), rein, schluessel, sourceType]);
    } catch (e) {
      // Datenbank weg: wenigstens ein direkter Versuch, ohne Nachsenden
      log.warn('[messenger-system] einreihen:', e.message);
      return (await schicken({ art: 'melden', id: crypto.randomUUID(), text: rein })).ok;
    }
    lauf();
    return true;
  }

  /** Entwarnung: alle offenen Meldungen zu diesem Vorgang zurücknehmen. Wirft nie. */
  async function erledigt(schluessel) {
    if (!aktiv || !schluessel) return 0;
    try {
      await bereit();
      const r = await pool.query(
        `UPDATE messenger_meldungen SET erledigt_am = NOW(),
                status = CASE WHEN versuche = 0 THEN 'verworfen' ELSE status END,
                text = CASE WHEN versuche = 0 THEN NULL ELSE text END
          WHERE schluessel = $1 AND erledigt_am IS NULL`, [schluessel]);
      if (r.rowCount) lauf();
      return r.rowCount;
    } catch (e) { log.warn('[messenger-system] erledigt:', e.message); return 0; }
  }

  /** Steht zu diesem Vorgang schon eine Meldung im Messenger (oder ist unterwegs)? */
  async function istOffen(schluessel) {
    await bereit();
    const r = await pool.query(
      `SELECT 1 FROM messenger_meldungen WHERE schluessel = $1 AND erledigt_am IS NULL AND status <> 'verworfen' LIMIT 1`, [schluessel]);
    return r.rowCount > 0;
  }

  /** Nimmt der Messenger Meldungen an? -> Date (gestört seit) oder null (in Ordnung) */
  async function pruefen() {
    if (!aktiv) return null;
    const frueher = (...d) => d.filter(Boolean).sort((a, b) => a - b)[0] || null;
    try {
      const r = await holen(`${basis}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    } catch { if (!wegSeit) wegSeit = new Date(jetzt()); return frueher(wegSeit, allgemeinSeit); }
    wegSeit = null;
    // Der Dienst lebt. Gestört ist er trotzdem, wenn das Senden allgemein scheitert (z. B. Schlüssel
    // falsch) oder eine Meldung liegen bleibt, ohne dass eine neuere durchkam (z. B. überall 500).
    await bereit();
    const r = (await pool.query(
      `SELECT COUNT(*)::int AS offen,
              MIN(erstellt_am) FILTER (WHERE status = 'wartet' AND erledigt_am IS NULL
                AND NOT EXISTS (SELECT 1 FROM messenger_meldungen s WHERE s.nr > m.nr AND s.status = 'gesendet')) AS seit
         FROM messenger_meldungen m
        WHERE versuche > 0 AND ((status = 'wartet' AND erledigt_am IS NULL) OR (erledigt_am IS NOT NULL AND zurueck_am IS NULL))`)).rows[0];
    if (!r.offen) allgemeinSeit = null; // nichts mehr zu senden: der alte Fehler belegt nichts mehr
    return frueher(allgemeinSeit, r.seit && new Date(r.seit));
  }

  /** Einzeln abgelehnte und darum verworfene Meldungen, jede nur einmal. -> [{ source_type, erstellt_am }] */
  async function verworfene() {
    if (!aktiv) return [];
    await bereit();
    return (await pool.query(
      `UPDATE messenger_meldungen SET einzeln = false
        WHERE status = 'verworfen' AND einzeln AND erledigt_am IS NULL RETURNING source_type, erstellt_am`)).rows;
  }

  function starten() {
    if (!aktiv) { log.log('[messenger-system] aus (MESSENGER_SYSTEM_URL oder MESSENGER_SERVICE_SECRET fehlt)'); return; }
    lauf();
    setInterval(lauf, LAUF_MS).unref();
  }

  return { aktiv, melden, erledigt, istOffen, pruefen, verworfene, lauf, starten };
}

module.exports = { erstelle, auftragToken, ohneWhatsappFormat, MAX_ALTER_H, TEXT_MAX };
