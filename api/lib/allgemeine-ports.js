'use strict';
// Allgemeine Ports (Entscheid Stefan 19.12.2026 und 23.12.2026): Netzwerkdosen, die zu
// keiner Wohnung gehoeren (z. B. Zivilschutz Nord). Ein Bewohner beantragt fuer ein
// eigenes Geraet an so einer Dose eine Reservierung; die Technik gibt frei; die Adresse
// kommt aus dem Block der eigenen Wohnung; je Port gibt es eine Liste genehmigter MACs.
//
// Das gehoert zum ANSCHLUSS, nicht zu den Netzwerk-Antraegen (eigene Tabellen, eigene
// Endpunkte). Die Sperre am Switch bleibt aus: die Liste wird nur gefuehrt. Die Reservierung
// eines solchen Geraets traegt das Kennzeichen «allgemein» und zaehlt darum weder fuer die
// Freigabeliste der WOHNUNGSDOSE (dosenMacs) noch fuer die Technik-Gruppen (lib/technik-freigabe.js).
//
// Hier stehen die Regeln ohne Datenbank und ohne UniFi, damit sie testbar sind;
// api/server.js ruft sie auf.

const HOECHSTENS_JE_ANSCHLUSS = 5;
const OFFEN = ['beantragt', 'aktiv'];
const MAC_MUSTER = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
const STEUERZEICHEN = /[<>\u0000-\u001F\u007F]/;
// Der Freitext geht in eine Meldung an die Technik: dort soll nichts anklickbar werden.
// (Die Meldung entschaerft Punkte zusaetzlich selbst – meldungsText.)
const LINK = /:\/\/|www\.|[a-z0-9-]\.(ch|com|net|org|de|at|li|fr|it|eu|io|me|info|biz|ru|cn|xyz|top|link|app|dev|ly)\b/i;

const text = (v) => String(v == null ? '' : v).trim();

/** MAC in Kleinbuchstaben mit Doppelpunkten, oder null. Nimmt auch «AA-BB-…» und «aabb.ccdd.eeff». */
function macLesen(roh) {
  const hex = text(roh).toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.length !== 12) return null;
  const mac = hex.match(/.{2}/g).join(':');
  return MAC_MUSTER.test(mac) ? mac : null;
}

/** Fehlertext oder null: ist das die MAC eines einzelnen Geraets? */
function macFehler(roh) {
  const mac = macLesen(roh);
  if (!mac) return 'Keine gültige MAC-Adresse';
  const hex = mac.replace(/:/g, '');
  if (hex === '000000000000' || hex === 'ffffffffffff' || (parseInt(hex.slice(0, 2), 16) & 1)) return 'Das ist keine Geräte-MAC';
  return null;
}

/**
 * Eingabe der Technik fuer einen allgemeinen Port pruefen.
 * Liefert { fehler } oder { wert: { bezeichnung, haus, switch_name, switch_port, notiz, aktiv } }.
 */
function portEingabe(b) {
  const bezeichnung = text(b && b.bezeichnung);
  if (!bezeichnung || bezeichnung.length > 80 || STEUERZEICHEN.test(bezeichnung)) {
    return { fehler: 'Bezeichnung fehlt oder ist ungültig (höchstens 80 Zeichen)' };
  }
  let haus = null;
  if (b && b.haus != null && text(b.haus) !== '') {
    haus = Number(b.haus);
    if (!Number.isInteger(haus) || haus < 1 || haus > 99) return { fehler: 'Haus ist ungültig' };
  }
  const switchName = text(b && b.switch_name);
  const switchPort = text(b && b.switch_port);
  if (switchName.length > 120 || STEUERZEICHEN.test(switchName)) return { fehler: 'Switch ist ungültig' };
  if (switchPort && !/^[0-9]{1,3}$/.test(switchPort)) return { fehler: 'Port ist ungültig (nur die Nummer)' };
  if (!!switchName !== !!switchPort) return { fehler: 'Switch und Port gehören zusammen – beide angeben oder beide leer lassen' };
  const notiz = text(b && b.notiz);
  if (notiz.length > 500 || /[<>\u0000-\u0009\u000B-\u001F\u007F]/.test(notiz)) return { fehler: 'Notiz ist ungültig (höchstens 500 Zeichen)' };
  return { wert: { bezeichnung, haus, switch_name: switchName || null, switch_port: switchPort || null, notiz: notiz || null, aktiv: !(b && b.aktiv === false) } };
}

/**
 * Antrag eines Bewohners pruefen (ohne Datenbank).
 * Entweder ein Port aus der Liste (port_id) oder, wenn die Dose dort fehlt, ein
 * Freitext (ort) – Entscheid Stefan 23.12.2026 «Freitext im Antrag». Die Adresse
 * waehlt der Bewohner (Entscheid «Bewohner wählt»); ob sie im Block liegt und frei
 * ist, prueft der Server mit lib/adressblock.js.
 * Liefert { fehler } oder { wert: { subscriber_id, port_id, ort, mac, bezeichnung, ip } }.
 */
function antragEingabe(b) {
  const sid = Number(b && b.subscriber_id);
  if (!Number.isInteger(sid) || sid < 1) return { fehler: 'Anschluss angeben' };
  const hatPort = b && b.port_id != null && text(b.port_id) !== '';
  const ort = text(b && b.ort);
  let portId = null;
  if (hatPort) {
    portId = Number(b.port_id);
    if (!Number.isInteger(portId) || portId < 1) return { fehler: 'Anschluss-Ort ist ungültig' };
    if (ort) return { fehler: 'Entweder eine Dose aus der Liste wählen oder den Ort beschreiben – nicht beides' };
  } else {
    if (!ort) return { fehler: 'Dose aus der Liste wählen oder den Ort beschreiben' };
    if (ort.length > 200 || STEUERZEICHEN.test(ort)) return { fehler: 'Ort ist ungültig (höchstens 200 Zeichen)' };
    if (LINK.test(ort)) return { fehler: 'Bitte den Ort ohne Link oder Internet-Adresse beschreiben' };
  }
  const mf = macFehler(b && b.mac);
  if (mf) return { fehler: mf };
  const bezeichnung = text(b && b.bezeichnung);
  if (!bezeichnung || bezeichnung.length > 80 || STEUERZEICHEN.test(bezeichnung)) {
    return { fehler: 'Bezeichnung fehlt oder ist ungültig (höchstens 80 Zeichen)' };
  }
  const ip = text(b && b.ip);
  if (!ip) return { fehler: 'Adresse aus dem Block deiner Wohnung wählen' };
  return { wert: { subscriber_id: sid, port_id: portId, ort: portId ? null : ort, mac: macLesen(b.mac), bezeichnung, ip } };
}

/**
 * Darf zu den bestehenden Antraegen noch dieser dazukommen? Fehlertext oder null.
 * bestehende: [{ subscriber_id, mac, ip, status }] – alle offenen und aktiven, aller Anschluesse.
 */
function antragKonflikt(bestehende, neu) {
  const offen = (bestehende || []).filter(a => OFFEN.includes(a.status));
  if (offen.some(a => String(a.mac).toLowerCase() === neu.mac)) return 'Für dieses Gerät gibt es schon einen offenen oder aktiven Antrag';
  if (offen.some(a => String(a.ip) === neu.ip)) return 'Diese Adresse ist schon in einem anderen Antrag vorgesehen';
  if (offen.filter(a => a.subscriber_id === neu.subscriber_id).length >= HOECHSTENS_JE_ANSCHLUSS) {
    return `Je Anschluss höchstens ${HOECHSTENS_JE_ANSCHLUSS} Geräte an allgemeinen Anschlüssen`;
  }
  return null;
}

/**
 * Was darf mit einem Antrag in diesem Status geschehen?
 * aktion: 'zurueckziehen' (Bewohner, offen) | 'zurueckgeben' (Bewohner, aktiv) |
 *         'freigeben' | 'ablehnen' | 'entziehen' (Technik)
 */
function aktionErlaubt(status, aktion) {
  switch (aktion) {
    case 'zurueckziehen': case 'freigeben': case 'ablehnen': return status === 'beantragt';
    case 'zurueckgeben': case 'entziehen': return status === 'aktiv';
    default: return false;
  }
}

/** Was ein Bewohner von einem Port sieht: nie Switch, Portnummer oder Notiz der Technik. */
function portFuerBewohner(p) {
  return { id: p.id, bezeichnung: p.bezeichnung, haus: p.haus == null ? null : Number(p.haus) };
}

/** Was ein Bewohner von seinem Antrag sieht: nie, wer ihn bearbeitet hat. */
function antragFuerBewohner(a) {
  return {
    id: a.id, subscriber_id: a.subscriber_id, port_id: a.port_id, port_bezeichnung: a.port_bezeichnung || null,
    ort: a.ort || null, mac: a.mac, bezeichnung: a.bezeichnung, ip: a.ip, status: a.status,
    ablehnung_grund: a.status === 'abgelehnt' || a.status === 'entzogen' ? (a.ablehnung_grund || null) : null,
    created_at: a.created_at || null,
  };
}

/** Liste der Technik: je Port die genehmigten Geraete (= die verlangte MAC-Liste). */
function geraeteJePort(ports, antraege) {
  return (ports || []).map(p => ({
    ...p,
    geraete: (antraege || []).filter(a => a.port_id === p.id && a.status === 'aktiv')
      .map(a => ({ antrag_id: a.id, mac: a.mac, ip: a.ip, bezeichnung: a.bezeichnung, wohnung: a.wohnung_bezeichnung || null })),
  }));
}

/**
 * MACs fuer die Freigabeliste der WOHNUNGSDOSE: alle Reservierungen des Anschlusses ausser
 * denen an allgemeinen Ports. Ein Geraet im Keller darf die Dose der Wohnung nie auf seine
 * MAC sperren (Pruefung 23.12.2026, H1).
 * zeilen: [{ mac, allgemein }]
 */
function dosenMacs(zeilen) {
  return (zeilen || []).filter(z => z && z.mac && z.allgemein !== true).map(z => String(z.mac).toLowerCase());
}

/**
 * Wo sieht UniFi das Geraet, und passt das zum gewaehlten allgemeinen Port?
 *   client:      Eintrag aus UniFi stat/sta zu dieser MAC (oder undefined: nicht gesehen)
 *   switchNamen: Map Switch-MAC -> Name (klein)
 *   port:        { switch_name, switch_port } des allgemeinen Ports (beides kann fehlen)
 *   dosen:       [{ id, switch_name, switch_port }] – die Dosen ALLER Anschluesse
 *   eigener:     id des Anschlusses, fuer den freigegeben wird
 *   blockVlan:   VLAN des Adressblocks der Wohnung
 * Liefert { gesehen, fremd, passt, vlanPasst, text }:
 *   gesehen:   null | { wlan: true, vlan } | { switch, port, vlan }
 *   fremd:     haengt per Kabel an der Dose eines ANDEREN Anschlusses -> nie freigeben
 *   passt:     true = am gewaehlten Port gesehen; false = woanders gesehen; null = nicht pruefbar
 *   vlanPasst: false = im falschen Netz (die feste Adresse wirkt dort nicht); sonst true/null
 */
function gesehenBewerten(client, switchNamen, port, dosen, eigener, blockVlan) {
  if (!client) return { gesehen: null, fremd: false, passt: null, vlanPasst: null, text: 'UniFi sieht das Gerät gerade nicht.' };
  const vlan = client.vlan == null || client.vlan === '' || !Number.isFinite(Number(client.vlan)) ? null : Number(client.vlan);
  const vlanPasst = vlan === null || blockVlan == null ? null : vlan === Number(blockVlan);
  const vlanText = vlanPasst === false ? ` Es ist im VLAN ${vlan}, die Adresse gehört ins VLAN ${Number(blockVlan)} – dort wirkt die feste Adresse nicht.` : '';
  if (client.is_wired === false) {
    return { gesehen: { wlan: true, vlan }, fremd: false, passt: false, vlanPasst, text: 'UniFi sieht das Gerät im WLAN, nicht an einer Dose.' + vlanText };
  }
  if (!client.sw_mac || client.sw_port == null) {
    return { gesehen: null, fremd: false, passt: null, vlanPasst, text: 'UniFi kennt den Switch-Port des Geräts nicht.' + vlanText };
  }
  const name = (switchNamen && switchNamen.get(String(client.sw_mac).toLowerCase())) || String(client.sw_mac).toLowerCase();
  const gleich = (d) => d && d.switch_name && d.switch_port != null && String(d.switch_port) !== ''
    && String(d.switch_name).trim().toLowerCase() === name && String(d.switch_port) === String(client.sw_port);
  const dose = (dosen || []).find(gleich);
  const gesehen = { switch: name, port: String(client.sw_port), vlan };
  const wo = `${name} Port ${client.sw_port}`;
  if (dose && dose.id !== eigener) {
    return { gesehen, fremd: true, passt: false, vlanPasst, text: `UniFi sieht das Gerät an ${wo} – das ist die Dose eines anderen Anschlusses.` };
  }
  const portBekannt = !!(port && port.switch_name && port.switch_port != null && String(port.switch_port) !== '');
  if (!portBekannt) {
    return { gesehen, fremd: false, passt: null, vlanPasst, text: `UniFi sieht das Gerät an ${wo}. Beim gewählten Port sind Switch und Port nicht erfasst – Vergleich nicht möglich.` + vlanText };
  }
  const passt = gleich(port);
  return { gesehen, fremd: false, passt, vlanPasst,
    text: (passt ? `UniFi sieht das Gerät am gewählten Port (${wo}).` : `UniFi sieht das Gerät an ${wo}, nicht am gewählten Port (${String(port.switch_name).trim()} Port ${port.switch_port}).`) + vlanText };
}

/**
 * Braucht die Freigabe eine ausdrueckliche Bestaetigung der Technik? Ja, sobald das Geraet
 * nicht nachweislich am gewaehlten Port haengt: woanders gesehen, falsches Netz – und auch,
 * wenn UniFi es gar nicht sieht oder der Vergleich nicht moeglich ist (Pruefung 23.12.2026, M1).
 * Ohne Bewertung (g fehlt) gilt dasselbe.
 */
function abweichung(g) {
  if (!g) return true;
  return !g.fremd && (g.passt !== true || g.vlanPasst === false);
}

/** Was die Technik bei einer Abweichung tun soll (Zusatz zum Text der Bewertung). */
function abweichungFrage(g) {
  return g && g.passt === false
    ? 'Port korrigieren oder die Abweichung bestätigen.'
    : g && g.passt === true
      ? 'Dose ins richtige Netz stellen oder die Abweichung bestätigen.'
      : 'Nicht nachgeprüft – trotzdem freigeben? Dann bestätigen.';
}

/**
 * Darf dieses Geraet Ziel einer Portweiterleitung mit diesem Umfang sein? Fehlertext oder null.
 * Ein Geraet an einem allgemeinen Anschluss ist nur im Rosenweg-Netz erreichbar, nie aus dem
 * Internet (Entscheid Stefan 23.12.2026 «Nur im Rosenweg-Netz»). Gilt fuer Antrag, Bewilligung
 * und Direktanlage durch die Technik gleich. Alles ausser 'gbt' ist gesperrt (auch ein
 * fehlender Umfang).
 *   res: Zeile der Reservierung mit { allgemein }
 */
function weiterleitungFehler(res, umfang) {
  if (!res || res.allgemein !== true) return null;
  if (umfang === 'gbt') return null;
  return 'Dieses Gerät hängt an einem allgemeinen Anschluss – dorthin gibt es Weiterleitungen nur im Rosenweg-Netz, nicht aus dem Internet';
}

/**
 * Geraete, die ein IPv6-Praefix fuer einen eigenen Router bekommen koennen: nie die an
 * allgemeinen Anschluessen (dort steht kein Router der Wohnung).
 * zeilen: [{ ip, mac, bezeichnung, allgemein }] -> ohne das Kennzeichen
 */
function ohneAllgemeine(zeilen) {
  return (zeilen || []).filter(z => z && z.allgemein !== true).map(({ allgemein, ...rest }) => rest);
}

/** Text fuer eine Meldung an die Technik: keine Formatierzeichen, einzeilig, begrenzt. */
function meldungsText(t, n = 120) {
  return String(t == null ? '' : t).replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
}

/** Freitext eines Bewohners fuer die Meldung: zusaetzlich nichts Anklickbares («beispiel.ch» -> «beispiel . ch»). */
function freitext(t, n = 120) {
  return meldungsText(String(t == null ? '' : t).replace(/:\/\//g, ': ').replace(/([A-Za-z0-9])\.(?=[A-Za-z]{2,})/g, '$1 . '), n);
}

/** Meldung an die Technik zu einem neuen Antrag (z = Zeile mit port_bezeichnung, wohnung_bezeichnung). */
function meldung(z, email, seite) {
  return `🆕 *Gerät an allgemeinem Anschluss beantragt* (#${Number(z.id)})\n` +
    `${meldungsText(z.wohnung_bezeichnung || 'Anschluss #' + z.subscriber_id, 80)} — von ${meldungsText(email)}\n` +
    `${z.port_bezeichnung ? meldungsText(z.port_bezeichnung, 120) : 'Ort: ' + freitext(z.ort || '—', 220)}\n` +
    `Gerät ${freitext(z.bezeichnung, 80)} ${z.ip} (${z.mac})\n${seite}`;
}

module.exports = {
  HOECHSTENS_JE_ANSCHLUSS, macLesen, macFehler, portEingabe, antragEingabe, antragKonflikt,
  aktionErlaubt, portFuerBewohner, antragFuerBewohner, geraeteJePort,
  dosenMacs, gesehenBewerten, abweichung, abweichungFrage, weiterleitungFehler, ohneAllgemeine,
  meldungsText, freitext, meldung,
};
