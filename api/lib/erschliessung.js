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

// Nicht erlaubt in Freitext: spitze Klammern, Steuerzeichen (C0 ausser Zeilenumbruch, C1),
// unsichtbare und richtungsumkehrende Zeichen (U+200B–U+200F, U+202A–U+202E, U+2060–U+2069,
// U+FEFF) und die Zeilentrenner U+2028/U+2029 – damit laesst sich Text taeuschend darstellen.
const VERBOTEN = /[<>\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/;

/**
 * Eingabe pruefen. Liefert { fehler } oder { wert: { wohnung_id, art, bemerkung } }.
 * Streng nach Typ: wohnung_id ist eine ganze Zahl (keine Zeichenkette, kein Feld),
 * art und bemerkung sind Zeichenketten, kosten_gelesen ist genau true (Haekchen,
 * Entscheid «Hinweis + Häkchen»).
 */
function antragEingabe(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { fehler: 'Objekt wählen' };
  const wid = b.wohnung_id;
  if (typeof wid !== 'number' || !Number.isInteger(wid) || wid < 1) return { fehler: 'Objekt wählen' };
  if (typeof b.art !== 'string' || !ARTEN.some(a => a.wert === b.art)) return { fehler: 'Gewünschte Art des Anschlusses wählen' };
  if (b.bemerkung != null && typeof b.bemerkung !== 'string') return { fehler: 'Bemerkung ist ungültig (höchstens 1000 Zeichen)' };
  const bemerkung = text(b.bemerkung);
  if (bemerkung.length > 1000 || VERBOTEN.test(bemerkung)) {
    return { fehler: 'Bemerkung ist ungültig (höchstens 1000 Zeichen)' };
  }
  if (b.kosten_gelesen !== true) return { fehler: 'Bitte den Hinweis zu den Kosten bestätigen' };
  return { wert: { wohnung_id: wid, art: b.art, bemerkung: bemerkung || null } };
}

/** Grund der Technik (sieht die Person): Pflicht, einzeilig erlaubt mit Umbruch, hoechstens 500 Zeichen. */
function grundPruefen(roh) {
  if (typeof roh !== 'string') return null;
  const grund = roh.trim();
  if (!grund || grund.length > 500 || VERBOTEN.test(grund)) return null;
  return grund;
}

/**
 * Darf die Person fuer dieses Objekt einen Antrag stellen? Fehler { status, error } oder null.
 * objekte: die Objekte der Person mit aktivem Kontakt [{ wohnung_id, hat_anschluss, offener_antrag }]
 * – der Server holt sie selbst aus der Datenbank, nie aus der Anfrage.
 */
function antragSperre(objekte, wohnungId) {
  const o = (objekte || []).find(x => x.wohnung_id === wohnungId);
  if (!o) return { status: 403, error: 'Zu diesem Objekt haben Sie keinen aktiven Kontakt' };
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

const ROLLEN = { eigentuemer: 'Eigentümer', mieter: 'Mieter', bewohner: 'Bewohner', verwalter: 'Verwaltung', verwaltung: 'Verwaltung', kontaktperson: 'Kontaktperson', kontakt: 'Kontaktperson' };

/** Rolle(n) des Antragstellers am Objekt, lesbar: «eigentuemer,verwalter» -> «Eigentümer, Verwaltung». */
function rollenText(roh) {
  const teile = [...new Set(text(roh).split(',').map(r => r.trim().toLowerCase()).filter(Boolean))];
  return teile.map(r => ROLLEN[r] || r).join(', ') || null;
}

/**
 * Meldung an die Technik zu einem neuen Antrag. Der Freitext der Person geht NICHT mit
 * (nur «Bemerkung vorhanden»): so kann niemand der Gruppe Zeilen oder Links unterschieben.
 */
function meldung(z, email, seite) {
  const sauber = (t, n) => String(t == null ? '' : t).replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
  return `🆕 *Antrag auf Erschliessung* (#${Number(z.id)})\n` +
    `${sauber(z.wohnung_bezeichnung, 80)} — von ${sauber(email, 120)}${z.antragsteller_rolle ? ' (' + sauber(rollenText(z.antragsteller_rolle), 60) + ')' : ''}\n` +
    `Gewünscht: ${sauber(artText(z.art), 40)}${z.bemerkung ? ' · Bemerkung vorhanden' : ''}\n${seite}`;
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

/** Darf die Person mit dem Antrag in diesem Status das tun? 'zurueckziehen' nur offen; 'ausblenden' nur Abgeschlossenes. */
function personAktion(status) {
  return status === OFFEN ? 'zurueckziehen' : 'ausblenden';
}

/**
 * Hinweise fuer die Technik zu einem Antrag (z = Zeile mit kontakt_gilt, anschluss_id, anschluss_status).
 *   kontakt_ungueltig: der Antrag ist offen, aber der Antragsteller hat heute keinen gueltigen
 *                      Kontakt mehr zum Objekt (weggezogen, archiviert) – «verwaist».
 *   anschluss:         am Objekt besteht schon ein Anschluss, der nicht aktiv ist (geplant, inaktiv,
 *                      gekuendigt): nicht neu anlegen, sondern diesen bearbeiten.
 * Nur bei offenen Antraegen; abgeschlossene bleiben, wie sie waren.
 */
function technikHinweise(z) {
  const offen = !!z && z.status === 'beantragt';
  const id = offen && z.anschluss_id != null ? Number(z.anschluss_id) : null;
  return {
    kontakt_ungueltig: offen && z.kontakt_gilt === false,
    anschluss: id && z.anschluss_status !== 'aktiv' ? { id, status: String(z.anschluss_status || '') } : null,
    anschluss_aktiv: !!(id && z.anschluss_status === 'aktiv'),
  };
}

module.exports = {
  technikHinweise, ARTEN, KOSTEN_HINWEIS, VERBOTEN, antragEingabe, grundPruefen, antragSperre, waehlbar, artText, rollenText, meldung, antragFuerPerson, personAktion };
