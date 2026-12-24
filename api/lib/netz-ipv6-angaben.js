// IPv6-Angaben eines UniFi-Netzes fuers Einrichten von Hand: Praefix, Laenge,
// Gateway, DNS (Meldung Stefan 24.12.2026: «es fehlen die Gateway-Adressen fuer
// die IPv6-Netzwerke»).
//
// Woher die Werte kommen — nichts davon ist gerechnet oder geraten:
//   Die UDM bekommt ihr /48 per DHCPv6-PD und teilt jedem Netz selbst ein /64
//   zu. In rest/networkconf steht dieses /64 NICHT (dort nur «pd», die Praefix-ID
//   vergibt die UDM automatisch). Es steht am Gateway selbst: stat/device,
//   network_table[] je Netz mit
//     ipv6_subnets            ["2a02:16a:1400:15::1/64"]  globale Adresse der UDM im Netz
//     ipv6_link_local_address "fe80::e638:83ff:fe4d:2e5"  Absender der Router Advertisements
//   Gemessen am 24.12.2026 (RA im Netz RK-Dienste mitgelesen): Absender ist die
//   Link-Local-Adresse, Praefix /64 mit «onlink, auto» (SLAAC), DNS (RDNSS) ist
//   die globale Adresse der UDM im Netz (<Praefix>::1), solange im Netz
//   «DNS automatisch» (dhcpdv6_dns_auto) gilt.
//
// Reine Funktionen; Test: api/test/netz-ipv6-angaben.test.js
'use strict';

// 8 Hextets einer IPv6-Adresse (ohne Zone, ohne Laenge) oder null.
function hextets(text) {
  const a = String(text || '').trim().toLowerCase();
  if (!a || !/^[0-9a-f:]+$/.test(a) || (a.match(/::/g) || []).length > 1) return null;
  const [links, rechts] = a.split('::');
  const l = links ? links.split(':') : [];
  const r = rechts !== undefined ? (rechts ? rechts.split(':') : []) : [];
  if (rechts === undefined ? l.length !== 8 : l.length + r.length > 7) return null;
  const voll = [...l, ...Array(8 - l.length - r.length).fill('0'), ...r];
  if (voll.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return voll.map(g => parseInt(g, 16));
}

// Kanonischer Text (laengste Null-Folge ab 2 Gruppen als «::»).
function text(h) {
  let best = -1, laenge = 0;
  for (let i = 0; i < 8; i++) {
    let j = i;
    while (j < 8 && h[j] === 0) j++;
    if (j - i > laenge) { best = i; laenge = j - i; }
    if (j > i) i = j;
  }
  const hex = h.map(x => x.toString(16));
  if (laenge < 2) return hex.join(':');
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + laenge).join(':')}`;
}

const istGlobal = (h) => (h[0] & 0xe000) === 0x2000;
const istLinkLocal = (h) => (h[0] & 0xffc0) === 0xfe80;

// network_table des Gateways aus stat/device. Leer, wenn kein Geraet eine hat.
function gatewayTabelle(geraete) {
  for (const g of geraete || []) {
    if (g && Array.isArray(g.network_table) && g.network_table.length) return g.network_table;
  }
  return [];
}

// Eintrag der Gateway-Tabelle zu einem Netz aus rest/networkconf. Zuerst ueber
// die VLAN-Nummer, sonst (Netz ohne VLAN-Tag) ueber die IPv4-Adresse des Gateways.
function eintragFuer(tabelle, netz) {
  if (!netz) return null;
  const t = tabelle || [];
  const vlan = Number(netz.vlan);
  if (netz.vlan !== undefined && netz.vlan !== null && netz.vlan !== '' && Number.isFinite(vlan)) {
    return t.find(e => e.vlan !== undefined && e.vlan !== null && Number(e.vlan) === vlan) || null;
  }
  if (!netz.ip_subnet) return null;
  return t.find(e => (e.vlan === undefined || e.vlan === null || e.vlan_enabled === false) && e.ip_subnet === netz.ip_subnet) || null;
}

// IPv6-Angaben eines Netzes. null, wenn das Netz kein IPv6 hat oder die Werte
// gerade nicht bekannt sind (dann zeigt die Seite nichts statt etwas Geratenem).
//   netz:    Zeile aus rest/networkconf (fuer die DNS-Einstellung)
//   eintrag: Zeile aus network_table des Gateways (eintragFuer)
function ipv6Angaben(netz, eintrag) {
  if (!eintrag) return null;
  // Genau ein globales /64 muss es sein. Stehen im Netz mehrere verschiedene, ist nicht
  // klar, welches die Geraete benutzen sollen: dann lieber nichts als ein falsches Gateway.
  let gw = null;
  const netze = new Set();
  for (const s of eintrag.ipv6_subnets || []) {
    const m = /^([0-9a-f:]+)\/64$/i.exec(String(s).trim());
    const h = m ? hextets(m[1]) : null;
    if (!h || !istGlobal(h)) continue;
    netze.add(h.slice(0, 4).join(':'));
    if (!gw) gw = h;
  }
  if (!gw || netze.size !== 1) return null;
  const ll = hextets(eintrag.ipv6_link_local_address);
  const quelle = netz || eintrag;
  const gateway = text(gw);
  // DNS: «automatisch» (ausdruecklich gesetzt) = die UDM nennt im RA ihre eigene globale
  // Adresse im Netz (gemessen, siehe oben). Ausdruecklich aus = die im Netz eingetragenen
  // Server. Fehlt die Einstellung, ist nichts belegt: dann kein DNS.
  let dns = [];
  if (quelle.dhcpdv6_dns_auto === true) dns = [gateway];
  else if (quelle.dhcpdv6_dns_auto === false) {
    dns = [quelle.dhcpdv6_dns_1, quelle.dhcpdv6_dns_2, quelle.dhcpdv6_dns_3, quelle.dhcpdv6_dns_4]
      .map(x => hextets(x)).filter(Boolean).map(text);
  }
  return {
    praefix: `${text([...gw.slice(0, 4), 0, 0, 0, 0])}/64`,
    praefixlaenge: 64,
    gateway,
    gateway_link_local: ll && istLinkLocal(ll) ? text(ll) : null,
    dns,
    // Geraete bekommen alles von selbst, wenn die UDM im Netz Router Advertisements sendet.
    automatisch: eintrag.ipv6_ra_enabled !== false && (eintrag.ipv6_client_address_assignment || 'slaac') === 'slaac',
  };
}

function ipv6FuerNetz(tabelle, netz) { return ipv6Angaben(netz, eintragFuer(tabelle, netz)); }

// Wie lange ein alter Stand der Gateway-Tabelle noch gilt, wenn die UDM nicht antwortet.
const STAND_HOECHSTENS_MS = 60 * 60 * 1000;
// Die gemerkte Tabelle, solange der letzte erfolgreiche Abruf nicht zu alt ist; sonst leer
// (dann zeigt die Seite keine IPv6-Angaben statt veralteter).
function gueltigerStand(tabelle, letzterErfolgMs, jetztMs, hoechstensMs = STAND_HOECHSTENS_MS) {
  if (!letzterErfolgMs || jetztMs - letzterErfolgMs > hoechstensMs) return [];
  return tabelle || [];
}

module.exports = { hextets, text, gatewayTabelle, eintragFuer, ipv6Angaben, ipv6FuerNetz, gueltigerStand, STAND_HOECHSTENS_MS };
