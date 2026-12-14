// Internet (ISP): Hilfen zu UniFi-Geraeten (ohne Abhaengigkeiten, damit testbar).

// Stromversorgungen (USP-RPS, USP-RPS-Pro) meldet UniFi ebenfalls als type 'usw' —
// sie haben aber keine Netzwerk-Ports, an die ein Anschluss gehoert.
const KEIN_SWITCH_MODELL = /RPS/i;

/** Echter Switch fuer die Port-Auswahl: type usw, kein RPS-Modell, mehr als ein Port. */
function istEchterSwitch(dev) {
  if (!dev || dev.type !== 'usw') return false;
  if (KEIN_SWITCH_MODELL.test(String(dev.model || '')) || KEIN_SWITCH_MODELL.test(String(dev.model_name || ''))
    || KEIN_SWITCH_MODELL.test(String(dev.shortname || ''))) return false;
  return Array.isArray(dev.port_table) && dev.port_table.length > 1;
}

module.exports = { istEchterSwitch };
