// IPv6 fuer die Usernetze der Router-CTs (Entscheid Stefan 14.12.2026,
// Regel «IPv6 Pflicht, was IPv4 erlaubt, muss IPv6 auch»).
//
// Schema: Rosenweg hat 2a02:16a:1400::/48 (Init7). Fuer Client-Router ist
// 2a02:16a:1400:f000::/52 reserviert. Jeder Usernetz-Router (ein CT je Haus)
// bekommt ein /60, die Hausnummer steht LESBAR (dezimal) im 4. Hextet:
//   4. Hextet = "f" + Hausnummer zweistellig + Usernetz-Index (0-f)
//   Haus 1 -> f010::/60, Haus 9 -> f090::/60, Haus 13 -> f130::/60, Haus 18 -> f180::/60
// Die RK (Kooperation, Router CT 500, Client-VLAN 9, keine Hausnummer) hat f000::/60.
// Jedes Usernetz bekommt daraus ein /64 (Index 0-15, fest im Antrag in
// isp_vlan_requests.subnet_v6), Gateway ::1 im CT. Die UDM Rosenweg routet das
// /60 statisch an die globale eth0-Adresse des CT (rest/routing).
// Reine Funktionen; router-api/server.js prueft prefix6 mit derselben Regel
// (Test: api/test/usernetz-ipv6.test.js).
'use strict';

const net = require('net');

const BASIS = [0x2a02, 0x016a, 0x1400];   // 2a02:16a:1400::/48
const BEREICH = 0xf000;                   // f000::/52 fuer Client-Router
const HAUS_MIN = 1;
const HAUS_MAX = 18;

// IPv6-Adresse -> 8 Zahlen (ohne Zonen-Index, ohne eingebettetes IPv4). null bei Unsinn.
function hextets(adresse) {
  const s = String(adresse || '').trim().toLowerCase();
  if (!net.isIPv6(s) || s.includes('%') || s.includes('.')) return null;
  const [links, rechts] = s.includes('::') ? s.split('::') : [s, null];
  const l = links ? links.split(':') : [];
  const r = rechts ? rechts.split(':') : [];
  const fehlend = rechts === null ? 0 : 8 - l.length - r.length;
  const alle = [...l, ...Array(fehlend).fill('0'), ...r].map(h => parseInt(h, 16));
  return alle.length === 8 && alle.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? alle : null;
}

// /60 bzw. /64 aus unserem Schema: nur die ersten vier Hextets sind belegt.
function praefixText(h4) { return `${BASIS.map(x => x.toString(16)).join(':')}:${h4.toString(16)}::`; }

function imBereich(h) {
  return !!h && h[0] === BASIS[0] && h[1] === BASIS[1] && h[2] === BASIS[2] && (h[3] & 0xf000) === BEREICH;
}

// Hausnummer -> 4. Hextet des /60 (dezimal lesbar). Wirft ausserhalb 1-18.
function hausHextet(haus) {
  const h = Number(haus);
  if (!Number.isInteger(h) || h < HAUS_MIN || h > HAUS_MAX || String(haus).trim() !== String(h)) {
    throw new Error(`Hausnummer ${haus} hat kein IPv6-Präfix (erlaubt ${HAUS_MIN}–${HAUS_MAX})`);
  }
  return BEREICH + parseInt(String(h).padStart(2, '0'), 16) * 0x10;
}

function routerPraefix60(haus) { return `${praefixText(hausHextet(haus))}/60`; }

// Haus aus dem Client-VLAN des Routers (lib/adressblock.js hausVlan: h*10+9).
// 0 = RK (VLAN 9). null, wenn das VLAN nicht ins Schema passt oder das Haus
// kein Praefix hat.
function hausAusClientVlan(clientVlan) {
  const v = Number(clientVlan);
  if (!Number.isInteger(v) || v < 9 || (v - 9) % 10 !== 0) return null;
  const h = (v - 9) / 10;
  return h === 0 || (h >= HAUS_MIN && h <= HAUS_MAX) ? h : null;
}
// /60 fuer Haus 1-18 oder RK (0).
function hausOderRkPraefix60(h) { return h === 0 ? `${praefixText(BEREICH)}/60` : routerPraefix60(h); }

// Praefix streng pruefen: im Bereich f000::/52, gegebene Laenge, Host-Teil 0.
// Rueckgabe kanonisch (z. B. '2a02:16a:1400:f090::/60'); wirft sonst.
function praefixPruefen(text, laenge) {
  const m = /^([0-9a-fA-F:]+)\/(\d{1,3})$/.exec(String(text || '').trim());
  if (!m || Number(m[2]) !== laenge) throw new Error(`IPv6-Präfix ${text} ist kein /${laenge}`);
  const h = hextets(m[1]);
  if (!h) throw new Error(`IPv6-Präfix ${text} ungültig`);
  if (!imBereich(h)) throw new Error(`IPv6-Präfix ${text} liegt nicht in 2a02:16a:1400:f000::/52`);
  if (h[4] || h[5] || h[6] || h[7]) throw new Error(`IPv6-Präfix ${text}: Host-Teil muss 0 sein`);
  if (laenge === 60 && (h[3] & 0xf)) throw new Error(`IPv6-Präfix ${text}: kein /60-Anfang`);
  return `${praefixText(h[3])}/${laenge}`;
}
function praefix64Pruefen(text) { return praefixPruefen(text, 64); }
function praefix60Pruefen(text) { return praefixPruefen(text, 60); }

// /60 eines Routers: Override (isp_client_vlan_routers.ipv6_praefix) oder aus
// dem Client-VLAN. Wirft mit verstaendlichem Grund.
function routerPraefix(router) {
  if (!router) throw new Error('kein Router');
  if (router.ipv6_praefix) {
    const p = praefix60Pruefen(String(router.ipv6_praefix));
    if (!['rk', 'usernetz-router'].includes(bereichVon(p))) throw new Error(`ipv6_praefix ${p} liegt nicht im Bereich der Usernetz-Router (f000–f18f)`);
    return p;
  }
  const h = hausAusClientVlan(router.client_vlan_id);
  if (h === null) {
    throw new Error(`Client-VLAN ${router.client_vlan_id} gehört weder zur RK noch zu einem Haus 1–18: IPv6-Präfix beim Router (ipv6_praefix) setzen`);
  }
  return hausOderRkPraefix60(h);
}

function usernetzPraefix64(praefix60, index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i > 15) throw new Error(`Usernetz-Index ${index} ausserhalb 0–15`);
  const h = hextets(praefix60Pruefen(praefix60).split('/')[0]);
  return `${praefixText(h[3] + i)}/64`;
}

// Index (0-15) eines /64 im /60, sonst null.
function usernetzIndex(praefix64, praefix60) {
  let p64, p60;
  try { p64 = hextets(praefix64Pruefen(praefix64).split('/')[0]); p60 = hextets(praefix60Pruefen(praefix60).split('/')[0]); }
  catch { return null; }
  return (p64[3] & 0xfff0) === p60[3] ? p64[3] & 0xf : null;
}

// Kleinster freier Index im /60; belegt = subnet_v6 der anderen Antraege des Routers.
function freierIndex(belegt, praefix60) {
  const besetzt = new Set((belegt || []).map(p => usernetzIndex(String(p), praefix60)).filter(i => i !== null));
  for (let i = 0; i <= 15; i++) if (!besetzt.has(i)) return i;
  return null;
}

function gateway64(praefix64) { return praefix64Pruefen(praefix64).replace(/::\/64$/, '::1'); }

// Next Hop fuer die UDM: globale Unicast-Adresse aus dem Rosenweg-/48 (nur die
// UDM kuendigt Praefixe daraus an; eine Adresse aus dem RA eines fremden Geraets
// im Client-VLAN soll nie Next Hop werden), nicht aus f000::/52.
function nexthopPruefen(adresse) {
  const h = hextets(adresse);
  if (!h || (h[0] & 0xe000) !== 0x2000) throw new Error(`eth0 des Router-CT hat keine globale IPv6-Adresse (${adresse || 'leer'})`);
  if (h[0] !== BASIS[0] || h[1] !== BASIS[1] || h[2] !== BASIS[2]) throw new Error(`Next Hop ${adresse} liegt nicht im Rosenweg-/48`);
  if (imBereich(h)) throw new Error(`Next Hop ${adresse} liegt im Usernetz-Bereich`);
  return String(adresse).trim().toLowerCase();
}

// ------------------- Verzeichnis 2a02:16a:1400:f000::/52 ---------------------
// Entscheid Stefan 14.12.2026. Bereiche (4. Hextet):
//   f000            RK (Kooperation, Router CT 500, Client-VLAN 9)
//   f010 … f18f     Usernetz-Router je Haus, lesbar f<HH>0 (Haus 1 … 18)
//   f190 … f1ff     Reserve Haeuser
//   f200 … ffff     Client-Router der Einheiten (je Haus ein Block f2xx…ffxx, lib/client-router-ipv6.js)
// Tabelle isp_ipv6_praefixe; Vergabe nur ueber verzeichnisPruefen (+ SQL-Sperre).
const ZWECKE = ['usernetz-router', 'client-router', 'reserve'];
const BEREICHE = [
  { bereich: 'rk', von: 0xf000, bis: 0xf00f, zweck: 'usernetz-router', text: 'RK (Kooperation)' },
  { bereich: 'usernetz-router', von: 0xf010, bis: 0xf18f, zweck: 'usernetz-router', text: 'Usernetz-Router je Haus (f<HH>0)' },
  { bereich: 'reserve', von: 0xf190, bis: 0xf1ff, zweck: 'reserve', text: 'Reserve Häuser' },
  { bereich: 'client-router', von: 0xf200, bis: 0xffff, zweck: 'client-router', text: 'Client-Router der Einheiten' },
];

// Beliebiges Praefix /52-/64 aus dem Verzeichnisbereich -> {h4, laenge, von, bis, text}
function praefixLesen(text) {
  const m = /^([0-9a-fA-F:]+)\/(\d{1,3})$/.exec(String(text || '').trim());
  const laenge = m ? Number(m[2]) : NaN;
  if (!m || laenge < 52 || laenge > 64) throw new Error(`IPv6-Präfix ${text}: Länge /52–/64 erwartet`);
  const h = hextets(m[1]);
  if (!h) throw new Error(`IPv6-Präfix ${text} ungültig`);
  if (!imBereich(h)) throw new Error(`IPv6-Präfix ${text} liegt nicht in 2a02:16a:1400:f000::/52`);
  const groesse = 2 ** (64 - laenge);
  if (h[4] || h[5] || h[6] || h[7] || h[3] % groesse) throw new Error(`IPv6-Präfix ${text}: Host-Teil muss 0 sein`);
  return { h4: h[3], laenge, von: h[3], bis: h[3] + groesse - 1, text: `${praefixText(h[3])}/${laenge}` };
}

// Bereich eines Praefixes; null, wenn es Bereichsgrenzen ueberschreitet.
function bereichVon(text) {
  const p = praefixLesen(text);
  const b = BEREICHE.find(x => p.von >= x.von && p.bis <= x.bis);
  return b ? b.bereich : null;
}

function ueberschneiden6(a, b) {
  const x = praefixLesen(a), y = praefixLesen(b);
  return !(x.bis < y.von || x.von > y.bis);
}

// Prueft einen neuen Eintrag gegen Bereich und Bestand. Wirft bei Konflikt,
// liefert sonst das kanonische Praefix. vorhandene: [{praefix, ...}].
function verzeichnisPruefen({ praefix, zweck }, vorhandene) {
  if (!ZWECKE.includes(zweck)) throw new Error(`zweck muss ${ZWECKE.join(' | ')} sein`);
  const p = praefixLesen(praefix);
  const bereich = bereichVon(p.text);
  const b = BEREICHE.find(x => x.bereich === bereich);
  if (!b) throw new Error(`${p.text} überschreitet eine Bereichsgrenze des Verzeichnisses`);
  if (b.zweck !== zweck) throw new Error(`${p.text} liegt im Bereich «${b.text}», nicht für ${zweck}`);
  if (zweck === 'usernetz-router') {
    if (p.laenge !== 60) throw new Error('Usernetz-Router bekommen ein /60');
    const hh = (p.h4 >> 4) & 0xff;
    const lesbar = bereich === 'rk' || (/^\d\d$/.test(hh.toString(16).padStart(2, '0')) && Number(hh.toString(16)) >= HAUS_MIN && Number(hh.toString(16)) <= HAUS_MAX);
    if (!lesbar) throw new Error(`${p.text} ist keine Hausnummer 01–18 (f<HH>0)`);
  }
  const konflikt = (vorhandene || []).find(e => e && e.praefix && ueberschneiden6(String(e.praefix), p.text));
  if (konflikt) throw new Error(`${p.text} überschneidet ${konflikt.praefix}${konflikt.zweck ? ` (${konflikt.zweck})` : ''}`);
  return p.text;
}

// ------------------------- Statische Route auf der UDM -----------------------
// rest/routing der UniFi Network-API, wie Juro ansible/roles/udm-routen.
function udmRoutenName(router) {
  if (router && router.art === 'routeros') return `rosenweg: usernetze ${String(router.routeros_switch || '').replace(/[^A-Za-z0-9._-]/g, '')}`;
  return `rosenweg: usernetze CT ${Number(router.lxc_id)}`;
}

function udmRouteSoll(router, praefix60, nexthop) {
  return {
    name: udmRoutenName(router),
    enabled: true,
    type: 'static-route',
    'static-route_type': 'nexthop-route',
    'static-route_network': praefix60Pruefen(praefix60),
    'static-route_nexthop': nexthopPruefen(nexthop),
    'static-route_distance': 1,
  };
}

// Was ist auf der UDM zu tun? vorhanden: data aus GET rest/routing.
// Zuordnung ueber den Namen, sonst ueber das Netz (von Hand angelegt).
// Rueckgabe {aktion: 'keine'|'anlegen'|'aendern', id?, soll}
function udmRoutePlan(vorhanden, soll) {
  const liste = (vorhanden || []).filter(r => r && r.type === 'static-route');
  const da = liste.find(r => r.name === soll.name)
    || liste.find(r => String(r['static-route_network'] || '').toLowerCase() === soll['static-route_network']);
  if (!da) return { aktion: 'anlegen', soll };
  const gleich = da.name === soll.name && da.enabled === true
    && String(da['static-route_network'] || '').toLowerCase() === soll['static-route_network']
    && String(da['static-route_nexthop'] || '').toLowerCase() === soll['static-route_nexthop']
    && (da['static-route_type'] || 'nexthop-route') === 'nexthop-route';
  return gleich ? { aktion: 'keine', id: da._id, soll } : { aktion: 'aendern', id: da._id, soll };
}

module.exports = {
  HAUS_MIN, HAUS_MAX, ZWECKE, BEREICHE, praefixLesen, bereichVon, ueberschneiden6, verzeichnisPruefen, hausOderRkPraefix60,
  hextets, hausHextet, routerPraefix60, hausAusClientVlan,
  praefix64Pruefen, praefix60Pruefen, routerPraefix, usernetzPraefix64, usernetzIndex,
  freierIndex, gateway64, nexthopPruefen, udmRoutenName, udmRouteSoll, udmRoutePlan,
};
