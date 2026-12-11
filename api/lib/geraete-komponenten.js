// Komponenten eines Geräts für Rosenweg Anlagen «Geräte» (Shelly voll unterstützt).
//
// Entscheid Stefan 11.12.2026: Die Kern-API erkennt selbst, was ein Shelly hat
// (Shelly.GetStatus + Shelly.GetConfig): Schalter, Licht/Dimmer, Rollladen, Leistungs-
// messer, Eingänge, Add-on-Fühler (temperature/humidity/voltmeter/illuminance:100+),
// Batterie (devicepower), Rauch/Wasser, BTHome-Geräte (bthomedevice/bthomesensor)
// und Skripte. Das Register nennt nur das Gerät, seine Gruppen und was ausgeblendet wird.
// Batteriegeräte und BLE-Sensoren ohne BTHome am Shelly kommen aus ioBroker (shelly.0).
//
// Einheitliche Form je Komponente:
//   { key, art, name, …Werte, bedienbar }
//   art: schalter | licht | rollladen | leistung | eingang | messwert | ble-geraet | skript

const ART_NAMEN = {
  switch: 'Schalter', light: 'Licht', cover: 'Rollladen', input: 'Eingang', pm1: 'Leistung', em1: 'Leistung',
  temperature: 'Temperatur', humidity: 'Feuchte', voltmeter: 'Spannung', illuminance: 'Helligkeit',
  devicepower: 'Batterie', smoke: 'Rauchmelder', flood: 'Wassermelder', script: 'Skript',
  bthomedevice: 'BLE-Gerät', bthomesensor: 'BLE-Sensor',
};

// Messwerte, die direkt am Shelly hängen (Add-on, eingebaut, Batteriegerät).
const MESSWERTE = {
  temperature: { groesse: 'temperatur', einheit: '°C', wert: s => s.tC },
  humidity: { groesse: 'feuchte', einheit: '%', wert: s => s.rh },
  voltmeter: { groesse: 'spannung', einheit: 'V', wert: s => s.voltage },
  illuminance: { groesse: 'helligkeit', einheit: 'lx', wert: s => s.lux },
  devicepower: { groesse: 'batterie', einheit: '%', wert: s => s.battery?.percent },
  smoke: { groesse: 'rauch', einheit: null, wert: s => s.alarm },
  flood: { groesse: 'wasser', einheit: null, wert: s => s.alarm },
};

// BTHome-Objekt-IDs (bthome.io) → Grösse.
const BTHOME = {
  0x01: ['batterie', '%'], 0x02: ['temperatur', '°C'], 0x45: ['temperatur', '°C'], 0x03: ['feuchte', '%'],
  0x2e: ['feuchte', '%'], 0x05: ['helligkeit', 'lx'], 0x2d: ['fenster', null], 0x3a: ['taste', null],
  0x3f: ['neigung', '°'], 0x21: ['bewegung', null], 0x0c: ['spannung', 'V'], 0x0d: ['pm25', 'µg/m³'],
  0x12: ['co2', 'ppm'], 0x04: ['luftdruck', 'hPa'], 0x1a: ['tuer', null], 0x20: ['feucht', null],
};

const zahl = (v, stellen = 1) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10 ** stellen) / 10 ** stellen : null);
const zeitIso = (ts) => (typeof ts === 'number' && ts > 0 ? new Date(ts * (ts < 1e12 ? 1000 : 1)).toISOString() : null);
const teile = (key) => { const m = /^([a-z0-9]+):(\d+)$/.exec(key); return m ? [m[1], Number(m[2])] : [key, null]; };
const KEY_RE = /^[a-z0-9]+:\d+$/;

function name(cfg, typ, id) {
  const n = cfg && typeof cfg.name === 'string' && cfg.name.trim();
  return n || `${ART_NAMEN[typ] || typ} ${id}`;
}

/**
 * Shelly Gen2: Status + Konfiguration → Komponentenliste.
 * Der ausgeblendete Rest (ausblenden im Register) wird später in zeile() entfernt.
 */
function ausShelly(status, config = {}) {
  const liste = [];
  const bleGeraete = new Map(); // addr -> Eintrag
  for (const [key, s] of Object.entries(status || {})) {
    const [typ, id] = teile(key);
    if (id === null || !s || typeof s !== 'object') continue;
    const cfg = config[key] || {};
    const k = { key, name: name(cfg, typ, id) };
    switch (typ) {
      case 'switch':
        liste.push({ ...k, art: 'schalter', an: typeof s.output === 'boolean' ? s.output : null,
          leistung_w: zahl(s.apower), energie_kwh: zahl((s.aenergy?.total ?? NaN) / 1000, 3), temperatur_c: zahl(s.temperature?.tC) });
        break;
      case 'light':
        liste.push({ ...k, art: 'licht', an: typeof s.output === 'boolean' ? s.output : null,
          helligkeit: typeof s.brightness === 'number' ? s.brightness : null, leistung_w: zahl(s.apower) });
        break;
      case 'cover':
        liste.push({ ...k, art: 'rollladen', zustand: s.state || null,
          position: typeof s.current_pos === 'number' ? s.current_pos : null, leistung_w: zahl(s.apower) });
        break;
      case 'pm1': case 'em1':
        liste.push({ ...k, art: 'leistung', leistung_w: zahl(s.apower ?? s.act_power), spannung_v: zahl(s.voltage),
          energie_kwh: zahl((s.aenergy?.total ?? s.total_act_energy ?? NaN) / 1000, 3) });
        break;
      case 'input':
        liste.push({ ...k, art: 'eingang', zustand: typeof s.state === 'boolean' ? s.state : null,
          ...(typeof s.percent === 'number' ? { prozent: zahl(s.percent) } : {}),
          ...(s.counts ? { zaehler: s.counts.total ?? null } : {}) });
        break;
      case 'script':
        liste.push({ ...k, art: 'skript', laeuft: Boolean(s.running), fehler: Array.isArray(s.errors) && s.errors.length ? s.errors.join(', ') : null });
        break;
      case 'bthomedevice': {
        const addr = String(cfg.addr || '').toLowerCase() || null;
        const e = { ...k, art: 'ble-geraet', adresse: addr, batterie: typeof s.battery === 'number' ? s.battery : null,
          rssi: typeof s.rssi === 'number' ? s.rssi : null, zuletzt: zeitIso(s.last_updated_ts) };
        liste.push(e);
        if (addr) bleGeraete.set(addr, e);
        break;
      }
      case 'bthomesensor': {
        const [groesse, einheit] = BTHOME[cfg.obj_id] || ['wert', null];
        liste.push({ ...k, art: 'messwert', groesse, einheit, wert: typeof s.value === 'number' ? zahl(s.value, 2) : (s.value ?? null),
          ble: String(cfg.addr || '').toLowerCase() || null, zuletzt: zeitIso(s.last_updated_ts) });
        break;
      }
      default:
        if (MESSWERTE[typ]) {
          const m = MESSWERTE[typ];
          const w = m.wert(s);
          liste.push({ ...k, art: 'messwert', groesse: m.groesse, einheit: m.einheit, wert: typeof w === 'number' ? zahl(w) : (w ?? null) });
        }
    }
  }
  // BLE-Sensoren unter ihr Gerät hängen (Name des Geräts mitgeben).
  for (const k of liste) if (k.art === 'messwert' && k.ble && bleGeraete.has(k.ble)) k.ble_geraet = bleGeraete.get(k.ble).key;
  return liste.sort((a, b) => ordnung(a) - ordnung(b) || a.key.localeCompare(b.key, 'de', { numeric: true }));
}

const ORDNUNG = ['schalter', 'licht', 'rollladen', 'leistung', 'eingang', 'messwert', 'ble-geraet', 'skript'];
const ordnung = (k) => ORDNUNG.indexOf(k.art);

// ─── ioBroker (shelly.0): Batteriegeräte, BLE ohne BTHome am Shelly, Gen1 Gas ──────

// Letzter Teil des State-Namens (relativ zum Gerät) → Grösse. Nur diese werden gezeigt.
const IOB = [
  [/^(battery|DevicePower0\.BatteryPercent|sensor\.battery)$/, 'batterie', '%'],
  [/^(temperature|Temperature\d\.Celsius|tmp\.temperatureC)$/, 'temperatur', '°C'],
  [/^(humidity|Humidity\d\.Relative|hum\.value)$/, 'feuchte', '%'],
  [/^(illuminance|lux\.value)$/, 'helligkeit', 'lx'],
  [/^window$/, 'fenster', null],
  [/^(rotation|tilt)$/, 'neigung', '°'],
  [/^button_\d+$/, 'taste', null],
  [/^motion$/, 'bewegung', null],
  [/^DevicePower\d\.ExternalPower$/, 'netzbetrieb', null],
  [/^Gas\.AlarmState$/, 'gas_alarm', null],
  [/^Gas\.Concentration$/, 'gas', 'ppm'],
  [/^Gas\.SensorState$/, 'gas_sensor', null],
  [/^Gas\.SelfTestState$/, 'gas_selbsttest', null],
];

const GROESSE_NAMEN = {
  batterie: 'Batterie', temperatur: 'Temperatur', feuchte: 'Feuchte', helligkeit: 'Helligkeit', fenster: 'Fenster offen',
  neigung: 'Neigung', taste: 'Taste', bewegung: 'Bewegung', netzbetrieb: 'Netzbetrieb', gas_alarm: 'Gas-Alarm',
  gas: 'Gas', gas_sensor: 'Gas-Sensor', gas_selbsttest: 'Selbsttest',
};

/** ioBroker-States eines Geräts (relativer Name → { val, ts }) → Messwerte. */
function ausIobroker(states) {
  const liste = [];
  for (const [rel, s] of Object.entries(states || {})) {
    const treffer = IOB.find(([re]) => re.test(rel));
    if (!treffer) continue;
    const [, groesse, einheit] = treffer;
    let wert = s?.val ?? null;
    if (groesse === 'fenster' || groesse === 'bewegung') wert = wert === null ? null : Boolean(Number(wert) || wert === true);
    else if (typeof wert === 'number') wert = zahl(wert, 2);
    const nr = /(\d+)$/.exec(rel);
    liste.push({ key: `iob:${rel}`, art: 'messwert', name: GROESSE_NAMEN[groesse] + (groesse === 'taste' && nr ? ' ' + nr[1] : ''),
      groesse, einheit, wert, zuletzt: typeof s?.ts === 'number' ? new Date(s.ts).toISOString() : null });
  }
  // Am Netz (Plus H&T mit USB-Netzteil) meldet das Gerät «Batterie 0 %»: weglassen.
  const amNetz = liste.some(x => x.groesse === 'netzbetrieb' && x.wert === true);
  return liste.filter(x => !(amNetz && x.groesse === 'batterie'))
    .sort((a, b) => a.key.localeCompare(b.key, 'de', { numeric: true }));
}

// ─── Bedienen ──────────────────────────────────────────────────────

/**
 * Anfrage zum Bedienen einer Komponente → RPC { methode, params } oder { fehler }.
 * Skripte nur für Technik (Entscheid 11.12.2026); das prüft der Aufrufer über nurTechnik.
 */
function befehl(komponente, body) {
  const [, id] = teile(komponente.key);
  const b = body || {};
  switch (komponente.art) {
    case 'schalter':
      if (typeof b.an !== 'boolean') return { fehler: 'an: true oder false' };
      return { methode: 'Switch.Set', params: { id, on: b.an } };
    case 'licht': {
      if (b.an === undefined && b.helligkeit === undefined) return { fehler: 'an oder helligkeit fehlt' };
      if (b.an !== undefined && typeof b.an !== 'boolean') return { fehler: 'an: true oder false' };
      if (b.helligkeit !== undefined && !(Number.isInteger(b.helligkeit) && b.helligkeit >= 0 && b.helligkeit <= 100)) return { fehler: 'helligkeit: 0 bis 100' };
      const params = { id };
      if (b.an !== undefined) params.on = b.an;
      if (b.helligkeit !== undefined) params.brightness = b.helligkeit;
      return { methode: 'Light.Set', params };
    }
    case 'rollladen':
      if (b.aktion === 'auf') return { methode: 'Cover.Open', params: { id } };
      if (b.aktion === 'zu') return { methode: 'Cover.Close', params: { id } };
      if (b.aktion === 'stopp') return { methode: 'Cover.Stop', params: { id } };
      if (b.aktion === 'position') {
        if (!(Number.isInteger(b.position) && b.position >= 0 && b.position <= 100)) return { fehler: 'position: 0 bis 100' };
        return { methode: 'Cover.GoToPosition', params: { id, pos: b.position } };
      }
      return { fehler: 'aktion: auf, zu, stopp oder position' };
    case 'skript':
      if (typeof b.laufen !== 'boolean') return { fehler: 'laufen: true oder false' };
      return { methode: b.laufen ? 'Script.Start' : 'Script.Stop', params: { id }, nurTechnik: true };
    default:
      return { fehler: 'Diese Komponente lässt sich nicht bedienen.' };
  }
}

/** Kurztext fürs Protokoll. */
function befehlText(k, body) {
  if (k.art === 'schalter') return body.an ? 'EIN' : 'AUS';
  if (k.art === 'licht') return [body.an === undefined ? null : (body.an ? 'EIN' : 'AUS'), body.helligkeit === undefined ? null : `${body.helligkeit} %`].filter(Boolean).join(' ');
  if (k.art === 'rollladen') return body.aktion === 'position' ? `Position ${body.position} %` : body.aktion;
  if (k.art === 'skript') return body.laufen ? 'gestartet' : 'gestoppt';
  return '';
}

const BEDIENBAR = ['schalter', 'licht', 'rollladen', 'skript'];

module.exports = { ausShelly, ausIobroker, befehl, befehlText, BEDIENBAR, KEY_RE, BTHOME, teile };
