// Portweiterleitungen fuer Rosenweg-Anschluesse (Entscheid Stefan 14.12.2026).
//
// Zwei Arten von Zielen:
//   usernetz: Geraet in einem Usernetz (Netzwerk-Antrag kind subnet) hinter dem
//             Usernetz-Router (CT oder RouterOS, z. B. CRS309) mit VRF je Einheit. Von aussen erreichbar ueber
//             die .n0 der Einheit: <.n0>:<oeffentlicher Port> -> DNAT im CT
//             (router-api, PUT /vlans/:vlan/portfreigaben) -> <Geraet>:<Port>.
//   geraet:   Geraet mit Reservierung im Adressblock des Anschlusses direkt im
//             Haus-Client-Netz (z. B. 100.64.99.99), ohne Usernetz-Router.
// Umfang je Freigabe: «gbt» (nur aus dem Rosenweg-Netz) oder «internet»
// (zusaetzlich aus dem Internet). Dazu je Freigabe die Quell-Haeuser
// (Entscheid Stefan 14.12.2026): aus welchen Haeusern des GBT zugegriffen werden
// darf (1–18, die es gibt, und 0 = Kooperation/RK); bei gbt mindestens eines,
// bei internet darf die Liste leer sein (dann nur aus dem Internet).
//
// Oeffentliche Portnummer = Hausnummer als Praefix + dreistellige laufende
// Nummer: Haus 9 -> 9001-9999, Haus 13 -> 13001-13999 (haus*1000+n).
// IPv6 ohne NAT (Regel «IPv6 wie IPv4»): Freigabe = Firewall-Oeffnung auf die
// IPv6-Adresse des Geraets und den echten Zielport.
//
// UDM (zonenbasierte Firewall, Network 9+): nur ueber die Network-API, nur
// Eintraege mit dem Namenspraefix PRAEFIX — alles andere (auch Juro) bleibt
// unberuehrt. Die Soll-Liste entsteht immer vollstaendig aus der Datenbank,
// der Abgleich legt an, aendert und loescht nur die eigenen Eintraege.
//
// Hier nur reine Funktionen (ohne DB, ohne Netz), damit alles testbar ist.
'use strict';

const net = require('net');
const crypto = require('crypto');
const { HAEUSER } = require('./haeuser');
const usernetzIpv6 = require('./usernetz-ipv6');

const PROTOKOLLE = ['tcp', 'udp', 'beide'];
const UMFAENGE = ['gbt', 'internet'];
const STATUS = ['beantragt', 'aktiv', 'abgelehnt', 'fehler'];
const ARTEN = ['usernetz', 'geraet'];
const MAX_JE_ANSCHLUSS = 20;
const HAUS_MIN = 1;
const HAUS_MAX = 18;
const GBT_V4 = '100.64.0.0/10';
const GBT_V6 = '2a02:16a:1400::/48';
const OEFFENTLICHER_NAME = 'public.rosenweg4303.ch';
const PRAEFIX = 'Rosenweg Portfreigabe';
// Moegliche Quell-Haeuser: die Haeuser des GBT und 0 = Kooperation (RK).
const RK = 0;
const QUELL_HAEUSER = [...HAEUSER, RK];

// Oeffentliche Ports, die nie vergeben werden: auf der UDM schon weitergeleitet
// (Asterisk SIP/RTP, MQTTS), Dienste der UDM selbst (Gastportal 8880/8843,
// 8443) und router-api im Usernetz-Router-CT (8080; lauscht auch auf eth0).
// Beim Einrichten prueft die Kern-API zusaetzlich die Live-Liste der UDM.
const GESPERRT = [[5060, 5061], [8080, 8080], [8443, 8443], [8843, 8843], [8880, 8880], [8883, 8883], [10000, 10100]];

// ------------------------------- Eingaben -----------------------------------
function ganzzahl(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const s = String(v).trim();
  if (!/^\d{1,6}$/.test(s)) return null;
  return Number(s);
}
function portPruefen(v, was = 'Port') {
  const n = ganzzahl(v);
  if (n === null || n < 1 || n > 65535) throw new Error(`${was} muss eine Zahl von 1 bis 65535 sein`);
  return n;
}
function ipv4Streng(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s || '').trim());
  return !!m && m.slice(1).every(o => Number(o) <= 255 && String(Number(o)) === o);
}
function bezeichnungPruefen(v) {
  const b = String(v ?? '').trim();
  if (!b || b.length > 80 || /[<>\u0000-\u001F\u007F]/.test(b)) {
    throw new Error('Bezeichnung fehlt oder ist ungültig (höchstens 80 Zeichen, keine < > oder Steuerzeichen)');
  }
  return b;
}

// Eingabe eines Antrags normalisieren; wirft mit deutschem Text.
// Rueckgabe: { ziel_ip|null, ziel_ip6|null, nur_ipv6, ziel_port, protokoll, umfang, bezeichnung, quell_haeuser }
// IPv4 oder IPv6, eines ist Pflicht (Entscheid Stefan 1.1.2027, Variante A):
//   nur_ipv6 = IPv4 wird nicht weitergeleitet (keine .n0-Nummer, keine UDM-Weiterleitung);
//   gesetzt, wenn b.nur_ipv6 wahr ist oder nur eine IPv6-Adresse angegeben wurde.
//   ziel_ip darf dann trotzdem dabei sein: beim direkten Geraet ist es die
//   Reservierung, die das Geraet (MAC) nachweist.
function eingabePruefen(b) {
  b = b || {};
  const roh4 = String(b.ziel_ip ?? '').trim();
  const ziel_ip = roh4 || null;
  if (ziel_ip && !ipv4Streng(ziel_ip)) throw new Error('IPv4-Adresse des Geräts ist ungültig');
  const ziel_port = portPruefen(b.ziel_port, 'Port des Geräts');
  const protokoll = String(b.protokoll || '').trim().toLowerCase();
  if (!PROTOKOLLE.includes(protokoll)) throw new Error('Protokoll muss tcp, udp oder beide sein');
  const umfang = String(b.umfang || '').trim().toLowerCase();
  if (!UMFAENGE.includes(umfang)) throw new Error('Umfang muss «gbt» (nur im GBT) oder «internet» sein');
  const bezeichnung = bezeichnungPruefen(b.bezeichnung);
  const roh6 = b.ziel_ip6 === undefined || b.ziel_ip6 === null ? '' : String(b.ziel_ip6).trim();
  let ziel_ip6 = null;
  if (roh6) {
    ziel_ip6 = ip6Normal(roh6);
    if (!ziel_ip6) throw new Error('IPv6-Adresse des Geräts ist ungültig');
  }
  if (!ziel_ip && !ziel_ip6) throw new Error('IPv4- oder IPv6-Adresse des Geräts angeben (eines ist Pflicht)');
  const nur_ipv6 = b.nur_ipv6 === true || b.nur_ipv6 === 'true' || !ziel_ip;
  if (nur_ipv6 && !ziel_ip6) throw new Error('Nur IPv6 freigeben geht nur mit einer IPv6-Adresse des Geräts');
  const quell_haeuser = quellHaeuserPruefen(b.quell_haeuser, umfang);
  return { ziel_ip, ziel_ip6, nur_ipv6, ziel_port, protokoll, umfang, bezeichnung, quell_haeuser };
}

// ------------------------------ Quell-Haeuser --------------------------------
// Eingabe (Liste aus Zahlen/Texten, 'RK' = 0). Fehlt sie (undefined/null): alle.
// Rueckgabe sortiert, ohne Doppel, RK zuletzt. Wirft mit deutschem Text.
function quellHaeuserPruefen(v, umfang) {
  if (v === undefined || v === null) return [...QUELL_HAEUSER];
  if (!Array.isArray(v)) throw new Error('Häuser müssen eine Liste sein');
  const aus = new Set();
  for (const x of v) {
    const n = String(x).trim().toUpperCase() === 'RK' ? RK : ganzzahl(x);
    if (n === null || !QUELL_HAEUSER.includes(n)) throw new Error(`Haus «${String(x).slice(0, 10)}» gibt es im GBT nicht`);
    aus.add(n);
  }
  if (umfang === 'gbt' && !aus.size) throw new Error('Mindestens ein Haus wählen, aus dem zugegriffen werden darf');
  return quellHaeuserSortiert([...aus]);
}
function quellHaeuserSortiert(l) { return [...l].sort((a, b) => (a === RK) - (b === RK) || a - b); }
// Wert aus der Datenbank: NULL (Bestand vor der Haeuserwahl) = alle.
function quellHaeuserNormal(v) {
  if (v === undefined || v === null) return [...QUELL_HAEUSER];
  return quellHaeuserSortiert([...new Set((Array.isArray(v) ? v : []).map(Number))].filter(h => QUELL_HAEUSER.includes(h)));
}
function alleQuellHaeuser(l) { return QUELL_HAEUSER.every(h => (l || []).includes(h)); }
function hausName(h) { return h === RK ? 'RK' : String(h); }
// Fuer Anzeige und Meldungen: «alle Häuser», «keine Häuser» oder «9, 13, RK».
function quellText(l) {
  if (alleQuellHaeuser(l)) return 'alle Häuser';
  if (!l || !l.length) return 'keine Häuser';
  return `${l.length === 1 ? 'Haus' : 'Häuser'} ${l.map(hausName).join(', ')}`;
}

// Netze, aus denen ein Quell-Haus kommt (fuer die Regeln im Usernetz-Router-CT):
//   IPv4: das Haus-Client-Netz 100.64.<haus*10+9>.0/24 (RK: 100.64.9.0/24). Geraete
//         in Usernetzen kommen per SNAT von der .n0 ihrer Einheit, die liegt darin.
//         Technik-/Dienste-Netze nicht: dort wohnt niemand.
//   IPv6: das /64 des Haus-Client-Netzes (per PD, nur bekannt aus UniFi; fehlt es,
//         wird das Haus fuer IPv6 NICHT freigegeben = fail-closed, v6_fehlt) und
//         das /60 der Usernetze des Hauses (2a02:16a:1400:f<HH>0::/60, RK f000::/60).
// praefix64Von(haus) -> '…/64' oder null.
function quellNetze(haeuser, praefix64Von) {
  const v4 = [], v6 = [], v6_fehlt = [];
  for (const h of quellHaeuserNormal(haeuser)) {
    v4.push(`100.64.${h * 10 + 9}.0/24`);
    const p64 = praefix64Von ? praefix64Von(h) : null;
    const ok64 = p64 && /\/64$/.test(p64) && hextets(p64.replace(/\/64$/, '')) ? p64 : null;
    if (ok64) v6.push(ok64); else v6_fehlt.push(h);
    v6.push(usernetzIpv6.hausOderRkPraefix60(h));
  }
  return { v4, v6, v6_fehlt };
}

function protokolle(p) { return p === 'beide' ? ['tcp', 'udp'] : [p]; }

// ------------------------------ Nummernvergabe -------------------------------
function portBereich(haus) {
  const h = ganzzahl(haus);
  if (h === null || h < HAUS_MIN || h > HAUS_MAX) return null;
  return { von: h * 1000 + 1, bis: h * 1000 + 999 };
}
function portGesperrt(port, extra = []) {
  return [...GESPERRT, ...(extra || [])].some(([von, bis]) => port >= von && port <= bis);
}
// Ports aus Text wie "5060", "10000-10100", "8880,8843" (UDM dst_port) als Bereiche.
function portBereicheAusText(text) {
  const aus = [];
  for (const teil of String(text || '').split(',')) {
    const m = /^\s*(\d{1,5})(?:\s*-\s*(\d{1,5}))?\s*$/.exec(teil);
    if (m) aus.push([Number(m[1]), Number(m[2] || m[1])]);
  }
  return aus;
}
// Naechste freie Nummer des Hauses oder null. belegt: Ports (Zahlen), die schon
// eine Freigabe haben (egal welches Protokoll: die API vergibt immer ganz freie
// Nummern, damit Port+Protokoll eindeutig bleibt). extra: weitere gesperrte
// Bereiche [[von,bis]] (z. B. fremde Portweiterleitungen der UDM).
function naechsterFreierPort(haus, belegt, extra = []) {
  const b = portBereich(haus);
  if (!b) return null;
  const set = new Set([...(belegt || [])].map(Number));
  for (let p = b.von; p <= b.bis; p++) {
    if (!set.has(p) && !portGesperrt(p, extra)) return p;
  }
  return null;
}

// --------------------------------- IPv4 ------------------------------------
function ipZuZahl(ip) { return ip.split('.').reduce((n, o) => n * 256 + Number(o), 0); }
function cidrBereich(cidr) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(cidr || '').trim());
  if (!m || !ipv4Streng(m[1])) return null;
  const maske = Number(m[2]);
  if (maske < 8 || maske > 32) return null;
  const groesse = 2 ** (32 - maske);
  const start = Math.floor(ipZuZahl(m[1]) / groesse) * groesse;
  return { start, ende: start + groesse - 1, maske };
}
// Liegt das Ziel im Usernetz? Nicht Netz-, Broadcast- oder Gateway-Adresse.
function zielImUsernetzFehler(ip, subnetV4, gateway) {
  const n = cidrBereich(subnetV4);
  if (!n) return 'Das Usernetz hat kein gültiges IPv4-Netz';
  if (!ipv4Streng(ip)) return 'Geräteadresse ist keine IPv4-Adresse';
  const z = ipZuZahl(ip);
  if (z < n.start || z > n.ende) return `Die Adresse liegt nicht in Ihrem Usernetz ${subnetV4}`;
  if (n.maske <= 30 && (z === n.start || z === n.ende)) return 'Netz- oder Broadcastadresse geht nicht';
  if (gateway && String(gateway).split('/')[0] === ip) return 'Das ist die Gateway-Adresse des Usernetzes, kein Gerät';
  return null;
}

// --------------------------------- IPv6 ------------------------------------
function hextets(a) {
  const s = String(a || '').trim().toLowerCase();
  if (!net.isIPv6(s) || s.includes('.') || s.includes('%')) return null;
  const [l, r] = s.includes('::') ? s.split('::') : [s, null];
  const ll = l ? l.split(':') : [], rr = r ? r.split(':') : [];
  const h = [...ll, ...Array(r === null ? 0 : 8 - ll.length - rr.length).fill('0'), ...rr].map(x => parseInt(x, 16));
  return h.length === 8 && h.every(x => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? h : null;
}
// Kanonische Kurzform (RFC 5952: laengste Nullfolge >= 2 wird ::)
function ip6Text(h) {
  let best = -1, len = 0;
  for (let i = 0; i < 8;) {
    if (h[i] !== 0) { i++; continue; }
    let j = i; while (j < 8 && h[j] === 0) j++;
    if (j - i > len && j - i >= 2) { best = i; len = j - i; }
    i = j;
  }
  const t = h.map(x => x.toString(16));
  if (best < 0) return t.join(':');
  return `${t.slice(0, best).join(':')}::${t.slice(best + len).join(':')}`;
}
function ip6Normal(a) { const h = hextets(a); return h ? ip6Text(h) : null; }
function imRosenweg48(h) { return h[0] === 0x2a02 && h[1] === 0x016a && h[2] === 0x1400; }
function imUsernetzBereich(h) { return imRosenweg48(h) && (h[3] & 0xf000) === 0xf000; }

// IPv6 eines Geraets im Usernetz: im /64 des Usernetzes, nicht ::, nicht ::1 (Gateway).
function ip6UsernetzFehler(ip6, prefix64) {
  const h = hextets(ip6);
  if (!h) return 'IPv6-Adresse ist ungültig';
  const m = /^([0-9a-f:]+)\/64$/i.exec(String(prefix64 || '').trim());
  const p = m ? hextets(m[1]) : null;
  if (!p) return 'Das Usernetz hat noch kein IPv6-Präfix';
  if (h.slice(0, 4).some((x, i) => x !== p[i])) return `Die IPv6-Adresse liegt nicht in Ihrem Usernetz ${prefix64}`;
  const host = h.slice(4);
  if (host.every(x => x === 0)) return 'Das ist die Netzadresse, kein Gerät';
  if (host.slice(0, 3).every(x => x === 0) && host[3] === 1) return 'Das ist die Gateway-Adresse (::1), kein Gerät';
  return null;
}
// Interface-Kennung (letzte 64 Bit) aus der MAC nach EUI-64 (SLAAC ohne Privacy).
function eui64Kennung(mac) {
  const m = String(mac || '').trim().toLowerCase();
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(m)) return null;
  const b = m.split(':').map(x => parseInt(x, 16));
  b[0] ^= 2;
  return [b[0] << 8 | b[1], b[2] << 8 | 0xff, 0xfe00 | b[3], b[4] << 8 | b[5]];
}
// UniFi-Clients (stat/sta) -> [{ mac, ips: [kanonische globale Rosenweg-IPv6] }]
function v6Sichtungen(clients) {
  const aus = [];
  for (const c of clients || []) {
    if (!c || !c.mac) continue;
    const roh = [...(Array.isArray(c.ipv6_addresses) ? c.ipv6_addresses : []), ...(c.last_ipv6 ? [].concat(c.last_ipv6) : [])];
    const ips = [];
    for (const a of roh) {
      const h = hextets(a);
      if (h && imRosenweg48(h) && !imUsernetzBereich(h)) { const t = ip6Text(h); if (!ips.includes(t)) ips.push(t); }
    }
    aus.push({ mac: String(c.mac).toLowerCase(), ips });
  }
  return aus;
}
function praefix64Von(ip6) { const h = hextets(ip6); return h ? `${ip6Text([...h.slice(0, 4), 0, 0, 0, 0])}/64` : null; }
// /64 eines Haus-Client-Netzes: das haeufigste /64 der globalen Rosenweg-Adressen,
// die UniFi bei Clients in diesem Netz sieht (Praefix kommt per PD, steht nicht
// fest in networkconf). clients: stat/sta, gefiltert auf das Netz. null = unbekannt.
function netzPraefix64(clients) {
  const zahl = new Map();
  for (const s of v6Sichtungen(clients)) {
    for (const p of new Set(s.ips.map(praefix64Von))) zahl.set(p, (zahl.get(p) || 0) + 1);
  }
  let best = null, n = 0, gleichstand = false;
  for (const [p, k] of zahl) { if (k > n) { best = p; n = k; gleichstand = false; } else if (k === n) gleichstand = true; }
  return gleichstand ? null : best;
}
function imPraefix64(h, praefix64) {
  const m = /^([0-9a-f:]+)\/64$/i.exec(String(praefix64 || ''));
  const p = m ? hextets(m[1]) : null;
  return !!p && h.slice(0, 4).every((x, i) => x === p[i]);
}

// IPv6 eines direkten Geraets: gehoert sie nachweislich diesem Geraet? Sonst
// koennte jemand die Firewall fuer das Geraet eines Nachbarn oeffnen. Einfach und
// ohne Zeitfenster: nur die feste SLAAC-Adresse aus der MAC der Reservierung
// (EUI-64) im /64 des Haus-Client-Netzes. Privacy-/zufaellige Adressen nicht —
// was UniFi gerade sieht, beweist nichts ueber Adressen, die offline sind.
//   praefix64: /64 des Haus-Client-Netzes (netzPraefix64) oder null
//   praefixPflicht: ohne bekanntes /64 ablehnen (beim Antrag); beim Nachpruefen
//                   aktiver Freigaben false (nur echte Widersprueche zaehlen)
const EUI64_HINWEIS = 'Das Gerät braucht eine feste IPv6-Adresse aus seiner MAC (EUI-64); Privacy- oder zufällige Adressen gehen nicht';
function ip6GeraetFehler(ip6, mac, { praefix64 = null, praefixPflicht = true } = {}) {
  const h = hextets(ip6);
  if (!h) return 'IPv6-Adresse ist ungültig';
  if (!imRosenweg48(h)) return `Die IPv6-Adresse liegt nicht im Rosenweg-Netz ${GBT_V6}`;
  if (imUsernetzBereich(h)) return 'Das ist eine Adresse aus einem Usernetz — dafür die Freigabe beim Usernetz anlegen';
  if (praefix64) {
    if (!imPraefix64(h, praefix64)) return `Die IPv6-Adresse liegt nicht im Netz Ihres Hauses (${praefix64})`;
  } else if (praefixPflicht) return 'Das IPv6-Netz Ihres Hauses ist gerade nicht bekannt — bitte später nochmals';
  const eui = eui64Kennung(mac);
  if (!eui || !eui.every((x, i) => x === h[4 + i])) return EUI64_HINWEIS;
  return null;
}
// Vorschlag fuer das Formular: die EUI-64-Adresse des Geraets im Haus-/64.
function ip6Vorschlaege(mac, { praefix64 = null } = {}) {
  const eui = eui64Kennung(mac);
  const m = /^([0-9a-f:]+)\/64$/i.exec(String(praefix64 || ''));
  const p = m ? hextets(m[1]) : null;
  return eui && p ? [ip6Text([...p.slice(0, 4), ...eui])] : [];
}

// ------------------------------ Router-CT ------------------------------------
// Soll-Liste fuer router-api PUT /vlans/:vlan/portfreigaben (nur Usernetz).
// Immer mit quellen_v4/quellen_v6 (Netze der gewaehlten Haeuser, quellNetze):
//   gbt:      nur aus diesen Netzen
//   internet: von ausserhalb des GBT und aus diesen Netzen
function routerSoll(freigaben, praefix64Von) {
  return (freigaben || []).filter(f => f && f.art === 'usernetz').map(f => {
    const q = quellNetze(f.quell_haeuser, praefix64Von);
    return {
      id: Number(f.id),
      // IPv4 (DNAT .n0:<oeff.> -> Geraet) nur, wenn freigegeben; sonst nur IPv6
      ...(f.ziel_ip ? { oeffentlicher_port: Number(f.oeffentlicher_port), ziel_ip: f.ziel_ip } : {}),
      ziel_port: Number(f.ziel_port), protokoll: f.protokoll, umfang: f.umfang,
      ...(f.ziel_ip6 ? { ziel_ip6: f.ziel_ip6 } : {}),
      quellen_v4: q.v4, quellen_v6: q.v6,
    };
  }).sort((a, b) => a.id - b.id);
}
// Hat der CT (GET /vlans/:vlan/portfreigaben -> freigaben) schon genau diese
// Soll-Liste? Vergleich unabhaengig von der IPv6-Schreibweise und Reihenfolge.
function routerSollGleich(ist, soll) {
  const n6 = (x) => { const [a, l] = String(x).split('/'); return `${ip6Normal(a) || a}/${l}`; };
  const form = (liste) => JSON.stringify((Array.isArray(liste) ? liste : []).map(f => [
    Number(f.id), f.ziel_ip ? Number(f.oeffentlicher_port) : null, f.ziel_ip || null, Number(f.ziel_port), f.protokoll, f.umfang,
    f.ziel_ip6 ? ip6Normal(f.ziel_ip6) : null,
    Array.isArray(f.quellen_v4) ? [...f.quellen_v4].sort() : null,
    Array.isArray(f.quellen_v6) ? f.quellen_v6.map(n6).sort() : null,
  ]).sort((x, y) => x[0] - y[0]));
  return form(ist) === form(soll);
}
// Hinweis fuer den Status einer Usernetz-Freigabe mit IPv6: welche gewaehlten
// Haeuser sind fuer IPv6 (noch) nicht offen, weil ihr Client-/64 unbekannt ist?
function quellHinweis(f, praefix64Von) {
  if (!f || f.art !== 'usernetz' || !f.ziel_ip6) return null;
  const { v6_fehlt } = quellNetze(f.quell_haeuser, praefix64Von);
  if (!v6_fehlt.length) return null;
  return `IPv6 aus ${v6_fehlt.length === 1 ? 'Haus' : 'Häusern'} ${v6_fehlt.map(hausName).join(', ')} noch zu: IPv6-Netz des Hauses gerade unbekannt (wird beim nächsten Abgleich nachgezogen; Usernetze dieser Häuser sind offen)`;
}

// ---------------------------------- UDM --------------------------------------
// f (normalisiert, siehe server.js pfNormal): { id, art, haus, ziel_ip, ziel_ip6,
//   ziel_port, protokoll, umfang, oeffentlicher_port, ausgang }
function udmProto(p) { return p === 'beide' ? 'tcp_udp' : p; }

// Portweiterleitung WAN -> Ziel (nur Umfang internet und nur mit IPv4; f.ziel_ip
// ist null, wenn nur IPv6 freigegeben ist). Usernetz: auf die .n0
// mit dem oeffentlichen Port (der CT uebersetzt weiter), direktes Geraet: auf das
// Geraet und seinen echten Port. Felder wie die bestehenden Weiterleitungen der UDM.
function udmPortforwardName(f) { return `${PRAEFIX} ${Number(f.oeffentlicher_port)} (#${Number(f.id)})`; }
function udmPortforwardSoll(freigaben) {
  const aus = [];
  for (const f of freigaben || []) {
    if (!f || f.umfang !== 'internet' || !f.ziel_ip) continue;
    if (!f.oeffentlicher_port) throw new Error(`Freigabe #${f.id}: öffentlicher Port fehlt`);
    const usernetz = f.art === 'usernetz';
    if (usernetz && !f.ausgang) throw new Error(`Freigabe #${f.id}: Ausgang (.n0) des Usernetzes unbekannt`);
    aus.push({
      name: udmPortforwardName(f),
      enabled: true,
      log: false,
      src: 'any',
      dst_port: String(f.oeffentlicher_port),
      fwd: usernetz ? f.ausgang : f.ziel_ip,
      fwd_port: String(usernetz ? f.oeffentlicher_port : f.ziel_port),
      proto: udmProto(f.protokoll),
      pfwd_interface: 'all',
      destination_ips: [{ interface: 'wan', destination_ip: 'any' }, { interface: 'wan2', destination_ip: 'any' }],
      src_limiting_enabled: false,
    });
  }
  return aus.sort((a, b) => a.name.localeCompare(b.name));
}

// Zonen der UDM: Haus-Zone = Zone mit dem Client-Netz des Hauses (VLAN haus*10+9;
// RK-Clients VLAN 9 -> 0 = Kooperation). Auf der UDM Rosenweg (gelesen 14.12.2026)
// ist das je Haus «Rosenweg <Haus>» und fuer VLAN 9 «Rosenweg Kooperation»; die
// Zuordnung geht bewusst ueber das Client-VLAN, nicht ueber den Zonennamen.
// gbt = alle Zonen «Rosenweg …» (nur noch fuer Uebersicht/Tests); External fuer
// IPv6 aus dem Internet. zonen: GET v2 firewall/zone, netze: rest/networkconf.
function udmZonen(zonen, netze) {
  const netzVlan = new Map((netze || []).map(n => [n._id, Number(n.vlan)]));
  const hausZone = new Map();
  for (const z of zonen || []) {
    for (const id of z.network_ids || []) {
      const v = netzVlan.get(id);
      if (Number.isInteger(v) && v % 10 === 9 && v >= 9 && v <= 189) hausZone.set((v - 9) / 10, z);
    }
  }
  const gbt = (zonen || []).filter(z => /^Rosenweg( |$)/.test(String(z.name || ''))).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const extern = (zonen || []).find(z => z.zone_key === 'external') || null;
  return { hausZone, gbt, extern };
}

function kurzHash(s) { return crypto.createHash('sha1').update(s).digest('hex').slice(0, 8); }

// Firewall-Policies (zonenbasiert). Je Quelle-Zone, Ziel-Zone, Protokoll und genau
// gleicher Portmenge eine Policy mit allen Ziel-Adressen, die genau diese Ports
// haben: Adressen x Ports ergibt damit je Quelle nie mehr als freigegeben ist.
//   Quellen: nur die Zonen der gewaehlten Quell-Haeuser (f.quell_haeuser, RK = 0).
//     Hat ein gewaehltes Haus keine Zone, faellt es weg (fail-closed, nie offener).
//   IPv4 (gbt und internet, nur wenn freigegeben): Ziel .n0:<oeff. Port> bzw. Geraet:<Port>.
//     Aus dem Internet oeffnet die Portweiterleitung selbst (UDM legt dazu
//     «Allow Port Forward …» an).
//   IPv6: Ziel Geraet:<Port>, gleiche Quellen, bei internet zusaetzlich External.
function udmPolicySoll(freigaben, zonenInfo) {
  const { hausZone, extern } = zonenInfo || {};
  const liste = (freigaben || []).filter(Boolean);
  if (!liste.length) return [];
  // (quelle, ziel, ip) -> { tcp:Set, udp:Set }
  const je = new Map();
  const dazu = (q, z, ip, proto, port) => {
    const k = `${q._id}|${z._id}|${ip}`;
    if (!je.has(k)) je.set(k, { q, z, ip, tcp: new Set(), udp: new Set() });
    je.get(k)[proto].add(Number(port));
  };
  for (const f of liste) {
    const z = hausZone && hausZone.get(Number(f.haus));
    if (!z) throw new Error(`UDM: keine Zone für das Client-Netz von Haus ${f.haus}`);
    const usernetz = f.art === 'usernetz';
    if (usernetz && f.ziel_ip && !f.ausgang) throw new Error(`Freigabe #${f.id}: Ausgang (.n0) unbekannt`);
    if (!f.ziel_ip && !f.ziel_ip6) throw new Error(`Freigabe #${f.id}: weder IPv4 noch IPv6`);
    const ip4 = !f.ziel_ip ? null : usernetz ? f.ausgang : f.ziel_ip;
    const port4 = usernetz ? f.oeffentlicher_port : f.ziel_port;
    // Zonen der gewaehlten Haeuser (mehrere Haeuser koennen dieselbe Zone haben)
    const quellen = [...new Map(quellHaeuserNormal(f.quell_haeuser)
      .map(h => hausZone.get(h)).filter(Boolean).map(q => [q._id, q])).values()];
    if (f.ziel_ip6 && f.umfang === 'internet' && !extern) throw new Error('UDM: Zone External fehlt');
    for (const p of protokolle(f.protokoll)) {
      if (ip4) for (const q of quellen) dazu(q, z, ip4, p, port4);
      if (f.ziel_ip6) {
        const q6 = f.umfang === 'internet' ? [...quellen, extern] : quellen;
        for (const q of q6) dazu(q, z, f.ziel_ip6, p, f.ziel_port);
      }
    }
  }
  // je (quelle, ziel, ip): Protokoll + Portliste
  const gruppen = new Map();
  const portText = (s) => [...s].sort((a, b) => a - b).join(',');
  for (const e of je.values()) {
    const t = portText(e.tcp), u = portText(e.udp);
    const teile = t && t === u ? [['tcp_udp', t]] : [t ? ['tcp', t] : null, u ? ['udp', u] : null].filter(Boolean);
    for (const [proto, ports] of teile) {
      const k = `${e.q._id}|${e.z._id}|${proto}|${ports}`;
      if (!gruppen.has(k)) gruppen.set(k, { q: e.q, z: e.z, proto, ports, ips: [] });
      gruppen.get(k).ips.push(e.ip);
    }
  }
  const aus = [];
  for (const g of gruppen.values()) {
    const ips = [...g.ips].sort();
    const v6 = ips.filter(x => x.includes(':')).length;
    const ipVersion = v6 === 0 ? 'IPV4' : v6 === ips.length ? 'IPV6' : 'BOTH';
    let name = `${PRAEFIX}: ${g.q.name} → ${g.z.name} ${g.proto} ${g.ports}`;
    if (name.length > 100) name = `${name.slice(0, 88)}… ${kurzHash(name)}`;
    aus.push({
      name,
      enabled: true,
      action: 'ALLOW',
      ip_version: ipVersion,
      protocol: g.proto,
      connection_state_type: 'ALL',
      connection_states: [],
      create_allow_respond: true,
      logging: false,
      match_ip_sec: false,
      match_opposite_protocol: false,
      icmp_typename: 'ANY',
      icmp_v6_typename: 'ANY',
      schedule: { mode: 'ALWAYS' },
      source: { zone_id: g.q._id, matching_target: 'ANY', port_matching_type: 'ANY', match_opposite_ports: false },
      destination: {
        zone_id: g.z._id, matching_target: 'IP', matching_target_type: 'SPECIFIC', ips,
        match_opposite_ips: false, port_matching_type: 'SPECIFIC', port: g.ports, match_opposite_ports: false,
      },
    });
  }
  return aus.sort((a, b) => a.name.localeCompare(b.name));
}

// Die UDM legt zu jeder Policy mit create_allow_respond selbst eine Antwortregel
// «… (Return)» an (predefined, origin_id = unsere Policy). Die gehoert der UDM:
// sie verschwindet mit der Hauptregel und laesst sich nicht einzeln loeschen
// (404 FirewallPolicyNotFound) -- also nie als eigenen Eintrag behandeln.
function istUdmAntwortregel(x) { return !!x && (x.predefined === true || !!x.origin_id); }
function istEigen(x) {
  return !!x && typeof x.name === 'string' && x.name.startsWith(PRAEFIX) && !/juro/i.test(x.name) && !istUdmAntwortregel(x);
}

function policyGleich(a, b) {
  const s = (x) => JSON.stringify([x.enabled !== false, x.action, x.ip_version, x.protocol,
    x.source && x.source.zone_id, x.source && x.source.matching_target,
    x.destination && x.destination.zone_id, x.destination && x.destination.matching_target,
    [...((x.destination && x.destination.ips) || [])].map(i => String(i).toLowerCase()).sort(),
    x.destination && x.destination.port_matching_type, x.destination && String(x.destination.port || '')]);
  return s(a) === s(b);
}
function portforwardGleich(a, b) {
  const s = (x) => JSON.stringify([x.enabled !== false, String(x.dst_port), String(x.fwd), String(x.fwd_port), x.proto, x.src || 'any']);
  return s(a) === s(b);
}

// Was ist auf der UDM zu tun? Nur eigene Eintraege (Name beginnt mit PRAEFIX).
// Rueckgabe { loeschen:[id], aendern:[{id, soll}], anlegen:[soll] }.
function udmPlan(ist, soll, gleich) {
  const eigene = (ist || []).filter(istEigen);
  const nachName = new Map();
  const loeschen = [];
  for (const e of eigene) {
    if (nachName.has(e.name)) loeschen.push(e._id);   // doppelt: aufraeumen
    else nachName.set(e.name, e);
  }
  const aendern = [], anlegen = [];
  const sollNamen = new Set();
  for (const s of soll || []) {
    sollNamen.add(s.name);
    const e = nachName.get(s.name);
    if (!e) anlegen.push(s);
    else if (!gleich(e, s)) aendern.push({ id: e._id, ist: e, soll: s });
  }
  for (const [name, e] of nachName) if (!sollNamen.has(name)) loeschen.push(e._id);
  return { loeschen, aendern, anlegen };
}

// Abgleich der UDM mit der vollstaendigen Soll-Liste (alle aktiven Freigaben).
// udm: Funktionen fuer die Network-API (server.js; in Tests gemockt):
//   zonen(), netze(), policies(), portforwards(),
//   pfLoeschen(id), pfAendern(id, body), pfAnlegen(body),
//   policyLoeschen(id), policyAendern(id, body), policyAnlegen(body)
// Erst alles berechnen und pruefen (wirft vor jeder Aenderung), dann zuerst
// schliessen (loeschen), dann aendern, zuletzt oeffnen (anlegen).
async function udmAbgleichen(liste, udm) {
  const [zonen, netze, policies, pfs] = await Promise.all([udm.zonen(), udm.netze(), udm.policies(), udm.portforwards()]);
  const sollPol = udmPolicySoll(liste, udmZonen(zonen, netze));
  const sollPf = udmPortforwardSoll(liste);
  const fremd = fremdePortBereiche(pfs);
  for (const s of sollPf) {
    const p = Number(s.dst_port);
    if (fremd.some(([a, b]) => p >= a && p <= b)) throw new Error(`UDM: Port ${p} ist dort schon für etwas anderes weitergeleitet`);
  }
  const planPf = udmPlan(pfs, sollPf, portforwardGleich);
  const planPol = udmPlan(policies, sollPol, policyGleich);
  for (const id of planPf.loeschen) await udm.pfLoeschen(id);
  for (const id of planPol.loeschen) await udm.policyLoeschen(id);
  for (const a of planPf.aendern) await udm.pfAendern(a.id, { ...a.ist, ...a.soll });
  for (const a of planPol.aendern) {
    await udm.policyAendern(a.id, { ...a.ist, ...a.soll,
      source: { ...(a.ist.source || {}), ...a.soll.source },
      destination: { ...(a.ist.destination || {}), ...a.soll.destination } });
  }
  for (const s of planPf.anlegen) await udm.pfAnlegen(s);
  for (const s of planPol.anlegen) await udm.policyAnlegen(s);
  const zahl = (pl) => ({ angelegt: pl.anlegen.length, geaendert: pl.aendern.length, geloescht: pl.loeschen.length });
  return { portweiterleitungen: zahl(planPf), policies: zahl(planPol) };
}

function gleichesVlan(a, b) {
  return !!a && !!b && a.art === 'usernetz' && b.art === 'usernetz'
    && Number(a.router_id || a.lxc_id) === Number(b.router_id || b.lxc_id) && Number(a.vlan) === Number(b.vlan);
}

// Einrichten fail-closed: erst Router-CT (atomar), dann UDM. Scheitert ein
// Schritt, wird beides auf die bisherigen aktiven Freigaben zurueckgesetzt.
//   routerSetzen(f, liste): Soll-Liste fuer das VLAN von f; udmAbgleich(liste)
async function einrichtenAblauf({ neu, aktive, routerSetzen, udmAbgleich }) {
  const andere = (aktive || []).filter(f => f.id !== neu.id);
  const imVlan = andere.filter(f => gleichesVlan(f, neu));
  let routerGesetzt = false;
  try {
    if (neu.art === 'usernetz') {
      if (!(neu.router_id || neu.lxc_id) || !neu.vlan) throw new Error('Usernetz hat keinen Router/kein VLAN');
      await routerSetzen(neu, [...imVlan, neu]);
      routerGesetzt = true;
    }
    const udm = await udmAbgleich([...andere, neu]);
    return { ok: true, udm };
  } catch (e) {
    const rueckbau = [];
    try { await udmAbgleich(andere); } catch (e2) { rueckbau.push(`UDM: ${e2.message}`); }
    if (routerGesetzt) {
      try { await routerSetzen(neu, imVlan); } catch (e3) { rueckbau.push(`Router: ${e3.message}`); }
    }
    return { ok: false, fehler: e.message, rueckbau_fehler: rueckbau };
  }
}

// Abbau: zuerst die UDM (schliesst den Weg aus dem Internet/GBT), dann der CT.
// Jeder Schritt wird versucht; Rueckgabe: Liste der Fehler (leer = alles zu).
async function abbauAblauf({ alt, aktive, routerSetzen, udmAbgleich }) {
  const andere = (aktive || []).filter(f => f.id !== alt.id);
  const fehler = [];
  try { await udmAbgleich(andere); } catch (e) { fehler.push(`UDM: ${e.message}`); }
  if (alt.art === 'usernetz' && (alt.router_id || alt.lxc_id) && alt.vlan) {
    try { await routerSetzen(alt, andere.filter(f => gleichesVlan(f, alt))); } catch (e) { fehler.push(`Router: ${e.message}`); }
  }
  return fehler;
}

// Fremde (nicht eigene) Portweiterleitungen der UDM als gesperrte Bereiche.
function fremdePortBereiche(portforwards) {
  return (portforwards || []).filter(x => x && !istEigen(x)).flatMap(x => portBereicheAusText(x.dst_port));
}

// --------------------------------- Anzeige -----------------------------------
// Wie erreicht man die Freigabe? [{ wo: 'GBT'|'Internet', adresse }]
function erreichbar(f) {
  if (!f) return [];
  const aus = [];
  const usernetz = f.art === 'usernetz';
  if (!f.ziel_ip) { /* nur IPv6 */ }
  else if (usernetz) { if (f.ausgang && f.oeffentlicher_port) aus.push({ wo: 'GBT', adresse: `${f.ausgang}:${f.oeffentlicher_port}` }); }
  else aus.push({ wo: 'GBT', adresse: `${f.ziel_ip}:${f.ziel_port}` });
  if (f.ziel_ip && f.umfang === 'internet' && f.oeffentlicher_port) aus.push({ wo: 'Internet', adresse: `${OEFFENTLICHER_NAME}:${f.oeffentlicher_port}` });
  if (f.ziel_ip6) {
    aus.push({ wo: 'GBT', adresse: `[${f.ziel_ip6}]:${f.ziel_port}` });
    if (f.umfang === 'internet') aus.push({ wo: 'Internet', adresse: `[${f.ziel_ip6}]:${f.ziel_port}` });
  }
  return aus;
}

module.exports = {
  PROTOKOLLE, UMFAENGE, STATUS, ARTEN, MAX_JE_ANSCHLUSS, GESPERRT, GBT_V4, GBT_V6, PRAEFIX, OEFFENTLICHER_NAME,
  RK, QUELL_HAEUSER, quellHaeuserPruefen, quellHaeuserNormal, alleQuellHaeuser, quellText, quellNetze, quellHinweis, hausName, routerSollGleich,
  portPruefen, bezeichnungPruefen, eingabePruefen, protokolle,
  portBereich, portGesperrt, portBereicheAusText, naechsterFreierPort,
  zielImUsernetzFehler, ip6Normal, ip6UsernetzFehler, eui64Kennung, ip6GeraetFehler, ip6Vorschlaege,
  v6Sichtungen, netzPraefix64, praefix64Von, EUI64_HINWEIS,
  routerSoll, udmProto, udmPortforwardName, udmPortforwardSoll, udmZonen, udmPolicySoll,
  istEigen, policyGleich, portforwardGleich, udmPlan, fremdePortBereiche, erreichbar,
  udmAbgleichen, einrichtenAblauf, abbauAblauf, gleichesVlan,
};
