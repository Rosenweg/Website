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
//   - Karenz: KARENZ_TAGE ab dem ersten Lauf, in dem niemand mehr dort wohnt, mit Ankuendigung an
//     die Technik. Eine Korrektur in dieser Zeit beendet sie, ohne dass sich an der Dose etwas aendert.
//   - Unsicher (Wohnung ohne jede Person, Adresse steht nirgends mehr) oder viele Wechsel auf
//     einmal: nichts wegnehmen, nur melden. Die Karenz beginnt danach von vorn.
//   - Je Auszug wird einmal weggenommen: legt die Technik das Netz danach wieder an die Dose, bleibt es.
// Gemeldet wird je Netz nur, wenn sich seine Lage (stand) aendert – nicht jede Stunde.
'use strict';

const KARENZ_TAGE = 7;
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

const datum = d => new Intl.DateTimeFormat('de-CH', { timeZone: 'Europe/Zurich', day: 'numeric', month: 'numeric', year: 'numeric' }).format(d);

/** Meldung an die Technik. v: { name, vlan_id, wohnung }; ohne Personennamen und Adressen. */
function meldung(stand, v, { am, offen = [], fest = false } = {}) {
  const netz = `Netz «${v.name || `VLAN ${v.vlan_id}`}» (VLAN ${v.vlan_id}) an der Netzwerkdose von ${v.wohnung || 'einer Wohnung'}`;
  const bleibt = 'Soll es bleiben, tragen Sie bitte jemanden aus der Wohnung als Mitnutzer ein oder berichtigen Sie die Personendaten.';
  switch (stand) {
    case 'karenz': return `${netz}: Dort wohnt niemand mehr, dem das Netz gehört. Am ${datum(am)} nehmen wir es von der Dose, dann liegt wieder das Hausnetz an. ${bleibt}`;
    case 'entfernt': return `${netz}: Nach dem Auszug von der Dose genommen, das Hausnetz liegt wieder an. Das Netz selbst besteht weiter.`
      + (offen.length ? ' Der Switch hat die Änderung noch nicht angenommen, wir versuchen es von selbst erneut.' : '')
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
 *   entfernen(id)           -> { offen: [Anschluss], fest: bool, liegt_noch: bool }
 *   melden(text), jetzt() -> Date, an: bool, log }
 * Wirft beim Lesen, bevor irgendetwas geaendert ist.
 */
async function lauf(d) {
  const { antraege, kontakte, lage } = await d.lesen();
  const jetzt = d.jetzt();
  const texte = [];
  for (const z of plan({ antraege, kontakte, lage, jetzt, an: d.an })) {
    const v = antraege.find(a => a.id === z.id);
    try {
      let angaben = { am: z.fehlt_seit && new Date(z.fehlt_seit.getTime() + KARENZ_TAGE * TAG) };
      if (z.tun === 'entfernen') {
        const r = await d.entfernen(z.id);
        // Dose gerade belegt oder Datenbank weg: nichts merken, der naechste Lauf versucht es wieder.
        if (r.liegt_noch) { d.log.warn(`[dose-wohnsitz] Netz ${z.id}: noch an der Dose, naechster Versuch im naechsten Lauf`); continue; }
        Object.assign(z, { stand: 'entfernt', fehlt_seit: null });
        angaben = r;
        d.log.log(`[dose-wohnsitz] Netz ${z.id}: nach Auszug von der Dose genommen`);
      }
      if (z.gesehen !== !!v.gesehen || z.stand !== (v.stand || null) || +(z.fehlt_seit || 0) !== +(v.fehlt_seit || 0)) await d.merken(z.id, z);
      if (z.tun) texte.push(meldung(z.stand, v, angaben));
    } catch (err) { d.log.error(`[dose-wohnsitz] Netz ${z.id}:`, err.message); }
  }
  if (texte.length) await d.melden(texte.join('\n\n'));
  return texte;
}

module.exports = { KARENZ_TAGE, HOECHSTENS_WOHNUNGEN, vielGeaendert, plan, meldung, lauf };
