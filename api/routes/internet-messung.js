// ─── Rosenweg ISP (Web-Version): Messung vom Rosenweg ins Internet ──────────
//
//   GET    /api/isp/internet-messung         Stand der laufenden bzw. letzten Messung
//   POST   /api/isp/internet-messung         starten; läuft schon eine oder ist die letzte noch
//                                            frisch, kommt deren Stand zurück (neu: false)
//   DELETE /api/isp/internet-messung/:lauf   abbrechen; :lauf kennt nur, wer gestartet hat
//
// Ein Browser kann kein iperf3. Darum misst der Messdienst auf CT 146 (speedtest-lxc/messdienst)
// gegen eine feste Zielliste; die installierte App misst selbst vom Gerät aus. Aus der Anfrage geht
// ausser der Kennung :lauf nichts an den Messdienst. Dort liegen auch «nur eine gleichzeitig» und
// das Wiederverwenden: das gilt so über einen Neustart der API hinweg.
//
// Wer: alle angemeldeten Personen. Die Messung ist für alle dieselbe und enthält nichts Persönliches.
'use strict';

const { textMitGrenze } = require('./isp-apps-stand');

const ANTWORT_MAX = 64 * 1024;
const LAUF_RE = /^[A-Za-z0-9_-]{16,64}$/;
const STAENDE = new Set(['bereit', 'laeuft', 'fertig', 'abgebrochen']);
const RICHTUNG = new Set(['offen', 'laeuft', 'gemessen', 'besetzt', 'nicht_erreichbar', 'abgebrochen']);

const HINWEIS_GRENZE = 'In den letzten 24 Stunden wurde schon so oft gemessen, wie es für alle zusammen vorgesehen ist. '
  + 'Sie sehen das letzte Ergebnis. Bitte messen Sie später nochmals.';

const text = (w, max) => (typeof w === 'string' ? w.slice(0, max) : '');
const plus = (w) => (Number.isFinite(w) && w > 0 ? w : null);
const zeit = (w) => (typeof w === 'string' && Number.isFinite(Date.parse(w)) ? w.slice(0, 40) : null);

function richtung(roh) {
  const r = roh && typeof roh === 'object' ? roh : {};
  const mbit = plus(r.mbit);
  // «gemessen» ohne Zahl gibt es nicht: nie eine falsche 0 zeigen
  if (r.stand === 'gemessen') {
    return mbit === null ? { stand: 'nicht_erreichbar' } : { stand: 'gemessen', mbit, ip: r.ip === 6 || r.ip === 4 ? r.ip : null, ziel: text(r.ziel, 128) };
  }
  return { stand: RICHTUNG.has(r.stand) ? r.stand : 'offen' };
}

/** Antwort des Messdienstes → genau die Felder, die die App zeigt. */
function standFuerApp(roh) {
  const d = roh && typeof roh === 'object' ? roh : {};
  if (!STAENDE.has(d.stand) || !Array.isArray(d.orte)) throw new Error('Antwort unbekannt');
  return {
    stand: d.stand,
    begonnen: zeit(d.begonnen),
    beendet: zeit(d.beendet),
    neue_ab: zeit(d.neue_ab),
    ...(d.tagesgrenze === true ? { tagesgrenze: true, hinweis: HINWEIS_GRENZE } : {}),
    orte: d.orte.filter((o) => o && typeof o === 'object').slice(0, 20).map((o) => ({
      id: text(o.id, 32), name: text(o.name, 64), ping_ms: plus(o.ping_ms), download: richtung(o.download), upload: richtung(o.upload),
    })),
    ...(typeof d.neu === 'boolean' ? { neu: d.neu } : {}),
    ...(LAUF_RE.test(d.lauf || '') ? { lauf: d.lauf } : {}),
  };
}

function internetMessungRoutes(app, { authMiddleware, url, token, fetchFn = (...a) => fetch(...a) }) {
  const WEG = '/api/isp/internet-messung';

  async function rufen(methode, pfad = '') {
    const r = await fetchFn(`${url}/messung${pfad}`, {
      method: methode,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    return { status: r.status, daten: JSON.parse(await textMitGrenze(r, ANTWORT_MAX)) };
  }

  const mit = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.user?.email) return res.status(403).json({ error: 'Nur für angemeldete Personen' });
    if (!url || !token) return res.status(503).json({ error: 'Die Messung ins Internet ist noch nicht eingerichtet' });
    try {
      return await fn(req, res);
    } catch (e) {
      console.warn('[internet-messung]', e.name === 'SyntaxError' ? 'Antwort nicht lesbar' : (e.message || e.name));
      return res.status(502).json({ error: 'Der Messdienst antwortet gerade nicht. Bitte versuchen Sie es später nochmals.' });
    }
  };

  const stand = (methode) => mit(async (_req, res) => {
    const { status, daten } = await rufen(methode);
    if (status !== 200) throw new Error('Messdienst HTTP ' + status);
    const antwort = standFuerApp(daten);
    // Wer gestartet hat, steht im Protokoll (lib/isp-protokoll.js)
    if (methode === 'POST' && antwort.neu && res.locals) res.locals.ispProtokollAktion = 'gestartet';
    return res.json(antwort);
  });

  app.get(WEG, authMiddleware, stand('GET'));
  app.post(WEG, authMiddleware, stand('POST'));
  app.delete(`${WEG}/:lauf`, authMiddleware, mit(async (req, res) => {
    if (!LAUF_RE.test(req.params.lauf)) return res.status(404).json({ error: 'Diese Messung läuft nicht mehr' });
    const { status } = await rufen('DELETE', `/${req.params.lauf}`);
    if (status === 404) return res.status(404).json({ error: 'Diese Messung läuft nicht mehr' });
    if (status !== 200) throw new Error('Messdienst HTTP ' + status);
    if (res.locals) res.locals.ispProtokollAktion = 'abgebrochen';
    return res.json({ ok: true });
  }));
}

module.exports = { internetMessungRoutes, standFuerApp };
