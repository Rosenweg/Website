// Netze an der Wohnungsdose: welche Netze liegen ungetaggt, welche getaggt an? Reine Regeln ohne
// Netz und Datenbank. Ablauf (Setzen, Probe, Rueckweg): lib/dose-netze-ablauf.js; Umsetzung am
// UniFi-Port: lib/port-soll.js. Plan und Entscheide: ~/status/isp-dose-netze.md.
//
// Entscheide Stefan 26.12.2026: UniFi zuerst (CRS309 spaeter mit eigenem Plan); das ungetaggte
// Netz wechseln nur mit Probe (5 Minuten, ohne Bestaetigung stellt der Server zurueck); Netze
// anderer Wohnungen vorerst nicht; hoechstens EIN Netz ungetaggt, KEINES ist erlaubt.
//
// Eine Wahl: { ungetaggt: 'haus' | Antrag-Nr. | null, getaggt: ['haus' | Antrag-Nr., …] }
//   'haus' = Hausnetz (isp_subscribers.vlan), Antrag-Nr. = eigenes laufendes Netz der Wohnung
//   (isp_vlan_requests), null = kein ungetaggtes Netz. «Hoechstens eines» steckt in der Form.
// Das Gastnetz steht nicht in der Wahl: es bleibt beim Schalter isp_subscribers.gastnetz, liegt
// nie ungetaggt an und zaehlt nicht als «mindestens ein Netz».
'use strict';

const HAUS = 'haus';
const PROBE_MINUTEN = 5;
// «Kein ungetaggtes Netz» an UniFi-Dosen: gesperrt, bis ein Testport gezeigt hat, dass dann
// wirklich nichts ungetaggt ankommt (Teamleiter 26.12.2026). Die Umsetzung steht in port-soll.js.
const OHNE_UNGETAGGT_UNIFI = false;

// VLAN-Nummern bis 100 gehoeren der Infrastruktur (Technik, Verwaltung, Kameras, Gastnetz, Hausnetze
// der Haeuser 1–9 …). Eigene Netze heissen nach dem Schema <Haus><NN>, beginnen also bei 101.
const INFRASTRUKTUR_BIS = 100;
/** Nummer, die nie ein eigenes Netz sein darf. vergebeneVlans: Hausnetze und Gastnetz. */
const istReserviert = (vlan, vergebeneVlans = []) => Number(vlan) <= INFRASTRUKTUR_BIS || vergebeneVlans.map(Number).includes(Number(vlan));

// Rueckweg: fuenf Versuche im Minutentakt, fuenf alle 5 Minuten, danach alle 30 Minuten.
const MELDEN_BEI = [1, 10];
const naechsterVersuchMinuten = versuche => (versuche < 5 ? 1 : versuche < 10 ? 5 : 30);

const standard = () => ({ ungetaggt: HAUS, getaggt: [] });

const TEXT = {
  ohne_port: 'Dieser Anschluss hat noch keinen Switch-Port. Bitte melden Sie sich bei der Technik.',
  routeros: 'An dieser Dose noch nicht möglich.',
  fest: 'Diese Dose hat die Technik fest eingestellt.',
  nicht_waehlbar: 'Eines dieser Netze gehört nicht zu diesem Anschluss, läuft noch nicht oder ist nicht für Sie eingetragen.',
  ohne_hausnetz: 'An dieser Dose ist kein Hausnetz eingestellt. Bitte melden Sie sich bei der Technik.',
};

/**
 * Warum laesst sich die Wahl an dieser Dose nicht ANWENDEN? null oder { code, text }.
 * Gilt fuer den Abgleich: eine gespeicherte Wahl ruht dann, die Dose verhaelt sich wie ohne.
 */
function ruhtGrund(anschluss, istRouteros) {
  const a = anschluss || {};
  const g = code => ({ code, text: TEXT[code] });
  if (!a.switch_name || !a.switch_port) return g('ohne_port');
  if (istRouteros(a.switch_name)) return g('routeros');
  if (a.port_profile_id) return g('fest');
  if (!Number(a.vlan)) return g('ohne_hausnetz');
  return null;
}
/** Warum laesst sich die Wahl nicht AENDERN? Zusaetzlich das Kennzeichen «Dose fest eingestellt». */
function sperrGrund(anschluss, istRouteros) {
  return ruhtGrund(anschluss, istRouteros) || (anschluss.dose_fest ? { code: 'fest', text: TEXT.fest } : null);
}

/**
 * Netze, die an diese Dose duerfen. antraege: Zeilen aus isp_vlan_requests. Nur was laeuft
 * (deployed) und der Wohnung des Anschlusses gehoert – nicht, wo jemand nur Mitnutzer ist.
 * vergebeneVlans: Hausnetze und Gastnetz. Traegt ein Antrag so eine Nummer (Tippfehler der
 * Technik), kommt er nicht in die Auswahl: sonst laege ein fremdes Hausnetz an der Dose.
 */
function waehlbareNetze(anschluss, antraege, vergebeneVlans = []) {
  const a = anschluss || {};
  const belegt = new Set([Number(a.vlan), ...vergebeneVlans.map(Number)]);
  const netze = [{ id: HAUS, art: 'haus', name: 'Hausnetz', vlan: Number(a.vlan) || null, adressen: true }];
  for (const v of antraege || []) {
    const vlan = Number(v.vlan_id);
    if (v.status !== 'deployed' || a.wohnung_id == null || Number(v.wohnung_id) !== Number(a.wohnung_id)) continue;
    if (!Number.isInteger(vlan) || vlan < 2 || vlan > 4094 || belegt.has(vlan) || istReserviert(vlan)) continue;
    belegt.add(vlan);
    // adressen: vergibt der Rosenweg in diesem Netz Adressen (DHCP, IPv6)? Nur bei gerouteten Netzen.
    netze.push({ id: Number(v.id), art: 'eigen', name: String(v.gewuenschter_name || `Netz ${vlan}`), vlan, adressen: v.kind === 'subnet' && v.art !== 'vxlan' });
  }
  return netze;
}

// Antragsteller oder eingetragener Mitnutzer eines Netzes?
function istBeteiligt(antrag, email) {
  const ich = String(email || '').trim().toLowerCase();
  return !!ich && [antrag.antragsteller_email, ...(antrag.mitnutzer_emails || [])].some(x => String(x || '').trim().toLowerCase() === ich);
}

/**
 * Was diese Person von den Netzen sieht und waehlen darf. Entscheid Stefan 26.12.2026 («Nur eigene
 * Netze»): Bewohner nur Netze, die sie beantragt haben oder bei denen sie Mitnutzer sind; die
 * Technik alle. Ein fremdes Netz, das schon an der Dose liegt, bleibt – es erscheint ohne Namen
 * und VLAN und laesst sich nur belassen oder wegnehmen. Fremde Netze, die nicht an der Dose
 * liegen, erscheinen gar nicht.
 */
function fuerPerson(netze, antraege, wahl, wer) {
  if (wer.technik) return netze;
  const eigen = new Set((antraege || []).filter(v => istBeteiligt(v, wer.email)).map(v => Number(v.id)));
  return netze.flatMap(n => {
    if (n.id === HAUS || eigen.has(n.id)) return [n];
    return lage(wahl, n.id) === 'aus' ? [] : [{ id: n.id, art: 'fremd', name: 'Ein weiteres Netz', vlan: null }];
  });
}
/** Bekaeme ein fremdes Netz eine andere Lage als bisher (ausser «nicht an der Dose»)? */
const fremdesVeraendert = (sichtbar, alt, neu) => sichtbar.some(n => n.art === 'fremd' && ![lage(alt, n.id), 'aus'].includes(lage(neu, n.id)));

const kennung = x => (x === HAUS ? HAUS : (Number.isInteger(x) && x > 0 ? x : undefined));

/** Wahl in Normalform (ohne Doppelte, sortiert, das ungetaggte nie zugleich getaggt) oder null. */
function normal(roh) {
  if (!roh || typeof roh !== 'object' || Array.isArray(roh) || !Array.isArray(roh.getaggt)) return null;
  const ungetaggt = roh.ungetaggt === null ? null : kennung(roh.ungetaggt);
  const getaggt = roh.getaggt.map(kennung);
  if (ungetaggt === undefined || getaggt.includes(undefined)) return null;
  const rang = x => (x === HAUS ? 0 : x);
  return { ungetaggt, getaggt: [...new Set(getaggt)].filter(x => x !== ungetaggt).sort((x, y) => rang(x) - rang(y)) };
}

/** Wahl ohne ein Netz. War es das ungetaggte oder das letzte, gilt wieder das Hausnetz ungetaggt. */
function ohne(wahl, id) {
  const w = normal(wahl) || standard();
  const getaggt = w.getaggt.filter(x => x !== id);
  const ungetaggt = w.ungetaggt === id || (w.ungetaggt === null && !getaggt.length) ? HAUS : w.ungetaggt;
  return normal({ ungetaggt, getaggt });
}

/** Gespeicherte Wahl auf die Netze beschraenken, die es noch gibt. */
function wirksam(wahl, netze) {
  let w = normal(wahl) || standard();
  const da = new Set(netze.map(n => n.id));
  for (const id of [w.ungetaggt, ...w.getaggt]) if (id !== null && !da.has(id)) w = ohne(w, id);
  return w;
}

/** Eingabe pruefen. Liefert { wahl } oder { fehler, status }. */
function eingabePruefen(eingabe, netze, { ohneUngetaggt = OHNE_UNGETAGGT_UNIFI } = {}) {
  const w = eingabe && eingabe.ungetaggt !== undefined ? normal(eingabe) : null;
  if (!w) return { status: 400, fehler: 'Bitte wählen Sie für jedes Netz, ob es an dieser Dose liegen soll.' };
  // «ungetaggt» und «getaggt» zugleich ist ein Widerspruch der Eingabe – nicht still aufloesen
  if (w.ungetaggt !== null && eingabe.getaggt.includes(w.ungetaggt)) {
    return { status: 400, fehler: 'Ein Netz kann nur mit oder ohne Kennzeichnung an der Dose liegen, nicht beides.' };
  }
  const da = new Set(netze.map(n => n.id));
  if ([w.ungetaggt, ...w.getaggt].some(id => id !== null && !da.has(id))) {
    return { status: 409, fehler: TEXT.nicht_waehlbar };
  }
  if (w.ungetaggt === null && !w.getaggt.length) return { status: 409, fehler: 'Mindestens ein Netz muss an der Dose bleiben.' };
  if (w.ungetaggt === null && !ohneUngetaggt) return { status: 409, code: 'ohne_ungetaggt', fehler: 'Eine Dose ganz ohne ungetaggtes Netz ist hier noch nicht möglich.' };
  return { wahl: w };
}

const gleich = (a, b) => JSON.stringify(normal(a)) === JSON.stringify(normal(b));
const enthaelt = (wahl, id) => { const w = normal(wahl); return !!w && (w.ungetaggt === id || w.getaggt.includes(id)); };

/** VLAN-Nummern fuer lib/port-soll.js aus einer wirksamen Wahl. */
function vlans(wahl, netze) {
  const nr = id => netze.find(n => n.id === id).vlan;
  // eigene: hier darf in UniFi kein Netz der Infrastruktur dahinterstehen (lib/port-soll.js)
  return { eigene: netze.filter(n => n.id !== HAUS).map(n => n.vlan), ungetaggt: wahl.ungetaggt === null ? null : nr(wahl.ungetaggt), getaggt: wahl.getaggt.map(nr), ohneUngetaggtErlaubt: OHNE_UNGETAGGT_UNIFI };
}

const lage = (wahl, id) => (wahl.ungetaggt === id ? 'ungetaggt' : wahl.getaggt.includes(id) ? 'getaggt' : 'aus');

/** Warnung vor dem Wechsel des ungetaggten Netzes. betroffen: { reservierungen, portfreigaben } */
function wechselText(neu, netze, betroffen) {
  const ziel = neu.ungetaggt === null ? null : netze.find(n => n.id === neu.ungetaggt);
  const saetze = [ziel
    ? `Geräte, die direkt an dieser Dose hängen, wechseln ins Netz «${ziel.name}» und bekommen eine neue Adresse.`
    : 'Geräte, die direkt an dieser Dose hängen, haben danach keine Verbindung mehr. Nur Geräte, die mit Kennzeichnung (getaggt) arbeiten, erreichen ihre Netze.'];
  if (ziel && !ziel.adressen) saetze.push('In diesem Netz vergibt der Rosenweg keine Adressen.');
  if (betroffen && (betroffen.reservierungen || betroffen.portfreigaben)) {
    saetze.push('Feste Adressen und Freigaben im Hausnetz gelten für sie dann nicht mehr.');
  }
  saetze.push(`Ziehen Sie danach das Netzwerkkabel kurz aus und stecken Sie es wieder ein. Bestätigen Sie den Wechsel innert ${PROBE_MINUTEN} Minuten – sonst stellen wir die Dose von selbst zurück.`);
  return saetze.join(' ');
}

/** Was am Port eingestellt sein muss, fuer die Technik (Rueckweg von Hand). */
function sollText(wahl, netze) {
  const name = id => { const n = netze.find(x => x.id === id); return n ? `«${n.name}» (VLAN ${n.vlan})` : `Netz ${id}`; };
  return `ungetaggt ${wahl.ungetaggt === null ? 'kein Netz' : name(wahl.ungetaggt)}, getaggt ${wahl.getaggt.map(name).join(', ') || 'keines'}`;
}

module.exports = {
  INFRASTRUKTUR_BIS, istReserviert, MELDEN_BEI, naechsterVersuchMinuten, sollText,
  HAUS, TEXT, istBeteiligt, fuerPerson, fremdesVeraendert, PROBE_MINUTEN, OHNE_UNGETAGGT_UNIFI, standard, ruhtGrund, sperrGrund, waehlbareNetze, normal, ohne, wirksam,
  eingabePruefen, gleich, enthaelt, vlans, lage, wechselText,
};
