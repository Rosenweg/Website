// WLAN-Passwort (PPSK) eines privaten Netzes selber setzen (Mein Zugang).
//
// Das Passwort ist ein Eintrag in private_preshared_keys des WLANs «Rosenweg» auf der UDM
// ({networkconf_id, password}). Das Passwort entscheidet, in welchem Netz ein Geraet landet:
// darum darf es nirgends sonst vorkommen (anderer PPSK-Eintrag, Passphrase eines WLANs,
// anderer Netz-Antrag). Reine Hilfsfunktionen ohne Netz/DB, Tests: test/wlan-ppsk.test.js.

const SSID = 'Rosenweg';

/**
 * Fehlertext oder null. WPA2/WPA3-Passphrase: 8–63 druckbare ASCII-Zeichen (0x20–0x7E).
 * Leerzeichen am Anfang/Ende werden abgelehnt (gehen beim Abtippen/Kopieren verloren).
 */
function passwortFehler(pw) {
  if (typeof pw !== 'string') return 'Passwort fehlt';
  if (pw.length < 8 || pw.length > 63) return 'Das Passwort braucht 8 bis 63 Zeichen';
  if (!/^[\x20-\x7e]+$/.test(pw)) return 'Nur druckbare Zeichen ohne Umlaute (A–Z, a–z, 0–9, Satzzeichen, Leerzeichen)';
  if (pw !== pw.trim()) return 'Kein Leerzeichen am Anfang oder Ende';
  return null;
}

/**
 * true, wenn pw schon anderswo vergeben ist:
 *   - in private_preshared_keys irgendeines WLANs mit einem anderen networkconf_id,
 *   - als x_passphrase irgendeines WLANs,
 *   - als WLAN-Passwort eines anderen Netz-Antrags (andereAntraege: Liste von Passwoertern).
 * Eintraege mit dem eigenen networkconf_id zaehlen nicht (das ist das eigene Netz).
 */
function passwortVergeben(pw, wlanconf, eigeneNetzId, andereAntraege = []) {
  for (const w of wlanconf || []) {
    if (!w || typeof w !== 'object') continue;
    if (typeof w.x_passphrase === 'string' && w.x_passphrase === pw) return true;
    for (const p of Array.isArray(w.private_preshared_keys) ? w.private_preshared_keys : []) {
      if (p && p.password === pw && p.networkconf_id !== eigeneNetzId) return true;
    }
  }
  return (andereAntraege || []).some((x) => x === pw);
}

/**
 * Neue PPSK-Liste: der Eintrag des Netzes bekommt das neue Passwort, alles andere bleibt
 * unveraendert (auch weitere Felder des Eintrags). Gibt es mehrere Eintraege fuer das Netz,
 * wird der mit dem bisherigen Passwort ersetzt, sonst der erste; gibt es keinen, wird einer
 * angehaengt. Die uebergebene Liste wird nicht veraendert.
 */
function ppskErsetzen(liste, networkconfId, neu, bisher) {
  // ALLE Eintraege dieses Netzes fallen weg (auch alte Doppel), genau einer mit dem
  // neuen Passwort kommt an die Stelle des ersten — sonst gaelte ein altes Passwort weiter.
  const ein = Array.isArray(liste) ? liste : [];
  const out = [];
  let platz = -1, vorlage = null;
  for (const p of ein) {
    if (p && typeof p === 'object' && p.networkconf_id === networkconfId) {
      if (platz < 0) { platz = out.length; vorlage = p; }
      continue;
    }
    out.push(p && typeof p === 'object' ? { ...p } : p);
  }
  if (platz < 0) out.push({ password: neu, networkconf_id: networkconfId });
  else out.splice(platz, 0, { ...vorlage, password: neu });
  return out;
}

/** Das WLAN «Rosenweg» aus rest/wlanconf (oder null). */
function rosenwegWlan(wlanconf) {
  return (wlanconf || []).find((w) => w && w.name === SSID) || null;
}

module.exports = { SSID, passwortFehler, passwortVergeben, ppskErsetzen, rosenwegWlan };
