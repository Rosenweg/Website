'use strict';
// Geraete, die UniFi gerade per Kabel an der Dose EINES Anschlusses sieht – fuer den Weg
// «Gerät anschliessen» der ISP-App (Welle C, Entscheid Stefan 25.12.2026): der Bewohner tippt sein
// Geraet an, statt die MAC-Adresse abzutippen.
//
// Grenzen (bewusst eng):
//   - nur Geraete am Kabel, genau an Switch UND Port dieses Anschlusses – kein WLAN, kein ganzes VLAN
//     (sonst saehe man die Geraete der Nachbarn im selben Hausnetz);
//   - nur vier Angaben je Geraet: MAC, Name, Hersteller, zuletzt gesehen – keine IP, kein Verkehr;
//   - ob jemand den Anschluss ueberhaupt ansehen darf, entscheidet die Route (nur wer dort wohnt).

const MAX = 50;

// Ist die letzte gelungene UniFi-Abfrage aelter, gilt der Stand als «keine Auskunft»: sonst laese der
// Bewohner bei einer Stoerung (alter oder nach einem Neustart leerer Stand) «kein Geraet zu sehen».
const STAND_MAX_MS = 2 * 60 * 1000;

/** true, wenn die UniFi-Sicht auf einer gelungenen Abfrage der letzten zwei Minuten beruht. */
function standFrisch(erfolgMs, jetztMs) {
  const e = Number(erfolgMs);
  const j = Number(jetztMs);
  return Number.isFinite(e) && e > 0 && Number.isFinite(j) && j - e >= 0 && j - e <= STAND_MAX_MS;
}

/**
 * Text aus UniFi fuer die Anzeige: ohne Steuerzeichen und ohne unsichtbare bzw. Richtungszeichen
 * (U+202E dreht die Schrift um und taeuscht so einen anderen Namen vor), gekuerzt; leer -> null.
 * HTML wird nicht entfernt: die Angabe ist Text und wird vom Client nur als Text gezeigt.
 */
function sauber(wert, laenge) {
  if (wert == null) return null;
  // eslint-disable-next-line no-control-regex
  const s = String(wert).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, laenge) : null;
}

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/**
 * sub:            { switch_name, switch_port } des Anschlusses
 * sicht:          { clients, devices } aus UniFi (stat/sta, stat/device); null/undefined = nicht erreichbar
 * eingetragen:    MACs, die an diesem Anschluss schon eingetragen sind (Reservierungen und die
 *                 Geraete-MAC des Anschlusses, mac_dot1x) – die Route gibt beides mit
 * Liefert { geraete, text }:
 *   geraete: null  = keine Auskunft moeglich (UniFi nicht erreichbar)
 *            []    = nichts gesehen, Dose nicht erfasst oder Switch nicht eindeutig (text sagt, warum)
 *            [{ mac, name, hersteller, zuletzt, eingetragen }] – zuletzt Gesehene zuerst
 */
function geraeteAnDose(sub, sicht, eingetragen) {
  if (!sicht || !Array.isArray(sicht.clients)) {
    return { geraete: null, text: 'Die Anlage ist gerade nicht erreichbar. Trage die MAC-Adresse von Hand ein oder versuche es später.' };
  }
  const name = sub && sub.switch_name != null ? String(sub.switch_name).trim().toLowerCase() : '';
  const port = sub && sub.switch_port != null ? String(sub.switch_port).trim() : '';
  if (!name || !port) {
    return { geraete: [], text: 'Für diesen Anschluss ist die Dose nicht erfasst. Trage die MAC-Adresse von Hand ein.' };
  }
  const switchNamen = new Map((sicht.devices || []).filter(d => d && d.mac)
    .map(d => [String(d.mac).toLowerCase(), String(d.name || d.mac).trim().toLowerCase()]));
  // Der Anschluss kennt seinen Switch nur beim Namen. Tragen in UniFi mehrere Geraete diesen Namen
  // (auch nur anders gross/klein geschrieben oder mit Leerzeichen am Ende), waeren am gleichnamigen
  // Port die Geraete eines fremden Anschlusses zu sehen – dann lieber gar nichts liefern.
  const gleiche = [...switchNamen.values()].filter(n => n === name).length;
  if (gleiche > 1) {
    return { geraete: [], text: 'Die Dose dieses Anschlusses lässt sich gerade nicht eindeutig zuordnen. Trage die MAC-Adresse von Hand ein und melde es bitte der Technik.' };
  }
  const schon = new Set([...(eingetragen || [])].filter(Boolean).map(m => String(m).toLowerCase()));
  const nachMac = new Map();
  for (const c of sicht.clients) {
    if (!c || c.is_wired !== true) continue; // nur ausdruecklich am Kabel
    if (!c.sw_mac || c.sw_port == null) continue;
    if (String(c.sw_port) !== port) continue;
    if (switchNamen.get(String(c.sw_mac).toLowerCase()) !== name) continue;
    const mac = String(c.mac || '').toLowerCase();
    if (!MAC.test(mac)) continue;
    const zeit = Number(c.last_seen);
    const g = {
      mac,
      name: sauber(c.name || c.hostname, 60),
      hersteller: sauber(c.oui, 40),
      zuletzt: Number.isFinite(zeit) && zeit > 0 ? new Date(zeit * 1000).toISOString() : null,
      eingetragen: schon.has(mac),
    };
    const alt = nachMac.get(mac);
    if (!alt || String(g.zuletzt || '') > String(alt.zuletzt || '')) nachMac.set(mac, g);
  }
  const geraete = [...nachMac.values()]
    .sort((a, b) => String(b.zuletzt || '').localeCompare(String(a.zuletzt || '')) || a.mac.localeCompare(b.mac))
    .slice(0, MAX);
  return {
    geraete,
    text: geraete.length ? null : 'An deiner Dose ist gerade kein Gerät am Kabel zu sehen. Schliesse es an und schalte es ein, oder trage die MAC-Adresse von Hand ein.',
  };
}

module.exports = { geraeteAnDose, sauber, standFrisch, MAX, STAND_MAX_MS };
