// Soll-Zustand eines Anschluss-Ports (Wohnungsdose): reine Logik ohne Netz und Datenbank.
//
// 1. portOptionen(): EINE Stelle, die aus einem Anschluss (isp_subscribers) die Optionen fuer
//    switchPortSetzen macht. Vorher bauten portFreigabeNachziehen (Reservierungen, Gastnetz) und
//    syncSubscriberToUnifi (Technik speichert) sie je selbst zusammen. Auch die Wahl «Netze an
//    der Dose» (lib/dose-netze.js) kommt nur hier hinein – sonst setzte die naechste Reservierung
//    sie still zurueck (~/status/isp-dose-netze.md, Abschnitt 5).
// 2. unifiPortEintrag(): bringt den port_overrides-Eintrag eines UniFi-Ports auf den Soll-Zustand
//    (MAC-Sperre, ungetaggtes Netz oder Port-Profil, getaggte Netze).
// 3. unifiSwitchFinden(): Switch nach Namen, auch wenn in UniFi ein Leerzeichen am Rand steht.
// 4. unifiPortGeschuetzt(): Uplinks und Ports mit einem UniFi-Geraet daran werden nie umgestellt.
//
// Freigeben (Anschluss geloescht, verlegt oder Port geleert; Entscheid Stefan 26.12.2026,
// Auswahl «Gastnetz»): der Port bleibt an, liefert aber nur noch das Gastnetz ungetaggt,
// getaggt nichts, MAC-Sperre aus. Vorher fiel er auf das Vorgabenetz von UniFi zurueck.
// Fehlt das Gastnetz oder die Netzliste, wird nichts geschrieben (Fehler).
//
// «forward» (aeltere Lage desselben Schalters in UniFi) wird passend mitgesetzt: in der Anlage
// steht block_all mit forward=native und custom mit forward=customize (nur gelesen, 26.12.2026).
'use strict';

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/**
 * Optionen fuer switchPortSetzen aus einem Anschluss.
 * anschluss: Zeile aus isp_subscribers (mac_dot1x, vlan, port_profile_id, gastnetz)
 * zusatzMacs: MACs der Reservierungen an der Dose
 * dose: Wahl «Netze an der Dose» als VLAN-Nummern (lib/dose-netze.js vlans) oder undefined, wenn
 *   es fuer den Anschluss keine gibt – dann gilt das Hausnetz ungetaggt wie bisher.
 * gastnetz bleibt undefined, wenn die Zeile es nicht nennt (dann laesst der Port sein
 * Gast-Tagging, wie es ist); sonst true/false.
 */
function portOptionen(anschluss, zusatzMacs = [], dose = undefined) {
  const a = anschluss || {};
  return {
    mac: a.mac_dot1x,
    vlan: a.vlan,
    portProfileId: a.port_profile_id,
    zusatzMacs: Array.isArray(zusatzMacs) ? zusatzMacs : [],
    gastnetz: a.gastnetz === undefined ? undefined : !!a.gastnetz,
    ...(dose ? { dose } : {}),
  };
}

/**
 * UniFi-Switch nach Namen finden. Zuerst genau; sonst ohne Leerzeichen am Rand (in UniFi laesst
 * sich ein Name mit Leerzeichen am Ende speichern, der Anschluss traegt ihn dann evtl. ohne).
 * Passen so mehrere, ist das ein Fehler – es wird nie geraten.
 */
function unifiSwitchFinden(geraete, switchName) {
  const usw = (Array.isArray(geraete) ? geraete : []).filter(x => x && x.type === 'usw');
  const genau = usw.filter(x => x.name === switchName);
  if (genau.length === 1) return genau[0];
  if (genau.length > 1) throw new Error(`Switch "${switchName}" gibt es in UniFi mehrfach`);
  const ziel = String(switchName == null ? '' : switchName).trim();
  if (!ziel) return null;
  const aehnlich = usw.filter(x => String(x.name == null ? '' : x.name).trim() === ziel);
  if (aehnlich.length > 1) throw new Error(`Switch "${ziel}" gibt es in UniFi mehrfach`);
  return aehnlich[0] || null;
}

/**
 * port_overrides-Eintrag eines UniFi-Ports auf den Soll-Zustand bringen (aendert entry).
 * netze: Liste aus rest/networkconf oder null, wenn sie nicht lesbar war.
 * Liefert { hinweis }: null oder ein kurzer Text fuer das Protokoll, wenn etwas auffiel
 * (z. B. getaggte Netze von Hand eingestellt und darum nicht angefasst).
 * Wirft bei Eingaben, die sich nicht umsetzen lassen.
 */
function unifiPortEintrag(entry, netze, { mac, vlan, portProfileId, zusatzMacs, gastnetz, dose } = {}, gastVlan) {
  const hinweise = [];
  const getaggtVorher = entry.tagged_vlan_mgmt;

  // MAC-Bindung (Port-Security)
  // Die Liste besteht aus der (alten) Haupt-MAC und ALLEN Reservierungen des
  // Anschlusses. Seit 14.12.2026 gibt es keine eigene Geraete-MAC mehr
  // (Entscheid Stefan): sobald eine Reservierung besteht, ist der Port auf die
  // reservierten Geraete gesperrt; ohne jede ist er offen. Frueher zaehlten nur
  // Reservierungen «an der Dose» (port_freigabe) -- die Erkennung kommt aus
  // UniFi und sieht hinter RouterOS-Ports nicht alles; so wurden an 9.2OG.3
  // MTRR9Core1 und das UNAS ausgesperrt (Entscheid Stefan: alle zaehlen).
  const liste = [mac, ...(Array.isArray(zusatzMacs) ? zusatzMacs : [])]
    .map(m => String(m || '').toLowerCase()).filter(m => MAC_RE.test(m));
  if (liste.length) {
    entry.port_security_enabled = true;
    entry.port_security_mac_address = [...new Set(liste)];
  } else {
    entry.port_security_enabled = false;
    entry.port_security_mac_address = [];
  }

  // 802.1X auf ISP-Ports NIE erzwingen: es gibt keinen RADIUS-Server, ein geerbtes
  // dot1x_ctrl=auto blockiert den Port komplett (unauthorized) — trotz gesetzter
  // MAC-Port-Security. force_authorized = normal weiterleiten; die MAC-Allowlist
  // (oben) ist die eigentliche Absicherung. Gilt auch beim Entfernen (mac leer),
  // damit der Port sauber wieder freigegeben wird.
  entry.dot1x_ctrl = 'force_authorized';

  // Unsere eigene Gastnetz-Einstellung (custom, Gastnetz einziges getaggtes
  // Netz) zuruecksetzen; Handarbeit der Technik bleibt unberuehrt.
  const ohneListe = !Array.isArray(netze);
  const netzeAlle = ohneListe ? [] : netze;
  const gastNetz = netzeAlle.find(x => Number(x.vlan) === Number(gastVlan));
  const eigenesGastTagging = () => {
    if (entry.tagged_vlan_mgmt !== 'custom' || !gastNetz) return false;
    const ex = new Set(entry.excluded_networkconf_ids || []);
    // WAN- und VPN-Eintraege ohne VLAN koennen an keinem Port anliegen und zaehlen nicht –
    // sonst gaelte unser eigenes Tagging als Handarbeit, sobald so ein Eintrag nach dem
    // Setzen dazukommt. Andere Netze ohne VLAN-Nummer (purpose corporate, z. B. das
    // Vorgabenetz) zaehlen: sind sie erlaubt, ist es Handarbeit.
    const erlaubt = netzeAlle.filter(x => !ohneWirkung(x) && !ex.has(x._id) && x._id !== entry.native_networkconf_id).map(x => x._id);
    return erlaubt.length === 1 && erlaubt[0] === gastNetz._id;
  };
  // Vor jeder Aenderung am nativen Netz feststellen, ob das Tagging von uns ist.
  const warEigenesGast = eigenesGastTagging();
  // Dasselbe, nur sind seither Netze in UniFi dazugekommen (unsere Ausschlussliste kennt sie noch
  // nicht). Sicher nur, wenn jedes ueberzaehlige Netz juenger ist als alle ausgeschlossenen: die
  // UniFi-Kennung beginnt mit der Zeit des Anlegens. Zaehlt nur bei eingeschaltetem Gastnetz – dort
  // stellt gastnetzPortsNachziehen die Liste ohnehin auf das Gastnetz allein.
  const eigenesGastPlusNeue = () => {
    if (entry.tagged_vlan_mgmt !== 'custom' || !gastNetz || entry.native_networkconf_id === gastNetz._id) return false;
    const aus = entry.excluded_networkconf_ids || [], ex = new Set(aus);
    if (!aus.length || ex.has(gastNetz._id)) return false;
    const mehr = netzeAlle.filter(x => !ohneWirkung(x) && !ex.has(x._id) && x._id !== entry.native_networkconf_id && x._id !== gastNetz._id);
    const zeiten = aus.map(angelegtUm);
    if (zeiten.includes(null)) return false;
    const juengstes = Math.max(...zeiten);
    return mehr.every(x => { const t = angelegtUm(x._id); return t !== null && t > juengstes; });
  };
  // Jeder Wechsel auf «gesperrt» wird gemeldet, auch wenn das Feld vorher leer war.
  const sperren = () => {
    if (getaggtVorher !== 'block_all' && !hinweise.some(h => h.startsWith('getaggte Netze gesperrt'))) {
      hinweise.push(`getaggte Netze gesperrt (vorher: ${getaggtVorher === 'auto' || getaggtVorher == null ? 'alle erlaubt' : getaggtVorher === 'custom' ? 'Auswahl' : String(getaggtVorher)})`);
    }
    entry.tagged_vlan_mgmt = 'block_all'; entry.excluded_networkconf_ids = []; entry.forward = 'native';
  };
  // VLAN / Port-Profile sind alternativ: Profile gewinnt wenn beides gesetzt.
  if (portProfileId) {
    if (gastnetz === true) throw new Error('Gastnetz geht nur mit VLAN, nicht mit Port-Profil');
    // Das Profil bestimmt Netz und getaggte Netze allein: eigene Einstellungen am Port
    // (auch eine alte Sperre) duerfen es nicht ueberlagern.
    entry.portconf_id = portProfileId;
    delete entry.native_networkconf_id;
    delete entry.tagged_vlan_mgmt;
    delete entry.excluded_networkconf_ids;
    delete entry.forward;
  } else if (vlan && dose) {
    // Wahl «Netze an der Dose»: die Datenbank ist der Soll-Zustand und wird immer ganz geschrieben.
    // Nur beim ersten Mal gehoert eine Auswahl am Port noch der Technik: dann ablehnen.
    if (dose.erstmals && getaggtVorher === 'custom' && !warEigenesGast && !(gastnetz === true && eigenesGastPlusNeue())) {
      // Bei eingeschaltetem Gastnetz stellt schon ein normales Speichern die getaggten Netze neu ein.
      if (gastnetz === true) throw new HandarbeitAmPort('Am Port sind in UniFi mehr getaggte Netze zugelassen als das Gastnetz. Ob das von Hand eingestellt ist, lässt sich nicht sicher erkennen. Bitte den Port in UniFi prüfen und den Anschluss hier einmal speichern: dann bleibt getaggt nur das Gastnetz, und die Netze lassen sich wählen.');
      throw new HandarbeitAmPort('Die getaggten Netze dieses Ports sind in UniFi von Hand eingestellt (Custom). Bitte dort zuerst auf «Block All» stellen.');
    }
    const eigene = new Set((dose.eigene || []).map(Number));
    const finde = nr => {
      const net = netzeAlle.find(x => x.vlan && Number(x.vlan) === Number(nr));
      // Unter der Nummer eines eigenen Netzes steht in UniFi ein Netz der Infrastruktur: nie anlegen.
      if (net && eigene.has(Number(nr)) && istInfrastruktur(net)) throw new NetzGesperrt(`VLAN ${nr} ist in UniFi ein Netz der Infrastruktur («${String(net.name || '?').trim()}») und darf nicht als eigenes Netz an eine Dose. Bitte die VLAN-Nummer des Antrags prüfen.`);
      return net;
    };
    const erlaubt = new Map();
    for (const nr of dose.getaggt || []) {
      const net = finde(nr);
      if (net) erlaubt.set(net._id, net);
      else if (dose.streng) throw new Error(`VLAN ${nr} ist in UniFi nicht angelegt`);
      else hinweise.push(`VLAN ${nr} ist in UniFi nicht angelegt – nicht getaggt zugelassen`);
    }
    if (gastnetz === true) {
      if (!gastNetz) throw new Error(`Gastnetz (VLAN ${gastVlan}) ist in UniFi nicht angelegt`);
      erlaubt.set(gastNetz._id, gastNetz);
    }
    let nativ = '';
    if (dose.ungetaggt == null) {
      // Kein ungetaggtes Netz: in UniFi ein LEERER Text, nie ein fehlendes Feld (= Vorgabenetz).
      if (!dose.ohneUngetaggtErlaubt) throw new Error('Port ganz ohne ungetaggtes Netz ist an UniFi noch gesperrt');
      if (!erlaubt.size) throw new Error('Kein Netz fuer diesen Port');
    } else {
      const net = finde(dose.ungetaggt);
      if (!net) throw new Error(`VLAN ${dose.ungetaggt} ist in UniFi nicht angelegt`);
      if (gastNetz && net._id === gastNetz._id) throw new Error('Das Gastnetz liegt nie ungetaggt an einer Wohnungsdose');
      nativ = net._id;
    }
    erlaubt.delete(nativ);
    delete entry.portconf_id;
    entry.native_networkconf_id = nativ;
    if (!erlaubt.size) sperren();
    else {
      // Ausschlussliste = alle Netze ausser den erlaubten, auch das Vorgabenetz.
      entry.tagged_vlan_mgmt = 'custom';
      entry.forward = 'customize';
      const aus = netzeAlle.map(x => x._id).filter(id => !erlaubt.has(id) && id !== nativ);
      const vorherAus = new Set(getaggtVorher === 'custom' ? entry.excluded_networkconf_ids : null);
      if (getaggtVorher !== 'custom' || aus.length !== vorherAus.size || aus.some(id => !vorherAus.has(id))) {
        hinweise.push(`getaggte Netze nach der Wahl an der Dose gesetzt: ${[...erlaubt.values()].map(x => x.vlan).join(', ')}`);
      }
      entry.excluded_networkconf_ids = aus;
    }
  } else if (vlan) {
    // Fehlt das VLAN in UniFi, nichts aendern (fail-closed): sonst bliebe das bisherige
    // ungetaggte Netz stehen oder, bei einem neuen Port, das Vorgabenetz von UniFi.
    const net = netzeAlle.find(x => Number(x.vlan) === Number(vlan));
    if (!net) throw new Error(`VLAN ${vlan} ist in UniFi nicht angelegt`);
    entry.native_networkconf_id = net._id;
    delete entry.portconf_id;
    // Getaggte Netze: zugeschaltet nur das Gastnetz. UniFi kennt nur eine
    // Ausschlussliste — neue Netze waeren darum erst einmal erlaubt;
    // gastnetzPortsNachziehen() zieht alle Gastnetz-Ports nach jedem neuen
    // Netz nach.
    if (gastnetz === true) {
      if (!gastNetz) throw new Error(`Gastnetz (VLAN ${gastVlan}) ist in UniFi nicht angelegt`);
      entry.tagged_vlan_mgmt = 'custom';
      entry.forward = 'customize';
      entry.excluded_networkconf_ids = netzeAlle.map(x => x._id).filter(id => id !== gastNetz._id && id !== entry.native_networkconf_id);
    } else if (entry.tagged_vlan_mgmt === 'custom' && !warEigenesGast) {
      // Handarbeit der Technik: nicht still ueberschreiben, aber melden. «Gastnetz aus» gilt
      // trotzdem: das Gastnetz kommt auf die Ausschlussliste, die uebrigen Netze bleiben.
      const ex = entry.excluded_networkconf_ids || [];
      if (gastnetz === false && gastNetz && gastNetz._id !== entry.native_networkconf_id && !ex.includes(gastNetz._id)) {
        entry.excluded_networkconf_ids = [...ex, gastNetz._id];
        hinweise.push('getaggte Netze sind in UniFi von Hand eingestellt (custom) – nur das Gastnetz ausgeschlossen, übrige Netze nicht geändert');
      } else {
        hinweise.push('getaggte Netze sind in UniFi von Hand eingestellt (custom) – nicht geändert');
      }
    } else if (gastnetz === false || entry.tagged_vlan_mgmt !== 'custom') {
      // Wohnungsdose ohne Gastnetz und ohne Port-Profil: getaggte Netze ausdruecklich sperren.
      // Ohne Angabe gilt in UniFi «alle Netze getaggt erlaubt» – eine neu erfasste Dose
      // koennte sonst jedes VLAN taggen (Nachsehen Teamleiter 26.12.2026).
      // Bei gastnetz === undefined bleibt eigenes Gast-Tagging stehen (Schalter unbekannt).
      sperren();
    }
  } else {
    // Freigeben: nur noch das Gastnetz ungetaggt, getaggt nichts (auch Handarbeit weg).
    // Nie ohne natives Netz zuruecklassen – das waere das Vorgabenetz von UniFi.
    if (ohneListe) throw new Error('UniFi-Netzliste nicht lesbar – Port nicht freigegeben');
    if (!gastNetz) throw new Error(`Gastnetz (VLAN ${gastVlan}) ist in UniFi nicht angelegt – Port nicht freigegeben`);
    if (getaggtVorher === 'custom' && !warEigenesGast) hinweise.push('von Hand eingestellte getaggte Netze beim Freigeben entfernt');
    sperren();
    delete entry.portconf_id;
    entry.native_networkconf_id = gastNetz._id;
    hinweise.push('Port freigegeben: liefert nur noch das Gastnetz');
  }
  if (!entry.portconf_id) nieVorgabenetz(entry, netzeAlle);
  return { hinweis: hinweise.length ? hinweise.join('; ') : null };
}

// Letzte Pruefung vor dem Schreiben, fuer jeden Weg ohne Port-Profil: ungetaggt liegt immer ein
// Netz MIT VLAN-Nummer an. Fehlt native_networkconf_id, nimmt UniFi das Vorgabenetz (Verwaltung) –
// das darf an einer Wohnungsdose nie passieren. Leerer Text («keines») nur, wenn die getaggten
// Netze einzeln ausgewaehlt sind und jedes Netz ohne VLAN-Nummer ausgeschlossen ist.
function nieVorgabenetz(entry, netze) {
  const id = entry.native_networkconf_id;
  const aus = new Set(entry.excluded_networkconf_ids || []);
  const offenOhneVlan = () => netze.some(x => !x.vlan && !ohneWirkung(x) && !aus.has(x._id));
  if (id === '') {
    if (entry.tagged_vlan_mgmt === 'custom' && !offenOhneVlan()) return;
    throw new Error('Port ohne ungetaggtes Netz liesse das Vorgabenetz von UniFi durch – nicht geschrieben');
  }
  const net = id ? netze.find(x => x._id === id) : null;
  if (!net || !net.vlan) throw new Error('Port haette ungetaggt das Vorgabenetz von UniFi – nicht geschrieben');
}

// Zeit des Anlegens aus einer UniFi-Kennung (24 Hex-Zeichen, die ersten 8 = Sekunden) oder null.
const angelegtUm = id => (/^[0-9a-f]{24}$/i.test(String(id)) ? parseInt(String(id).slice(0, 8), 16) : null);

/**
 * Netz der Infrastruktur (Gateway oder DHCP auf der UDM)? Eigene Netze der Bewohner legt die
 * Kern-API immer als «vlan-only» an. Ohne Angabe: nein (dann gilt nur die Nummer, lib/dose-netze.js).
 */
const istInfrastruktur = netz => !!(netz && netz.purpose) && String(netz.purpose).toLowerCase() !== 'vlan-only';

// Netz-Eintraege, die an keinem Switch-Port anliegen koennen: WAN und VPN ohne VLAN.
function ohneWirkung(netz) {
  if (!netz || netz.vlan) return false;
  const zweck = String(netz.purpose || '').toLowerCase();
  return zweck === 'wan' || zweck.includes('vpn');
}

/**
 * Darf die Kern-API diesen Port umstellen? Liefert null oder { art, text }:
 *   art 'uplink': der Port ist ein Uplink des Switch – nie umstellen.
 *   art 'geraet': ein UniFi-Geraet (Access Point, Switch, Gateway) haengt daran. Netz nie
 *     umstellen und keine MAC-Sperre setzen (sie sperrte die WLAN-Clients des Access Points aus).
 * sw: Geraet aus stat/device; geraete: alle Geraete aus stat/device.
 */
function unifiPortGeschuetzt(sw, portIdx, geraete) {
  const idx = Number(portIdx);
  const zeile = (Array.isArray(sw && sw.port_table) ? sw.port_table : []).find(x => Number(x.port_idx) === idx);
  const up = sw && sw.uplink;
  if ((zeile && zeile.is_uplink === true) || (up && Number(up.port_idx) === idx)) {
    return { art: 'uplink', text: `Port ${idx} ist ein Uplink von "${String(sw.name || '').trim()}"` };
  }
  const mac = String((sw && sw.mac) || '').toLowerCase();
  const dran = (Array.isArray(geraete) ? geraete : []).find(g => g && g !== sw && g.uplink && mac
    && String(g.uplink.uplink_mac || '').toLowerCase() === mac && Number(g.uplink.uplink_remote_port) === idx);
  if (dran) return { art: 'geraet', text: `an Port ${idx} hängt das UniFi-Gerät "${String(dran.name || dran.mac || '?').trim()}"` };
  return null;
}

/**
 * Sind die Netz-Einstellungen zweier Port-Eintraege gleich (ungetaggtes Netz, Port-Profil,
 * getaggte Netze)? MAC-Sperre und 802.1X zaehlen nicht. forward zaehlt nur, wenn der alte
 * Eintrag es schon traegt (aeltere Eintraege der Kern-API haben es nicht).
 */
function netzGleich(alt, neu) {
  const a = alt || {}, n = neu || {};
  const gleich = (x, y) => (x == null ? '' : String(x)) === (y == null ? '' : String(y));
  const menge = e => [...new Set(e.excluded_networkconf_ids || [])].sort().join(',');
  // Leerer Text (kein ungetaggtes Netz) und fehlendes Feld (Vorgabenetz) sind NICHT dasselbe.
  // Ausser mit Port-Profil: dann bestimmt das Profil das Netz, beides heisst «nichts Eigenes».
  const nativ = e => (e.native_networkconf_id == null ? (e.portconf_id ? '' : null) : String(e.native_networkconf_id));
  return nativ(a) === nativ(n) && gleich(a.portconf_id, n.portconf_id)
    && gleich(a.tagged_vlan_mgmt, n.tagged_vlan_mgmt) && menge(a) === menge(n)
    && (a.forward == null || gleich(a.forward, n.forward));
}

/**
 * Port mit einem UniFi-Geraet daran, dessen Netz nicht zum Soll passt: die Kern-API stellt ihn
 * nicht um. Der Text sagt der Technik, was sie in UniFi von Hand einstellen muss (nur die
 * Felder, die abweichen). netze: Liste aus rest/networkconf.
 */
class PortNichtUmgestellt extends Error { constructor(text) { super(text); this.code = 'port_geschuetzt'; } }
// Getaggte Netze am Port sind Handarbeit der Technik und werden nicht ueberschrieben.
class HandarbeitAmPort extends Error { constructor(text) { super(text); this.code = 'handarbeit'; } }
// Unter der VLAN-Nummer eines Antrags steht in UniFi ein Netz der Infrastruktur.
class NetzGesperrt extends Error { constructor(text) { super(text); this.code = 'netz_gesperrt'; } }
function vonHandText(alt, neu, netze) {
  const a = alt || {}, n = neu || {};
  const name = id => {
    const x = (Array.isArray(netze) ? netze : []).find(y => y._id === id);
    return x ? `«${String(x.name || '?').trim()}»${x.vlan ? ` (VLAN ${x.vlan})` : ''}` : `Netz ${id}`;
  };
  const leer = v => v == null || v === '';
  const teile = [];
  if (n.portconf_id) {
    if (a.portconf_id !== n.portconf_id) teile.push('das Port-Profil des Anschlusses wählen');
    if (!leer(a.native_networkconf_id) || !leer(a.tagged_vlan_mgmt) || !leer(a.forward) || (a.excluded_networkconf_ids || []).length) {
      teile.push('eigene Netz-Einstellungen am Port entfernen (nur das Profil soll gelten)');
    }
  } else {
    if (!leer(a.portconf_id)) teile.push('das Port-Profil entfernen');
    if ((a.native_networkconf_id || '') !== (n.native_networkconf_id || '')) teile.push(`als natives Netz ${name(n.native_networkconf_id)} wählen`);
    const menge = e => [...new Set(e.excluded_networkconf_ids || [])].sort().join(',');
    if ((a.tagged_vlan_mgmt || '') !== (n.tagged_vlan_mgmt || '') || menge(a) !== menge(n) || (!leer(a.forward) && a.forward !== n.forward)) {
      if (n.tagged_vlan_mgmt === 'custom') {
        const aus = new Set(n.excluded_networkconf_ids || []);
        const an = (Array.isArray(netze) ? netze : []).filter(x => !ohneWirkung(x) && !aus.has(x._id) && x._id !== n.native_networkconf_id).map(x => name(x._id));
        teile.push(`getaggte Netze auf «Custom» stellen und nur ${an.join(', ') || 'keines'} zulassen`);
      } else teile.push('getaggte Netze auf «Block All» stellen');
    }
  }
  return `Bitte in UniFi von Hand einstellen: ${teile.join('; ') || 'die Netz-Einstellungen des Ports prüfen'}. Danach den Anschluss noch einmal speichern.`;
}

/**
 * Wo fuehrt UniFi dieses Netz noch ungetaggt? ['Switch Port 2', 'Port-Profil «X»', …].
 * Ein Port-Profil zaehlt immer, auch wenn es gerade an keinem Port steht.
 */
function portsMitNativ(geraete, netzId, profile = []) {
  const aus = (netzId ? profile : []).filter(x => x && x.native_networkconf_id === netzId).map(x => `Port-Profil «${String(x.name || x._id).trim()}»`);
  for (const g of Array.isArray(geraete) ? geraete : []) {
    for (const o of (g && g.port_overrides) || []) {
      if (netzId && o && o.native_networkconf_id === netzId) aus.push(`${String(g.name || g.mac || '?').trim()} Port ${o.port_idx}`);
    }
  }
  return aus;
}

module.exports = { istInfrastruktur, NetzGesperrt, portsMitNativ, PortNichtUmgestellt, HandarbeitAmPort, nieVorgabenetz, vonHandText, portOptionen, unifiSwitchFinden, unifiPortEintrag, unifiPortGeschuetzt, netzGleich, ohneWirkung };
