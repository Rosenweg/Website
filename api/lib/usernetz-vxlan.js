// Usernetze mit VXLAN (Entwurf docs/usernetze-vxlan.md, Entscheide Stefan 18.12.2026).
// Fest ist nur die Brücke VXLAN <-> Rosenweg-VLAN auf dem Usernetz-Router; alles
// andere am VXLAN bestimmt seine Besitzerin, eine Wohnung oder die Technik (VNI,
// Port, Quelle, Gegenstellen, Unterlage, MTU, Lernen). Der Router macht in diesem
// Netz kein Gateway, kein DHCP, kein NAT. Leitziel: das dynamischste Netz mit der
// grösstmöglichen Sicherheit (sichere Vorgaben, Lockerungen bewusst wählbar).
//
// Hier nur reine Funktionen (ohne Datenbank, ohne Router): Prüfungen der Kern-API,
// Zustimmungen, Formular-Angaben und die Soll-Zustände für router-api (LXC) und RouterOS.
// Umsetzung: router-api/server.js (LXC), lib/usernetz-vxlan-routeros.js (CRS309).
'use strict';

const adressblock = require('./adressblock');

// Unterlage: 'wireguard' (Vorgabe, verschlüsselt, Schlüssel je Gegenstelle) oder
// 'klar' (VXLAN direkt über das Hausnetz, Absenderadresse fälschbar).
const UNTERLAGEN = Object.freeze(['wireguard', 'klar']);
// Im WireGuard-Tunnel läuft VXLAN immer auf diesem Port. WireGuard und VXLAN
// lauschen unter Linux (und RouterOS) auf allen Adressen: derselbe Port ginge
// nicht, darum ist der Port bei wireguard der von WireGuard (Vorgabe 51820).
const TUNNEL_PORT = 4789;
const WG_MTU = 1420;            // MTU der WireGuard-Schnittstelle (aussen 1500 - 80)
// Transfernetze der Tunnel: je VXLAN ein /24 aus 100.127.0.0/16, Router .1
const TRANSFER_PRAEFIX = '100.127';

// Vorgaben des Formulars (Entwurf «Antrag» und «Unterlage»)
const VORGABEN = Object.freeze({
  unterlage: 'wireguard', port: 4789, mtu: 1500, lernen: false,
  port_wireguard: 51820, mtu_wireguard: 1370,
  // klar auf RouterOS (Entscheid Stefan 02.01.2027, Hardware-Test #429): die CRS309
  // verwirft bei innen 1500 Pakete mit DF ohne ICMP-Meldung; 1450 geht durch
  mtu_klar_routeros: 1450,
});
function vorgabenFuer(unterlage, { routeros = false } = {}) {
  if (unterlage === 'wireguard') return { port: VORGABEN.port_wireguard, mtu: VORGABEN.mtu_wireguard };
  return { port: VORGABEN.port, mtu: routeros ? VORGABEN.mtu_klar_routeros : VORGABEN.mtu };
}
// Vorschlag für das Formular je Unterlage auf diesem Router
const mtuVorschlag = opt => ({ klar: vorgabenFuer('klar', opt).mtu, wireguard: vorgabenFuer('wireguard', opt).mtu });

// Offene Fragen des Entwurfs: hier die dort genannten Vorschläge, an EINER Stelle,
// damit ein anderer Entscheid nur hier geändert wird (siehe PR «zu bestätigen»).
const OFFENE_FRAGEN = Object.freeze({
  // Frage 1 (entschieden 18.12.): Gegenstellen nur im Rosenweg (100.64.0.0/10)
  gegenstellenNurHausnetz: true,
  // Frage 2: Grenzwert für Broadcast/Multicast auf vx<vni> in Paketen/s; null = keiner
  flutGrenzePps: null,
  // Frage 3: VXLAN nur für Wohnungen mit Einheit (Hausblock); ohne Einheit keine Quelle
  nurMitEinheit: true,
});

// UDP-Ports, auf denen ein Router (CT oder RouterOS) selbst Dienste anbietet: nie als
// VXLAN- oder WireGuard-Port, sonst verwirft die Drop-Regel des VXLANs den Dienst.
// Gezielte Liste statt pauschal <1024; die Filter sind nur UDP, darum fehlen TCP-Dienste
// wie SSH (22) oder router-api (8080). 4789/51820 bleiben die Vorgaben.
const GESPERRTE_PORTS = Object.freeze({
  53: 'DNS', 67: 'DHCP', 68: 'DHCP', 69: 'TFTP', 123: 'NTP', 161: 'SNMP', 162: 'SNMP', 500: 'IPsec',
  514: 'Syslog', 546: 'DHCPv6', 547: 'DHCPv6', 1194: 'OpenVPN', 1701: 'L2TP', 1900: 'SSDP',
  2000: 'Bandbreitentest (RouterOS)', 3799: 'RADIUS-CoA (RouterOS)', 4500: 'IPsec', 5353: 'mDNS',
  5678: 'MNDP (RouterOS)', 20561: 'MAC-Winbox (RouterOS)',
});
function portGesperrt(port) { return GESPERRTE_PORTS[Number(port)] || null; }
// Offene Änderungsanträge je VXLAN und Wohnung
const AENDERUNGEN_MAX = 5;

const GRENZEN = Object.freeze({
  vni: [1, 16777215], port: [1, 65535], mtu: [1280, 1500], innen: [1, 4094],
  gegenstellen: 32, name: 32,
});

const NAME_RE = /^[A-Za-z0-9 ._-]{1,32}$/;
// Öffentlicher WireGuard-Schlüssel: 32 Byte in Base64, also 43 Zeichen und «=»;
// das letzte Zeichen vor «=» trägt nur 4 Bit (A E I M … 0 4 8).
const SCHLUESSEL_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

class VxlanFehler extends Error {}

function ganz(v, [min, max], name) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') throw new VxlanFehler(`${name} fehlt`);
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max || String(v).trim() !== String(n)) throw new VxlanFehler(`${name} muss eine ganze Zahl ${min}–${max} sein`);
  return n;
}

// IPv4 streng: vier Dezimalzahlen ohne führende Nullen
function ip4(v) {
  const s = String(v ?? '').trim();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const t = m.slice(1).map(Number);
  if (t.some((x, i) => x > 255 || String(x) !== m[i + 1])) return null;
  return t.join('.');
}
function ipZahl(ip) { return ip.split('.').reduce((n, o) => n * 256 + Number(o), 0); }
const ohneMaske = v => (v === null || v === undefined ? null : String(v).split('/')[0]);
// 100.64.0.0/10 (alle Hausnetze im GBT)
function imHausnetz(ip) { const z = ipZahl(ip); return z >= ipZahl('100.64.0.0') && z <= ipZahl('100.127.255.255'); }
// 100.127.0.0/16: Transfernetze der WireGuard-Tunnel, nie Gegenstelle
function imTransfer(ip) { return String(ip).startsWith(`${TRANSFER_PRAEFIX}.`); }

function wahr(v) {
  if (v === true || v === 'true' || v === 1 || v === '1' || v === 'an') return true;
  if (v === false || v === 'false' || v === 0 || v === '0' || v === 'aus' || v === undefined || v === null || v === '') return false;
  throw new VxlanFehler('lernen muss an oder aus sein');
}

function unterlagePruefen(v) {
  const u = v === undefined || v === null || v === '' ? VORGABEN.unterlage : String(v);
  if (!UNTERLAGEN.includes(u)) throw new VxlanFehler("Unterlage muss 'wireguard' oder 'klar' sein");
  return u;
}
function schluesselPruefen(v, wofuer = 'Schlüssel') {
  const s = String(v ?? '').trim();
  if (!SCHLUESSEL_RE.test(s)) throw new VxlanFehler(`${wofuer}: öffentlicher WireGuard-Schlüssel erwartet (44 Zeichen Base64)`);
  return s;
}

// Lage eines Rosenweg-VLANs im VXLAN: 'untagged' oder innere VLAN-ID 1–4094.
function innenPruefen(v) {
  if (v === 'untagged' || v === 'ungetaggt') return 'untagged';
  return ganz(String(v ?? '').replace(/^tag\s+/i, ''), GRENZEN.innen, 'Innere VLAN-ID');
}
// Datenbankform (Text) <-> Wert
function innenText(v) { return v === 'untagged' ? 'untagged' : String(Number(v)); }

// Gegenstellen-Liste prüfen. eingabe: ['100.64.99.92', …] oder [{ adresse, bezeichnung, schluessel }].
// ctx.verboten: Adressen, die der Router selbst hat (Quelle, .n0, Verwaltung …).
// Bei unterlage 'wireguard' braucht jede Gegenstelle ihren öffentlichen Schlüssel.
function gegenstellenPruefen(eingabe, { quelle = null, verboten = [], nurHausnetz = OFFENE_FRAGEN.gegenstellenNurHausnetz, unterlage = 'klar' } = {}) {
  if (!Array.isArray(eingabe)) throw new VxlanFehler('gegenstellen muss eine Liste sein');
  if (eingabe.length > GRENZEN.gegenstellen) throw new VxlanFehler(`Höchstens ${GRENZEN.gegenstellen} Gegenstellen`);
  const aus = [];
  const eigene = new Set([quelle, ...verboten].filter(Boolean).map(String));
  for (const g of eingabe) {
    const obj = g && typeof g === 'object';
    const roh = obj ? g.adresse : g;
    const a = ip4(ohneMaske(roh));
    if (!a) throw new VxlanFehler(`Gegenstelle ${String(roh ?? '').slice(0, 40)} ist keine IPv4-Adresse`);
    const z = ipZahl(a);
    if (z === 0 || (z >>> 24) === 127 || (z >>> 28) >= 14 || (z & 0xff) === 255) throw new VxlanFehler(`Gegenstelle ${a} ist keine Geräteadresse`);
    if (eigene.has(a)) throw new VxlanFehler(`Gegenstelle ${a} ist eine Adresse des Routers selbst`);
    if (nurHausnetz && !imHausnetz(a)) throw new VxlanFehler(`Gegenstelle ${a} liegt nicht im Rosenweg (100.64.0.0/10) — Gegenstellen im Internet gibt es nicht`);
    if (imTransfer(a)) throw new VxlanFehler(`Gegenstelle ${a} liegt im Transfernetz der WireGuard-Tunnel (${TRANSFER_PRAEFIX}.0.0/16)`);
    if (aus.some(x => x.adresse === a)) continue;
    const bez = obj && g.bezeichnung ? String(g.bezeichnung).replace(/[<>\u0000-\u001F\u007F]/g, '').trim().slice(0, 80) : null;
    const sRoh = obj && g.schluessel !== undefined && g.schluessel !== null && String(g.schluessel).trim() !== '' ? g.schluessel : null;
    if (unterlage === 'wireguard' && !sRoh) throw new VxlanFehler(`Gegenstelle ${a}: bei WireGuard braucht es ihren öffentlichen Schlüssel`);
    const schluessel = sRoh ? schluesselPruefen(sRoh, `Gegenstelle ${a}`) : null;
    aus.push({ adresse: a, bezeichnung: bez || null, schluessel });
  }
  if (unterlage === 'wireguard') {
    const doppelt = aus.find((x, i) => aus.findIndex(y => y.schluessel === x.schluessel) !== i);
    if (doppelt) throw new VxlanFehler(`Gegenstelle ${doppelt.adresse}: derselbe Schlüssel steht schon bei einer anderen Gegenstelle`);
  }
  return aus;
}

// Quelle: aus dem Hausblock der Besitzer-Wohnung. .n0 (Usernetz-Router der
// Einheit) ist erlaubt und die Vorgabe; andere Adressen nur, wenn sie nicht
// anderweitig belegt sind (Reservierung oder Gerät, belegungBerechnen).
// belegung: adressblock.belegungBerechnen(...) oder null (dann nur Block-Prüfung).
function quellePruefen(v, block, belegung = null) {
  if (!block) throw new VxlanFehler('Die Besitzer-Wohnung hat keinen Hausblock (haus/einheit_nr) — VXLAN nur mit Einheit');
  const a = ip4(v === undefined || v === null || v === '' ? block.adressen[0].ip : v);
  if (!a || !adressblock.ipImBlock(block, a)) throw new VxlanFehler(`Quelle ${String(v ?? '').slice(0, 40)} liegt nicht im Hausblock ${block.praefix}.${block.von}–${block.bis}`);
  const e = (belegung || []).find(x => x.ip === a);
  if (e && !e.technik && e.belegt) throw new VxlanFehler(`Quelle ${a} ist schon belegt${e.name ? ` (${e.name})` : ''}`);
  return a;
}

// Quelle eines VXLANs der Technik: irgendwo im Hausnetz des Routers
// (100.64.<cv>.2–.254), nie das Haus-Gateway und nie eine eigene Adresse des
// Routers ausser einer .n0. eigene: routerAdressen(...) ohne die .n0.
// belegt: Adressen im Hausnetz, die schon ein Gerät oder eine Reservierung hat.
function quelleTechnikPruefen(v, clientVlan, eigene = [], belegt = []) {
  const a = ip4(v);
  const cv = Number(clientVlan);
  if (!a || !a.startsWith(`100.64.${cv}.`)) throw new VxlanFehler(`Quelle ${String(v ?? '').slice(0, 40)} liegt nicht im Hausnetz 100.64.${cv}.0/24`);
  const letzte = Number(a.split('.')[3]);
  if (letzte < 2 || letzte > 254) throw new VxlanFehler(`Quelle ${a} ist keine Geräteadresse (nicht .0, .1, .255)`);
  if (eigene.includes(a)) throw new VxlanFehler(`Quelle ${a} ist schon eine Adresse des Routers`);
  if ((belegt || []).map(ohneMaske).includes(a)) throw new VxlanFehler(`Quelle ${a} ist im Hausnetz schon belegt`);
  return a;
}

// Freie Quellen für das Dropdown: .n0 zuerst, dann jede nicht belegte Adresse.
function quellenOptionen(block, belegung = null) {
  if (!block) return [];
  const bel = new Map((belegung || []).map(x => [x.ip, x]));
  return block.adressen.filter((a, i) => i === 0 || !(bel.get(a.ip) || {}).belegt)
    .map((a, i) => ({ ip: a.ip, vorgabe: i === 0, hinweis: i === 0 ? 'Usernetz-Router der Einheit (.n0)' : null }));
}

// Vorschläge für Gegenstellen: belegte Adressen (Reservierungen mit Namen) aus
// den Hausblöcken der Besitzerin und der angenommenen Teilnehmerinnen (die
// Kern-API reicht nur deren Belegungen herein), ohne Technik-Adressen.
function gegenstellenVorschlaege(belegungen) {
  const aus = [];
  for (const l of belegungen || []) {
    for (const a of l || []) {
      if (a.technik || !a.belegt || !a.reserviert) continue;
      if (!aus.some(x => x.adresse === a.ip)) aus.push({ adresse: a.ip, bezeichnung: a.name || null });
    }
  }
  return aus;
}
// Wohnungen, deren Reservierungen ein Formular zeigen darf: die Besitzerin und
// Wohnungen, die die Einladung angenommen haben (offene Einladungen nicht).
function beteiligteWohnungen(vxlan) {
  if (!vxlan) return [];
  const l = [vxlan.besitz !== 'technik' ? vxlan.besitzer_wohnung_id : null,
    ...(vxlan.wohnungen || []).filter(w => w.angenommen_am).map(w => w.wohnung_id)];
  return [...new Set(l.filter(x => x !== null && x !== undefined).map(Number))];
}

// VXLAN-Felder prüfen (Anlegen/Ändern). ctx: { block, belegung, verboten, alt,
// besitz ('wohnung'|'technik'), clientVlan, routerEigene, routeros }.
// alt: bestehender Eintrag (fehlende Felder bleiben dann wie sie sind). Wechselt
// die Unterlage, folgen Port und MTU, die noch auf der alten Vorgabe stehen, der neuen.
function vxlanPruefen(e, ctx = {}) {
  e = e || {};
  const alt = ctx.alt || null;
  const hat = k => alt && alt[k] !== undefined && alt[k] !== null;
  const nimm = (k, vorgabe) => (e[k] === undefined ? (hat(k) ? alt[k] : vorgabe) : e[k]);
  const name = String(nimm('name', '') || '').trim();
  if (name && !NAME_RE.test(name)) throw new VxlanFehler('Name: 1–32 Zeichen, nur Buchstaben, Ziffern, Leerzeichen und . _ -');
  const unterlage = unterlagePruefen(nimm('unterlage', VORGABEN.unterlage));
  const vorg = vorgabenFuer(unterlage, { routeros: !!ctx.routeros });
  const wechsel = hat('unterlage') && alt.unterlage !== unterlage;
  const nimmV = k => {
    if (e[k] !== undefined) return e[k];
    if (!hat(k)) return vorg[k];
    // auf der alten Vorgabe: dieses Routers oder die allgemeine (vor der RouterOS-Vorgabe)
    const altVorgabe = [vorgabenFuer(alt.unterlage, { routeros: !!ctx.routeros })[k], vorgabenFuer(alt.unterlage)[k]];
    return wechsel && altVorgabe.includes(Number(alt[k])) ? vorg[k] : alt[k];
  };
  const vni = ganz(nimm('vni', null), GRENZEN.vni, 'VNI');
  const port = ganz(nimmV('port'), GRENZEN.port, 'Port');
  const mtu = ganz(nimmV('mtu'), GRENZEN.mtu, 'MTU');
  if (portGesperrt(port)) throw new VxlanFehler(`Port ${port} gehört einem Dienst des Routers (${portGesperrt(port)}) — bitte einen anderen wählen`);
  if (unterlage === 'wireguard' && port === TUNNEL_PORT) throw new VxlanFehler(`Bei WireGuard ist Port ${TUNNEL_PORT} der VXLAN-Port im Tunnel — bitte einen anderen wählen (Vorgabe ${VORGABEN.port_wireguard})`);
  const lernen = wahr(nimm('lernen', VORGABEN.lernen));
  const quelleRoh = e.quelle === undefined && alt ? ohneMaske(alt.quelle) : e.quelle;
  let quelle;
  if (ctx.besitz === 'technik') {
    if (alt && ip4(quelleRoh) === ohneMaske(alt.quelle)) quelle = ohneMaske(alt.quelle);
    else quelle = quelleTechnikPruefen(quelleRoh, ctx.clientVlan, ctx.routerEigene || [], ctx.belegtImHaus || []);
  } else quelle = quellePruefen(quelleRoh, ctx.block, ctx.belegung);
  const gRoh = e.gegenstellen === undefined && alt ? (alt.gegenstellen || []) : (e.gegenstellen || []);
  const gegenstellen = gegenstellenPruefen(gRoh, { quelle, verboten: ctx.verboten || [], unterlage });
  return { name: name || null, vni, port, mtu, lernen, quelle, gegenstellen, unterlage };
}

// VNI je Router eindeutig (die Gerätenamen vx<vni>, br-vx<vni>, vrf-vx<vni>
// hängen nur an der VNI). bestehende: [{ id, router_id, vni }]
function vniKonflikt({ id = null, router_id, vni }, bestehende) {
  return (bestehende || []).find(x => Number(x.id) !== Number(id) && Number(x.router_id) === Number(router_id)
    && Number(x.vni) === Number(vni)) || null;
}

// Quelle und Port je Router eindeutig. WireGuard und VXLAN lauschen auf allen
// Adressen (Linux: ein Socket je Port, er unterscheidet nur die VNI), darum belegt
// ein VXLAN mit WireGuard seinen Port auf dem ganzen Router. RouterOS kann die VNI
// nicht filtern: dort ist der Port je Router eindeutig, auch bei klar, und ein
// klares VXLAN auf 4789 verträgt sich nicht mit WireGuard (VXLAN im Tunnel auf 4789).
// Liefert null oder { vxlan, grund }. bestehende: [{ id, router_id, quelle, port, unterlage }]
function portKonflikt({ id = null, router_id, quelle, port, unterlage }, bestehende, { routeros = false } = {}) {
  for (const x of bestehende || []) {
    if (Number(x.id) === Number(id) || Number(x.router_id) !== Number(router_id)) continue;
    // RouterOS filtert keine VNI und alle VXLANs im Tunnel teilen 4789: ein Peer könnte über
    // seinen Tunnel in ein anderes VXLAN senden. Bis zum Hardware-Test höchstens eines.
    if (routeros && unterlage === 'wireguard' && x.unterlage === 'wireguard') {
      return { vxlan: x, grund: 'Auf diesem RouterOS-Router gibt es schon ein VXLAN mit WireGuard — vorerst nur eines je Router (RouterOS trennt VXLANs im Tunnel nicht nach der VNI); bitte «klar» oder einen anderen Router' };
    }
    if (routeros && ((unterlage === 'wireguard' && x.unterlage === 'klar' && Number(x.port) === TUNNEL_PORT)
      || (unterlage === 'klar' && Number(port) === TUNNEL_PORT && x.unterlage === 'wireguard'))) {
      return { vxlan: x, grund: `Port ${TUNNEL_PORT} trägt auf diesem Router VXLAN im WireGuard-Tunnel — ein klares VXLAN braucht einen anderen Port` };
    }
    if (Number(x.port) !== Number(port)) continue;
    if (ohneMaske(x.quelle) === ohneMaske(quelle)) return { vxlan: x, grund: `Quelle ${ohneMaske(quelle)} und Port ${port} hat auf diesem Router schon ein anderes VXLAN` };
    if (unterlage === 'wireguard' || x.unterlage === 'wireguard') {
      return { vxlan: x, grund: `Port ${port} ist auf diesem Router schon von einem VXLAN mit WireGuard belegt (WireGuard lauscht auf allen Adressen)` };
    }
    if (routeros) return { vxlan: x, grund: `Port ${port} ist auf diesem Router schon belegt (RouterOS trennt VXLANs nur nach dem Port)` };
  }
  return null;
}

// Nächster Port ab «port», der auf diesem Router frei ist (Vorschlag bei Konflikt).
// bestehende: VXLANs desselben Routers [{ quelle, port, unterlage }]
function naechsterFreierPort(bestehende, { unterlage = VORGABEN.unterlage, port = null, quelle = null } = {}, { routeros = false } = {}) {
  let p = Number(port) || vorgabenFuer(unterlage).port;
  const l = (bestehende || []).map(x => ({ ...x, id: x.id ?? -1, router_id: 0 }));
  for (let i = 0; i < 2000; i++, p = p >= 65535 ? 1024 : p + 1) {
    if ((unterlage === 'wireguard' && p === TUNNEL_PORT) || portGesperrt(p)) continue;
    if (!portKonflikt({ id: -2, router_id: 0, quelle, port: p, unterlage }, l, { routeros })) return p;
  }
  return null;
}

// VLANs, die der Router-CT aus einem VXLAN nehmen soll: was er (laut /health) oder
// die Kern-API (herausgefallen) kennt, ohne das Soll und ohne Netze, die gleich
// wieder als geroutetes Usernetz eingerichtet werden. Sets von VLAN-Nummern.
function ueberzaehligeVlans(ist, soll, zurueck = new Set()) {
  return [...new Set([...ist].map(Number))].filter(v => Number.isInteger(v) && v > 0 && !soll.has(v) && !zurueck.has(v)).sort((a, b) => a - b);
}

// Transfernetz eines neuen VXLANs: kleinstes freies /24 aus 100.127.0.0/16.
function transfernetzVergeben(belegte) {
  const b = new Set((belegte || []).filter(Boolean).map(t => String(t).split('.')[2]).map(Number));
  for (let n = 0; n <= 255; n++) if (!b.has(n)) return `${TRANSFER_PRAEFIX}.${n}.0/24`;
  throw new VxlanFehler('Alle Transfernetze (100.127.0.0/16) sind vergeben');
}
function transferPraefix(netz) {
  const m = /^100\.127\.(\d{1,3})\.0(?:\/24)?$/.exec(String(netz || ''));
  if (!m || Number(m[1]) > 255) throw new VxlanFehler(`Transfernetz ${String(netz || '').slice(0, 30)} ungültig`);
  return `${TRANSFER_PRAEFIX}.${Number(m[1])}`;
}
// Adresse des Routers im Transfernetz (.1)
function transferRouter(netz) { return `${transferPraefix(netz)}.1`; }
// Gegenstellen bekommen fortlaufend .2, .3 …; wer schon eine Adresse hat, behält sie.
// alt: [{ adresse, transfer_ip }]
function transferZuteilen(netz, gegenstellen, alt = []) {
  const pr = transferPraefix(netz);
  const vorher = new Map((alt || []).filter(a => a.transfer_ip).map(a => [ohneMaske(a.adresse), ohneMaske(a.transfer_ip)]));
  const vergeben = new Set();
  const aus = gegenstellen.map(g => {
    const t = vorher.get(g.adresse);
    if (t && t.startsWith(`${pr}.`) && !vergeben.has(t)) { vergeben.add(t); return { ...g, transfer_ip: t }; }
    return { ...g, transfer_ip: null };
  });
  let n = 2;
  for (const g of aus) {
    if (g.transfer_ip) continue;
    while (vergeben.has(`${pr}.${n}`)) n++;
    if (n > 254) throw new VxlanFehler('Transfernetz voll');
    g.transfer_ip = `${pr}.${n}`;
    vergeben.add(g.transfer_ip);
  }
  return aus;
}

// Einheit, in deren Hausblock eine Adresse liegt: 100.64.<Haus*10+9>.<n*10…n*10+9>
// (lib/adressblock.js). null = ausserhalb aller Wohnungsblöcke (Infrastruktur).
function blockVonAdresse(ip) {
  const a = ip4(ohneMaske(ip));
  if (!a) return null;
  const [o1, o2, o3, o4] = a.split('.').map(Number);
  if (o1 !== 100 || o2 !== 64 || o3 < 9 || (o3 - 9) % 10 !== 0) return null;
  const haus = (o3 - 9) / 10;
  const n = Math.floor(o4 / 10);
  if (n < adressblock.EINHEIT_MIN || n > adressblock.EINHEIT_MAX) return null;
  const b = adressblock.blockBerechnen(haus, n);
  return b && adressblock.ipImBlock(b, a) ? { haus, einheit_nr: n } : null;
}

// Wer muss einer Gegenstelle zustimmen (docs «Zustimmung»)? Je Gegenstelle:
//   freigabe 'frei' | 'wartet' | 'abgelehnt', zustimmung_wohnung_id, zustimmung_technik.
// ctx:
//   besitz, besitzerWohnungId    Besitz des VXLANs (nach der Änderung)
//   wohnungVon(adresse)          -> wohnung_id des Hausblocks oder null (ausserhalb)
//   handeltFuer                  Wohnungen, für die die handelnde Partei wirklich
//                                spricht (Bewohner; Technik zählt hier nicht)
//   technik                      die Technik handelt (bewilligt Adressen ausserhalb)
//   alt                          bisherige Gegenstellen mit ihrem Stand
// Liefert { gegenstellen, technikUebernimmt }: bewilligt die Technik eine Adresse
// ausserhalb aller Blöcke an einem VXLAN einer Wohnung, wird sie Besitzerin.
function zustimmungenBestimmen(gegenstellen, { besitz = 'wohnung', besitzerWohnungId = null, wohnungVon = () => null, handeltFuer = [], technik = false, alt = [] } = {}) {
  const fuer = new Set((handeltFuer || []).map(Number));
  let technikUebernimmt = false;
  const aus = gegenstellen.map(g => {
    const a = (alt || []).find(x => ohneMaske(x.adresse) === g.adresse);
    // Neuer Schlüssel einer Gegenstelle, der jemand anderes zugestimmt hat: neu fragen
    const schluesselNeu = a && a.freigabe === 'frei' && (a.zustimmung_wohnung_id || a.zustimmung_technik)
      && (a.schluessel || null) !== (g.schluessel || null);
    if (a && a.freigabe && a.freigabe !== 'wartet' && !schluesselNeu) {
      return { ...g, freigabe: a.freigabe, zustimmung_wohnung_id: a.zustimmung_wohnung_id ?? null, zustimmung_technik: !!a.zustimmung_technik, durch_technik: !!a.durch_technik };
    }
    const w = wohnungVon(g.adresse);
    if (w !== null && w !== undefined) {
      if (besitz === 'wohnung' && Number(w) === Number(besitzerWohnungId)) return { ...g, freigabe: 'frei', zustimmung_wohnung_id: null, zustimmung_technik: false };
      // Die Technik (nur ausdrücklich im ISP-Admin) darf für eine Wohnung freigeben:
      // mit Vermerk, die Wohnung sieht es und kann widerrufen (Entscheid Stefan 18.12.2026)
      if (!fuer.has(Number(w)) && technik) return { ...g, freigabe: 'frei', zustimmung_wohnung_id: Number(w), zustimmung_technik: false, durch_technik: true, vermerken: true };
      return { ...g, freigabe: fuer.has(Number(w)) ? 'frei' : 'wartet', zustimmung_wohnung_id: Number(w), zustimmung_technik: false };
    }
    if (technik) {
      if (besitz !== 'technik') technikUebernimmt = true;
      return { ...g, freigabe: 'frei', zustimmung_wohnung_id: null, zustimmung_technik: true };
    }
    return { ...g, freigabe: 'wartet', zustimmung_wohnung_id: null, zustimmung_technik: true };
  });
  return { gegenstellen: aus, technikUebernimmt };
}

// Nächste freie VNI auf einem Router ab «ab» (Vorschlag im Formular und bei
// belegter VNI; wer die belegte hat, verrät die Antwort nicht).
function naechsteFreieVni(belegte, ab = 1000) {
  const b = new Set((belegte || []).map(Number));
  let v = Math.max(GRENZEN.vni[0], Math.min(Number(ab) || 1000, GRENZEN.vni[1]));
  for (let i = 0; i < 100000; i++, v = v >= GRENZEN.vni[1] ? GRENZEN.vni[0] : v + 1) if (!b.has(v)) return v;
  return null;
}

// Besitzwechsel: Gegenstellen im Block der bisherigen Besitzer-Wohnung (ohne
// fremde Zustimmung) gelten danach als von ihr bewilligt (widerrufbar, fällt beim
// Austritt zurück auf «wartet»); Gegenstellen im Block der neuen Besitzerin
// brauchen keine fremde Zustimmung mehr. Liefert die geänderten Einträge.
function besitzwechselGegenstellen(gegenstellen, { alteWohnungId = null, neueWohnungId = null } = {}) {
  const aus = [];
  for (const g of gegenstellen || []) {
    if (!g.zustimmung_wohnung_id && !g.zustimmung_technik && alteWohnungId) aus.push({ ...g, zustimmung_wohnung_id: Number(alteWohnungId) });
    else if (neueWohnungId && Number(g.zustimmung_wohnung_id) === Number(neueWohnungId)) aus.push({ ...g, zustimmung_wohnung_id: null, freigabe: g.freigabe === 'abgelehnt' ? 'abgelehnt' : 'frei' });
  }
  return aus;
}
// Austritt einer Wohnung: ihre erteilten Zustimmungen fallen zurück auf «wartet».
function austrittGegenstellen(gegenstellen, wohnungId) {
  return (gegenstellen || []).filter(g => Number(g.zustimmung_wohnung_id) === Number(wohnungId) && g.freigabe === 'frei')
    .map(g => ({ ...g, freigabe: 'wartet' }));
}
// Darf diese Person über eine Gegenstelle entscheiden? null oder Fehlertext.
// meine: Wohnungen, in denen sie wohnt; alsTechnik: ausdrücklich im ISP-Admin (dort
// darf die Technik auch für eine Wohnung entscheiden, mit Vermerk für die Wohnung).
function entscheidFehler(g, { meine = [], admin = false, alsTechnik = false } = {}) {
  if (!g || (!g.zustimmung_wohnung_id && !g.zustimmung_technik)) return 'Keine Gegenstelle mit Zustimmung unter dieser Adresse';
  if (admin && alsTechnik) return null;
  if (!g.zustimmung_wohnung_id) return 'Diese Gegenstelle bewilligt die Technik (im ISP-Admin)';
  return meine.map(Number).includes(Number(g.zustimmung_wohnung_id)) ? null : 'Zustimmen kann nur, wer in der Wohnung dieses Adressblocks wohnt';
}
// Ergebnis eines Router-Abgleichs für Bewohner: keine Router-Meldungen (sie nennen
// fremde VXLANs und VLANs), nur ob es geklappt hat. Die Technik sieht alles.
function abgleichSicht(abgleich, admin) {
  if (!abgleich || admin) return abgleich;
  return { ok: abgleich.ok, ...(abgleich.ok ? {} : { errors: [{ error: 'Der Router meldet einen Fehler — die Technik sieht die Einzelheiten' }] }) };
}
// Gegenstellen im Hausblock einer Wohnung (haus, einheit_nr)
function gegenstellenImBlock(gegenstellen, haus, einheitNr) {
  return (gegenstellen || []).filter(g => {
    const b = blockVonAdresse(g.adresse);
    return b && Number(b.haus) === Number(haus) && Number(b.einheit_nr) === Number(einheitNr);
  });
}
// Eine Wohnung wird gelöscht: Gegenstellen in ihrem Block ohne fremde Zustimmung
// (sie war Besitzerin) warten danach auf die Technik (ihr Block gehört niemandem mehr).
function wohnungWegGegenstellen(gegenstellen, haus, einheitNr) {
  return gegenstellenImBlock(gegenstellen, haus, einheitNr)
    .filter(g => !g.zustimmung_wohnung_id && !g.zustimmung_technik && g.freigabe !== 'wartet')
    .map(g => ({ ...g, freigabe: 'wartet', zustimmung_wohnung_id: null, zustimmung_technik: true, durch_technik: false }));
}
// Hausblöcke haben sich geändert: Zuständigkeit je Gegenstelle neu bestimmen. Stimmt
// sie nicht mehr, wartet die Gegenstelle auf die neue Partei (im Block der Besitzerin: frei).
function zustimmungenNeuBewerten(gegenstellen, { besitz = 'wohnung', besitzerWohnungId = null, wohnungVon = () => null } = {}) {
  const aus = [];
  for (const g of gegenstellen || []) {
    const w = wohnungVon(g.adresse);
    const eigen = besitz === 'wohnung' && w !== null && w !== undefined && Number(w) === Number(besitzerWohnungId);
    const soll = eigen ? { zustimmung_wohnung_id: null, zustimmung_technik: false }
      : (w !== null && w !== undefined ? { zustimmung_wohnung_id: Number(w), zustimmung_technik: false } : { zustimmung_wohnung_id: null, zustimmung_technik: true });
    if (Number(g.zustimmung_wohnung_id || 0) === Number(soll.zustimmung_wohnung_id || 0) && !!g.zustimmung_technik === soll.zustimmung_technik) continue;
    aus.push({ ...g, ...soll, freigabe: eigen ? 'frei' : 'wartet', durch_technik: false });
  }
  return aus;
}

// Abgleich je VXLAN nacheinander: im Prozess eine Kette je Schlüssel (und höchstens
// «parallel» Abgleiche gleichzeitig, damit wartende Sperren den Pool nicht leeren),
// über Prozesse hinweg pg_advisory_lock auf einer eigenen Verbindung. fn(client)
// liest den Stand erst unter der Sperre.
const ketten = new Map();
let laufend = 0;
const wartende = [];
async function platzNehmen(parallel) {
  if (laufend < parallel) { laufend++; return; }
  await new Promise(r => wartende.push(r));
}
function platzFrei() { const w = wartende.shift(); if (w) w(); else laufend--; }
function serialisiert(pool, schluessel, fn, { parallel = 3, namensraum = 4789 } = {}) {
  const vorher = ketten.get(schluessel) || Promise.resolve();
  const jetzt = vorher.catch(() => {}).then(async () => {
    await platzNehmen(parallel);
    let client = null;
    try {
      client = await pool.connect();
      await client.query('SELECT pg_advisory_lock($1, $2)', [namensraum, Number(schluessel)]);
      try { return await fn(client); } finally { await client.query('SELECT pg_advisory_unlock($1, $2)', [namensraum, Number(schluessel)]).catch(() => {}); }
    } finally { if (client) client.release(); platzFrei(); }
  });
  const ende = jetzt.catch(() => {});
  ketten.set(schluessel, ende);
  ende.then(() => { if (ketten.get(schluessel) === ende) ketten.delete(schluessel); });
  return jetzt;
}

// Mehrere VXLANs in einer Transaktion sperren: immer aufsteigend nach id und in
// einer Abfrage (gleiche Reihenfolge wie jede andere Sperre, keine Verklemmung).
async function mehrereSperren(client, ids) {
  const l = [...new Set((ids || []).map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
  if (!l.length) return [];
  return (await client.query('SELECT id FROM isp_vxlans WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE', [l])).rows.map(r => Number(r.id));
}
// Hausblock der Besitzerin geändert: liegt die Quelle nicht mehr darin, kommt die .n0
// des neuen Blocks, wenn sie frei ist (Belegung, Port), sonst wird das VXLAN angehalten.
// Liefert null (bleibt), { quelle } oder { angehalten: Grund }.
function quelleNachBlockwechsel(x, block, { belegung = null, bestehende = [], routeros = false } = {}) {
  if (!x || x.besitz !== 'wohnung' || !x.besitzer_wohnung_id) return null;
  if (block && adressblock.ipImBlock(block, ohneMaske(x.quelle))) return null;
  if (!block) return { angehalten: 'Die Besitzer-Wohnung hat keinen Hausblock mehr' };
  const n0 = block.adressen[0].ip;
  try { quellePruefen(n0, block, belegung); } catch (e) { return { angehalten: `Neue Quelle ${n0} ist nicht frei: ${e.message}` }; }
  const kp = portKonflikt({ id: x.id, router_id: x.router_id, quelle: n0, port: x.port, unterlage: x.unterlage }, bestehende, { routeros });
  if (kp) return { angehalten: `Neue Quelle ${n0}: ${kp.grund}` };
  return { quelle: n0 };
}

// Die Technik übernimmt ein angehaltenes VXLAN: das Anhalten fällt nur weg, wenn die
// bisherige Quelle als Quelle der Technik gültig ist - im Hausnetz, nicht der Router,
// nicht reserviert, Port frei und nicht im Block einer Wohnung (ausser der bisherigen
// Besitzerin, die als Teilnehmerin dabei bleibt). Liefert { aufheben: true } oder { grund }.
function anhaltenNachUebernahme(x, { clientVlan, routerEigene = [], belegtImHaus = [], wohnungVon = () => null, bestehende = [], routeros = false } = {}) {
  const q = ohneMaske(x.quelle);
  try { quelleTechnikPruefen(q, clientVlan, routerEigene, belegtImHaus); } catch (e) { return { grund: e.message }; }
  const w = wohnungVon(q);
  if (w !== null && w !== undefined && Number(w) !== Number(x.besitzer_wohnung_id)) return { grund: `Quelle ${q} liegt im Hausblock einer anderen Wohnung` };
  const kp = portKonflikt({ id: x.id, router_id: x.router_id, quelle: q, port: x.port, unterlage: x.unterlage }, bestehende, { routeros });
  if (kp) return { grund: kp.grund };
  return { aufheben: true };
}

// Handelt die Person als Technik? Nur ausdrücklich im ISP-Admin (als_technik im
// Body oder ?als_technik=1), nie still, wenn ein Admin in «Mein Zugang» als Bewohner handelt.
// Formular und Änderung ohne Wohnung: nur die Technik im ausdrücklichen ISP-Admin-Weg,
// und nur für ein bestehendes VXLAN der Technik (Entscheid Stefan 24.12.2026: sie handelt
// dann im eigenen Namen; das Protokoll nennt die Person). Netze hängt weiterhin nur eine
// Wohnung an – ohne Wohnung gibt es keine.
function ohneWohnungErlaubt(technik, x) {
  return technik === true && !!x && x.besitz === 'technik';
}
function alsTechnik(admin, body, query) {
  const b = body || {}, q = query || {};
  return !!admin && (b.als_technik === true || q.als_technik === '1' || q.als_technik === 'true');
}
// Änderung an einem VXLAN unter Sperre: BEGIN, SELECT … FOR UPDATE, Stand in der
// Transaktion neu lesen (laden(id, client)), fn(client, x), COMMIT; bei Fehler ROLLBACK.
// So schreibt nie ein Weg aus einem alten Stand zurück (zwei gleichzeitige Entscheide).
async function sperren(pool, id, laden, fn) {
  if (!Number.isInteger(id)) throw Object.assign(new VxlanFehler('Nicht gefunden'), { status: 404 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const l = await client.query('SELECT id FROM isp_vxlans WHERE id = $1 FOR UPDATE', [id]);
    if (!l.rows.length) throw Object.assign(new VxlanFehler('Nicht gefunden'), { status: 404 });
    const r = await fn(client, await laden(id, client));
    await client.query('COMMIT');
    return r;
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}

// Verletzte Eindeutigkeit (Postgres 23505) als verständliche Meldung
function eindeutigMeldung(constraint) {
  const c = String(constraint || '');
  if (c === 'idx_isp_vxlans_router_vni') return 'VNI auf diesem Router belegt';
  if (c === 'idx_isp_vxlans_router_quelle_port') return 'Quelle und Port sind auf diesem Router schon vergeben';
  if (c === 'idx_isp_vlanreq_vxlan_innen') return 'Die innere ID ist im VXLAN schon belegt';
  if (c === 'idx_isp_vxlans_router_transfer' || c === 'idx_isp_vxlan_gegenstellen_transfer') return 'Transfernetz gleichzeitig vergeben — bitte nochmals speichern';
  return 'Eintrag gleichzeitig geändert — bitte nochmals versuchen';
}

// Adressen, die der Router selbst hat oder die ihm zustehen: nie Gegenstelle.
// router: { client_vlan_id, mgmt_ip, adresse? }, quellen: Quellen aller VXLANs dieses Routers
function routerAdressen(router, quellen = []) {
  const aus = new Set(quellen.map(ohneMaske).filter(Boolean));
  const cv = Number(router && router.client_vlan_id);
  if (Number.isInteger(cv) && cv >= 1 && cv <= 254) {
    for (let n = adressblock.EINHEIT_MIN; n <= adressblock.EINHEIT_MAX; n++) aus.add(`100.64.${cv}.${n * 10}`);   // .n0 aller Einheiten
  }
  for (const k of ['mgmt_ip', 'adresse']) {
    const a = router && router[k] ? ip4(ohneMaske(router[k])) : null;
    if (a) aus.add(a);
  }
  return [...aus];
}

// Netze eines VXLANs zuordnen. Eine Wohnung setzt die Liste IHRER Netze im VXLAN.
//   zuordnung: [{ antrag_id, innen }] (gewünscht, nur Netze der Wohnung)
//   eigeneNetze: Netze der eintragenden Wohnung [{ id, vlan_id, vxlan_id, status }]
//   andereImVxlan: Netze anderer Wohnungen im selben VXLAN und wartende Anfragen [{ id, vxlan_innen }]
// Liefert [{ antrag_id, innen }] normalisiert. Prüft: nur Netze der Wohnung, nicht an
// einem anderen VXLAN, innere IDs eindeutig im ganzen VXLAN, höchstens ein untagged.
function zuordnungPruefen(zuordnung, { vxlanId, eigeneNetze, andereImVxlan = [] }) {
  if (!Array.isArray(zuordnung)) throw new VxlanFehler('netze muss eine Liste sein');
  const eigen = new Map((eigeneNetze || []).map(n => [Number(n.id), n]));
  const belegt = new Map();
  for (const n of andereImVxlan) belegt.set(innenText(n.vxlan_innen), 'anderes Netz im VXLAN');
  const aus = [];
  for (const z of zuordnung) {
    const id = Number(z && z.antrag_id);
    const n = eigen.get(id);
    if (!n) throw new VxlanFehler(`Netz #${z && z.antrag_id} gehört nicht zu dieser Wohnung`);
    if (!['pending', 'approved', 'deployed'].includes(n.status)) throw new VxlanFehler(`Netz #${id} ist nicht aktiv (${n.status})`);
    if (n.vxlan_id && Number(n.vxlan_id) !== Number(vxlanId)) throw new VxlanFehler(`Netz #${id} hängt schon an einem anderen VXLAN`);
    if (aus.some(x => x.antrag_id === id)) throw new VxlanFehler(`Netz #${id} doppelt`);
    const innen = innenPruefen(z.innen);
    const k = innenText(innen);
    if (belegt.has(k)) throw new VxlanFehler(innen === 'untagged' ? `Ungetaggt ist im VXLAN schon vergeben (${belegt.get(k)})` : `Innere VLAN-ID ${innen} ist im VXLAN schon vergeben (${belegt.get(k)})`);
    belegt.set(k, `Netz #${id}`);
    aus.push({ antrag_id: id, innen });
  }
  return aus;
}

// Netze, die auf dem Router im VXLAN hängen: Art vxlan, aktiv mit VLAN, und
// die Wohnung ist Besitzerin oder hat die Einladung angenommen. Netze einer
// Wohnung, die herausfällt (gekündigt, Einladung zurückgezogen), fallen weg.
// netze: [{ id, vlan_id, status, art, vxlan_id, vxlan_innen, wohnung_id }]
function aktiveNetze(vxlan, netze, wohnungen = []) {
  // angehalten (z. B. Quelle nach einem Blockwechsel nicht mehr frei): nichts auf den Router
  if (vxlan && vxlan.angehalten) return [];
  const dabei = new Set(beteiligteWohnungen({ ...vxlan, wohnungen }));
  return (netze || []).filter(n => n.art === 'vxlan' && Number(n.vxlan_id) === Number(vxlan.id) && n.vlan_id
    && ['approved', 'deployed'].includes(n.status) && dabei.has(Number(n.wohnung_id)))
    .map(n => ({ antrag_id: Number(n.id), vlan: Number(n.vlan_id), innen: innenPruefen(n.vxlan_innen) }))
    .sort((a, b) => a.vlan - b.vlan);
}

// Brücken-VIDs aller Netze eines VXLANs (wie router-api/server.js vxlanVids, Test
// prüft das). Getaggt: VID = innere ID. Das eine ungetaggte Netz bekommt intern
// seine Rosenweg-ID, ist die innen schon belegt, die höchste freie ID.
// mitglieder: [{ vlan, innen }] -> Map vlan -> { vid, untagged }
function brueckenVids(mitglieder) {
  const getaggt = new Set(mitglieder.filter(m => m.innen !== 'untagged').map(m => Number(m.innen)));
  const m = new Map();
  for (const x of mitglieder) {
    if (x.innen !== 'untagged') { m.set(Number(x.vlan), { vid: Number(x.innen), untagged: false }); continue; }
    let vid = Number(x.vlan);
    if (getaggt.has(vid)) { vid = 4094; while (getaggt.has(vid)) vid--; }
    m.set(Number(x.vlan), { vid, untagged: true });
  }
  return m;
}

// Nur freigegebene Gegenstellen kommen auf den Router (Firewall, Flut-Einträge,
// Peers). Bei WireGuard nur solche mit Schlüssel und Transferadresse.
function freigegebeneGegenstellen(vxlan) {
  const wg = (vxlan.unterlage || 'klar') === 'wireguard';
  return (vxlan.gegenstellen || [])
    .map(g => (typeof g === 'object' ? g : { adresse: g }))
    .filter(g => (g.freigabe === undefined || g.freigabe === 'frei') && (!wg || (g.schluessel && g.transfer_ip)))
    .map(g => ({ adresse: ohneMaske(g.adresse), schluessel: g.schluessel || null, transfer: g.transfer_ip ? ohneMaske(g.transfer_ip) : null }));
}
// Unterlage-Felder für Router: klar -> gegenstellen als Adressen; wireguard ->
// Transfernetz des Routers und je Gegenstelle Adresse, Schlüssel, Transferadresse.
function unterlageEingabe(vxlan) {
  const g = freigegebeneGegenstellen(vxlan);
  if ((vxlan.unterlage || 'klar') !== 'wireguard') return { unterlage: 'klar', gegenstellen: g.map(x => x.adresse) };
  return { unterlage: 'wireguard', transfer: `${transferRouter(vxlan.transfernetz)}/24`, gegenstellen: g };
}

// Soll-Zustand eines VLANs für router-api (POST /vlans, Art vxlan)
function routerApiEingabe(vxlan, netz) {
  return {
    vlan: Number(netz.vlan), art: 'vxlan', vxlan_id: Number(vxlan.id),
    vni: Number(vxlan.vni), port: Number(vxlan.port), quelle: ohneMaske(vxlan.quelle),
    ...unterlageEingabe(vxlan),
    mtu: Number(vxlan.mtu), lernen: !!vxlan.lernen, innen: netz.innen,
    ...(OFFENE_FRAGEN.flutGrenzePps ? { flut_pps: OFFENE_FRAGEN.flutGrenzePps } : {}),
  };
}

// Soll-Zustand des ganzen VXLANs für RouterOS (lib/usernetz-vxlan-routeros.js)
function routerosEingabe(vxlan, netze, router) {
  return {
    vxlan_id: Number(vxlan.id), vni: Number(vxlan.vni), port: Number(vxlan.port),
    quelle: ohneMaske(vxlan.quelle), mtu: Number(vxlan.mtu), lernen: !!vxlan.lernen,
    ...unterlageEingabe(vxlan),
    netze: netze.map(n => ({ vlan: n.vlan, innen: n.innen })),
    client_vlan: Number(router.client_vlan_id),
    ...(OFFENE_FRAGEN.flutGrenzePps ? { flut_pps: OFFENE_FRAGEN.flutGrenzePps } : {}),
  };
}

module.exports = {
  VORGABEN, OFFENE_FRAGEN, GRENZEN, UNTERLAGEN, TUNNEL_PORT, WG_MTU, TRANSFER_PRAEFIX, VxlanFehler,
  vorgabenFuer, mtuVorschlag, unterlagePruefen, schluesselPruefen, SCHLUESSEL_RE,
  innenPruefen, innenText, gegenstellenPruefen, quellePruefen, quelleTechnikPruefen, quellenOptionen, gegenstellenVorschlaege, beteiligteWohnungen,
  vxlanPruefen, vniKonflikt, portKonflikt, naechsterFreierPort, ueberzaehligeVlans, transfernetzVergeben, transferRouter, transferZuteilen,
  blockVonAdresse, zustimmungenBestimmen, naechsteFreieVni,
  besitzwechselGegenstellen, austrittGegenstellen, entscheidFehler, abgleichSicht, eindeutigMeldung, alsTechnik, ohneWohnungErlaubt, sperren,
  GESPERRTE_PORTS, portGesperrt, mehrereSperren, quelleNachBlockwechsel, anhaltenNachUebernahme, AENDERUNGEN_MAX, gegenstellenImBlock, wohnungWegGegenstellen, zustimmungenNeuBewerten, serialisiert,
  routerAdressen, zuordnungPruefen, aktiveNetze, brueckenVids, freigegebeneGegenstellen, routerApiEingabe, routerosEingabe,
  ip4, imHausnetz,
};
