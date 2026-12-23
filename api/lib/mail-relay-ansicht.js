// Was von einem Mail-Relay (Zeile aus isp_mail_relays) den Server verlaesst.
// Der private DKIM-Schluessel bleibt IMMER auf dem Server — auch fuer die
// Technik und auch in den Antworten von POST/PUT. Stattdessen sagt
// dkim_gesetzt, ob einer hinterlegt ist. Schreiben (PUT dkim_private_key,
// nur Technik) bleibt moeglich.
const GEHEIM = ['dkim_private_key'];

function relayAnsicht(zeile) {
  if (!zeile || typeof zeile !== 'object') return zeile;
  const aus = { ...zeile };
  for (const feld of GEHEIM) delete aus[feld];
  aus.dkim_gesetzt = !!(zeile.dkim_private_key && String(zeile.dkim_private_key).trim());
  return aus;
}

module.exports = { relayAnsicht, GEHEIM };
