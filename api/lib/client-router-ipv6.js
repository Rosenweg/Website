// IPv6-/60 fuer eigene Client-Router der Bewohner (Entscheid Stefan 16.12.2026).
//
// Die UDM Rosenweg kann kein DHCPv6-PD an Router dahinter. Darum bekommt ein
// Client-Router (z. B. eine eigene UDM, deren WAN in der Wohnung haengt) ein /60
// aus 2a02:16a:1400:f200::/60 … fff0::/60 (je Haus ein Block f<2..f>00–f<..>f0, Bereich «client-router» im Verzeichnis
// isp_ipv6_praefixe, lib/usernetz-ipv6.js) und die UDM Rosenweg routet es statisch
// (Network-API rest/routing) an die globale WAN-Adresse des Routers.
//
// Ablauf: Bewohner beantragt in «Mein Zugang» fuer ein Geraet mit Reservierung am
// eigenen Anschluss -> Technik bestaetigt (naechstes freies /60 im Block des Hauses, Next Hop
// sichtbar und aenderbar) -> Route auf der UDM. Ablehnen / Entziehen gibt frei.
// Reine Funktionen; Test: api/test/client-router-ipv6.test.js
'use strict';

const u6 = require('./usernetz-ipv6');
const pf = require('./portfreigaben');
const { HAEUSER } = require('./haeuser');

const STATUS = ['beantragt', 'aktiv', 'abgelehnt', 'entzogen'];
const ERSTES = 0xf200;   // erstes /60 fuer Client-Router
const LETZTES = 0xfff0;  // letztes /60
const BASIS_TEXT = '2a02:16a:1400';

function praefix60Text(h4) { return `${BASIS_TEXT}:${h4.toString(16)}::/60`; }

// Je Haus ein Block aus 16 /60 (Entscheid Stefan 16.12.2026, «A: aufsteigend»): die 14 Haeuser
// aufsteigend auf f2 … ff, also Haus 1 -> f200–f2f0, 2 -> f3xx, 4 -> f4xx … 13 -> fbxx … 18 -> ffxx.
// Innerhalb des Hauses der Reihe nach. null = Haus unbekannt.
function hausBlock(haus) {
  const i = HAEUSER.indexOf(Number(haus));
  if (i < 0 || i > 13) return null;
  const von = ERSTES + i * 0x100;
  return { von, bis: von + 0xf0 };
}

// Naechstes freies /60 im Block des Hauses (aufsteigend). vorhandene: [{praefix}] aus dem
// ganzen Verzeichnis (auch andere Zwecke; Ueberschneidung zaehlt). null = Block voll oder Haus unbekannt.
function naechsterFreierPraefix(vorhandene, haus) {
  const block = hausBlock(haus);
  if (!block) return null;
  const belegt = [];
  for (const e of vorhandene || []) {
    if (!e || !e.praefix) continue;
    try { belegt.push(u6.praefixLesen(String(e.praefix))); } catch { /* fremdes Praefix ausserhalb f000::/52 */ }
  }
  for (let h = block.von; h <= block.bis; h += 0x10) {
    if (!belegt.some(b => !(b.bis < h || b.von > h + 0xf))) return praefix60Text(h);
  }
  return null;
}

// Ein vergebenes /60 pruefen: muss im Bereich client-router liegen.
function clientPraefixPruefen(text) {
  const p = u6.praefix60Pruefen(text);
  if (u6.bereichVon(p) !== 'client-router') throw new Error(`${p} liegt nicht im Bereich der Client-Router (f200–fff0)`);
  return p;
}

// Die 16 /64 eines /60 (fuer die Anzeige beim Bewohner).
function praefixe64(praefix60) {
  const h = u6.hextets(u6.praefix60Pruefen(praefix60).split('/')[0]);
  return Array.from({ length: 16 }, (_, i) => `${BASIS_TEXT}:${(h[3] + i).toString(16)}::/64`);
}

// Next Hop: globale Unicast-Adresse im Rosenweg-/48, nicht aus f000::/52
// (dort liegen die gerouteten Praefixe selbst). Rueckgabe kanonisch.
function nextHopPruefen(adresse) {
  const s = String(adresse || '').trim().toLowerCase();
  const h = u6.hextets(s);
  if (!h) throw new Error(`Next Hop «${adresse || ''}» ist keine IPv6-Adresse`);
  if (!(h[0] === 0x2a02 && h[1] === 0x016a && h[2] === 0x1400)) throw new Error(`Next Hop ${s} liegt nicht im Rosenweg-Netz ${BASIS_TEXT}::/48`);
  if ((h[3] & 0xf000) === 0xf000) throw new Error(`Next Hop ${s} liegt in 2a02:16a:1400:f000::/52 (geroutete Präfixe), nicht im Hausnetz`);
  if (h.slice(4).every(x => x === 0)) throw new Error(`Next Hop ${s} ist eine Netzadresse`);
  return pf.ip6Normal(s);
}

// EUI-64-Adresse aus MAC im /64 (z. B. Haus-Client-Netz). null, wenn etwas fehlt.
function eui64Adresse(mac, praefix64) {
  const v = pf.ip6Vorschlaege(mac, { praefix64 });
  return v.length ? v[0] : null;
}

// Vorschlag fuer den Next Hop aus der UniFi-Sicht (stat/sta) des reservierten Geraets.
//   mac:       MAC der Reservierung
//   clients:   stat/sta (alle oder nur die des Haus-Client-Netzes)
//   praefix64: /64 des Haus-Client-Netzes oder null (unbekannt)
// Reihenfolge: gesehene EUI-64-Adresse (sicher nicht temporaer) > genau eine
// gesehene Adresse > mehrere gesehene (mehrdeutig, Privacy moeglich) > aus der MAC
// berechnete EUI-64 (nicht gesehen) > nichts.
// Rueckgabe { nexthop, quelle, hinweis, gesehen: [...] }
//   quelle: 'gesehen-eui64' | 'gesehen' | 'gesehen-mehrdeutig' | 'berechnet-eui64' | null
function nextHopVorschlag({ mac, clients, praefix64 = null }) {
  const m = String(mac || '').trim().toLowerCase();
  const eui = praefix64 ? eui64Adresse(m, praefix64) : null;
  const netz = praefix64 ? pf.praefix64Von(String(praefix64).split('/')[0]) : null;
  const imNetz = (a) => !netz || pf.praefix64Von(a) === netz;
  const gesehen = [];
  for (const s of pf.v6Sichtungen((clients || []).filter(c => c && String(c.mac || '').toLowerCase() === m))) {
    for (const a of s.ips) if (imNetz(a) && !gesehen.includes(a)) gesehen.push(a);
  }
  const kennung = pf.eui64Kennung(m);
  const istEui = (a) => {
    const h = u6.hextets(a);
    return !!(h && kennung && kennung.every((x, i) => x === h[4 + i]));
  };
  const euiGesehen = gesehen.find(istEui);
  if (euiGesehen) return { nexthop: euiGesehen, quelle: 'gesehen-eui64', hinweis: 'Von UniFi gesehen, feste Adresse aus der MAC (EUI-64).', gesehen };
  if (gesehen.length === 1) {
    return { nexthop: gesehen[0], quelle: 'gesehen', gesehen,
      hinweis: 'Von UniFi gesehen (nicht EUI-64). Prüfen, dass es die feste WAN-Adresse des Routers ist, keine temporäre Privacy-Adresse.' };
  }
  if (gesehen.length > 1) {
    return { nexthop: gesehen[0], quelle: 'gesehen-mehrdeutig', gesehen,
      hinweis: `UniFi sieht ${gesehen.length} Adressen, keine aus der MAC (EUI-64) — die feste WAN-Adresse am Router nachsehen und eintragen.` };
  }
  if (eui) {
    return { nexthop: eui, quelle: 'berechnet-eui64', gesehen,
      hinweis: 'NICHT gesehen: aus der MAC berechnet (EUI-64 im Hausnetz). Nur richtig, wenn der Router sein WAN per SLAAC mit EUI-64 bezieht — am Router prüfen.' };
  }
  return { nexthop: null, quelle: null, gesehen,
    hinweis: praefix64 ? 'Keine Adresse gefunden und keine MAC für EUI-64 — Next Hop von Hand eintragen.'
      : 'Das IPv6-Netz des Hauses ist gerade nicht bekannt und UniFi sieht das Gerät nicht — Next Hop von Hand eintragen.' };
}

// ------------------------- Statische Route auf der UDM -----------------------
// Eindeutiger Name: das /60 steht drin (es gibt jedes /60 nur einmal).
function routenName(praefix60, anschluss) {
  const a = String(anschluss || '').replace(/[^\p{L}\p{N} .\-/#]/gu, '').trim().slice(0, 40);
  return `Client-Router ${u6.praefix60Pruefen(praefix60)}${a ? ` (${a})` : ''}`;
}

function routeSoll(praefix60, nexthop, anschluss) {
  const p = clientPraefixPruefen(praefix60);
  return {
    name: routenName(p, anschluss),
    enabled: true,
    type: 'static-route',
    'static-route_type': 'nexthop-route',
    'static-route_network': p,
    'static-route_nexthop': nextHopPruefen(nexthop),
    'static-route_distance': 1,
  };
}

// Plan anlegen/aendern/keine: gleiche Zuordnung wie bei den Usernetz-Routern
// (Name, sonst Netz), lib/usernetz-ipv6.js udmRoutePlan.
function routePlan(vorhanden, soll) { return u6.udmRoutePlan(vorhanden, soll); }

// Zu loeschende Routen fuer ein /60: alle statischen Routen mit genau diesem Netz
// (unabhaengig vom Namen, auch von Hand angelegt). Liefert die _id-Liste.
function routenZumLoeschen(vorhanden, praefix60) {
  const p = u6.praefix60Pruefen(praefix60);
  return (vorhanden || [])
    .filter(r => r && r.type === 'static-route' && String(r['static-route_network'] || '').toLowerCase() === p)
    .map(r => r._id).filter(Boolean);
}

// Text fuer den Bewohner (aktiv): was im eigenen Router einzutragen ist.
// Was der Bewohner im Router eintraegt. wan: IPv6-Angaben des Hausnetzes
// (lib/netz-ipv6-angaben.js ipv6Angaben) oder null, wenn gerade nicht bekannt;
// wanAdresse: die Adresse, an die das /60 geroutet ist (Next Hop auf der UDM).
function einrichtungsHinweis(praefix60, { wan = null, wanAdresse = null } = {}) {
  const gw = wan && (wan.gateway_link_local || wan.gateway);
  return {
    praefix: praefix60,
    praefixlaenge: 60,
    praefixe64: praefixe64(praefix60),
    wan: wan ? {
      adresse: wanAdresse || null,
      praefix: wan.praefix, praefixlaenge: wan.praefixlaenge,
      gateway: wan.gateway, gateway_link_local: wan.gateway_link_local, dns: wan.dns,
    } : (wanAdresse ? { adresse: wanAdresse } : null),
    hinweise: [
      'Im Router als statische IPv6-Präfixe eintragen (je Netz ein /64 aus der Liste), kein NAT/NPTv6.',
      'Eingehende Verbindungen sperrt dein Router selbst (Firewall), die UDM Rosenweg leitet alles an ihn weiter.',
      gw
        ? `WAN des Routers: IPv6 per SLAAC im Hausnetz – Gateway und DNS kommen dann von selbst. Nur wer das WAN von Hand einrichtet, trägt die Angaben oben ein (Gateway ${gw}).`
        : 'WAN des Routers: IPv6 per SLAAC im Hausnetz; Gateway ist die Link-Local-Adresse der UDM Rosenweg (kommt per Router Advertisement).',
      'Die WAN-Adresse muss fest bleiben (EUI-64 oder fest eingestellt, keine Privacy-Adresse): an sie ist das /60 geroutet.',
    ],
  };
}

module.exports = {
  STATUS, ERSTES, LETZTES, hausBlock, naechsterFreierPraefix, clientPraefixPruefen, praefixe64,
  nextHopPruefen, eui64Adresse, nextHopVorschlag, routenName, routeSoll, routePlan, routenZumLoeschen, einrichtungsHinweis,
};
