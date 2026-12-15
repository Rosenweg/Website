// Regeln fuer Sitzungsschluessel von Stationen (routes/ssh-zugang.js).
// Seit dem 15.12.2026 belegt die Station die Anmeldung mit einem
// Kerberos-Ticket der Person (AD-Anmeldung, curl --negotiate).

// 'pflicht': Sitzungsschluessel nur mit Kerberos-Nachweis.
// 'uebergang' (Vorgabe, bis alle Stationen das Ticket mitschicken): ohne
// Nachweis nur fuer Konten ohne sudo — wie bisher.
function nachweisModus(env = process.env) {
  return env.SSH_SITZUNG_NACHWEIS === 'pflicht' ? 'pflicht' : 'uebergang';
}

/** Zaehlt dieser Schluessel fuer ein Konto mit/ohne sudo? */
function sitzungsschluesselZaehlt(k, sudo, modus = nachweisModus()) {
  if (!k || k.quelle !== 'sitzung') return true;
  if (k.nachweis === 'kerberos') return true;
  return !sudo && modus !== 'pflicht';
}

/** Passt das Ticket zur gemeldeten Person? */
function principalPasst(k, login, realm) {
  if (!k || !k.ok) return false;
  if (String(k.realm || '').toUpperCase() !== String(realm || '').toUpperCase()) return false;
  return String(k.principal || '').toLowerCase() === String(login || '').toLowerCase();
}

module.exports = { nachweisModus, sitzungsschluesselZaehlt, principalPasst };
