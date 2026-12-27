// Heizraum-Temperatur-Wächter — eigenständig im ioBroker.
// Liest beide H&T (BLU + WiFi) nativ und meldet Übertemperatur an die Gruppe Technik:
// über die Kern-API (WhatsApp und Messenger). Nimmt die nichts an, direkt an den
// WhatsApp-Gateway wie früher; der Wächter hängt also nicht an der API. Anti-Spam: edge-getriggert (DB-State in 0_userdata),
// Reminder NUR im Alarm alle 6h, Entwarnung 1x. Bewertung über die FRISCHEN
// Sensoren (Redundanz BLU+WiFi); "blind"-Meldung nur wenn beide ausfallen.
const SENSORS = [
  { label: 'BLU H&T',       id: 'shelly.0.ble.0c:ef:f6:02:eb:ba.temperature' },
  { label: 'WiFi Plus H&T', id: 'shelly.0.shellyplusht#08b61fccf7a0#1.Temperature0.Celsius' },
];
const WARN_C = 40, ALARM_C = 45, HYST = 2;
const STALE_MS = 30 * 60 * 1000, REMIND_MS = 6 * 60 * 60 * 1000;
const API_URL = 'https://admin.rosenweg4303.ch/api/technik/heizraum';
const GW_URL = 'http://100.64.2.39:8090/gateway/send';
const GW_KEY = '<REDACTED — entspricht API GATEWAY_API_KEY, nur im deployten ioBroker-Script>';
const TECHNIK = '120363407257445046@g.us';
const ST_LEVEL = '0_userdata.0.heizraum.alert_level';
const ST_TS    = '0_userdata.0.heizraum.alert_ts';
const ST_BLIND = '0_userdata.0.heizraum.blind';
const RANK = { ok: 0, warn: 1, alarm: 2 };
const ORT = 'Rosenweg 9';

// vorgang: 'temperatur' oder 'sensor'. Bei der Entwarnung verschwindet im Messenger die alte Meldung.
// Frist 30 s: die API wartet selbst bis 20 s auf den Gateway. Kommt ihre Antwort nicht an,
// kann WhatsApp die Meldung doppelt bekommen; besser als gar nicht.
function melden(vorgang, text, entwarnung) {
  httpPost(API_URL, JSON.stringify({ vorgang, entwarnung: !!entwarnung, text: String(text).slice(0, 3500) }),
    { headers: { 'X-Messaging-Key': GW_KEY, 'Content-Type': 'application/json' }, timeout: 30000 },
    (err, resp) => {
      let angenommen = false;
      try { angenommen = !err && resp.statusCode === 200 && JSON.parse(resp.data).whatsapp === true; } catch (e) { /* keine gültige Antwort */ }
      if (angenommen) return;
      log('[Heizraum-Wächter] Kern-API nahm die Meldung nicht an (' + (err || 'HTTP ' + (resp && resp.statusCode)) + '), sende direkt an WhatsApp', 'warn');
      direkt(text);
    });
}
function direkt(text) {
  httpPost(GW_URL, JSON.stringify({ channel: 'whatsapp', to: TECHNIK, body: String(text).slice(0, 3500) }),
    { headers: { 'X-Messaging-Key': GW_KEY, 'Content-Type': 'application/json' }, timeout: 15000 },
    (err, resp) => {
      if (err) log('[Heizraum-Wächter] Sendefehler: ' + err, 'warn');
      else if (resp && resp.statusCode >= 300) log('[Heizraum-Wächter] Gateway HTTP ' + resp.statusCode, 'warn');
    });
}
function readSensor(s) {
  const o = getState(s.id);
  const val = (o && o.val != null && isFinite(Number(o.val))) ? Number(o.val) : null;
  // ts = letzte AKTUALISIERUNG (jede Meldung), NICHT lc (nur bei Wertänderung).
  // Sonst gilt ein Sensor mit stabilem Wert fälschlich als "stale".
  const ts = o ? Math.max(Number(o.ts) || 0, Number(o.lc) || 0) : 0;
  return { label: s.label, val, fresh: val != null && (Date.now() - ts <= STALE_MS) };
}
function check() {
  const reads = SENSORS.map(readSensor);
  const fresh = reads.filter(r => r.fresh);
  const detail = reads.map(r => `${r.label}: ${r.val != null ? r.val.toFixed(1) + '°C' : '—'}${r.fresh ? '' : ' (stale)'}`).join(' · ');

  const blind = getState(ST_BLIND).val === true;
  if (fresh.length === 0) {
    if (!blind) { melden('sensor', `🌡️❓ *Heizraum ${ORT}: Temp nicht lesbar*\n${detail}. Überwachung Server/Netzwerk-Schrank aktuell blind.\n— Heizraum-Wächter`); setState(ST_BLIND, true, true); }
    return;
  } else if (blind) {
    melden('sensor', `✅ *Heizraum ${ORT}: Temp wieder lesbar*\n${detail}. Entwarnung.\n— Heizraum-Wächter`, true); setState(ST_BLIND, false, true);
  }

  const maxT = Math.max.apply(null, fresh.map(r => r.val));
  const prev = String(getState(ST_LEVEL).val || 'ok');
  let level = maxT >= ALARM_C ? 'alarm' : (maxT >= WARN_C ? 'warn' : 'ok');
  if (prev === 'alarm' && maxT >= ALARM_C - HYST) level = 'alarm';
  else if ((prev === 'alarm' || prev === 'warn') && level === 'ok' && maxT >= WARN_C - HYST) level = 'warn';

  const now = Date.now();
  if (RANK[level] > RANK[prev]) {
    melden('temperatur', level === 'alarm'
      ? `🔥 *HEIZRAUM-ALARM ${ORT} — ${maxT.toFixed(1)} °C* (≥ ${ALARM_C}°C)\nÜberhitzungsgefahr Server/Netzwerk-Schrank! Lüftung/Kühlung prüfen.\n${detail}\n— Heizraum-Wächter`
      : `⚠️ *Heizraum ${ORT} warm — ${maxT.toFixed(1)} °C* (≥ ${WARN_C}°C)\n${detail}\n— Heizraum-Wächter`);
    setState(ST_LEVEL, level, true); setState(ST_TS, now, true);
  } else if (RANK[level] < RANK[prev]) {
    if (level === 'ok') melden('temperatur', `✅ *Heizraum ${ORT} wieder ok — ${maxT.toFixed(1)} °C*\n${detail}. Entwarnung.\n— Heizraum-Wächter`, true);
    setState(ST_LEVEL, level, true); setState(ST_TS, now, true);
  } else if (level === 'alarm' && (now - Number(getState(ST_TS).val || 0) >= REMIND_MS)) {
    melden('temperatur', `🔥 *Heizraum ${ORT} weiterhin heiß — ${maxT.toFixed(1)} °C*\n${detail}\n— Heizraum-Wächter`);
    setState(ST_TS, now, true);
  }
}

createState(ST_LEVEL, 'ok', { name: 'Heizraum Alarm-Level', type: 'string', read: true, write: true });
createState(ST_TS, 0, { name: 'Heizraum Alarm-Zeitstempel', type: 'number', read: true, write: true });
createState(ST_BLIND, false, { name: 'Heizraum Temp blind', type: 'boolean', read: true, write: true });
setTimeout(() => { check(); setInterval(check, 3 * 60 * 1000); }, 8000);
log('[Heizraum-Wächter Rosenweg 9] gestartet (Warn ' + WARN_C + '°C / Alarm ' + ALARM_C + '°C)');
