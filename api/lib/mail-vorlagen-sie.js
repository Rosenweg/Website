// Mailvorlagen in der Datenbank auf die Sie-Form umstellen (Entscheid Stefan, 26.12.2026).
//
// mail_templates wird beim Start nur gefuellt, wenn ein Eintrag fehlt (seedMailTemplates in
// server.js). Eine geaenderte Standardvorlage kommt dort also nie an. Darum hier einmalig: steht in
// der Datenbank noch GENAU der alte Standard (Betreff und Text, kein eigener HTML-Teil), wird er
// durch den heutigen ersetzt. Im Vorlagen-Editor angepasste Vorlagen bleiben unveraendert; spricht
// eine davon noch mit «du» an, steht sie im Protokoll. Beliebig oft wiederholbar.

// Die alten Standardtexte. Nur zum Vergleich, nicht aendern.
const ALT = [
  {
    source_type: 'auslage-status',
    subject_template: 'Auslage {{label}}: {{chf betrag_chf}} ({{beschreibung_kurz}})',
    body_template:
      'Hallo {{user_name}},\n'
      + '\n'
      + 'deine Auslage vom {{datum}} über {{chf betrag_chf}} wurde {{label}}.\n'
      + '{{#if bemerkung_ausschuss}}\n'
      + 'Bemerkung Ausschuss: {{bemerkung_ausschuss}}\n'
      + '{{/if}}\n'
      + 'Details: {{site_url}}/auslagen.html',
  },
  {
    source_type: 'reklamation-status',
    subject_template: 'Deine Reklamation #{{reklamation_id}} wurde {{label}}',
    body_template:
      'Hallo {{person_name}},\n'
      + '\n'
      + 'deine Reklamation "{{beschreibung_kurz}}" wurde {{label}}.\n'
      + '{{#if notiz}}\n'
      + 'Bemerkung: {{notiz}}\n'
      + '{{/if}}\n'
      + 'Details: {{site_url}}/reklamationen.html',
  },
  {
    source_type: 'verwaltung-mail-pending',
    subject_template: 'Verwaltungs-Mail wartet auf Freigabe: {{betreff_kurz}}',
    body_template:
      'Eine ausgehende Mail an die Verwaltung wartet auf deine Freigabe.\n'
      + '\n'
      + 'Quelle:   {{quelle}}\n'
      + 'An:       {{an}}\n'
      + '{{#if cc}}CC:       {{cc}}\n'
      + '{{/if}}Betreff:  {{betreff}}\n'
      + 'Eingestellt von: {{eingestellt_von}}\n'
      + '\n'
      + 'Aktuell {{pending_count}} Mail{{#if mehrere}}s{{/if}} pending.\n'
      + '\n'
      + 'Zur Freigabe / Bearbeitung / Ablehnung:\n'
      + '{{site_url}}/verwaltung-mail-outbox.html',
  },
  {
    source_type: 'vollmacht-bevollmaechtigt',
    subject_template: 'Du wurdest bevollmächtigt: {{vollmachtgeber}}',
    body_template:
      'Hallo {{empfaenger_name}},\n'
      + '\n'
      + '{{vollmachtgeber}} hat dich bevollmächtigt ({{art_text}}).\n'
      + '\n'
      + '{{#if wohnung}}Wohnung: {{wohnung}}\n'
      + '{{/if}}{{#if geltungsbereich}}Gilt für: {{geltungsbereich}}\n'
      + '{{/if}}{{#if versammlung}}Versammlung: {{versammlung}}\n'
      + '{{/if}}Gültig: ab {{gueltig_ab}}, {{gueltig_bis}}\n'
      + '\n'
      + 'Die Vollmacht ansehen: {{url}}\n'
      + '\n'
      + 'Diese Nachricht kommt automatisch von Rosenweg. Mails zu Vollmachten abstellen: {{abmelden_url}}',
  },
  {
    source_type: 'vollmacht-miteigentuemer',
    subject_template: 'Neue Vollmacht für deine Wohnung{{#if wohnung}} ({{wohnung}}){{/if}}',
    body_template:
      'Hallo {{empfaenger_name}},\n'
      + '\n'
      + 'für {{#if wohnung}}die Wohnung {{wohnung}}{{/if}}{{#if kein_wohnung}}deine Wohnung{{/if}} ist eine neue Vollmacht aktiv:\n'
      + '\n'
      + 'Erteilt von: {{vollmachtgeber}}\n'
      + 'Bevollmächtigt: {{bevollmaechtigter}}\n'
      + 'Art: {{art_text}}\n'
      + '{{#if geltungsbereich}}Gilt für: {{geltungsbereich}}\n'
      + '{{/if}}Gültig: ab {{gueltig_ab}}, {{gueltig_bis}}\n'
      + '\n'
      + 'Alle Vollmachten ansehen (und widerrufen, wenn du dazu berechtigt bist): {{url}}\n'
      + '\n'
      + 'Diese Nachricht kommt automatisch von Rosenweg. Mails zu Vollmachten abstellen: {{abmelden_url}}',
  },
  {
    source_type: 'wasch-sperrzeit',
    subject_template: 'Waschküche: {{storniert_text}} ({{grund}})',
    body_template:
      'Hallo {{user_name}},\n'
      + '\n'
      + '{{raum}} ist gesperrt: {{grund}}\n'
      + 'Gesperrt: {{zeitraum}}\n'
      + '\n'
      + 'Darum {{diese_reservationen}} von dir storniert:\n'
      + '{{#each reservationen}}  – {{text}}\n'
      + '{{/each}}\n'
      + 'Bitte reserviere eine andere Zeit: {{url}}\n'
      + '\n'
      + 'Diese E-Mail wurde automatisch versendet.',
  },
];

const DU = /(^|[^\p{L}])(du|dich|dir|dein(e[nmrs]?)?)(?![\p{L}])/iu;

/**
 * vorlagen: die heutigen Standardvorlagen (MAIL_TEMPLATE_DEFAULTS).
 * -> { ersetzt: [source_type], offen: [source_type mit «du», von Hand angepasst] }
 */
async function aufSieUmstellen(pool, vorlagen) {
  const ersetzt = [];
  for (const alt of ALT) {
    const neu = vorlagen.find(v => v.source_type === alt.source_type && !v.empfaenger_kategorie);
    if (!neu) continue;
    const r = await pool.query(
      `UPDATE mail_templates SET subject_template = $4, body_template = $5, updated_at = NOW()
        WHERE source_type = $1 AND empfaenger_kategorie IS NULL AND body_html_template IS NULL
          AND subject_template = $2 AND body_template = $3`,
      [alt.source_type, alt.subject_template, alt.body_template, neu.subject_template, neu.body_template]);
    if (r.rowCount) ersetzt.push(alt.source_type);
  }
  const alle = await pool.query('SELECT source_type, subject_template, body_template, body_html_template FROM mail_templates');
  const offen = alle.rows
    .filter(t => DU.test([t.subject_template, t.body_template, t.body_html_template].filter(Boolean).join('\n')))
    .map(t => t.source_type);
  return { ersetzt, offen };
}

module.exports = { ALT, DU, aufSieUmstellen };
