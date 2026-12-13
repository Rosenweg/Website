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

// Darf diese MAC ueber diesen Anschluss eine Adresse bekommen?
//   sub: { vlan, switch_name, switch_port }
//   client: UniFi stat/sta-Eintrag der MAC oder undefined (nicht verbunden)
//   switchNamen: Map mac(klein) -> Switch-Name(klein), aus stat/device
//   hausVlanWert: VLAN des Hausnetzes dieses Blocks
//   vlanEindeutig: true, wenn kein anderer Anschluss dasselbe VLAN hat
// Liefert { ok, weg } oder { ok:false, code, grund }. weg sagt dem Server,
// was ausser der DHCP-Reservierung noch zu tun ist:
//   'port'          MAC auf die Freigabeliste des eigenen Switch-Ports setzen
//   'vlan'          eigenes VLAN, nichts weiter
//   'wlan_hausnetz' WLAN-Uplink im Hausnetz, nichts weiter
//
// Warum keine Verbindungspflicht (Stefan, 13.12.2026): an der Netzwerkdose
// der Wohnung koennen mehrere Geraete haengen, ins Netz kommen aber nur MACs
// auf der Freigabeliste des Ports. Ein neues Geraet ist vor der Reservierung
// also gar nicht verbunden -- die Reservierung selbst schaltet es frei. Eine
// fremde MAC kaeme so nur an die eigene Dose, an die Switches kommt niemand
// heran (Netzwerkschraenke abgeschlossen).
const HINWEIS_ANDERE_DOSE = 'Das Gerät hängt gerade an einer anderen Netzwerkdose. Reservieren geht nur für Geräte deiner Wohnung.';
function geraetAmAnschluss(sub, client, switchNamen, hausVlanWert, vlanEindeutig) {
  const name = sub && sub.switch_name ? String(sub.switch_name).trim().toLowerCase() : '';
  const port = sub && sub.switch_port ? String(sub.switch_port) : '';
  // WLAN-Uplink ins Hausnetz (z. B. r9-clients): dort entscheidet kein Port.
  // Stefan (13.12.2026): spielt keine Rolle, weil die Blockadressen ausserhalb
  // des DHCP-Bereichs (.200-.254) liegen -- eine Reservierung nimmt niemandem
  // seine DHCP-Adresse weg, das Geraet bleibt im selben Netz. Bewusst
  // hingenommen: ein fremdes WLAN-Geraet im Hausnetz koennte so eine Adresse
  // aus diesem Block bekommen.
  if (client && client.is_wired === false && hausVlanWert != null
      && (Number(client.vlan || 0) === Number(hausVlanWert) || (client.vlan == null && client.hausnetz === true))) {
    return { ok: true, weg: 'wlan_hausnetz' };
  }
  const portDaten = !!(name && port);
  const vlanTaugt = !!(sub && sub.vlan) && Number(sub.vlan) !== Number(hausVlanWert) && !!vlanEindeutig;
  // Haengt die MAC gerade per Kabel an einem fremden Port, gehoert sie
  // offensichtlich nicht hierher.
  const amKabel = client && client.is_wired !== false && client.sw_mac && client.sw_port != null;
  const amEigenenPort = amKabel && portDaten && String(client.sw_port) === port
    && switchNamen && switchNamen.get(String(client.sw_mac).toLowerCase()) === name;
  if (portDaten) {
    if (amKabel && !amEigenenPort) return { ok: false, code: 'andere_dose', grund: HINWEIS_ANDERE_DOSE };
    return { ok: true, weg: 'port' };
  }
  if (vlanTaugt) {
    if (client && client.vlan != null && Number(client.vlan) !== Number(sub.vlan)) {
      return { ok: false, code: 'andere_dose', grund: HINWEIS_ANDERE_DOSE };
    }
    return { ok: true, weg: 'vlan' };
  }
  return { ok: false, code: 'ohne_port', grund: 'Anschluss ohne Port-Zuordnung – Technik melden' };
}

module.exports = { geraetAmAnschluss, belegungBerechnen, blockBerechnen, hausVlan, ipImBlock, reservierungsFehler, ROLLEN, EINHEIT_MIN, EINHEIT_MAX };
