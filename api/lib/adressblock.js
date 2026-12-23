// IPv4-Adressblock einer Einheit im Hausnetz, aus dem Schema gerechnet
// (docs/ip-zuordnung.md): Hausnetz 100.64.<VLAN>.0/24 mit VLAN = Haus*10+9,
// Einheit n bekommt .<n*10> bis .<n*10+9>.
//
// Bewusst reine Funktionen ohne Datenbank und ohne UniFi: haus und einheit_nr
// stehen pro Wohnung in der Tabelle `wohnungen` und sind dort pflegbar, weil
// die Zuteilung neu verteilt werden kann. Hier steht nur die Rechenregel.
'use strict';

const EINHEIT_MIN = 1;
const EINHEIT_MAX = 14;   // .10-.149; .150-.199 bleibt Reserve, .200+ ist DHCP
const BLOCKGROESSE = 10;

// Rollen je Offset im Block (0 = .n0). EINE Tabelle, damit sich die Zuordnung
// leicht aendern laesst; Offsets ohne Eintrag sind frei fuer Reservierungen
// der Bewohner. technik = von der Technik vorgegeben, immer reserviert, nie
// selbst reservierbar.
//   .n0 ist die Schnittstelle des gemeinsamen Usernetze-Routers (Hausadresse
//       .9) fuer diese Einheit (VRF, dahinter 192.168.<VLAN>.<n*16>/28).
//   .n1 ist noch ungeklaert (WireGuard-Endpunkt?) — vorerst nur reserviert.
const ROLLEN = {
  // .n0 traegt auch den WireGuard-Zugang ins Usernetz: der kommt von aussen
  // ueber die UDM (Portweiterleitung auf .n0), eine eigene Adresse braucht
  // er nicht (Stefan, 13.12.2026). Darum ist ab .n1 alles frei.
  0: { zweck: 'Usernetz-Router (Einheit) – von der Technik vorgegeben', technik: true },
};

function ganzzahl(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

// Das VLAN des Hausnetzes; null, wenn das Haus unbrauchbar ist.
// Haus 0 (RK) ergibt VLAN 9; mehr als 24 liesse das dritte Oktett ueberlaufen.
function hausVlan(haus) {
  const h = ganzzahl(haus);
  if (h === null || h < 0 || h * 10 + 9 > 254) return null;
  return h * 10 + 9;
}

// Block der Einheit oder null, wenn haus/einheit_nr fehlen oder ausserhalb
// des Schemas liegen — dann wird nichts geraten.
function blockBerechnen(haus, einheitNr) {
  const vlan = hausVlan(haus);
  const n = ganzzahl(einheitNr);
  if (vlan === null || n === null || n < EINHEIT_MIN || n > EINHEIT_MAX) return null;
  const von = n * BLOCKGROESSE;
  const bis = von + BLOCKGROESSE - 1;
  const praefix = `100.64.${vlan}`;
  const adressen = [];
  for (let letzte = von; letzte <= bis; letzte++) {
    const rolle = ROLLEN[letzte - von];
    adressen.push({
      ip: `${praefix}.${letzte}`,
      letzte,
      zweck: rolle ? rolle.zweck : null,   // null = frei fuer Reservierungen
      technik: !!(rolle && rolle.technik),
    });
  }
  return { haus: ganzzahl(haus), einheit_nr: n, vlan, netz: `${praefix}.0/24`, von, bis, praefix, adressen };
}

// Liegt die Adresse (Text) im Block? Strikt auf vier Dezimalzahlen geprueft,
// damit "100.64.99.090" oder "100.64.99.9x" nicht als 90 durchgehen.
function ipImBlock(block, ip) {
  if (!block) return false;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return false;
  const t = m.slice(1).map(Number);
  if (t.some((x, i) => x > 255 || String(x) !== m[i + 1])) return false;
  return `${t[0]}.${t[1]}.${t[2]}` === block.praefix && t[3] >= block.von && t[3] <= block.bis;
}

// Darf ein Bewohner diese Adresse reservieren? Nur im eigenen Block und nicht
// .n0-.n2. Liefert null oder den Grund.
function reservierungsFehler(block, ip) {
  if (!block) return 'Für diese Wohnung ist noch kein Adressblock zugeteilt';
  if (!ipImBlock(block, ip)) return 'Die Adresse liegt nicht in deinem Adressblock';
  const eintrag = block.adressen.find(a => a.ip === String(ip).trim());
  if (eintrag && eintrag.technik) return `Diese Adresse (${eintrag.zweck}) verwaltet die Technik`;
  return null;
}

// Belegung je Adresse des Blocks. belegt heisst: ein UniFi-Client laeuft mit
// dieser IP, oder UniFi haelt eine fixed_ip-Reservierung dafuer (auch wenn das
// Geraet gerade aus ist — sonst wuerde die Adresse "frei" angezeigt und
// doppelt vergeben). `eigene` sind die in der Datenbank gefuehrten
// Selbst-Reservierungen dieses Anschlusses: nur diese darf er wieder loesen.
//   clients: UniFi stat/sta  [{ ip, mac, hostname, name }]
//   users:   UniFi rest/user [{ mac, use_fixedip, fixed_ip, name, hostname }]
//   eigene:  [{ id, ip, mac, bezeichnung }]
function belegungBerechnen(block, clients, users, eigene) {
  if (!block) return [];
  const vonIp = new Map();
  for (const c of clients || []) if (c && c.ip) vonIp.set(String(c.ip), c);
  const reserviert = new Map();
  for (const u of users || []) if (u && u.use_fixedip && u.fixed_ip) reserviert.set(String(u.fixed_ip), u);
  const meine = new Map();
  for (const e of eigene || []) if (e && e.ip) meine.set(String(e.ip), e);
  return block.adressen.map(a => {
    const cl = vonIp.get(a.ip), rs = reserviert.get(a.ip), eg = meine.get(a.ip);
    // Technik-Adressen sind immer reserviert, auch wenn UniFi dort gerade
    // nichts sieht — sonst stuende dort "frei".
    const quelle = cl ? 'client' : (rs || eg) ? 'reservierung' : a.technik ? 'technik' : null;
    const mac = (cl && cl.mac) || (rs && rs.mac) || (eg && eg.mac) || null;
    const name = (eg && eg.bezeichnung) || (rs && (rs.name || rs.hostname))
      || (cl && (cl.hostname || cl.name)) || null;
    return {
      ip: a.ip, letzte: a.letzte, zweck: a.zweck, technik: a.technik,
      belegt: !!quelle, quelle, mac: mac ? String(mac).toLowerCase() : null, name,
      reserviert: !!(rs || eg),
      eigene_reservierung_id: eg ? eg.id : null,
    };
  });
}

// Reservierungen, die jemand direkt in UniFi angelegt hat und die in diesem
// Block liegen, uebernimmt ISP als Selbst-Reservierungen des Anschlusses
// (Entscheid Stefan 14.12.2026) — sonst kann sie niemand im ISP loesen.
// Technik-Adressen (.n0) und die Haupt-MAC des Anschlusses bleiben aussen vor.
function fremdeReservierungen(block, users, eigene, hauptMac) {
  if (!block) return [];
  const imBlock = new Map(block.adressen.filter(a => !a.technik).map(a => [a.ip, a]));
  const schon = new Set((eigene || []).map(e => String(e.ip)));
  const haupt = String(hauptMac || '').toLowerCase();
  const aus = [];
  for (const u of users || []) {
    if (!u || !u.use_fixedip || !u.fixed_ip || !u.mac) continue;
    const ip = String(u.fixed_ip), mac = String(u.mac).toLowerCase();
    if (!imBlock.has(ip) || schon.has(ip) || mac === haupt) continue;
    // Gleiche Regel wie bei der Eingabe von Hand (reservierungAnlegen).
    const bez = String(u.name || u.hostname || '').replace(/[<>\u0000-\u001F\u007F]/g, '').trim().slice(0, 80) || 'Aus UniFi übernommen';
    aus.push({ ip, mac, bezeichnung: bez });
    schon.add(ip);
  }
  return aus;
}

// Haeuser je AP aus den UniFi-AP-Gruppen «Rosenweg <Nr>» (Stefan,
// 13.12.2026: Zuordnung ueber die Gruppen, nicht ueber den AP-Namen). Ein AP
// kann in mehreren Hausgruppen stecken; andere Gruppen (z. B. «All APs»)
// zaehlen nicht. Liefert Map AP-mac(klein) -> Set(Hausnummern).
function apHaeuserAusGruppen(gruppen) {
  const m = new Map();
  for (const g of Array.isArray(gruppen) ? gruppen : []) {
    const t = /^\s*Rosenweg\s+(\d{1,2})\s*$/i.exec(String(g && g.name || ''));
    if (!t) continue;
    for (const mac of g.device_macs || []) {
      const k = String(mac).toLowerCase();
      if (!m.has(k)) m.set(k, new Set());
      m.get(k).add(Number(t[1]));
    }
  }
  return m;
}

// Darf diese MAC ueber diesen Anschluss eine Adresse bekommen?
//   sub: { switch_name, switch_port }
//   client: UniFi stat/sta-Eintrag der MAC oder undefined (nicht verbunden)
//   switchNamen: Map mac(klein) -> Switch-Name(klein), aus stat/device
//   apHaeuser: Map AP-mac(klein) -> Set(Hausnummern) (apHaeuserAusGruppen)
//   haus: Hausnummer des Blocks
// Liefert { ok, weg } oder { ok:false, code, grund }. weg:
//   'port'   MAC auf die Freigabeliste des eigenen Switch-Ports setzen
//   'keiner' nichts weiter
//
// Entscheid Stefan (13.12.2026):
// - Kabel: haengt das Geraet gerade an einer fremden Dose, gehoert es nicht
//   hierher. Ein neues Geraet ist noch nicht verbunden (die Dose laesst nur
//   freigegebene MACs rein) -- die Reservierung schaltet es erst frei.
// - WLAN (auch WiFi-Uplinks): nur ueber einen AP im eigenen Haus. Mehr Pruefung
//   bringt dort keine echte Sicherheit: die Blockadressen liegen ausserhalb des
//   DHCP-Bereichs, Missbrauch faellt auf und wird in UniFi gesperrt.
function geraetAmAnschluss(sub, client, switchNamen, apHaeuser, haus) {
  const name = sub && sub.switch_name ? String(sub.switch_name).trim().toLowerCase() : '';
  const port = sub && sub.switch_port ? String(sub.switch_port) : '';
  const portDaten = !!(name && port);
  const weg = portDaten ? 'port' : 'keiner';
  if (!client) return { ok: true, weg };
  if (client.is_wired === false) {
    const haeuser = apHaeuser ? apHaeuser.get(String(client.ap_mac || '').toLowerCase()) : undefined;
    if (!haeuser || !haeuser.has(Number(haus))) {
      return { ok: false, code: 'fremder_ap', grund: `Per WLAN geht das nur über einen Access Point in Rosenweg ${haus}.` };
    }
    return { ok: true, weg };
  }
  if (client.sw_mac && client.sw_port != null) {
    const amEigenenPort = portDaten && String(client.sw_port) === port
      && switchNamen && switchNamen.get(String(client.sw_mac).toLowerCase()) === name;
    if (!amEigenenPort) {
      return { ok: false, code: 'andere_dose', grund: 'Das Gerät hängt gerade an einer anderen Netzwerkdose. Reservieren geht nur für Geräte deiner Wohnung.' };
    }
  }
  return { ok: true, weg };
}

// Ist die Adresse oder die MAC schon anderweitig vergeben? Ein Geraet, das
// seine Adresse fest eingestellt hat und sie gerade benutzt, darf sie fuer
// sich reservieren — belegt ist sie nur durch ein ANDERES Geraet
// (Stefan 14.12.2026: WAN3 und Juro-Knoten in 9.2OG.3/9.EG.3).
//   stas:  UniFi stat/sta  ({mac, ip})
//   users: UniFi rest/user ({mac, use_fixedip, fixed_ip})
// Liefert null oder den Grund fuer die Ablehnung.
function belegtDurchAnderes(stas, users, ip, mac) {
  const m = String(mac || '').toLowerCase();
  const gleich = x => String(x.mac || '').toLowerCase() === m;
  if ((stas || []).some(c => String(c.ip) === ip && !gleich(c))) return 'Die Adresse wird gerade von einem anderen Gerät benutzt';
  if ((users || []).some(u => u.use_fixedip && String(u.fixed_ip) === ip && !gleich(u))) return 'Die Adresse ist schon reserviert';
  const andere = (users || []).find(u => gleich(u) && u.use_fixedip && u.fixed_ip && String(u.fixed_ip) !== ip);
  if (andere) return `Diese MAC hat schon eine Reservierung (${andere.fixed_ip})`;
  return null;
}

// Anzeige einer Adresse im Block (Seite «Mein Zugang» und App): ein reserviertes
// Geraet, das gerade laeuft, hat quelle 'client' UND reserviert — auch das ist
// «belegt (reserviert)», sonst steht «belegt» neben dem Knopf «lösen».
function statusText(x) {
  if (!x) return '';
  if (x.technik) return 'reserviert';
  if (!x.belegt) return 'frei';
  return x.reserviert || x.quelle === 'reservierung' ? 'belegt (reserviert)' : 'belegt';
}

// «1 Gerät», «4 Geräte» (statt «4 Gerät(e)»).
function geraeteText(n) { return Number(n) === 1 ? '1 Gerät' : `${Number(n) || 0} Geräte`; }

module.exports = { statusText, geraeteText, fremdeReservierungen, belegtDurchAnderes, apHaeuserAusGruppen, geraetAmAnschluss, belegungBerechnen, blockBerechnen, hausVlan, ipImBlock, reservierungsFehler, ROLLEN, EINHEIT_MIN, EINHEIT_MAX };
