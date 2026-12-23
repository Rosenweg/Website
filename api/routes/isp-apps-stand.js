// ─── App-Versionen für die Rosenweg-ISP-App: GET /api/isp/apps-stand ────────
//
// Das Web (isp-admin.html, Reiter «App-Versionen») fragt die Telefonanlage direkt:
// GET https://pbx.rosenweg4303.ch/api/pbx/apps-stand mit dem Token der Person.
// Die Rosenweg-ISP-App erreicht nur diese Haupt-API, und auf einem geteilten
// Telefon gibt es kein Token für die Anlage. Darum reicht die Haupt-API genau
// diese eine Liste weiter (Entscheid Stefan 23.12.2026: die App zeigt alles, was
// das Web zeigt – auch auf geteilten Telefonen).
//
// Wer: Technik oder Präsident – dieselbe Regel wie die Anlage (is_admin). Die
// Prüfung macht die Haupt-API (requireTechnikOrPraesident); zur Anlage geht die
// Anfrage mit PBX_SHARED_SECRET (X-PBX-Secret, wie Fernwartung/NOC).
//
// Was: nur lesen, nur die bekannten Felder (Geräte-Kennung ist schon gekürzt,
// geteilte Telefone mit Nebenstelle – keine Personen). 30 s gemerkt.
'use strict';

const MERKEN_MS = 30_000;
const ANTWORT_MAX = 2 * 1024 * 1024;
const PLATTFORMEN = new Set(['android', 'linux-deb', 'macos', 'windows']);

const text = (w, max) => (typeof w === 'string' ? w.slice(0, max) : '');
const zahl = (w) => (Number.isFinite(w) ? w : null);
const anzahl = (w) => (Number.isInteger(w) && w >= 0 ? w : 0);

/**
 * Liest die Antwort höchstens bis [max] Bytes: eine zu grosse Antwort wird abgebrochen,
 * bevor sie ganz im Speicher liegt (Content-Length zuerst, sonst beim Lesen gezählt).
 */
async function textMitGrenze(r, max) {
  const laenge = Number(r.headers?.get?.('content-length'));
  if (Number.isFinite(laenge) && laenge > max) throw new Error('Antwort zu gross');
  const leser = r.body?.getReader?.();
  if (!leser) {
    const roh = await r.text();
    if (Buffer.byteLength(roh) > max) throw new Error('Antwort zu gross');
    return roh;
  }
  const teile = [];
  let summe = 0;
  for (;;) {
    const { done, value } = await leser.read();
    if (done) break;
    summe += value.byteLength;
    if (summe > max) {
      await leser.cancel().catch(() => {});
      throw new Error('Antwort zu gross');
    }
    teile.push(Buffer.from(value));
  }
  return Buffer.concat(teile).toString('utf8');
}

/** Antwort der Anlage → genau die Felder, die der Reiter zeigt. Unbekanntes fällt weg. */
function standFuerApp(roh) {
  const d = roh && typeof roh === 'object' ? roh : {};
  const apps = (Array.isArray(d.apps) ? d.apps : [])
    .filter((a) => a && typeof a === 'object' && typeof a.paket === 'string' && PLATTFORMEN.has(a.plattform))
    .map((a) => ({
      paket: text(a.paket, 128),
      plattform: a.plattform,
      name: text(a.name, 128) || text(a.paket, 128),
      aktuell: text(a.aktuell, 64),
      aktuell_code: zahl(a.aktuell_code),
      geraete: anzahl(a.geraete),
      veraltet: anzahl(a.veraltet),
      anteil_veraltet: Number.isFinite(a.anteil_veraltet) ? Math.min(1, Math.max(0, a.anteil_veraltet)) : 0,
      liste: (Array.isArray(a.liste) ? a.liste : [])
        .filter((x) => x && typeof x === 'object')
        .map((x) => ({
          geraet: text(x.geraet, 64),
          art: text(x.art, 16),
          version: text(x.version, 64),
          version_code: zahl(x.version_code),
          veraltet: typeof x.veraltet === 'boolean' ? x.veraltet : null,
          system: text(x.system, 128),
          zuletzt: zahl(x.zuletzt),
        })),
    }));
  return { apps, geraete: anzahl(d.geraete), alter_tage: anzahl(d.alter_tage) };
}

function ispAppsStandRoutes(app, deps) {
  const { authMiddleware, requireTechnikOrPraesident, pbxUrl, pbxGeheimnis, fetchFn = (...a) => fetch(...a), jetzt = () => Date.now() } = deps;
  let gemerkt = null;
  let gemerktUm = 0;

  app.get('/api/isp/apps-stand', authMiddleware, requireTechnikOrPraesident, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!pbxGeheimnis()) return res.status(503).json({ error: 'Telefonanlage nicht eingerichtet' });
    try {
      if (!gemerkt || jetzt() - gemerktUm > MERKEN_MS) {
        const r = await fetchFn(`${pbxUrl}/api/pbx/apps-stand`, {
          headers: { 'X-PBX-Secret': pbxGeheimnis(), Accept: 'application/json' },
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
        });
        if (r.status !== 200) throw new Error('pbx-api HTTP ' + r.status);
        const roh = await textMitGrenze(r, ANTWORT_MAX);
        gemerkt = standFuerApp(JSON.parse(roh));
        gemerktUm = jetzt();
      }
      return res.json(gemerkt);
    } catch (e) {
      console.warn('[isp-apps-stand]', e.name === 'SyntaxError' ? 'Antwort nicht lesbar' : (e.message || e.name));
      return res.status(502).json({ error: 'App-Versionen nicht lesbar (Telefonanlage)' });
    }
  });
}

module.exports = { ispAppsStandRoutes, standFuerApp, textMitGrenze, MERKEN_MS, ANTWORT_MAX };
