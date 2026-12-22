// Tür-Alarm für die App Rosenweg Zutritt (Entscheid Stefan 22.12.2026):
//   offen  eine Tür steht länger als 5 Minuten ununterbrochen offen
//   hub    der Tür-Hub ist länger als 10 Minuten nicht erreichbar
// UniFi Access liefert dafür kein fertiges Ereignis; der Server fragt jede Minute
// GET /doors der Developer-API ab (server.js) und gibt die Antwort hier hinein.
// Je Phase genau eine Meldung, Entwarnung sobald die Tür zu bzw. der Hub wieder da ist.
//
// Aus /doors gelesen:
//   door_position_status  'open' | 'close' | leer (Tür ohne Türkontakt: nie "offen")
//   is_bind_hub           false = Tür hängt an keinem erreichbaren Hub
// Antwortet Access gar nicht (status 0, 5xx), gelten alle bekannten Türen als "Hub nicht
// erreichbar"; der Stand "offen seit" bleibt dabei stehen (weder Alarm noch Entwarnung).

const OFFEN_MS = 5 * 60 * 1000;
const HUB_MS = 10 * 60 * 1000;

function minuten(name, standard) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n * 60 * 1000 : standard;
}

function erstelle({
  offenMs = minuten('TUER_ALARM_OFFEN_MINUTEN', OFFEN_MS),
  hubMs = minuten('TUER_ALARM_HUB_MINUTEN', HUB_MS),
  uhr = Date.now,
} = {}) {
  const tueren = new Map();   // id -> { name, offenSeit, offenGemeldet, hubSeit, hubGemeldet }
  let nr = 0;                 // laufende Nummer je Alarm (für die App: neu erkennen)

  const eintrag = (id, name) => {
    let t = tueren.get(id);
    if (!t) { t = { name, offenSeit: null, offenGemeldet: null, hubSeit: null, hubGemeldet: null }; tueren.set(id, t); }
    if (name) t.name = name;
    return t;
  };

  /** Eine Art (offen/hub) für eine Tür nachführen -> 'neu' | 'weg' | null */
  function fuehren(t, art, an, jetzt, grenze) {
    const seit = `${art}Seit`, gemeldet = `${art}Gemeldet`;
    if (!an) {
      const war = t[gemeldet] != null;
      t[seit] = null; t[gemeldet] = null;
      return war ? 'weg' : null;
    }
    if (t[seit] == null) t[seit] = jetzt;
    if (t[gemeldet] == null && jetzt - t[seit] >= grenze) { t[gemeldet] = ++nr; return 'neu'; }
    return null;
  }

  /**
   * doors: Array aus GET /doors, oder null wenn Access nicht geantwortet hat.
   * -> { neu: [alarm], entwarnt: [alarm] }   alarm = { id, tuer, name, art, seit }
   */
  function auswerten(doors) {
    const jetzt = uhr();
    const neu = [], entwarnt = [];
    const merken = (t, id, art, was, nummer, seit) => {
      const a = { id: nummer, tuer: id, name: t.name || id, art, seit: new Date(seit).toISOString() };
      (was === 'neu' ? neu : entwarnt).push(a);
    };
    if (!Array.isArray(doors)) {
      for (const [id, t] of tueren) {
        const was = fuehren(t, 'hub', true, jetzt, hubMs);
        if (was) merken(t, id, 'hub', was, t.hubGemeldet, t.hubSeit);
      }
      return { neu, entwarnt };
    }
    const gesehen = new Set();
    for (const d of doors) {
      const id = String(d.unique_id || d.id || d._id || '');
      if (!id) continue;
      gesehen.add(id);
      const t = eintrag(id, d.name || d.full_name);
      for (const [art, an, grenze] of [
        ['offen', String(d.door_position_status || '').toLowerCase() === 'open', offenMs],
        ['hub', d.is_bind_hub === false, hubMs],
      ]) {
        const nummer = t[`${art}Gemeldet`], seit = t[`${art}Seit`];
        const was = fuehren(t, art, an, jetzt, grenze);
        if (was === 'neu') merken(t, id, art, was, t[`${art}Gemeldet`], t[`${art}Seit`]);
        else if (was === 'weg') merken(t, id, art, was, nummer, seit);
      }
    }
    // Tür in Access gelöscht: ihre Alarme enden
    for (const [id, t] of tueren) {
      if (gesehen.has(id)) continue;
      for (const art of ['offen', 'hub']) {
        if (t[`${art}Gemeldet`] != null) merken(t, id, art, 'weg', t[`${art}Gemeldet`], t[`${art}Seit`]);
      }
      tueren.delete(id);
    }
    return { neu, entwarnt };
  }

  /** Was gerade gilt (GET /api/access/alarme), ältester zuerst. */
  function aktiv() {
    const aus = [];
    for (const [id, t] of tueren) {
      for (const art of ['offen', 'hub']) {
        if (t[`${art}Gemeldet`] != null) {
          aus.push({ id: t[`${art}Gemeldet`], tuer: id, name: t.name || id, art, seit: new Date(t[`${art}Seit`]).toISOString() });
        }
      }
    }
    return aus.sort((a, b) => a.id - b.id);
  }

  return { auswerten, aktiv, offenMs, hubMs };
}

module.exports = { erstelle, OFFEN_MS, HUB_MS };
