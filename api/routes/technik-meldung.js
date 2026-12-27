// Meldungen von Geräten im Haus an die Gruppe Technik (WhatsApp und Messenger, lib/technik-melden.js).
//
// POST /api/technik/heizraum   { vorgang: 'temperatur'|'sensor', entwarnung: bool, text }
//   Ausweis: X-Messaging-Key = GATEWAY_API_KEY. Mit diesem Schlüssel schreibt der Heizraum-Wächter
//   (iobroker/heizraum-temp.js) schon bisher direkt in die WhatsApp-Gruppe; hier darf er weniger:
//   nur in die Gruppe Technik und nur zu diesen Vorgängen.
// -> 200 { ok, whatsapp }. Bei jeder anderen Antwort oder whatsapp:false sendet der Wächter selbst.
const express = require('express');
const { geheimnisGleich, fehlerFuerClient } = require('../lib/utils');

const HEIZRAUM_VORGAENGE = new Set(['temperatur', 'sensor']);

// Ohne Antwort warteten die Absender bis zu ihrem Zeitlimit; auf 500 senden sie sofort selbst.
function gescheitert(res, e) {
  res.status(500).json({ error: fehlerFuerClient(e, 'Meldung fehlgeschlagen') });
}

// POST /api/pbx/voicemail-meldung { text } — Ausweis prüft server.js (X-Pbx-Secret)
function voicemailMeldung({ technikMelden }) {
  return async (req, res) => {
    const text = req.body?.text;
    if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'text fehlt' });
    try {
      const r = await technikMelden({ text, sourceType: 'pbx-voicemail', messengerZusatz: 'Die Aufnahme ist nur in der WhatsApp-Gruppe.' });
      res.json({ ok: true, whatsapp: r.whatsapp });
    } catch (e) { gescheitert(res, e); }
  };
}

function technikMeldungRouter({ technik, schluessel, rateLimitGuard }) {
  const router = express.Router();
  router.post('/heizraum', async (req, res) => {
    if (!schluessel) return res.status(503).json({ error: 'GATEWAY_API_KEY nicht konfiguriert' });
    if (!geheimnisGleich(req.get('X-Messaging-Key') || '', schluessel)) return res.status(401).json({ error: 'Unauthorized' });
    const { vorgang, entwarnung, text } = req.body || {};
    if (!HEIZRAUM_VORGAENGE.has(vorgang)) return res.status(400).json({ error: 'vorgang ungültig' });
    if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'text fehlt' });
    if (!rateLimitGuard('technik-heizraum', 'alle', 30, 60 * 60 * 1000).ok) return res.status(429).json({ error: 'Zu viele Meldungen' });
    const meldung = { text, sourceType: 'heizraum', schluessel: `heizraum:${vorgang}` };
    try {
      const r = await (entwarnung === true ? technik.technikEntwarnen(meldung) : technik.technikMelden(meldung));
      res.json({ ok: true, whatsapp: r.whatsapp });
    } catch (e) { gescheitert(res, e); }
  });
  return router;
}

module.exports = { technikMeldungRouter, voicemailMeldung };
