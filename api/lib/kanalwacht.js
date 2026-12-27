// Fällt einer der beiden Technik-Kanäle aus, steht es im anderen (Entscheid Stefan 27.12.2026).
// Zwischen dem 19. und 27.12.2026 kam über WhatsApp nichts an; der Bot hielt sich dabei zeitweise
// für verbunden, nur jede Zustellung scheiterte. Darum zählt hier auch, ob Meldungen ankommen.
// Die Mails des WhatsApp-Watchdogs (server.js) bleiben unverändert.
const SCHWELLE_MS = 15 * 60 * 1000;
const FEHLER_IN_FOLGE = 3; // eine einzelne gescheiterte Nachricht ist noch kein Ausfall
const WHATSAPP_SCHLUESSEL = 'whatsapp-ausfall';

/**
 * Zustand von WhatsApp. -> { gestoert: true, grund } | { gestoert: false } | null (noch unklar)
 *  start            Start der API (Bezug, solange noch kein Lebenszeichen kam)
 *  heartbeat        letztes Lebenszeichen { is_ready, received_at } oder null
 *  nichtBereitSeit  Date, seit der Bot «nicht verbunden» meldet, oder null
 *  wartetSeit       älteste wartende Nachricht an die Gruppe Technik (Date|null), wartend = Anzahl
 *  gescheitert      wie viele der jüngsten Nachrichten an die Gruppe Technik hintereinander scheiterten,
 *                   gezählt erst seit der letzten Verbindung (whatsappLesen)
 */
function whatsappZustand({ start, heartbeat, nichtBereitSeit, wartetSeit, wartend = 0, gescheitert = 0, jetzt = Date.now() }) {
  const alter = (d) => (d ? jetzt - new Date(d).getTime() : 0);
  const stumm = alter(heartbeat?.received_at || start);
  if (stumm >= SCHWELLE_MS) return { gestoert: true, grund: 'Der WhatsApp-Bot meldet sich nicht.' };
  if (nichtBereitSeit && alter(nichtBereitSeit) >= SCHWELLE_MS) return { gestoert: true, grund: 'Der WhatsApp-Bot ist nicht mit WhatsApp verbunden.' };
  if (wartetSeit && alter(wartetSeit) >= SCHWELLE_MS) {
    return { gestoert: true, grund: wartend === 1 ? 'Eine Nachricht wartet seit über 15 Minuten.' : `${wartend} Nachrichten warten, die älteste seit über 15 Minuten.` };
  }
  if (gescheitert >= FEHLER_IN_FOLGE) return { gestoert: true, grund: `Die letzten ${gescheitert} Meldungen an die Gruppe Technik kamen nicht an.` };
  // In Ordnung nur mit frischem Lebenszeichen, Verbindung und leerer Warteschlange
  if (!heartbeat || stumm > 5 * 60 * 1000 || !heartbeat.is_ready || wartetSeit) return null;
  return { gestoert: false };
}

function erstelle({ pool, messenger, whatsappStand, technikGruppe, technikWhatsapp, mail, jetzt = () => Date.now(), log = console }) {
  let schema = null;
  const bereit = () => {
    schema = schema || pool.query(`CREATE TABLE IF NOT EXISTS kanal_wacht (
      kanal TEXT PRIMARY KEY, gemeldet_am TIMESTAMPTZ NOT NULL DEFAULT NOW())`).catch((e) => { schema = null; throw e; });
    return schema;
  };

  // Nur die Gruppe Technik zählt; andere Gruppen und Personen sagen nichts über diesen Kanal.
  // Und nur, was seit dem letzten Wechsel auf «verbunden» hinausging: Fehler von vor einer neuen
  // Kopplung sagen nichts über den Bot von heute (27.12.2026: Hinweis blieb nach der Kopplung stehen).
  async function whatsappLesen(heartbeat) {
    const verbunden = heartbeat?.is_ready && heartbeat.ready_at ? new Date(heartbeat.ready_at) : null;
    const seit = verbunden && !Number.isNaN(verbunden.getTime()) ? verbunden : null; // null: nichts zählt
    const gid = await technikGruppe();
    const [q, l] = await Promise.all([
      pool.query(`SELECT MIN(created_at) AS seit, COUNT(*)::int AS n FROM whatsapp_messages WHERE direction = 'outbound' AND status = 'queued' AND chat_id = $1`, [gid]),
      // 'sent' steht schon beim Abholen durch den Bot; ein Scheitern meldet er erst danach.
      pool.query(`SELECT status FROM whatsapp_messages
                   WHERE direction = 'outbound' AND chat_id = $1
                     AND COALESCE(sent_at, created_at) > $2::timestamptz
                     AND (status = 'failed' OR (status = 'sent' AND sent_at < NOW() - INTERVAL '10 minutes'))
                   ORDER BY id DESC LIMIT ${FEHLER_IN_FOLGE}`, [gid, seit]),
    ]);
    const gut = l.rows.findIndex((x) => x.status !== 'failed');
    return { wartetSeit: q.rows[0]?.seit || null, wartend: q.rows[0]?.n || 0, gescheitert: gut < 0 ? l.rows.length : gut };
  }

  // WhatsApp gestört -> Messenger; wieder gut -> Meldung verschwindet still.
  async function whatsappPruefen() {
    const stand = whatsappStand();
    const gelesen = await whatsappLesen(stand.heartbeat);
    const z = whatsappZustand({ ...stand, ...gelesen, jetzt: jetzt() });
    if (z?.gestoert && !(await messenger.istOffen(WHATSAPP_SCHLUESSEL))) {
      await messenger.melden({
        schluessel: WHATSAPP_SCHLUESSEL, sourceType: 'kanalwacht',
        text: `⚠️ WhatsApp-Meldungen kommen zurzeit nicht an\n${z.grund}\n`
          + 'Meldungen an die Technik kommen weiterhin hier im Messenger.\nPrüfen und koppeln: https://whatsapp.rosenweg4303.ch',
      });
    } else if (z && !z.gestoert) await messenger.erledigt(WHATSAPP_SCHLUESSEL);
    return { sicher: z?.gestoert === false && !gelesen.gescheitert };
  }

  // Hinweis zum Messenger: WhatsApp, und wenn das nicht sicher ankommt, auch per Mail.
  async function hinweisen(wa, betreff, text) {
    const ok = await technikWhatsapp(`⚠️ *${betreff}*\n${text}`);
    if (!ok || !wa?.sicher) await mail(`⚠ ${betreff}`, text);
  }

  // Einzelne Meldungen, die der Messenger bis zuletzt ablehnte. Bei einem ganzen Ausfall nicht nötig,
  // den meldet messengerPruefen.
  async function verworfeneMelden(wa) {
    const weg = await messenger.verworfene();
    if (!weg.length) return;
    const zeile = (m) => `${new Date(m.erstellt_am).toLocaleString('de-CH', { timeZone: 'Europe/Zurich' })} (${m.source_type || 'ohne Art'})`;
    await hinweisen(wa, weg.length === 1 ? 'Eine Technik-Meldung kam nicht in den Messenger' : `${weg.length} Technik-Meldungen kamen nicht in den Messenger`,
      'Vom Messenger abgelehnt, kein weiterer Versuch:\n'
        + weg.slice(0, 10).map(zeile).join('\n'));
  }

  async function messengerPruefen(wa) {
    const seit = await messenger.pruefen();
    await bereit();
    const gemeldet = (await pool.query(`SELECT 1 FROM kanal_wacht WHERE kanal = 'messenger'`)).rowCount > 0;
    if (seit && !gemeldet && jetzt() - seit.getTime() >= SCHWELLE_MS) {
      await pool.query(`INSERT INTO kanal_wacht (kanal) VALUES ('messenger') ON CONFLICT (kanal) DO NOTHING`);
      await hinweisen(wa, 'Rosenweg Messenger nimmt keine Technik-Meldungen an',
        `Seit ${seit.toLocaleString('de-CH', { timeZone: 'Europe/Zurich' })}. Prüfen: CT 131, docker compose ps in /opt/messenger.`);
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
      try { await verworfeneMelden(wa); } catch (e) { log.warn('[kanalwacht] Verworfene:', e.message); }
    } finally { laeuft = false; }
  }
  return { lauf };
}

module.exports = { erstelle, whatsappZustand, SCHWELLE_MS, FEHLER_IN_FOLGE, WHATSAPP_SCHLUESSEL };
