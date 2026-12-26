// Ablauf «Netze an der Wohnungsdose»: ansehen, setzen, bestaetigen, zurueck, automatischer Rueckweg
// und Zurueckstellen, wenn ein Netz abgebaut wird. Ohne Express, ohne SQL, ohne UniFi – server.js
// reicht alles als «d» herein, die Tests bilden es nach. Regeln: lib/dose-netze.js.
//
// d = {
//   db: {
//     laden(id)              -> { anschluss, zeile | null, antraege, auszug } | null
//                               auszug = [{ antrag_id, stand, fehlt_seit }] (lib/dose-wohnsitz.js)
//                               zeile = { wahl, vorher | null, rest_sekunden | null, rueckweg, zurueckgestellt_am,
//                                         versuche, letzter_fehler, naechster_sekunden }
//     schreiben(id, { wahl, vorher | null }, wer)   mit vorher beginnt die Frist (PROBE_MINUTEN)
//     wiederherstellen(id, wahl | null, wer)        ohne Probe; null = Zeile weg
//     fristNeu(id)                                  volle Frist ab jetzt, nur bei laufender Probe
//     bestaetigen(id)        -> bool                nur vor Ablauf der Frist, nicht im Rueckweg
//     rueckwegBeginnen(id, sofort) -> bool          Wahl = vorher; nur faellige, mit sofort auch frueher
//     rueckwegFertig(id)
//     rueckwegGescheitert(id, text) -> Anzahl Versuche; setzt den naechsten (naechsterVersuchMinuten)
//     rueckwegAufgeben(id)   -> bool                Technik hat den Port von Hand eingestellt
//     faellige()             -> [id]
//     dosenMit(antragId)     -> [{ id, wahl, vorher }]
//     nachWegfall(id, { wahl, vorher | null })      Netz abgebaut; vorher null beendet die Probe
//     v6Aktiv(id)            -> bool                eigener Router mit aktivem IPv6-/60 im Hausnetz
//     betroffen(id)          -> { reservierungen, portfreigaben }
//   },                                antraege mit antragsteller_email und mitnutzer_emails
//   port(id, { streng })             Port nach dem Stand der Datenbank setzen; wirft bei Fehler.
//                                    Fehler mit schreibenUnklar = der Switch kann es angenommen haben.
//   sperre(id, fn)                   nacheinander je Dose (Datenbank); wirft SperreBelegt
//   spaeter(id)                      Port-Abgleich spaeter wiederholen
//   istRouteros(name), vergebeneVlans, limit(email) -> bool, melden(text), log
// }
// wer = { email, technik }. Die Berechtigung (wohnt hier / Technik) prueft der Aufrufer.
'use strict';

const regeln = require('./dose-netze');
const { SperreBelegt } = require('./dose-geraete');
const { sicht: auszugSicht } = require('./dose-wohnsitz');

const FEHLT = [404, { error: 'Anschluss nicht gefunden' }];

function sichtAus(d, wer, s) {
  const alle = regeln.waehlbareNetze(s.anschluss, s.antraege, d.vergebeneVlans);
  const wahl = regeln.wirksam(s.zeile && s.zeile.wahl, alle);
  const netze = regeln.fuerPerson(alle, s.antraege, wahl, wer);
  const grund = regeln.sperrGrund(s.anschluss, d.istRouteros);
  const ruht = !!regeln.ruhtGrund(s.anschluss, d.istRouteros);
  const z = s.zeile;
  return {
    // Der Abschnitt erscheint erst mit einem eigenen laufenden Netz; das Gastnetz zaehlt nicht.
    anzeigen: netze.length > 1,
    aenderbar: netze.length > 1 && !grund,
    ...(grund ? { grund: grund.text, grund_code: grund.code } : {}),
    // Ruht die Wahl (CRS309, Port-Profil), liegt sie nicht an: dann keine Lage behaupten.
    // auszug: nur fuer die Technik – was der Mieterwechsel zu diesem Netz gemeldet oder getan hat
    netze: netze.map(n => ({ ...n, lage: ruht ? null : regeln.lage(wahl, n.id),
      ...(wer.technik && n.art === 'eigen' ? { auszug: auszugSicht((s.auszug || []).find(a => Number(a.antrag_id) === n.id)) } : {}) })),
    gastnetz: !!s.anschluss.gastnetz,
    ohne_ungetaggt_moeglich: regeln.OHNE_UNGETAGGT_UNIFI,
    probe: z && z.vorher ? { rest_sekunden: z.rueckweg ? 0 : Math.max(0, Math.floor(Number(z.rest_sekunden) || 0)), rueckweg: !!z.rueckweg,
      // Nur die Technik: warum es haengt, und der Ausweg ohne Datenbank (aufgeben)
      ...(wer.technik && z.rueckweg ? { versuche: Number(z.versuche) || 0, fehler: z.letzter_fehler || null,
        naechster_sekunden: Math.max(0, Math.floor(Number(z.naechster_sekunden) || 0)), soll: regeln.sollText(wahl, alle) } : {}) } : null,
    zurueckgestellt_am: (z && z.zurueckgestellt_am) || null,
  };
}

async function ansehen(d, wer, id) {
  const s = await d.db.laden(id);
  return s ? [200, sichtAus(d, wer, s)] : FEHLT;
}

async function unterSperre(d, id, fn) {
  try { return await d.sperre(id, fn); }
  catch (err) {
    if (err instanceof SperreBelegt) return [409, { error: 'An dieser Dose wird gerade etwas geändert. Bitte versuchen Sie es gleich noch einmal.' }];
    throw err;
  }
}

async function setzen(d, wer, id, body) {
  if (!wer.technik && !d.limit(wer.email)) return [429, { error: 'Zu viele Änderungen in kurzer Zeit. Bitte versuchen Sie es später noch einmal.' }];
  return unterSperre(d, id, async () => {
    const s = await d.db.laden(id);
    if (!s) return FEHLT;
    const grund = regeln.sperrGrund(s.anschluss, d.istRouteros);
    if (grund) return [409, { error: grund.text, code: grund.code }];
    if (s.zeile && s.zeile.vorher) {
      return [409, { code: 'probe_laeuft', error: 'An dieser Dose läuft noch ein Wechsel. Bitte bestätigen Sie ihn zuerst oder stellen Sie die Dose zurück.' }];
    }
    const netze = regeln.waehlbareNetze(s.anschluss, s.antraege, d.vergebeneVlans);
    const alt = regeln.wirksam(s.zeile && s.zeile.wahl, netze);
    const sichtbar = regeln.fuerPerson(netze, s.antraege, alt, wer);
    if (sichtbar.length < 2) return [409, { error: 'An diesem Anschluss läuft kein eigenes Netz.' }];
    const e = regeln.eingabePruefen(body, sichtbar);
    if (e.fehler) return [e.status, { error: e.fehler, ...(e.code ? { code: e.code } : {}) }];
    const neu = e.wahl;
    if (regeln.fremdesVeraendert(sichtbar, alt, neu)) return [409, { error: regeln.TEXT.nicht_waehlbar }];
    if (regeln.gleich(alt, neu)) return [200, { ok: true, ...sichtAus(d, wer, s) }];
    if (!regeln.enthaelt(neu, regeln.HAUS) && await d.db.v6Aktiv(id)) {
      return [409, { code: 'ipv6_praefix', error: 'An dieser Dose hängt ein eigener Router mit einem IPv6-Präfix im Hausnetz. Das Hausnetz muss darum an der Dose bleiben, mindestens mit Kennzeichnung (getaggt).' }];
    }
    const wechsel = alt.ungetaggt !== neu.ungetaggt;
    if (wechsel && (!body || body.wechsel_ok !== true)) {
      const betroffen = alt.ungetaggt === regeln.HAUS ? await d.db.betroffen(id) : { reservierungen: 0, portfreigaben: 0 };
      return [409, { code: 'wechsel_bestaetigen', error: regeln.wechselText(neu, netze, betroffen), betroffen, frist_minuten: regeln.PROBE_MINUTEN }];
    }
    return umstellen(d, wer, s, alt, neu, wechsel);
  });
}

// Erst die Datenbank (mit Frist), dann der Port: bricht der Server dazwischen ab, stellt der
// Rueckweg nach der Frist von selbst zurueck.
async function umstellen(d, wer, s, alt, neu, probe) {
  const id = s.anschluss.id;
  await d.db.schreiben(id, { wahl: neu, vorher: probe ? alt : null }, wer.email);
  try { await d.port(id, { streng: true }); }
  catch (err) { return zuruecknehmen(d, wer, s, alt, err); }
  if (probe) await d.db.fristNeu(id).catch(err => d.log.warn(`[dose-netze] Anschluss ${id}: Frist nicht verlaengert:`, err.message));
  d.log.log(`[dose-netze] Anschluss ${id}: ${JSON.stringify(alt)} -> ${JSON.stringify(neu)} durch ${wer.email}${probe ? ' (Probe)' : ''}`);
  return [200, { ok: true, ...sichtAus(d, wer, await d.db.laden(id)) }];
}

async function zuruecknehmen(d, wer, s, alt, fehler) {
  const id = s.anschluss.id;
  d.log.warn(`[dose-netze] Anschluss ${id}: Port nicht umgestellt:`, fehler.message);
  let offen = false;
  try {
    if (!fehler.schreibenUnklar) await d.db.wiederherstellen(id, s.zeile ? s.zeile.wahl : null, wer.email);
    else {
      // Der Switch kann die Aenderung angenommen haben: alten Stand ausdruecklich schreiben. Die
      // Zeile bleibt (auch wenn es vorher keine gab), damit der Abgleich den Port weiter kennt.
      await d.db.wiederherstellen(id, alt, wer.email);
      await d.port(id, {});
    }
  } catch (err) {
    offen = true;
    d.log.error(`[dose-netze] Anschluss ${id}: Ruecknahme noch nicht am Port:`, err.message);
    d.spaeter(id);
  }
  if (fehler.code === 'port_geschuetzt') {
    return [409, { code: fehler.code, error: wer.technik ? fehler.message : 'An dieser Netzwerkdose hängt ein Gerät der Genossenschaft. Die Netze lassen sich hier darum nicht ändern.' }];
  }
  if (fehler.code === 'handarbeit') {
    return [409, { code: fehler.code, error: wer.technik ? fehler.message : 'An dieser Dose hat die Technik die Netze von Hand eingestellt. Bitte melden Sie sich bei der Technik.' }];
  }
  if (fehler.code === 'netz_gesperrt') return [409, { code: fehler.code, error: wer.technik ? fehler.message : regeln.TEXT.nicht_waehlbar }];
  return [502, { error: offen
    ? 'Der Switch hat die Änderung nicht bestätigt. Wir stellen die Dose zurück, sobald er wieder antwortet.'
    : 'Der Switch hat die Änderung nicht angenommen. Die Dose ist eingestellt wie vorher.' }];
}

async function bestaetigen(d, wer, id) {
  if (!await d.db.bestaetigen(id)) {
    return [409, { code: 'keine_probe', error: 'Es läuft kein Wechsel mehr. Die Frist ist abgelaufen oder der Wechsel ist schon erledigt.' }];
  }
  d.log.log(`[dose-netze] Anschluss ${id}: Wechsel bestaetigt durch ${wer.email}`);
  const [, sicht] = await ansehen(d, wer, id);
  return [200, { ok: true, ...sicht }];
}

// Waehrend der Probe: sofort auf den Stand davor. Sonst: Hausnetz wieder ungetaggt, ohne Probe –
// der Weg fuehrt in den Zustand, in dem jedes Geraet an der Dose Verbindung hat.
async function zurueck(d, wer, id) {
  return unterSperre(d, id, async () => {
    const s = await d.db.laden(id);
    if (!s) return FEHLT;
    if (s.zeile && s.zeile.vorher) {
      // Das Zurueckstellen haengt schon: Klicks der Bewohner loesen keinen weiteren Versuch aus –
      // sie verschoeben sonst den Takt und meldeten der Technik. Die Technik darf sofort versuchen.
      if (s.zeile.rueckweg && !wer.technik) {
        return [409, { code: 'rueckweg_laeuft', error: 'Das Zurückstellen läuft schon. Wir versuchen es von selbst erneut, bis der Switch es annimmt.' }];
      }
      const r = await rueckwegJetzt(d, id, true);
      if (r === false) return [502, { error: 'Der Switch hat das Zurückstellen noch nicht angenommen. Wir versuchen es von selbst erneut.' }];
      return [200, { ok: true, ...sichtAus(d, wer, await d.db.laden(id)) }];
    }
    const grund = regeln.sperrGrund(s.anschluss, d.istRouteros);
    if (grund) return [409, { error: grund.text, code: grund.code }];
    const netze = regeln.waehlbareNetze(s.anschluss, s.antraege, d.vergebeneVlans);
    const alt = regeln.wirksam(s.zeile && s.zeile.wahl, netze);
    if (alt.ungetaggt === regeln.HAUS) return [200, { ok: true, ...sichtAus(d, wer, s) }];
    return umstellen(d, wer, s, alt, regeln.normal({ ungetaggt: regeln.HAUS, getaggt: alt.getaggt }), false);
  });
}

// Nur unter der Sperre der Dose. true = zurueckgestellt, false = gescheitert, null = nichts faellig.
async function rueckwegJetzt(d, id, sofort) {
  if (!await d.db.rueckwegBeginnen(id, sofort)) return null;
  try {
    await d.port(id, {});
    await d.db.rueckwegFertig(id);
    d.log.log(`[dose-netze] Anschluss ${id}: ungetaggtes Netz zurueckgestellt${sofort ? ' (verlangt)' : ' (nicht bestaetigt)'}`);
    return true;
  } catch (err) {
    const n = await d.db.rueckwegGescheitert(id, String(err.message || err).slice(0, 300));
    d.log.error(`[dose-netze] Anschluss ${id}: Zurueckstellen gescheitert (Versuch ${n}):`, err.message);
    if (regeln.MELDEN_BEI.includes(n)) {
      Promise.resolve().then(() => d.melden(`Netzwerkdose von Anschluss ${id}: Das Zurückstellen des ungetaggten Netzes ist gescheitert (Versuch ${n}). Wir versuchen es ${n === 1 ? 'zuerst jede Minute, später seltener' : 'nur noch alle 30 Minuten'}. Bitte den Switch-Port prüfen; in der Technik-Ansicht des Anschlusses lässt sich der Versuch beenden.`))
        .catch(e => d.log.warn('[dose-netze] Meldung:', e.message));
    }
    return false;
  }
}

/**
 * Ausweg der Technik, wenn das Zurueckstellen nicht gelingt (Switch weg, Geraet am Port …): sie hat
 * den Port in UniFi selbst eingestellt und bestaetigt das. Der Port wird hier nicht angefasst. Die
 * Zeile bleibt mit dem Stand vor dem Wechsel, damit der naechste Abgleich denselben Soll-Zustand kennt.
 */
async function aufgeben(d, wer, id, body) {
  if (!wer.technik) return [403, { error: 'Nur für die Technik.' }];
  return unterSperre(d, id, async () => {
    const s = await d.db.laden(id);
    if (!s) return FEHLT;
    if (!s.zeile || !s.zeile.vorher || !s.zeile.rueckweg) return [409, { code: 'kein_rueckweg', error: 'An dieser Dose hängt kein Zurückstellen.' }];
    if (!body || body.port_geprueft !== true) {
      const netze = regeln.waehlbareNetze(s.anschluss, s.antraege, d.vergebeneVlans);
      return [409, { code: 'port_pruefen', error: `Bitte stellen Sie den Port zuerst in UniFi ein: ${regeln.sollText(regeln.wirksam(s.zeile.wahl, netze), netze)}. Bestätigen Sie danach, dass Sie ihn geprüft haben.` }];
    }
    await d.db.rueckwegAufgeben(id);
    // Der Port ist von Hand eingestellt: gleich danach einmal mit dem Soll-Zustand abgleichen.
    d.spaeter(id);
    d.log.warn(`[dose-netze] Anschluss ${id}: Zurueckstellen beendet, Port von Hand geprueft durch ${wer.email}`);
    return [200, { ok: true, ...sichtAus(d, wer, await d.db.laden(id)) }];
  });
}

/** Jede Minute und nach dem Start: abgelaufene Proben zurueckstellen. */
async function faelligeZurueck(d) {
  for (const id of await d.db.faellige()) {
    try { await d.sperre(id, () => rueckwegJetzt(d, id, false)); }
    catch (err) { d.log.warn(`[dose-netze] Anschluss ${id}: Rueckweg:`, err.message); }
  }
}

/**
 * Liegt das Hausnetz an dieser Dose an, jetzt und nach einem Zurueckstellen? Vor dem Vergeben eines
 * IPv6-/60 zu pruefen: der Router haengt mit seiner Adresse im Hausnetz. Unter der Sperre der Dose.
 */
async function hausnetzLiegtAn(d, id) {
  const s = await d.db.laden(id);
  if (!s || !s.zeile || regeln.ruhtGrund(s.anschluss, d.istRouteros)) return true;
  const netze = regeln.waehlbareNetze(s.anschluss, s.antraege, d.vergebeneVlans);
  return [s.zeile.wahl, s.zeile.vorher].every(w => !w || regeln.enthaelt(regeln.wirksam(w, netze), regeln.HAUS));
}

/**
 * Ein eigenes Netz wird abgebaut: VOR dem Loeschen in UniFi von allen Dosen nehmen, sonst zeigte
 * ein Port auf ein Netz, das es nicht mehr gibt. Liefert die Anschluesse, deren Port nicht
 * umgestellt werden konnte – dann darf das UniFi-Netz noch nicht geloescht werden.
 * auszug: Mieterwechsel (lib/dose-wohnsitz.js), das UniFi-Netz bleibt. Dosen, die die Technik fest
 * eingestellt hat, bleiben dann, wie sie sind; wo die Wahl ruht (CRS309, Port-Profil), liegt das Netz
 * nicht durch sie an: dort wird nur die Wahl berichtigt, der Port nicht angefasst.
 * war: Liste, in die je Dose kommt, wie das Netz anlag ('ungetaggt' | 'getaggt' | 'ruht').
 */
async function netzEntfernen(d, antragId, { auszug = false, war = [] } = {}) {
  const offen = [];
  for (const { id } of await d.db.dosenMit(antragId)) {
    try {
      await d.sperre(id, async () => {
        const s = await d.db.laden(id);
        if (!s || !s.zeile || (auszug && s.anschluss.dose_fest)) return;
        const wahl = regeln.ohne(s.zeile.wahl, antragId);
        const vorher = s.zeile.vorher ? regeln.ohne(s.zeile.vorher, antragId) : null;
        // Fuehrt der Rueckweg zum selben ungetaggten Netz, gibt es nichts mehr zu bestaetigen.
        await d.db.nachWegfall(id, { wahl, vorher: vorher && vorher.ungetaggt !== wahl.ungetaggt ? vorher : null });
        const ruht = !!regeln.ruhtGrund(s.anschluss, d.istRouteros);
        const lag = regeln.lage(regeln.normal(s.zeile.wahl) || regeln.standard(), antragId);
        // 'aus': lag nur noch im Stand vor einem laufenden Wechsel, also auch nicht an der Dose
        war.push(ruht || lag === 'aus' ? 'ruht' : lag);
        if (!auszug || !ruht) await d.port(id, {});
      });
    } catch (err) {
      offen.push(id);
      d.log.error(`[dose-netze] Anschluss ${id}: Netz ${antragId} noch nicht von der Dose genommen:`, err.message);
      d.spaeter(id);
    }
  }
  return offen;
}

module.exports = { ansehen, setzen, bestaetigen, zurueck, aufgeben, faelligeZurueck, netzEntfernen, hausnetzLiegtAn };
