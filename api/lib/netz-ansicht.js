'use strict';
// Was von einem Netz-Antrag (Zeile aus isp_vlan_requests) oder vom Ergebnis einer
// Provisionierung in den Antworten der SCHREIBENDEN Wege den Server verlaesst
// (POST/PUT /api/isp/vlan-requests, POST …/provision): nie das WLAN-Passwort.
// Stattdessen sagt has_wlan_password, ob eines hinterlegt ist (wie in der Liste).
// Lesen kann es der Antragsteller/Mitnutzer ueber die Liste, die Technik ueber
// GET …/wlan-passwort (wird protokolliert) – und nur dort.
const GEHEIM = ['wlan_password'];

function netzAnsicht(zeile) {
  if (!zeile || typeof zeile !== 'object' || Array.isArray(zeile)) return zeile;
  const aus = { ...zeile };
  for (const feld of GEHEIM) delete aus[feld];
  if ('wlan_password' in zeile) aus.has_wlan_password = !!zeile.wlan_password;
  if (aus.provisioning) aus.provisioning = netzAnsicht(aus.provisioning);
  return aus;
}

module.exports = { netzAnsicht, GEHEIM };
