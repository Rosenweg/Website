'use strict';
// Ablauf des Erschliessungs-Antrags: wer darf was, in welcher Reihenfolge. Ohne Express,
// ohne SQL – api/server.js reicht die Datenbank als «d» herein, die Tests bilden sie nach
// (api/test/erschliessung-ablauf.test.js). Regeln: lib/erschliessung.js.
//
// d = {
//   db: {
//     objekte(email)                  -> [{ wohnung_id, bezeichnung, art, rolle, hat_anschluss, offener_antrag }]
//                                        nur Objekte mit HEUTE gueltigem Kontakt der Person; nie aus der Anfrage
//     anlegen(neu, email, rolle)      -> { id } | { doppelt: true }   (ein offener Antrag je Objekt)
//     antrag(id)                      -> Zeile | null
//     meine(email)                    -> eigene, nicht ausgeblendete Antraege
//     zurueckziehen(id, email)        -> bool  (nur eigener, nur «beantragt»)
//     ausblenden(id, email)           -> bool  (nur eigener, nur abgeschlossener; die Zeile bleibt)
//     alle()                          -> Zeilen fuer die Technik, dazu kontakt_gilt (hat der Antragsteller
//                                        HEUTE noch einen gueltigen Kontakt zum Objekt?) und
//                                        anschluss_id/anschluss_status (irgendein Anschluss am Objekt)
//     ablehnen(id, wer, grund)        -> bool  (nur «beantragt»)
//     erledigen(id, wer)              -> subscriber_id | null  (nur «beantragt» UND aktiver Anschluss am Objekt, ein Schritt)
//   },
//   limit(name, schluessel, anzahl, ms) -> bool   (true = erlaubt)
//   melden(text) -> Promise,  seite,  log
// }
// wer = { email, technik } – technik = ispIsAdmin(req). Jede Funktion liefert [HTTP-Status, Antwort].

const regeln = require('./erschliessung');

const NUR_TECHNIK = [403, { error: 'Nur Technik/Präsident' }];
const TAG = 24 * 60 * 60 * 1000;
// Antraege je Objekt und je Person, Meldungen an die Technik-Gruppe insgesamt (Pruefung 23.12.2026).
// Je OBJEKT 3 am Tag (zurueckziehen und neu stellen in Schleife); je PERSON 20 am Tag, damit eine
// Verwaltung mit vielen Objekten nicht nach dem dritten stecken bleibt.
const ANTRAEGE_JE_TAG = 3;
const ANTRAEGE_JE_PERSON_TAG = 20;
const MELDUNGEN_JE_STUNDE = 20;

const mail = (wer) => String((wer && wer.email) || '').toLowerCase();
const zahl = (v) => (/^[1-9][0-9]{0,8}$/.test(String(v == null ? '' : v)) ? Number(v) : null);

// --- Person mit aktivem Kontakt ---

async function liste(d, wer) {
  const email = mail(wer);
  const objekte = await d.db.objekte(email);
  const a = await d.db.meine(email);
  return [200, {
    objekte: regeln.waehlbar(objekte).map(o => ({ wohnung_id: o.wohnung_id, bezeichnung: o.bezeichnung, art: o.art })),
    antraege: a.map(regeln.antragFuerPerson),
    arten: regeln.ARTEN,
    kosten_hinweis: regeln.KOSTEN_HINWEIS,
  }];
}

async function beantragen(d, wer, body) {
  const e = regeln.antragEingabe(body);
  if (e.fehler) return [400, { error: e.fehler }];
  const neu = e.wert;
  const email = mail(wer);
  // Die Objekte der Person holt der Server selbst – die Anfrage nennt nur, welches davon.
  const objekte = await d.db.objekte(email);
  const sperre = regeln.antragSperre(objekte, neu.wohnung_id);
  if (sperre) return [sperre.status, { error: sperre.error }];
  // Erst jetzt zaehlen (nur wer wirklich beantragen duerfte) – und vor dem Einfuegen:
  // zurueckziehen und neu stellen in Schleife loest hoechstens 3 Meldungen am Tag aus.
  if (!d.limit('isp-erschliessung-person', email, ANTRAEGE_JE_PERSON_TAG, TAG)) {
    return [429, { error: `Höchstens ${ANTRAEGE_JE_PERSON_TAG} Anträge auf Erschliessung pro Tag — bitte morgen nochmal oder bei der Technik melden` }];
  }
  if (!d.limit('isp-erschliessung-objekt', String(neu.wohnung_id), ANTRAEGE_JE_TAG, TAG)) {
    return [429, { error: `Höchstens ${ANTRAEGE_JE_TAG} Anträge auf Erschliessung pro Tag und Objekt — bitte morgen nochmal oder bei der Technik melden` }];
  }
  const o = objekte.find(x => x.wohnung_id === neu.wohnung_id);
  const r = await d.db.anlegen(neu, wer.email, o.rolle || null);
  if (r.doppelt) return [409, { error: 'Für dieses Objekt läuft schon ein Antrag auf Erschliessung' }];
  const z = await d.db.antrag(r.id);
  if (d.limit('isp-erschliessung-meldung', 'alle', MELDUNGEN_JE_STUNDE, TAG / 24)) {
    Promise.resolve().then(() => d.melden(regeln.meldung(z, wer.email, d.seite)))
      .catch(err => d.log.warn('[erschliessung notify]', err.message));
  }
  return [200, regeln.antragFuerPerson(z)];
}

// Offenen Antrag zurueckziehen (Status «zurueckgezogen») oder Abgeschlossenes aus der eigenen
// Liste nehmen (nur ausblenden). Die Zeile bleibt in jedem Fall: der Nachweis des bestaetigten
// Kostenhinweises, der Grund und wer bearbeitet hat, lassen sich von der Person nicht loeschen.
async function entfernen(d, wer, id) {
  id = zahl(id);
  if (!id) return [400, { error: 'Ungültige ID' }];
  const email = mail(wer);
  const z = await d.db.antrag(id);
  // fremder Antrag = «gibt es nicht»: Nummern lassen sich nicht abtasten
  if (!z || String(z.antragsteller_email || '').toLowerCase() !== email || z.ausgeblendet_am) return [404, { error: 'Antrag nicht gefunden' }];
  if (regeln.personAktion(z.status) === 'zurueckziehen') {
    if (await d.db.zurueckziehen(id, email)) return [200, { ok: true, status: 'zurueckgezogen', aktion: 'zurueckgezogen' }];
    // inzwischen von der Technik abgeschlossen oder abgelehnt
    return [409, { error: 'Der Antrag wurde inzwischen bearbeitet — bitte die Seite neu laden' }];
  }
  await d.db.ausblenden(id, email);
  return [200, { ok: true, aktion: 'ausgeblendet' }];
}

// --- Technik/Praesident ---

async function technikListe(d, wer) {
  if (!wer.technik) return NUR_TECHNIK;
  const a = await d.db.alle();
  return [200, { antraege: a.map(z => ({
    ...z, art_text: regeln.artText(z.art), rolle_text: regeln.rollenText(z.antragsteller_rolle),
    ...regeln.technikHinweise(z),
  })) }];
}

async function ablehnen(d, wer, id, body) {
  if (!wer.technik) return NUR_TECHNIK;
  id = zahl(id);
  if (!id) return [400, { error: 'Ungültige ID' }];
  const grund = regeln.grundPruefen(body && body.grund);
  if (!grund) return [400, { error: 'Grund fehlt oder ist ungültig (höchstens 500 Zeichen)' }];
  if (await d.db.ablehnen(id, wer.email, grund)) return [200, { ok: true }];
  return (await d.db.antrag(id)) ? [409, { error: 'Nur offene Anträge ablehnen' }] : [404, { error: 'Antrag nicht gefunden' }];
}

// Abschliessen, sobald die Technik den Anschluss angelegt und aktiv gesetzt hat (Tab
// «Erschliessung»). Der Anschluss wird hier nur gesucht und verknuepft, nie angelegt –
// Suchen und Abschliessen sind in der Datenbank EIN Schritt.
async function erledigen(d, wer, id) {
  if (!wer.technik) return NUR_TECHNIK;
  id = zahl(id);
  if (!id) return [400, { error: 'Ungültige ID' }];
  const sid = await d.db.erledigen(id, wer.email);
  if (sid) return [200, { ok: true, subscriber_id: sid }];
  const z = await d.db.antrag(id);
  if (!z) return [404, { error: 'Antrag nicht gefunden' }];
  if (z.status !== 'beantragt') return [409, { error: 'Nur offene Anträge abschliessen' }];
  return [409, { error: 'Für dieses Objekt gibt es noch keinen aktiven Anschluss — zuerst unter «Erschliessung» anlegen und aktiv setzen' }];
}

module.exports = { ANTRAEGE_JE_TAG, ANTRAEGE_JE_PERSON_TAG, MELDUNGEN_JE_STUNDE, liste, beantragen, entfernen, technikListe, ablehnen, erledigen };
