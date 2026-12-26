'use strict';
// MAC-Adresse eines Geraets am Anschluss (isp_subscribers.mac_dot1x): eine Schreibweise fuer alle Wege.
// Der Port-Abgleich (unifiSetPortConfigJetzt) nimmt nur aa:bb:cc:dd:ee:ff; alles andere faellt dort
// still aus dem MAC-Filter. Darum normalisieren Bewohner- UND Technik-Weg hier vor dem Speichern.

const MAC_MUSTER = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/** 12 Hex-Zeichen in beliebiger Schreibweise (AA-BB-…, aabb.ccdd.eeff, …) -> aa:bb:cc:dd:ee:ff; sonst null. */
function macNormalisieren(roh) {
  const nur = String(roh || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (nur.length !== 12) return null;
  return nur.match(/.{2}/g).join(':');
}

/**
 * Eingabe der Technik fuer mac_dot1x pruefen – dieselben Regeln wie der Bewohner-Weg
 * (PUT /api/isp/subscribers/me/:id/mac): normalisieren, Format, keine Null-/Broadcast-/Multicast-Adresse.
 * Leer (null, undefined, '') heisst «keine MAC» und ist fuer die Technik erlaubt.
 * Liefert { mac } (mac = null bei leer) oder { fehler } mit einem Satz fuer die Person.
 */
function technikMacEingabe(roh) {
  if (roh === null || roh === undefined || String(roh).trim() === '') return { mac: null };
  const mac = macNormalisieren(roh);
  if (!mac || !MAC_MUSTER.test(mac)) {
    return { fehler: 'Keine gültige MAC-Adresse. Bitte geben Sie 12 Zeichen 0–9 und a–f ein, z. B. 94:2a:6f:1c:3b:af.' };
  }
  const roh12 = mac.replace(/:/g, '');
  if (roh12 === '000000000000' || roh12 === 'ffffffffffff') return { fehler: 'Das ist keine Geräte-Adresse.' };
  if (parseInt(roh12.slice(0, 2), 16) & 1) {
    return { fehler: 'Das erste Zeichenpaar ist ungerade: Das ist eine Multicast-Adresse, keine Geräte-MAC.' };
  }
  return { mac };
}

module.exports = { MAC_MUSTER, macNormalisieren, technikMacEingabe };
