// Was von einem Mail-Relay (Zeile aus isp_mail_relays) den Server verlaesst.
// Der private DKIM-Schluessel bleibt IMMER auf dem Server — auch fuer die
// Technik und auch in den Antworten von POST/PUT. Stattdessen sagt
// dkim_gesetzt, ob einer hinterlegt ist. Schreiben (PUT dkim_private_key,
// nur Technik) bleibt moeglich.
const GEHEIM = ['dkim_private_key'];

//
// Erste Linie: der Server LIEST den Schluessel gar nicht erst (spaltenSql statt SELECT * /
// RETURNING *). Im Server braucht ihn niemand – er wird nur geschrieben. relayAnsicht bleibt
// als zweite Linie vor jeder Antwort.
// SPALTEN = alle Spalten von isp_mail_relays ausser den geheimen; ein Test gleicht die Liste
// mit dem Schema in server.js (initDB) ab, damit eine neue Spalte nicht still fehlt.
const SPALTEN = [
  'id', 'domain', 'target_host', 'target_port', 'target_use_mx', 'owner_email', 'wohnung_id',
  'dkim_selector', 'approval_status', 'dns_verified_at', 'approval_reason', 'last_dns_check_at',
  'active', 'notizen', 'pmg_synced_at', 'created_at', 'updated_at', 'owner_group',
  'imap_sni_hostname', 'imap_host', 'imap_port', 'smtps_sni_hostname', 'sni_alias', 'smtps_host', 'smtps_port',
  'mailcow_managed', 'allowed_groups', 'outbound_via_smarthost',
  'smtp2go_dkim_verified', 'smtp2go_rpath_verified', 'smtp2go_last_verify_at', 'smtp2go_dns_records',
];

/** Spaltenliste fuer SELECT/RETURNING; alias z. B. 'r' fuer «r.id, r.domain, …». Dazu dkim_gesetzt. */
function spaltenSql(alias) {
  if (alias !== undefined && !/^[a-z][a-z0-9_]{0,10}$/.test(String(alias))) throw new Error('ungültiger Alias');
  const p = alias ? `${alias}.` : '';
  return SPALTEN.map(c => p + c).join(', ')
    + `, (${p}dkim_private_key IS NOT NULL AND btrim(${p}dkim_private_key) <> '') AS dkim_gesetzt`;
}

function relayAnsicht(zeile) {
  if (!zeile || typeof zeile !== 'object') return zeile;
  const aus = { ...zeile };
  for (const feld of GEHEIM) delete aus[feld];
  // Kam der Schluessel doch mit, zaehlt er; sonst die Auskunft der Datenbank (spaltenSql).
  aus.dkim_gesetzt = 'dkim_private_key' in zeile
    ? !!(zeile.dkim_private_key && String(zeile.dkim_private_key).trim())
    : zeile.dkim_gesetzt === true;
  return aus;
}

module.exports = { relayAnsicht, spaltenSql, SPALTEN, GEHEIM };
