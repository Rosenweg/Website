// Meldungen von Geräten im Haus an die Gruppe Technik (WhatsApp und Messenger, lib/technik-melden.js).
//
// POST /api/technik/heizraum   { vorgang: 'temperatur'|'sensor', entwarnung: bool, text }
//   Ausweis: X-Messaging-Key = GATEWAY_API_KEY. Mit diesem Schlüssel schreibt der Heizraum-Wächter
//   (iobroker/heizraum-temp.js) schon bisher direkt in die WhatsApp-Gruppe; hier darf er weniger:
//   nur in die Gruppe Technik und nur zu diesen Vorgängen.
// -> 200 { ok, whatsapp }. Bei jeder anderen Antwort oder whatsapp:false sendet der Wächter selbst.
const express = require('express');
const { geheimnisGleich } = require('../lib/utils');

const HEIZRAUM_VORGAENGE = new Set(['temperatur', 'sensor']);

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
    const r = await (entwarnung === true ? technik.technikEntwarnen(meldung) : technik.technikMelden(meldung));
    res.json({ ok: true, whatsapp: r.whatsapp });
  });
  return router;
}

module.exports = { technikMeldungRouter };
