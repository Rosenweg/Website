// Mail-Relays: was die MX-Pruefung aus dem Ergebnis macht (ohne Abhaengigkeiten, damit testbar).
//
// Dieselbe Entscheidung gilt fuer den Knopf «MX pruefen» (POST /api/isp/mail-relays/:id/recheck-dns)
// und fuer den 5-Minuten-Lauf (ispRecheckPendingDns). Der Lauf zaehlt als Nicht-Admin: eine passende
// MX hebt pending_dns nur auf pending_admin — freigeschaltet wird nie automatisch, denn das Ziel
// (target_host, IMAPS/SMTPS) waehlt der Kunde frei und sieht immer ein Admin an.

/** Passt einer der MX-Eintraege exakt auf einen der erlaubten Namen? */
function mxPasst(mx, erlaubteMx) {
  const erlaubt = (erlaubteMx || []).map(n => String(n || '').toLowerCase().replace(/\.$/, '')).filter(Boolean);
  // Exakter Vergleich: includes() auf dem Text liess z. B. public.rosenweg4303.ch.fremd.example gelten.
  return Array.isArray(mx) && mx.some(m => erlaubt.includes(String(m?.exchange || '').toLowerCase().replace(/\.$/, '')));
}

/**
 * Welche Felder setzt die Pruefung? relay = Zeile aus isp_mail_relays.
 * Ergebnis: { last_dns_check_at, [approval_status, dns_verified_at, active, approval_reason] }
 */
function mxAktualisierung(relay, { matches, admin = false, jetzt = new Date() } = {}) {
  if (!matches) return { last_dns_check_at: jetzt };
  const status = relay.approval_status || 'approved';
  // Kunden-Ziele fuer IMAP/SMTPS gibt "MX pruefen" auch beim Admin nicht frei —
  // die braucht die ausdrueckliche Freigabe (Genehmigen-Knopf), sonst wuerde
  // ein Klick auf die MX-Pruefung ungesehene Weiterleitungen einschalten.
  const kundenZiele = !!(relay.imap_host || relay.imap_sni_hostname || relay.smtps_host || relay.smtps_sni_hostname);
  if (admin && (status === 'approved' || !kundenZiele)) {
    return { approval_status: 'approved', dns_verified_at: jetzt, last_dns_check_at: jetzt, active: true, approval_reason: 'MX zeigt auf PMG' };
  }
  if (status === 'pending_dns' || admin) {
    return { approval_status: 'pending_admin', dns_verified_at: jetzt, last_dns_check_at: jetzt, approval_reason: 'MX ok — Ziel wartet auf Admin-Freigabe' };
  }
  return { dns_verified_at: jetzt, last_dns_check_at: jetzt };
}

module.exports = { mxPasst, mxAktualisierung };
