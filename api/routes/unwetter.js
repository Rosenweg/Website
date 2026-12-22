// Unwetterwarnungen für Rosenweg Wetter (lib/unwetter.js, docs/unwetter.md)
//
//   GET  /api/wetter/r9/warnungen          öffentlich: aktive amtliche Warnungen am Rosenweg,
//                                          Originaltext, Herausgeber, Ausgabezeit, Link
//   GET  /api/me/wetter-warnungen          eigene Wahl (ab Stufe, Arten, Nachtruhe) + Testwarnung
//   PUT  /api/me/wetter-warnungen          eigene Wahl speichern (meldet die Person zugleich für
//                                          den Versand an, auch ohne FCM-Gerät: eigene Verbindung)
//   POST /api/me/wetter-warnungen/test     nur Technik/Präsident: Testwarnung an sich selbst
'use strict';

const ad = require('../lib/app-daten');
const uw = require('../lib/unwetter');

const TEST_MS = 15 * 60 * 1000;

const HINWEIS = 'Amtliche Warnungen: MeteoSchweiz (über MeteoAlarm, www.meteoalarm.org) und BAFU. '
  + 'Unverändert übernommen; Verzögerungen gegenüber meteoalarm.org sind möglich – massgebend sind '
  + 'die Originale (www.meteoalarm.org, www.meteoschweiz.admin.ch, www.naturgefahren.ch). '
  + 'Ersetzt Alertswiss nicht.';

function unwetterRoutes(app, { authMiddleware, unwetter, melden, darfTesten, uhr = Date.now }) {
  const tests = new Map();   // user_id -> { warnung, bis }

  app.get('/api/wetter/r9/warnungen', async (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    try {
      res.json({
        aktiv: unwetter.cfg.an,
        stand: new Date(uhr()).toISOString(),
        warnungen: await unwetter.aktiv(),
        quellen: unwetter.cfg.an ? unwetter.quellenStand().map(q => ({ name: q.name, titel: q.titel, ok: q.ok, um: q.um })) : [],
        hinweis: HINWEIS,
      });
    } catch (e) {
      console.warn('[unwetter] warnungen:', e.message);
      res.status(500).json({ error: 'Warnungen nicht lesbar' });
    }
  });

  const person = (req, res) => {
    res.set('Cache-Control', 'no-store');
    const nein = ad.zugriffVerweigert(req, uw.APP);
    if (nein) { res.status(403).json({ error: nein }); return null; }
    return ad.benutzerId(req);
  };

  const testListe = (uid) => {
    const t = tests.get(uid);
    if (!t || t.bis < uhr()) { tests.delete(uid); return []; }
    return [t.warnung];
  };

  app.get('/api/me/wetter-warnungen', authMiddleware, async (req, res) => {
    const uid = person(req, res);
    if (uid == null) return;
    try {
      await unwetter.vorbereiten();
      const w = await unwetter.speicher.wahlLesen(uid);
      res.json({
        wahl: { ...uw.WAHL_VORGABE, ...(w || {}) }, gespeichert: !!w,
        arten: uw.ARTEN, aktiv: unwetter.cfg.an, test: testListe(uid),
      });
    } catch (e) {
      console.warn('[unwetter] wahl lesen:', e.message);
      res.status(500).json({ error: 'Wahl nicht lesbar' });
    }
  });

  app.put('/api/me/wetter-warnungen', authMiddleware, async (req, res) => {
    const uid = person(req, res);
    if (uid == null) return;
    const { wahl, fehler } = uw.wahlPruefen(req.body);
    if (fehler) return res.status(400).json({ error: fehler });
    try {
      await unwetter.vorbereiten();
      await unwetter.speicher.wahlSchreiben(uid, wahl);
      res.json({ wahl, gespeichert: true });
    } catch (e) {
      console.warn('[unwetter] wahl schreiben:', e.message);
      res.status(500).json({ error: 'Wahl nicht gespeichert' });
    }
  });

  app.post('/api/me/wetter-warnungen/test', authMiddleware, (req, res) => {
    const uid = person(req, res);
    if (uid == null) return;
    if (!darfTesten(req)) return res.status(403).json({ error: 'Nur Technik' });
    const stufe = Math.max(1, Math.min(5, parseInt(String(req.body?.stufe ?? 3), 10) || 3));
    const art = uw.ARTEN.some(a => a.key === req.body?.art) ? req.body.art : 'sturm';
    const jetzt = uhr();
    const id = `test:${uid}:${jetzt}`;
    const warnung = {
      id, test: true, quelle: 'test', quelle_name: 'TEST', herausgeber: 'TEST (keine echte Warnung)', art, stufe,
      beginn: new Date(jetzt).toISOString(), ende: new Date(jetzt + TEST_MS).toISOString(), ausgegeben: new Date(jetzt).toISOString(),
      region: 'Kaiseraugst (Test)',
      texte: { de: { ereignis: 'TEST', titel: `TEST: Probewarnung Stufe ${stufe}`, beschreibung: 'Dies ist eine Probe der Rosenweg-Technik, keine amtliche Warnung.', empfehlung: '', auswirkungen: '' } },
      url: null, link: null,
    };
    tests.set(uid, { warnung, bis: jetzt + TEST_MS });
    melden({ uids: [uid], app: uw.APP, art: 'unwetter', zusatz: { warnung: id, stufe, gefahr: art, quelle: 'test', test: 1 } });
    res.json({ ok: true, warnung });
  });
}

module.exports = { unwetterRoutes, HINWEIS };
