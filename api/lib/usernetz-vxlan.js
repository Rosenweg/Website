// Usernetze mit VXLAN (Entwurf docs/usernetze-vxlan.md, Entscheide Stefan 18.12.2026).
// Fest ist nur die Brücke VXLAN <-> Rosenweg-VLAN auf dem Usernetz-Router; alles
// andere am VXLAN bestimmt die Besitzer-Wohnung (VNI, Port, Quelle, Gegenstellen,
// MTU, Lernen). Der Router macht in diesem Netz kein Gateway, kein DHCP, kein NAT.
//
// Hier nur reine Funktionen (ohne Datenbank, ohne Router): Prüfungen der Kern-API,
// Formular-Angaben und die Soll-Zustände für router-api (LXC) und RouterOS.
// Umsetzung: router-api/server.js (LXC), lib/usernetz-vxlan-routeros.js (CRS309).
'use strict';

const adressblock = require('./adressblock');

// Vorgaben des Formulars (Entwurf «Antrag»)
const VORGABEN = Object.freeze({ port: 4789, mtu: 1500, lernen: false });

// Offene Fragen des Entwurfs: hier die dort genannten Vorschläge, an EINER Stelle,
// damit ein anderer Entscheid nur hier geändert wird (siehe PR «zu bestätigen»).
const OFFENE_FRAGEN = Object.freeze({
  // Frage 1: Gegenstellen nur im Hausnetz (100.64.0.0/10), Internet später als eigene Option
  gegenstellenNurHausnetz: true,
  // Frage 2: Grenzwert für Broadcast/Multicast auf vx<vni> in Paketen/s; null = keiner
  flutGrenzePps: null,
  // Frage 3: VXLAN nur für Wohnungen mit Einheit (Hausblock); ohne Einheit keine Quelle
  nurMitEinheit: true,
});

const GRENZEN = Object.freeze({
  vni: [1, 16777215], port: [1, 65535], mtu: [1280, 1500], innen: [1, 4094],
  gegenstellen: 32, name: 32,
});

const NAME_RE = /^[A-Za-z0-9 ._-]{1,32}$/;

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
// 100.64.0.0/10 (alle Hausnetze im GBT)
function imHausnetz(ip) { const z = ipZahl(ip); return z >= ipZahl('100.64.0.0') && z <= ipZahl('100.127.255.255'); }

function wahr(v) {
  if (v === true || v === 'true' || v === 1 || v === '1' || v === 'an') return true;
  if (v === false || v === 'false' || v === 0 || v === '0' || v === 'aus' || v === undefined || v === null || v === '') return false;
  throw new VxlanFehler('lernen muss an oder aus sein');
}

// Lage eines Rosenweg-VLANs im VXLAN: 'untagged' oder innere VLAN-ID 1–4094.
function innenPruefen(v) {
  if (v === 'untagged' || v === 'ungetaggt') return 'untagged';
  return ganz(String(v ?? '').replace(/^tag\s+/i, ''), GRENZEN.innen, 'Innere VLAN-ID');
}
// Datenbankform (Text) <-> Wert
function innenText(v) { return v === 'untagged' ? 'untagged' : String(Number(v)); }

// Gegenstellen-Liste prüfen. eingabe: ['100.64.99.92', …] oder [{ adresse, bezeichnung }].
// ctx.verboten: Adressen, die der Router selbst hat (Quelle, .n0, Verwaltung …).
function gegenstellenPruefen(eingabe, { quelle = null, verboten = [], nurHausnetz = OFFENE_FRAGEN.gegenstellenNurHausnetz } = {}) {
  if (!Array.isArray(eingabe)) throw new VxlanFehler('gegenstellen muss eine Liste sein');
  if (eingabe.length > GRENZEN.gegenstellen) throw new VxlanFehler(`Höchstens ${GRENZEN.gegenstellen} Gegenstellen`);
  const aus = [];
  const eigene = new Set([quelle, ...verboten].filter(Boolean).map(String));
  for (const g of eingabe) {
    const roh = g && typeof g === 'object' ? g.adresse : g;
    const a = ip4(roh);
    if (!a) throw new VxlanFehler(`Gegenstelle ${String(roh ?? '').slice(0, 40)} ist keine IPv4-Adresse`);
    const z = ipZahl(a);
    if (z === 0 || (z >>> 24) === 127 || (z >>> 28) >= 14 || (z & 0xff) === 255) throw new VxlanFehler(`Gegenstelle ${a} ist keine Geräteadresse`);
    if (eigene.has(a)) throw new VxlanFehler(`Gegenstelle ${a} ist eine Adresse des Routers selbst`);
    if (nurHausnetz && !imHausnetz(a)) throw new VxlanFehler(`Gegenstelle ${a} liegt nicht im Hausnetz (100.64.0.0/10) — Gegenstellen im Internet sind noch nicht erlaubt`);
    if (aus.some(x => x.adresse === a)) continue;
    const bez = g && typeof g === 'object' && g.bezeichnung ? String(g.bezeichnung).replace(/[<>\u0000-\u001F\u007F]/g, '').trim().slice(0, 80) : null;
    aus.push({ adresse: a, bezeichnung: bez || null });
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

// Freie Quellen für das Dropdown: .n0 zuerst, dann jede nicht belegte Adresse.
function quellenOptionen(block, belegung = null) {
  if (!block) return [];
  const bel = new Map((belegung || []).map(x => [x.ip, x]));
  return block.adressen.filter((a, i) => i === 0 || !(bel.get(a.ip) || {}).belegt)
    .map((a, i) => ({ ip: a.ip, vorgabe: i === 0, hinweis: i === 0 ? 'Usernetz-Router der Einheit (.n0)' : null }));
}

// Vorschläge für Gegenstellen: belegte Adressen (Reservierungen mit Namen) aus
// den Hausblöcken aller beteiligten Wohnungen, ohne Technik-Adressen.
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

// VXLAN-Felder prüfen (Anlegen/Ändern). ctx: { block, belegung, verboten, alt }
// alt: bestehender Eintrag (fehlende Felder bleiben dann wie sie sind).
function vxlanPruefen(e, ctx = {}) {
  e = e || {};
  const alt = ctx.alt || null;
  const nimm = (k, vorgabe) => (e[k] === undefined ? (alt && alt[k] !== undefined && alt[k] !== null ? alt[k] : vorgabe) : e[k]);
  const name = String(nimm('name', '') || '').trim();
  if (name && !NAME_RE.test(name)) throw new VxlanFehler('Name: 1–32 Zeichen, nur Buchstaben, Ziffern, Leerzeichen und . _ -');
  const vni = ganz(nimm('vni', null), GRENZEN.vni, 'VNI');
  const port = ganz(nimm('port', VORGABEN.port), GRENZEN.port, 'Port');
  const mtu = ganz(nimm('mtu', VORGABEN.mtu), GRENZEN.mtu, 'MTU');
  const lernen = wahr(nimm('lernen', VORGABEN.lernen));
  const quelleRoh = e.quelle === undefined && alt ? String(alt.quelle).split('/')[0] : e.quelle;
  const quelle = quellePruefen(quelleRoh, ctx.block, ctx.belegung);
  const gRoh = e.gegenstellen === undefined && alt ? (alt.gegenstellen || []) : (e.gegenstellen || []);
  const gegenstellen = gegenstellenPruefen(gRoh, { quelle, verboten: ctx.verboten || [] });
  return { name: name || null, vni, port, mtu, lernen, quelle, gegenstellen };
}

// VNI je Router und Quelle eindeutig. bestehende: [{ id, router_id, quelle, vni }]
function vniKonflikt({ id = null, router_id, quelle, vni }, bestehende) {
  return (bestehende || []).find(x => Number(x.id) !== Number(id) && Number(x.router_id) === Number(router_id)
    && String(x.quelle).split('/')[0] === String(quelle) && Number(x.vni) === Number(vni)) || null;
}

// Adressen, die der Router selbst hat oder die ihm zustehen: nie Gegenstelle.
// router: { client_vlan_id, mgmt_ip, adresse? }, quellen: Quellen aller VXLANs dieses Routers
function routerAdressen(router, quellen = []) {
  const aus = new Set(quellen.map(q => String(q).split('/')[0]).filter(Boolean));
  const cv = Number(router && router.client_vlan_id);
  if (Number.isInteger(cv) && cv >= 1 && cv <= 254) {
    for (let n = adressblock.EINHEIT_MIN; n <= adressblock.EINHEIT_MAX; n++) aus.add(`100.64.${cv}.${n * 10}`);   // .n0 aller Einheiten
  }
  for (const k of ['mgmt_ip', 'adresse']) {
    const a = router && router[k] ? ip4(String(router[k]).split('/')[0]) : null;
    if (a) aus.add(a);
  }
  return [...aus];
}

// Netze eines VXLANs zuordnen. Eine Wohnung setzt die Liste IHRER Netze im VXLAN.
//   zuordnung: [{ antrag_id, innen }] (gewünscht, nur Netze der Wohnung)
//   eigeneNetze: Netze der eintragenden Wohnung [{ id, vlan_id, vxlan_id, status }]
//   andereImVxlan: Netze anderer Wohnungen im selben VXLAN [{ id, vxlan_innen }]
// Liefert [{ antrag_id, innen }] normalisiert. Prüft: nur eigene Netze, nicht an
// einem anderen VXLAN, innere IDs eindeutig im ganzen VXLAN, höchstens ein untagged.
function zuordnungPruefen(zuordnung, { vxlanId, eigeneNetze, andereImVxlan = [] }) {
  if (!Array.isArray(zuordnung)) throw new VxlanFehler('netze muss eine Liste sein');
  const eigen = new Map((eigeneNetze || []).map(n => [Number(n.id), n]));
  const belegt = new Map();
  for (const n of andereImVxlan) belegt.set(innenText(n.vxlan_innen), `Netz einer anderen Wohnung (#${n.id})`);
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
  const dabei = new Set([vxlan.besitzer_wohnung_id, ...wohnungen.filter(w => w.angenommen_am).map(w => w.wohnung_id)]
    .filter(x => x !== null && x !== undefined).map(Number));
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

// Soll-Zustand eines VLANs für router-api (POST /vlans, Art vxlan)
function routerApiEingabe(vxlan, netz) {
  return {
    vlan: Number(netz.vlan), art: 'vxlan', vxlan_id: Number(vxlan.id),
    vni: Number(vxlan.vni), port: Number(vxlan.port), quelle: String(vxlan.quelle).split('/')[0],
    gegenstellen: (vxlan.gegenstellen || []).map(g => (typeof g === 'object' ? String(g.adresse).split('/')[0] : String(g))),
    mtu: Number(vxlan.mtu), lernen: !!vxlan.lernen, innen: netz.innen,
    ...(OFFENE_FRAGEN.flutGrenzePps ? { flut_pps: OFFENE_FRAGEN.flutGrenzePps } : {}),
  };
}

// Soll-Zustand des ganzen VXLANs für RouterOS (lib/usernetz-vxlan-routeros.js)
function routerosEingabe(vxlan, netze, router) {
  return {
    vxlan_id: Number(vxlan.id), vni: Number(vxlan.vni), port: Number(vxlan.port),
    quelle: String(vxlan.quelle).split('/')[0], mtu: Number(vxlan.mtu), lernen: !!vxlan.lernen,
    gegenstellen: (vxlan.gegenstellen || []).map(g => (typeof g === 'object' ? String(g.adresse).split('/')[0] : String(g))),
    netze: netze.map(n => ({ vlan: n.vlan, innen: n.innen })),
    client_vlan: Number(router.client_vlan_id),
    ...(OFFENE_FRAGEN.flutGrenzePps ? { flut_pps: OFFENE_FRAGEN.flutGrenzePps } : {}),
  };
}

module.exports = {
  VORGABEN, OFFENE_FRAGEN, GRENZEN, VxlanFehler,
  innenPruefen, innenText, gegenstellenPruefen, quellePruefen, quellenOptionen, gegenstellenVorschlaege,
  vxlanPruefen, vniKonflikt, routerAdressen, zuordnungPruefen, aktiveNetze, brueckenVids, routerApiEingabe, routerosEingabe,
  ip4, imHausnetz,
};
