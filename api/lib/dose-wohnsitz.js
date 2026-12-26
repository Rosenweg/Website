// Mieterwechsel bei den Netzen an der Wohnungsdose (lib/dose-netze.js).
//
// Entscheid Stefan 26.12.2026 («Automatisch weg»): Wohnt niemand mehr in der Wohnung, dem ein
// Netz gehoert, nimmt der Server es von der Dose, das Hausnetz liegt wieder an, die Technik bekommt
// eine Meldung. Das Netz selbst bleibt bestehen. Netze von Vermietern, die nie dort wohnten,
// bleiben liegen und werden nur gemeldet.
//
// Vorsicht vor falschen Personendaten:
//   - «Wohnte dort» gilt nur, wenn der Server die antragstellende Person seit dieser Aenderung
//     einmal als Bewohner DIESER Wohnung gesehen hat (gesehen). Sonst nur melden.
//   - Karenz: KARENZ_TAGE (Entscheid Stefan 26.12.2026: 1 Tag), volle 24 Stunden ab der Ankuendigung
//     an die Technik. Liess sie sich nicht abschicken, laeuft die Frist nicht. Eine Korrektur in dieser Zeit beendet sie, ohne dass sich an der Dose etwas aendert.
//   - Unsicher (Wohnung ohne jede Person, Adresse steht nirgends mehr) oder viele Wechsel auf
//     einmal: nichts wegnehmen, nur melden. Die Karenz beginnt danach von vorn.
//   - Je Auszug wird einmal weggenommen: legt die Technik das Netz danach wieder an die Dose, bleibt es.
// Gemeldet wird je Netz nur, wenn sich seine Lage (stand) aendert – nicht jede Stunde.
'use strict';

const KARENZ_TAGE = 1;
const TAG = 24 * 60 * 60 * 1000;
const HOECHSTENS_WOHNUNGEN = 3;        // mehr Wohnungen gleichzeitig ohne Eigentuemer ihres Netzes: anhalten
const WECHSEL_ANZAHL = 5, WECHSEL_ANTEIL = 0.1;   // Personendaten: beides ueberschritten = anhalten

const klein = x => String(x || '').trim().toLowerCase();

/** Haben sich in der letzten Woche auffaellig viele Wohnungen geaendert? lage: { bewohnt, gewechselt } */
const vielGeaendert = l => l.gewechselt > WECHSEL_ANZAHL && l.gewechselt > l.bewohnt * WECHSEL_ANTEIL;

/**
 * antraege: laufende Netze [{ id, wohnung_id, antragsteller_email, mitnutzer_emails, an_dose, nur_fest,
 *           gesehen, fehlt_seit: Date | null, stand }]
 * kontakte: Personen dieser Wohnungen [{ wohnung_id, emails: [], wohnt, kuenftig, aktiv }]
 * Ergebnis je Netz { id, gesehen, fehlt_seit, stand, tun: null | 'melden' | 'entfernen' }.
 *   stand: null (jemand wohnt dort) | 'nie' | 'unsicher' | 'fest' | 'angehalten' | 'karenz' | 'entfernt'
 */
function plan({ antraege, kontakte, lage, jetzt, an = true }) {
  const aus = [], offen = [];
  for (const v of antraege) {
    const hier = kontakte.filter(k => Number(k.wohnung_id) === Number(v.wohnung_id));
    const von = email => (klein(email) ? hier.filter(k => k.emails.map(klein).includes(klein(email))) : []);
    const antragsteller = von(v.antragsteller_email);
    const gesehen = !!v.gesehen || antragsteller.some(k => k.wohnt);
    const z = { id: v.id, gesehen, fehlt_seit: null, stand: v.stand || null, tun: null };
    aus.push(z);
    const neu = stand => { z.tun = v.stand === stand ? null : 'melden'; z.stand = stand; };
    // kuenftig: Einzug eingetragen, Datum noch nicht erreicht – die Person gehoert zur Wohnung
    if ([v.antragsteller_email, ...(v.mitnutzer_emails || [])].some(e => von(e).some(k => k.wohnt || k.kuenftig))) { z.stand = null; continue; }
    if (v.stand === 'entfernt') continue;
    if (!v.an_dose) { z.stand = null; continue; }
    if (!gesehen) { neu('nie'); continue; }
    if (!hier.some(k => k.aktiv) || !antragsteller.length) { neu('unsicher'); continue; }
    if (v.nur_fest) { neu('fest'); continue; }
    offen.push({ v, z, neu });
  }
  const halt = !an || vielGeaendert(lage) || new Set(offen.map(o => Number(o.v.wohnung_id))).size > HOECHSTENS_WOHNUNGEN;
  for (const { v, z, neu } of offen) {
    if (halt) { neu('angehalten'); continue; }
    z.fehlt_seit = v.fehlt_seit || jetzt;
    // Weggenommen wird nur nach einer Ankuendigung (stand «karenz»), nie im selben Lauf
    if (v.stand === 'karenz' && jetzt - z.fehlt_seit >= KARENZ_TAGE * TAG) z.tun = 'entfernen';
    else neu('karenz');
  }
  return aus;
}

/** Fruehester Zeitpunkt des Wegnehmens. */
const wegAb = fehltSeit => new Date(new Date(fehltSeit).getTime() + KARENZ_TAGE * TAG);

/** Lage eines Netzes fuer die Technik-Ansicht der Dose oder null. zeile: { stand, fehlt_seit } */
const KURZ = {
  karenz: 'Ausgezogen: kommt nach der Frist von der Dose.',
  entfernt: 'Nach dem Auszug von der Dose genommen.',
  nie: 'Niemand in der Wohnung, dem das Netz gehört. Die antragstellende Person hat nach unserem Stand nie dort gewohnt. Es bleibt an der Dose.',
  unsicher: 'Ob noch jemand dort wohnt, dem das Netz gehört, ist aus den Personendaten nicht sicher zu erkennen. Es bleibt an der Dose.',
  fest: 'Ausgezogen, aber die Dose ist fest eingestellt. Das Netz bleibt an der Dose.',
  angehalten: 'Ausgezogen, das automatische Wegnehmen ist angehalten. Das Netz bleibt an der Dose.',
};
function sicht(zeile) {
  if (!zeile || !KURZ[zeile.stand]) return null;
  return { stand: zeile.stand, text: KURZ[zeile.stand], weg_ab: zeile.stand === 'karenz' && zeile.fehlt_seit ? wegAb(zeile.fehlt_seit).toISOString() : null };
}

const zeitpunkt = d => new Intl.DateTimeFormat('de-CH', { timeZone: 'Europe/Zurich', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);

/**
 * Meldung an die Technik, ohne Personennamen und Adressen. v: { name, vlan_id, wohnung, ungetaggt }
 * war (beim Wegnehmen): wie das Netz an den Dosen lag, ['ungetaggt' | 'getaggt' | 'ruht', …].
 */
function meldung(stand, v, { am, offen = [], fest = false, war = [] } = {}) {
  const netz = `Netz «${v.name || `VLAN ${v.vlan_id}`}» (VLAN ${v.vlan_id}) an der Netzwerkdose von ${v.wohnung || 'einer Wohnung'}`;
  const bleibt = 'Soll es bleiben, tragen Sie bitte jemanden aus der Wohnung als Mitnutzer ein oder berichtigen Sie die Personendaten.';
  switch (stand) {
    case 'karenz': return `${netz}: Dort wohnt niemand mehr, dem das Netz gehört. Ab ${zeitpunkt(am)} nehmen wir es von der Dose. ${v.ungetaggt ? 'Dann liegt dort wieder das Hausnetz ungetaggt an.' : 'Es liegt nur getaggt an, das ungetaggte Netz der Dose bleibt, wie es ist.'} ${bleibt}`;
    case 'entfernt': return `${netz}: Nach dem Auszug von der Dose genommen.`
      + (war.includes('ungetaggt') ? (offen.length ? ' Danach liegt dort wieder das Hausnetz ungetaggt an.' : ' Das Hausnetz liegt dort wieder ungetaggt an.')
        : war.includes('getaggt') ? ' Weg ist nur das getaggte Netz, das ungetaggte Netz der Dose bleibt, wie es ist.'
          : ' Es war nur gespeichert und lag nicht an, am Port ändert sich nichts.')
      + (offen.length ? ' Der Switch hat die Änderung noch nicht angenommen, wir versuchen es von selbst erneut.' : '')
      + ' Das Netz selbst besteht weiter.'
      + (fest ? ' An einer fest eingestellten Dose der Wohnung liegt es weiter an.' : '');
    case 'nie': return `${netz}: In der Wohnung wohnt niemand, dem das Netz gehört, und wir haben die antragstellende Person dort nie als Bewohner gesehen (z. B. Vermieter). Das Netz bleibt an der Dose. Bitte prüfen Sie, ob das so gewollt ist.`;
    case 'fest': return `${netz}: Dort wohnt niemand mehr, dem das Netz gehört. Die Dose ist fest eingestellt, darum ändern wir nichts. Bitte prüfen Sie sie.`;
    case 'unsicher': return `${netz}: Ob dort noch jemand wohnt, dem das Netz gehört, ist aus den Personendaten nicht sicher zu erkennen. Wir ändern nichts. Bitte prüfen Sie die Personen dieser Wohnung.`;
    case 'angehalten': return `${netz}: Dort wohnt niemand mehr, dem das Netz gehört. Das automatische Wegnehmen ist angehalten, weil sich viele Personendaten auf einmal geändert haben oder es ausgeschaltet ist. Wir ändern nichts. Bitte prüfen Sie die Dose.`;
    default: return null;
  }
}

/**
 * Ein Lauf. d = {
 *   lesen()                 -> { antraege, kontakte, lage }   wirft, wenn etwas nicht lesbar ist
 *   merken(id, { gesehen, fehlt_seit, stand })
 *   entfernen(id)           -> { offen: [Anschluss], war: […], fest: bool, liegt_noch: bool }
 *   melden(text) -> bool    false = nicht abgeschickt
 *   jetzt() -> Date, an: bool, log }
 * Wirft beim Lesen, bevor irgendetwas geaendert ist.
 */
async function lauf(d) {
  const { antraege, kontakte, lage } = await d.lesen();
  const jetzt = d.jetzt();
  const texte = [], angesagt = [];
  for (const z of plan({ antraege, kontakte, lage, jetzt, an: d.an })) {
    const v = antraege.find(a => a.id === z.id);
    try {
      let angaben = { am: z.fehlt_seit && wegAb(z.fehlt_seit) };
      if (z.tun === 'entfernen') {
        const r = await d.entfernen(z.id);
        // Dose gerade belegt oder Datenbank weg: nichts merken, der naechste Lauf versucht es wieder.
        if (r.liegt_noch) { d.log.warn(`[dose-wohnsitz] Netz ${z.id}: noch an der Dose, naechster Versuch im naechsten Lauf`); continue; }
        Object.assign(z, { stand: 'entfernt', fehlt_seit: null });
        angaben = r;
        d.log.log(`[dose-wohnsitz] Netz ${z.id}: nach Auszug von der Dose genommen`);
      }
      // Gemerkt wird eine Meldung erst, wenn sie abgeschickt ist – sonst wuerde nie jemand davon erfahren
      // und die Frist liefe ohne Ankuendigung.
      if (z.tun === 'melden') {
        // Eine laufende Frist endet aber sofort, auch wenn der Versand scheitert: sonst liefe sie weiter,
        // und das Netz ginge spaeter ohne neue Ankuendigung weg.
        if (v.stand === 'karenz') await d.merken(z.id, { gesehen: z.gesehen, fehlt_seit: null, stand: null });
        texte.push(meldung(z.stand, v, angaben)); angesagt.push(z); continue;
      }
      if (z.gesehen !== !!v.gesehen || z.stand !== (v.stand || null) || +(z.fehlt_seit || 0) !== +(v.fehlt_seit || 0)) await d.merken(z.id, z);
      if (z.tun) texte.push(meldung(z.stand, v, angaben));
    } catch (err) { d.log.error(`[dose-wohnsitz] Netz ${z.id}:`, err.message); }
  }
  if (texte.length && !await d.melden(texte.join('\n\n'))) {
    d.log.warn('[dose-wohnsitz] Meldung nicht abgeschickt, naechster Versuch im naechsten Lauf');
    return [];
  }
  for (const z of angesagt) await d.merken(z.id, z).catch(err => d.log.error(`[dose-wohnsitz] Netz ${z.id}:`, err.message));
  return texte;
}

module.exports = { KARENZ_TAGE, HOECHSTENS_WOHNUNGEN, vielGeaendert, plan, meldung, sicht, lauf };
