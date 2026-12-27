// Alles, was der Server an die Gruppe Technik meldet, geht hier durch: gleichzeitig an WhatsApp
// und an den Rosenweg Messenger (Entscheid Stefan 27.12.2026: «Immer beide»). Die beiden Wege
// wissen nichts voneinander: scheitert oder hängt einer, geht der andere trotzdem hinaus.
//
// Nicht hier: persönliche WhatsApp-Nachrichten (Opt-in), Antworten des Bots und der Verteiler-Spiegel.
const { pool } = require('./db');
const whatsapp = require('./whatsapp');
const messengerSystem = require('./messenger-system');

function erstelle({ whatsapp: wa, messenger, log = console }) {
  async function anWhatsapp({ text, sourceType, sourceId, anhaenge }) {
    try {
      const gid = await wa.resolveTechnikWhatsappGroupId();
      if (!gid) { log.warn(`[technik-melden] ${sourceType}: WhatsApp-Gruppe Technik nicht gefunden`); return false; }
      await wa.queueWhatsappMessage({ chatId: gid, body: String(text).slice(0, 3500), sourceType, sourceId: sourceId || null });
      // Anhänge als eigene Nachricht (Sprachnachricht mit Abspielknopf)
      if (anhaenge?.length) await wa.queueWhatsappMessage({ chatId: gid, body: '', attachments: anhaenge, sourceType, sourceId: sourceId || null });
      return true;
    } catch (e) { log.warn(`[technik-melden] ${sourceType}: WhatsApp:`, e.message); return false; }
  }

  /**
   * Meldung an die Technik, auf beiden Wegen. Wirft nie.
   *  schluessel     fester Name des Vorgangs, wenn es dazu eine Entwarnung gibt (technikEntwarnen)
   *  anhaenge       nur WhatsApp; messengerZusatz sagt im Messenger, was dort fehlt
   * -> { whatsapp, messenger }: vom jeweiligen Weg angenommen?
   */
  async function technikMelden({ text, sourceType = 'technik-event', sourceId, schluessel, anhaenge, messengerZusatz }) {
    const [w, m] = await Promise.all([
      anWhatsapp({ text, sourceType, sourceId, anhaenge }),
      messenger.melden({ text: messengerZusatz ? `${String(text).slice(0, 3300)}\n\n${messengerZusatz}` : text, sourceType, schluessel }),
    ]);
    return { whatsapp: w, messenger: m };
  }

  /**
   * Entwarnung: WhatsApp bekommt wie bisher eine Nachricht, im Messenger verschwindet die alte
   * Meldung still (Regel Stefan 27.12.2026: kein Ersatz durch «erledigt»).
   */
  async function technikEntwarnen({ text, sourceType, schluessel }) {
    const [w, n] = await Promise.all([anWhatsapp({ text, sourceType }), messenger.erledigt(schluessel)]);
    return { whatsapp: w, zurueckgenommen: n };
  }

  return { technikMelden, technikEntwarnen };
}

const messenger = messengerSystem.erstelle({
  pool, url: process.env.MESSENGER_SYSTEM_URL, serviceSecret: process.env.MESSENGER_SERVICE_SECRET,
});

module.exports = { erstelle, messenger, ...erstelle({ whatsapp, messenger }) };
