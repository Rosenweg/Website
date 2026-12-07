// SPDX-License-Identifier: GPL-3.0-or-later
// Dienstwacht: Text der Meldung an die Technik (routes/ssh-zugang.js).
'use strict';

/**
 * Text der WhatsApp-Meldung: was neu ist, dann der Gesamtstand und der Link zur Liste im NOC.
 * Bis 07.12.2026 stand nur das Neue da; wie viel insgesamt offen ist, sah man nirgends.
 */
function dienstwachtText({ knoten, melden, gesamt, url }) {
  const zeigen = melden.slice(0, 12);
  const zeilen = zeigen.map(f => `• ${f.host}: ${f.unit} (${f.zustand})`);
  if (melden.length > zeigen.length) zeilen.push(`• … und ${melden.length - zeigen.length} weitere`);
  const t = [`Dienstwacht ${knoten}: ${melden.length} ${melden.length === 1 ? 'neuer Befund' : 'neue Befunde'}`, ...zeilen];
  if (gesamt) {
    t.push('', `Offen insgesamt: ${gesamt.n} ${gesamt.n === 1 ? 'Befund' : 'Befunde'} in ${gesamt.hosts} ${gesamt.hosts === 1 ? 'Container/Knoten' : 'Containern/Knoten'}`
      + (gesamt.alt ? `, davon ${gesamt.alt} älter als ein Tag` : ''));
  }
  if (url) t.push(`Liste: ${url}`);
  return t.join('\n');
}

module.exports = { dienstwachtText };
