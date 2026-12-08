// Neue App-Versionen sofort melden (Entscheid Stefan 08.12.2026: "der Updater muss auch
// hier rein"). Der Rosenweg Updater (commons-rosenweg) prueft sonst nur einmal am Tag.
//
// Die API liest den oeffentlichen Katalog der Anlage (/api/apps/index.json) alle
// [takt] ms. Aendert sich eine Version, ruft sie melden({ stand, apps }) auf
// (server.js: FCM-Thema "apps-katalog" in jedem Firebase-Projekt). apps = Paket ->
// version_code; die Apps vergleichen mit dem Installierten und stossen den Updater an.
// Der erste Lauf nach dem Start merkt sich nur den Stand (kein Wecken aller Geraete
// bei jedem Neustart der API); was waehrenddessen neu kam, findet der taegliche Lauf.

const crypto = require('crypto');

/** Aus dem Katalog: { stand, apps } (nur paket -> version_code, sortiert). */
function auszug(katalog) {
  const apps = {};
  for (const a of (katalog && Array.isArray(katalog.apps) ? katalog.apps : [])) {
    if (a && typeof a.paket === 'string' && Number.isSafeInteger(Number(a.version_code))) {
      apps[a.paket] = Number(a.version_code);
    }
  }
  const sortiert = Object.fromEntries(Object.keys(apps).sort().map(k => [k, apps[k]]));
  const stand = crypto.createHash('sha256').update(JSON.stringify(sortiert)).digest('hex').slice(0, 16);
  return { stand, apps: sortiert };
}

function erstelle({ url, melden, takt = 2 * 60 * 1000, holen = fetch, log = console }) {
  let zuletzt = null;
  async function pruefen() {
    const r = await holen(url, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`Katalog HTTP ${r.status}`);
    const a = auszug(await r.json());
    if (!Object.keys(a.apps).length) throw new Error('Katalog leer');
    if (a.stand === zuletzt) return false;
    const erster = zuletzt === null;
    zuletzt = a.stand;
    if (erster) return false;
    log.log(`[apps-katalog] neuer Stand ${a.stand}, melde`);
    await melden(a);
    return true;
  }
  function starten() {
    const lauf = () => pruefen().catch(e => log.warn('[apps-katalog]', e.message));
    setTimeout(lauf, 20000);
    return setInterval(lauf, takt);
  }
  return { pruefen, starten };
}

module.exports = { erstelle, auszug };
