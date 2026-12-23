'use strict';
// Antrag auf Erschliessung (Entscheid Stefan 23.12.2026): Wohnungsdosen legt die Technik
// an. Gibt es zu einem Objekt noch keinen Anschluss, kann eine Person mit aktivem Kontakt
// zu diesem Objekt (jede Rolle, auch Verwaltung oder Kontaktperson) einen Antrag auf
// Erschliessung stellen: Objekt + gewuenschte Art + Bemerkung, mit bestaetigtem
// Kostenhinweis. Die Technik legt daraus den Anschluss an (wie bisher im Tab
// «Erschliessung») oder lehnt ab.
//
// Thema ANSCHLUSS – nie mit den Netzwerk-Antraegen mischen (eigene Tabelle, eigene
// Endpunkte). Hier stehen die Regeln ohne Datenbank; api/server.js ruft sie auf.

// Dieselben Werte wie isp_subscribers.anschluss_typ im Technik-Formular.
const ARTEN = [
  { wert: 'glasfaser', text: 'Glasfaser' },
  { wert: 'lan', text: 'LAN (Netzwerkkabel)' },
  { wert: 'wlan-only', text: 'nur WLAN' },
  { wert: 'tv-only', text: 'nur TV' },
];
// Wortlaut wie auf isp.html – hier wird nichts Neues versprochen.
const KOSTEN_HINWEIS = 'Die Erschliessung neuer Standorte (Verkabelung, Access Points) wird nach Aufwand verrechnet.';
const OFFEN = 'beantragt';

const text = (v) => String(v == null ? '' : v).trim();

/**
 * Eingabe pruefen. Liefert { fehler } oder { wert: { wohnung_id, art, bemerkung } }.
 * kosten_gelesen muss genau true sein (Haekchen, Entscheid «Hinweis + Häkchen»).
 */
function antragEingabe(b) {
  const wid = Number(b && b.wohnung_id);
  if (!Number.isInteger(wid) || wid < 1) return { fehler: 'Objekt wählen' };
  const art = text(b && b.art);
  if (!ARTEN.some(a => a.wert === art)) return { fehler: 'Gewünschte Art des Anschlusses wählen' };
  const bemerkung = text(b && b.bemerkung);
  if (bemerkung.length > 1000 || /[<>\u0000-\u0009\u000B-\u001F\u007F]/.test(bemerkung)) {
    return { fehler: 'Bemerkung ist ungültig (höchstens 1000 Zeichen)' };
  }
  if (!(b && b.kosten_gelesen === true)) return { fehler: 'Bitte den Hinweis zu den Kosten bestätigen' };
  return { wert: { wohnung_id: wid, art, bemerkung: bemerkung || null } };
}

/**
 * Darf die Person fuer dieses Objekt einen Antrag stellen? Fehler { status, error } oder null.
 * objekte: die Objekte der Person mit aktivem Kontakt [{ wohnung_id, hat_anschluss, offener_antrag }]
 * – der Server holt sie selbst aus der Datenbank, nie aus der Anfrage.
 */
function antragSperre(objekte, wohnungId) {
  const o = (objekte || []).find(x => x.wohnung_id === wohnungId);
  if (!o) return { status: 403, error: 'Zu diesem Objekt hast du keinen aktiven Kontakt' };
  if (o.hat_anschluss) return { status: 409, error: 'Für dieses Objekt gibt es schon einen Anschluss' };
  if (o.offener_antrag) return { status: 409, error: 'Für dieses Objekt läuft schon ein Antrag auf Erschliessung' };
  return null;
}

/** Objekte, fuer die die Person jetzt beantragen kann. */
function waehlbar(objekte) {
  return (objekte || []).filter(o => !o.hat_anschluss && !o.offener_antrag);
}

function artText(wert) {
  const a = ARTEN.find(x => x.wert === wert);
  return a ? a.text : (wert || '—');
}

/** Was die antragstellende Person sieht: nie, wer bearbeitet hat, nie die Mail anderer. */
function antragFuerPerson(a) {
  return {
    id: a.id, wohnung_id: a.wohnung_id, objekt: a.wohnung_bezeichnung || null, art: a.art, art_text: artText(a.art),
    bemerkung: a.bemerkung || null, status: a.status,
    ablehnung_grund: a.status === 'abgelehnt' ? (a.ablehnung_grund || null) : null,
    created_at: a.created_at || null,
  };
}

/** Darf die Technik den Antrag als erledigt abschliessen? Nur offene, und nur wenn der Anschluss da ist. */
function erledigenSperre(antrag, anschlussId) {
  if (!antrag) return { status: 404, error: 'Antrag nicht gefunden' };
  if (antrag.status !== OFFEN) return { status: 409, error: 'Nur offene Anträge abschliessen' };
  if (!anschlussId) return { status: 409, error: 'Für dieses Objekt gibt es noch keinen Anschluss — zuerst unter «Erschliessung» anlegen' };
  return null;
}

module.exports = { ARTEN, KOSTEN_HINWEIS, antragEingabe, antragSperre, waehlbar, artText, antragFuerPerson, erledigenSperre };
