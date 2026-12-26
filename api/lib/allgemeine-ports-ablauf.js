'use strict';
// Ablauf der allgemeinen Ports: wer darf was, in welcher Reihenfolge, und was wird
// zurueckgenommen, wenn ein Schritt scheitert. Ohne Express, ohne SQL, ohne UniFi –
// api/server.js reicht Datenbank und UniFi als «d» herein, die Tests bilden sie nach
// (api/test/allgemeine-ports-ablauf.test.js). Regeln: lib/allgemeine-ports.js.
//
// d = {
//   db: {
//     meineAnschluesse(email)            -> [{ id, bezeichnung, haus }]   (nur wo die Person WOHNT)
//     anschluss(id)                      -> { id, haus, einheit_nr, … } | null
//     ports({ nurAktive })               -> [port]
//     port(id)                           -> port | null
//     schonReserviert(mac, ip)           -> bool   (Reservierung, MAC eines Anschlusses oder Geraet an einer Dose)
//     antragAnlegen(neu, wer)            -> { id } | { konflikt }   (Pruefen + Einfuegen in EINEM Schritt)
//     antrag(id)                         -> Zeile | null
//     antraege(subscriberIds | null)     -> Zeilen (null = alle, Technik)
//     antragSperren(id, wer)             -> bool   (nur offen und nicht schon gesperrt)
//     antragEntsperren(id)
//     antragAktivieren(id, wer, { portId, ip, reservierungId }) -> bool (nur wenn noch offen)
//     antragAblehnen(id, wer, grund)     -> bool   (nur offen und nicht gesperrt)
//     antragLoeschen(id)                 -> bool   (nie aktive, nie gerade gesperrte)
//     antragBeenden(id, wer, grund)      -> bool   (aktiv -> entzogen)
//     portAnlegen(p, wer) / portAendern(id, p) -> port | null | { doppelt: true }
//     portLoeschen(id)                   -> 'ok' | 'fehlt' | 'belegt'
//   },
//   mitMacSperre(mac, fn)                -> Ergebnis von fn     (eine MAC nur an einem Ort, lib/dose-geraete.js)
//   reservieren(sub, eingabe, wer, opt)  -> [status, antwort]   (server.js reservierungAnlegen)
//   loesen(subscriberId, rid, wer, opt)  -> [status, antwort]   (server.js reservierungLoesen)
//   limit(name, schluessel, anzahl, ms)  -> bool                (true = erlaubt)
//   melden(text)                         -> Promise             (Technik-Gruppe)
//   seite                                -> Adresse der Technik-Seite fuer die Meldung
//   log                                  -> console
// }
// wer = { email, technik }  – technik = ispIsAdmin(req). Jede Funktion liefert [HTTP-Status, Antwort].

const regeln = require('./allgemeine-ports');
const adressblock = require('./adressblock');
const { SperreBelegt } = require('./dose-geraete');

const NUR_TECHNIK = [403, { error: 'Nur Technik/Präsident' }];
const STUNDE = 60 * 60 * 1000;
// Antraege je Person und Meldungen an die Technik insgesamt (Pruefung 23.12.2026, N2).
const ANTRAEGE_JE_STUNDE = 10;
const MELDUNGEN_JE_STUNDE = 30;

const mail = (wer) => String((wer && wer.email) || '').toLowerCase();
const zahl = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };

function grundPruefen(text) {
  const grund = String(text == null ? '' : text).trim();
  if (!grund || grund.length > 500 || /[<>\u0000-\u0009\u000B-\u001F\u007F]/.test(grund)) return null;
  return grund;
}

// --- Bewohner ---

async function liste(d, wer) {
  const subs = await d.db.meineAnschluesse(mail(wer));
  // Wer nirgends wohnt, erfaehrt auch die Namen der Dosen nicht (N3).
  if (!subs.length) return [200, { ports: [], antraege: [], anschluesse: [], hoechstens: regeln.HOECHSTENS_JE_ANSCHLUSS }];
  const ports = await d.db.ports({ nurAktive: true });
  const a = await d.db.antraege(subs.map(s => s.id));
  // Angaben fuers Einrichten von Hand (Entscheid Stefan 24.12.2026: «wie die anderen»): nur
  // fuer aktive Geraete, aus dem Hausnetz der eigenen Wohnung – dorthin gehoert die Adresse.
  // d.einrichtung() liefert (haus, ip) -> Angaben | null; ohne den Dienst gibt es keine.
  const fuer = d.einrichtung && a.some(x => x.status === 'aktiv') ? await d.einrichtung() : null;
  const hausVon = new Map(subs.map(s => [s.id, s.haus]));
  return [200, {
    ports: ports.map(regeln.portFuerBewohner),
    antraege: a.map(x => {
      const aus = regeln.antragFuerBewohner(x);
      if (fuer && x.status === 'aktiv') aus.angaben = fuer(hausVon.get(x.subscriber_id), x.ip) || null;
      return aus;
    }),
    anschluesse: subs.map(s => ({ id: s.id, label: s.bezeichnung, haus: s.haus == null ? null : Number(s.haus) })),
    hoechstens: regeln.HOECHSTENS_JE_ANSCHLUSS,
  }];
}

async function beantragen(d, wer, body) {
  const e = regeln.antragEingabe(body);
  if (e.fehler) return [400, { error: e.fehler }];
  const neu = e.wert;
  const email = mail(wer);
  const subs = await d.db.meineAnschluesse(email);
  if (!subs.some(s => s.id === neu.subscriber_id)) return [403, { error: 'Das ist nicht dein Anschluss' }];
  if (!d.limit('isp-allgemein-antrag', email, ANTRAEGE_JE_STUNDE, STUNDE)) return [429, { error: 'Zu viele Anträge in kurzer Zeit — bitte später nochmal' }];
  const sub = await d.db.anschluss(neu.subscriber_id);
  if (!sub) return [404, { error: 'Anschluss nicht gefunden' }];
  // Die Adresse muss im Block der eigenen Wohnung liegen (gleiche Regel wie an der Wohnungsdose).
  const blockFehler = adressblock.reservierungsFehler(adressblock.blockBerechnen(sub.haus, sub.einheit_nr), neu.ip);
  if (blockFehler) return [400, { error: blockFehler }];
  if (neu.port_id) {
    const p = await d.db.port(neu.port_id);
    if (!p || !p.aktiv) return [400, { error: 'Diesen allgemeinen Anschluss gibt es nicht (mehr)' }];
  }
  // Unter der Sperre der MAC: waehrend der Antrag entsteht, vergibt sie niemand anderswo.
  // Pruefen (Begrenzung, gleiche MAC, gleiche Adresse) und Einfuegen geschehen in der
  // Datenbank in einem Schritt – zwei gleichzeitige Antraege kommen nicht beide durch (N1).
  let r;
  try {
    r = await d.mitMacSperre(neu.mac, async () => (await d.db.schonReserviert(neu.mac, neu.ip)
      ? { konflikt: 'Diese MAC oder diese Adresse ist schon reserviert' }
      : d.db.antragAnlegen(neu, wer.email)));
  } catch (err) {
    if (err instanceof SperreBelegt) return [409, { error: err.message }];
    throw err;
  }
  if (r.konflikt) return [409, { error: r.konflikt }];
  const z = await d.db.antrag(r.id);
  if (d.limit('isp-allgemein-meldung', 'alle', MELDUNGEN_JE_STUNDE, STUNDE)) {
    Promise.resolve().then(() => d.melden(regeln.meldung(z, wer.email, d.seite)))
      .catch(err => d.log.warn('[allgemeine-ports notify]', err.message));
  }
  return [200, regeln.antragFuerBewohner(z)];
}

// Reservierung eines aktiven Antrags loesen. loesen() beendet den Antrag selbst mit (in
// derselben Transaktion wie das Loeschen der Reservierung); ist die Reservierung schon
// weg, wird nur noch der Antrag beendet.
async function beenden(d, z, wer, grund) {
  if (z.reservierung_id) {
    const [status, antwort] = await d.loesen(z.subscriber_id, z.reservierung_id, wer.email, { grund });
    if (status !== 200 && status !== 404) return [status, antwort];
  }
  await d.db.antragBeenden(z.id, wer.email, grund);
  return [200, { ok: true }];
}

// Offenen Antrag zurueckziehen, aktive Freigabe zurueckgeben, Erledigtes aus der Liste nehmen.
async function entfernen(d, wer, id) {
  id = zahl(id);
  if (!id) return [400, { error: 'Ungültige ID' }];
  const z = await d.db.antrag(id);
  if (!z) return [404, { error: 'Antrag nicht gefunden' }];
  const subs = await d.db.meineAnschluesse(mail(wer));
  // gleiche Antwort wie «gibt es nicht»: fremde Antrags-Nummern lassen sich nicht abtasten
  if (!subs.some(s => s.id === z.subscriber_id)) return [404, { error: 'Antrag nicht gefunden' }];
  if (regeln.aktionErlaubt(z.status, 'zurueckgeben')) return beenden(d, z, wer, 'Vom Bewohner zurückgegeben');
  if (await d.db.antragLoeschen(id)) return [200, { ok: true }];
  const jetzt = await d.db.antrag(id);
  if (!jetzt) return [200, { ok: true }];
  // Die Technik gibt gerade frei (oder hat eben freigegeben): nicht darunter wegloeschen (M3).
  return [409, { error: 'Der Antrag wird gerade von der Technik bearbeitet — bitte gleich nochmal versuchen' }];
}

// --- Technik/Praesident ---

async function technikListe(d, wer) {
  if (!wer.technik) return NUR_TECHNIK;
  const ports = await d.db.ports({ nurAktive: false });
  const antraege = await d.db.antraege(null);
  return [200, { ports: regeln.geraeteJePort(ports, antraege), antraege }];
}

async function portSpeichern(d, wer, id, body) {
  if (!wer.technik) return NUR_TECHNIK;
  if (id !== null) { id = zahl(id); if (!id) return [400, { error: 'Ungültige ID' }]; }
  const e = regeln.portEingabe(body);
  if (e.fehler) return [400, { error: e.fehler }];
  const r = id === null ? await d.db.portAnlegen(e.wert, wer.email) : await d.db.portAendern(id, e.wert);
  if (!r) return [404, { error: 'Port nicht gefunden' }];
  if (r.doppelt) return [409, { error: 'Diese Bezeichnung oder dieser Switch-Port ist schon erfasst' }];
  return [200, r];
}

// Loeschen nur ohne Antraege; sonst stilllegen (aktiv = false), damit die Liste der Geraete bleibt.
async function portLoeschen(d, wer, id) {
  if (!wer.technik) return NUR_TECHNIK;
  id = zahl(id);
  if (!id) return [400, { error: 'Ungültige ID' }];
  const r = await d.db.portLoeschen(id);
  if (r === 'belegt') return [409, { error: 'An diesem Port hängen Anträge oder Geräte — stilllegen statt löschen' }];
  if (r !== 'ok') return [404, { error: 'Port nicht gefunden' }];
  return [200, { ok: true }];
}

// Freigeben: Antrag sperren, Reservierung im Block der Wohnung anlegen (eigener Weg: kein
// Eingriff an der Wohnungsdose), dann den Antrag aktiv setzen. Geht der letzte Schritt
// nicht (Antrag inzwischen weg oder geaendert, Datenbankfehler), wird die Reservierung
// wieder geloest – es bleibt nie eine Reservierung ohne aktiven Antrag zurueck (M3).
async function freigeben(d, wer, id, body) {
  if (!wer.technik) return NUR_TECHNIK;
  id = zahl(id);
  if (!id) return [400, { error: 'Ungültige ID' }];
  const z = await d.db.antrag(id);
  if (!z) return [404, { error: 'Antrag nicht gefunden' }];
  if (!regeln.aktionErlaubt(z.status, 'freigeben')) return [409, { error: 'Nur offene Anträge freigeben' }];
  const gewaehlt = body && body.port_id != null && String(body.port_id).trim() !== '';
  const portId = gewaehlt ? zahl(body.port_id) : z.port_id;
  if (!portId) return [400, { error: 'Zuerst den allgemeinen Port erfassen und hier wählen' }];
  const port = await d.db.port(portId);
  if (!port || !port.aktiv) return [400, { error: 'Diesen allgemeinen Port gibt es nicht oder er ist stillgelegt' }];
  const ip = String((body && body.ip) || z.ip || '').trim();
  const sub = await d.db.anschluss(z.subscriber_id);
  if (!sub) return [404, { error: 'Anschluss nicht gefunden' }];
  if (!(await d.db.antragSperren(id, wer.email))) return [409, { error: 'Der Antrag wird gerade bearbeitet' }];
  let status, antwort;
  try {
    [status, antwort] = await d.reservieren(sub, { ip, mac: z.mac, bezeichnung: z.bezeichnung }, wer.email,
      { technik: true, allgemein: { port, abweichungOk: !!(body && body.abweichung_ok === true) } });
  } catch (err) {
    d.log.warn('[allgemeine-ports] Reservierung:', err.message);
    status = 500; antwort = { error: 'Die Reservierung ist fehlgeschlagen' };
  }
  if (status !== 200) {
    await d.db.antragEntsperren(id);
    return [status, antwort];
  }
  let aktiv = false;
  try { aktiv = await d.db.antragAktivieren(id, wer.email, { portId, ip, reservierungId: antwort.id }); }
  catch (err) { d.log.warn('[allgemeine-ports] Antrag aktiv setzen:', err.message); }
  if (!aktiv) {
    let geloest = 0;
    try { [geloest] = await d.loesen(sub.id, antwort.id, wer.email, { grund: null }); }
    catch (err) { d.log.warn('[allgemeine-ports] Reservierung zurücknehmen:', err.message); }
    try { await d.db.antragEntsperren(id); } catch (err) { d.log.warn('[allgemeine-ports] entsperren:', err.message); }
    if (geloest !== 200 && geloest !== 404) {
      d.log.warn(`[allgemeine-ports] Reservierung ${antwort.id} (${ip}) liess sich nicht zurücknehmen — von Hand lösen`);
      return [500, { error: `Der Antrag liess sich nicht aktiv setzen und die Reservierung ${ip} nicht zurücknehmen — bitte im Adressblock des Anschlusses von Hand lösen` }];
    }
    return [409, { error: 'Der Antrag wurde inzwischen zurückgezogen oder geändert — nichts freigegeben' }];
  }
  d.log.log(`[isp] Allgemeiner Port ${portId}: ${z.mac} (${ip}) fuer Anschluss ${z.subscriber_id} freigegeben durch ${wer.email}`);
  return [200, { ok: true, ip, port_id: portId, hinweis: antwort.hinweis || null }];
}

async function ablehnen(d, wer, id, body) {
  if (!wer.technik) return NUR_TECHNIK;
  id = zahl(id);
  if (!id) return [400, { error: 'Ungültige ID' }];
  const grund = grundPruefen(body && body.grund);
  if (!grund) return [400, { error: 'Grund fehlt oder ist ungültig (höchstens 500 Zeichen)' }];
  if (await d.db.antragAblehnen(id, wer.email, grund)) return [200, { ok: true }];
  const z = await d.db.antrag(id);
  if (!z) return [404, { error: 'Antrag nicht gefunden' }];
  if (z.status === 'beantragt') return [409, { error: 'Der Antrag wird gerade freigegeben — bitte gleich nochmal versuchen' }];
  return [409, { error: 'Nur offene Anträge ablehnen (aktive entziehen)' }];
}

async function entziehen(d, wer, id, body) {
  if (!wer.technik) return NUR_TECHNIK;
  id = zahl(id);
  if (!id) return [400, { error: 'Ungültige ID' }];
  const grund = grundPruefen(body && body.grund);
  if (!grund) return [400, { error: 'Grund fehlt oder ist ungültig (höchstens 500 Zeichen)' }];
  const z = await d.db.antrag(id);
  if (!z) return [404, { error: 'Antrag nicht gefunden' }];
  if (!regeln.aktionErlaubt(z.status, 'entziehen')) return [409, { error: 'Nur aktive Freigaben entziehen (offene ablehnen)' }];
  return beenden(d, z, wer, grund);
}

/**
 * Reihenfolge beim Loesen einer Reservierung (server.js reservierungLoesen; Pruefung 23.12.2026, N7):
 *   1. Datenbank-Schritte in einer OFFENEN Transaktion (Antrag beenden, Reservierung loeschen)
 *   2. UniFi: feste Adresse loesen
 *   3. COMMIT
 * So bleibt nie eine feste Adresse in UniFi stehen, die die Datenbank nicht mehr kennt (eine
 * solche verwaiste Adresse wuerde spaeter als gewoehnliche Reservierung uebernommen – ohne das
 * Kennzeichen «allgemein»), und die Datenbank vergisst nichts, was UniFi noch hat:
 *   - Datenbank scheitert            -> ROLLBACK, UniFi unberuehrt, Fehler geht weiter
 *   - UniFi scheitert                -> ROLLBACK, nichts geaendert, 502
 *   - Zeile schon weg (dbSchritte = false) -> ROLLBACK, UniFi unberuehrt, 404
 *   - COMMIT scheitert (nach UniFi)  -> Datenbank kennt die Reservierung noch, UniFi nicht mehr:
 *                                       die sichere Richtung; nochmals loesen raeumt auf, 500
 * Liefert null (alles erledigt) oder [status, antwort].
 */
async function loesenInReihenfolge({ beginnen, dbSchritte, unifi, commit, rollback, log }) {
  const zurueck = async () => { try { await rollback(); } catch (e) { /* Verbindung weg: die Transaktion endet ohnehin */ } };
  await beginnen();
  let da;
  try { da = await dbSchritte(); }
  catch (e) { await zurueck(); throw e; }
  // Ein zweiter, gleichzeitiger Aufruf hat die Zeile schon geloescht (dbSchritte liefert false):
  // nichts festschreiben und UniFi nicht noch einmal anfassen.
  if (da === false) {
    await zurueck();
    return [404, { error: 'Reservierung nicht gefunden' }];
  }
  try { await unifi(); }
  catch (e) {
    await zurueck();
    if (log) log.warn('[isp] Reservierung loesen UniFi:', e && e.message);
    return [502, { error: 'UniFi hat das Lösen nicht angenommen' }];
  }
  try { await commit(); }
  catch (e) {
    await zurueck();
    if (log) log.error('[isp] Reservierung loesen, COMMIT nach UniFi:', e && e.message);
    return [500, { error: 'In UniFi ist die Adresse gelöst, in der Datenbank noch nicht — bitte nochmals lösen' }];
  }
  return null;
}

module.exports = {
  ANTRAEGE_JE_STUNDE, MELDUNGEN_JE_STUNDE, grundPruefen,
  liste, beantragen, entfernen, technikListe, portSpeichern, portLoeschen, freigeben, ablehnen, entziehen,
  loesenInReihenfolge,
};
