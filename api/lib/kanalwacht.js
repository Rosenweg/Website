// Fällt einer der beiden Technik-Kanäle aus, steht es im anderen (Entscheid Stefan 27.12.2026).
// Zwischen dem 19. und 27.12.2026 kam über WhatsApp nichts an; der Bot hielt sich dabei zeitweise
// für verbunden, nur jede Zustellung scheiterte. Darum zählt hier auch, ob Meldungen ankommen.
// Die Mails des WhatsApp-Watchdogs (server.js) bleiben unverändert.
const SCHWELLE_MS = 15 * 60 * 1000;
const WHATSAPP_SCHLUESSEL = 'whatsapp-ausfall';

/**
 * Zustand von WhatsApp. -> { gestoert: true, grund } | { gestoert: false } | null (noch unklar)
 *  start            Start der API (Bezug, solange noch kein Lebenszeichen kam)
 *  heartbeat        letztes Lebenszeichen { is_ready, received_at } oder null
 *  nichtBereitSeit  Date, seit der Bot «nicht verbunden» meldet, oder null
 *  wartetSeit       älteste wartende Nachricht (Date|null), wartend = Anzahl
 *  letzteGescheitert  die jüngste abgeschlossene Gruppen-Nachricht kam nicht an
 */
function whatsappZustand({ start, heartbeat, nichtBereitSeit, wartetSeit, wartend = 0, letzteGescheitert = false, jetzt = Date.now() }) {
  const alter = (d) => (d ? jetzt - new Date(d).getTime() : 0);
  const stumm = alter(heartbeat?.received_at || start);
  if (stumm >= SCHWELLE_MS) return { gestoert: true, grund: 'Der WhatsApp-Bot meldet sich nicht.' };
  if (nichtBereitSeit && alter(nichtBereitSeit) >= SCHWELLE_MS) return { gestoert: true, grund: 'Der WhatsApp-Bot ist nicht mit WhatsApp verbunden.' };
  if (wartetSeit && alter(wartetSeit) >= SCHWELLE_MS) {
    return { gestoert: true, grund: wartend === 1 ? 'Eine Nachricht wartet seit über 15 Minuten.' : `${wartend} Nachrichten warten, die älteste seit über 15 Minuten.` };
  }
  if (letzteGescheitert) return { gestoert: true, grund: 'Die letzte Meldung an eine WhatsApp-Gruppe kam nicht an.' };
  // In Ordnung nur mit frischem Lebenszeichen, Verbindung und leerer Warteschlange
  if (!heartbeat || stumm > 5 * 60 * 1000 || !heartbeat.is_ready || wartetSeit) return null;
  return { gestoert: false };
}

function erstelle({ pool, messenger, whatsappStand, technikWhatsapp, mail, jetzt = () => Date.now(), log = console }) {
  let schema = null;
  const bereit = () => {
    schema = schema || pool.query(`CREATE TABLE IF NOT EXISTS kanal_wacht (
      kanal TEXT PRIMARY KEY, gemeldet_am TIMESTAMPTZ NOT NULL DEFAULT NOW())`).catch((e) => { schema = null; throw e; });
    return schema;
  };

  async function whatsappLesen() {
    const [q, l] = await Promise.all([
      pool.query(`SELECT MIN(created_at) AS seit, COUNT(*)::int AS n FROM whatsapp_messages WHERE direction = 'outbound' AND status = 'queued'`),
      // 'sent' steht schon beim Abholen durch den Bot; ein Scheitern meldet er erst danach.
      pool.query(`SELECT status FROM whatsapp_messages
                   WHERE direction = 'outbound' AND chat_id LIKE '%@g.us'
                     AND (status = 'failed' OR (status = 'sent' AND sent_at < NOW() - INTERVAL '10 minutes'))
                   ORDER BY id DESC LIMIT 1`),
    ]);
    return { wartetSeit: q.rows[0]?.seit || null, wartend: q.rows[0]?.n || 0, letzteGescheitert: l.rows[0]?.status === 'failed' };
  }

  // WhatsApp gestört -> Messenger; wieder gut -> Meldung verschwindet still.
  async function whatsappPruefen() {
    const z = whatsappZustand({ ...whatsappStand(), ...(await whatsappLesen()), jetzt: jetzt() });
    if (z?.gestoert && !(await messenger.istOffen(WHATSAPP_SCHLUESSEL))) {
      await messenger.melden({
        schluessel: WHATSAPP_SCHLUESSEL, sourceType: 'kanalwacht',
        text: `⚠️ WhatsApp-Meldungen kommen zurzeit nicht an\n${z.grund}\n`
          + 'Meldungen an die Technik kommen weiterhin hier im Messenger.\nPrüfen und koppeln: https://whatsapp.rosenweg4303.ch',
      });
    } else if (z && !z.gestoert) await messenger.erledigt(WHATSAPP_SCHLUESSEL);
    return z;
  }

  // Messenger gestört -> WhatsApp, und wenn das auch nicht geht, per Mail.
  async function messengerPruefen(wa) {
    const seit = await messenger.pruefen();
    await bereit();
    const gemeldet = (await pool.query(`SELECT 1 FROM kanal_wacht WHERE kanal = 'messenger'`)).rowCount > 0;
    if (seit && !gemeldet && jetzt() - seit.getTime() >= SCHWELLE_MS) {
      await pool.query(`INSERT INTO kanal_wacht (kanal) VALUES ('messenger') ON CONFLICT (kanal) DO NOTHING`);
      const text = '⚠️ *Rosenweg Messenger nimmt keine Technik-Meldungen an*\n'
        + `Seit ${seit.toLocaleString('de-CH', { timeZone: 'Europe/Zurich' })}. Prüfen: CT 131, docker compose ps in /opt/messenger.`;
      const ok = await technikWhatsapp(text);
      if (!ok || !wa || wa.gestoert) await mail('⚠ Rosenweg Messenger nimmt keine Technik-Meldungen an', text.replace(/\*/g, ''));
    } else if (!seit && gemeldet) {
      await pool.query(`DELETE FROM kanal_wacht WHERE kanal = 'messenger'`);
      await technikWhatsapp('✅ *Rosenweg Messenger nimmt wieder Technik-Meldungen an*');
    }
  }

  let laeuft = false;
  async function lauf() {
    if (!messenger.aktiv || laeuft) return;
    laeuft = true;
    let wa = null;
    try {
      try { wa = await whatsappPruefen(); } catch (e) { log.warn('[kanalwacht] WhatsApp:', e.message); }
      try { await messengerPruefen(wa); } catch (e) { log.warn('[kanalwacht] Messenger:', e.message); }
    } finally { laeuft = false; }
  }
  return { lauf };
}

module.exports = { erstelle, whatsappZustand, SCHWELLE_MS, WHATSAPP_SCHLUESSEL };
