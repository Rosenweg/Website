// Rosenweg-Access-Points (OpenWrt): Anmeldung der Geräte und ihre Vorgabe.
//
// Ein Access Point sendet «Rosenweg» mit einem Passwort pro VLAN (PPSK), entweder
//   «tunnel»   – ausserhalb der Siedlung, als Sondergerät am wg-control (ein Tunnel in alle
//                Client-Netze), oder
//   «siedlung» – in der Siedlung an einem Anschluss, der die VLANs getaggt führt.
// Auf dem Gerät baut `rosenweg-ap-einrichten` (wg-control/testrouter/) die Einstellungen aus
// einer Vorgabe; diese Datei hier liefert genau diese Vorgabe.
//
// Ablauf (routes/accesspoints.js):
//   1. Technik legt den Access Point an und bekommt einen Einmal-Code (30 Minuten gültig).
//   2. Das Gerät meldet sich mit dem Code an. Im Tunnelbetrieb schickt es seinen ÖFFENTLICHEN
//      WireGuard-Schlüssel mit; der private entsteht auf dem Gerät und verlässt es nie.
//   3. Die Antwort enthält ein Geräte-Token (rw_ap_…) und die Vorgabe.
//   4. Mit dem Token holt das Gerät die Vorgabe regelmässig neu (geänderte Passwörter).
//
// Gespeichert werden von Code und Token nur SHA-256-Werte. Ein Geräte-Token gibt Zugriff auf
// ALLE WLAN-Passwörter der Siedlung: es ist pro Gerät sperrbar, und Anmeldung, Sperren und jede
// geänderte Auslieferung stehen im Protokoll (admin_protokoll, Bereich 'isp').
const crypto = require('crypto');

const CODE_GUELTIG_MS = 30 * 60 * 1000;
const TOKEN_PRAEFIX = 'rw_ap_';
// Ohne 0/O, 1/I/L: der Code wird von Hand abgetippt.
const CODE_ZEICHEN = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MODI = ['tunnel', 'siedlung'];
const SSID = 'Rosenweg';
const SCHLUESSEL_DATEI = '/etc/rosenweg/tunnel.key';

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// ── Fester Name und feste Adresse (Entscheid Stefan 14.12.2026) ──────────────────────────
// Jeder Access Point heisst <label>.ap.rosenweg4303.ch (öffentlich bei Cloudflare, A + AAAA)
// und hat im VLAN 9 (RK-Clients) eine feste Adresse aus 100.64.9.150–199. Die IPv6-Adresse
// steht parallel dazu im /64 des VLANs: .151 -> <präfix>::151.
const DNS_ZONE = 'ap.rosenweg4303.ch';
const VERWALTUNG = {
  vlan: 9,
  netz4: '100.64.9',
  von: 150,
  bis: 199,
  gateway: '100.64.9.1',
  praefix6: process.env.AP_VERWALTUNG_PRAEFIX6 || '2a02:16a:1400:12::',
};
// Abbilder: Releases «testrouter-<datum>-<commit>» für dieses Gerät (andere Modelle bekommen keins).
// Tunnelnetz von wg-control (192.168.2.1 = VXLAN-Gegenstelle): das Einzige, was ein AP in den Tunnel leitet.
const TUNNEL_NETZ = '192.168.2.0/24';
const ABBILD_BOARD = 'tplink,tl-wr902ac-v3';
const ABBILD_MUSTER = /^testrouter-\d{8}-[0-9a-f]{7,40}$/;

/** DNS-Label aus dem Namen: klein, nur a-z 0-9 -, höchstens 40 Zeichen. */
function dnsLabel(name) {
  const l = String(name || '').toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return l || null;
}
/** Eindeutiger Name: bei Gleichheit mit einem anderen Access Point kommt die Nummer dazu. */
function dnsNameFuer(zeile, andere) {
  const label = dnsLabel(zeile.name) || `ap-${zeile.id}`;
  const vergeben = new Set((andere || []).filter((a) => a.id !== zeile.id).map((a) => a.dns_name).filter(Boolean));
  const name = `${label}.${DNS_ZONE}`;
  return vergeben.has(name) ? `${label}-${zeile.id}.${DNS_ZONE}` : name;
}
/**
 * Die erste freie Endziffer im Block. belegt: Adressen, die gerade jemand hat oder die fest
 * vergeben sind (UniFi, Reservierungen); andere: die übrigen Access Points. -> Zahl oder null.
 */
function freieEndziffer(belegt, andere) {
  const weg = new Set();
  for (const ip of belegt || []) { const m = /^100\.64\.9\.(\d+)$/.exec(String(ip)); if (m) weg.add(Number(m[1])); }
  for (const a of andere || []) if (Number.isInteger(a.verwaltung_ip)) weg.add(a.verwaltung_ip);
  for (let n = VERWALTUNG.von; n <= VERWALTUNG.bis; n++) if (!weg.has(n)) return n;
  return null;
}
/** Feld «verwaltung» der Vorgabe, oder null ohne Adresse. */
function verwaltungBauen(zeile, praefix6) {
  const n = zeile?.verwaltung_ip;
  if (!Number.isInteger(n) || n < VERWALTUNG.von || n > VERWALTUNG.bis || !zeile.dns_name) return null;
  return {
    vlan: VERWALTUNG.vlan,
    adresse: `${VERWALTUNG.netz4}.${n}/24`,
    gateway: VERWALTUNG.gateway,
    adresse6: `${praefix6 || VERWALTUNG.praefix6}${n}/64`,
    name: zeile.dns_name,
  };
}

/**
 * Welches Abbild soll ein Access Point haben? -> {kennung, url, sha256, groesse, nachts} oder null.
 *   releases   [{kennung, url, sha256, groesse, datum}] neueste zuerst (nur vollständige)
 *   freigaben  Set der Kennungen, mit denen ein Vorkoster 24 h ohne Unterbruch lief
 * Vorkoster bekommen das neueste, alle anderen das neueste freigegebene. «halten» heisst: nichts,
 * ausser Technik hat «jetzt aktualisieren» gedrückt. Nachts (03–05 Uhr) gilt immer, ausser bei «jetzt».
 */
// Freigabe: Vorkoster meldet ein Abbild 24 h lang, ohne Lücke über 2 h zwischen zwei Abgleichen.
const FREIGABE_STABIL_MS = 24 * 3600 * 1000;
const FREIGABE_LUECKE_MS = 2 * 3600 * 1000;

/** Erste vier Gruppen einer globalen IPv6-Adresse als «a:b:c:d::», sonst null. */
function praefix64(adresse) {
  const a = String(adresse || '').trim().toLowerCase().split('/')[0];
  if (!/^[0-9a-f:]+$/.test(a) || !/^[23]/.test(a)) return null;
  const [links, rechts] = a.split('::');
  const l = links ? links.split(':') : [];
  const r = rechts !== undefined ? (rechts ? rechts.split(':') : []) : [];
  if (rechts === undefined && l.length !== 8) return null;
  const voll = [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill('0'), ...r];
  if (voll.length !== 8 || voll.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return voll.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::';
}

/**
 * IPv6-Präfix von VLAN 9 vom UniFi-Gateway selbst (stat/device, network_table[].ipv6_subnets).
 * VLAN 9 holt es per Präfix-Delegation, es kann wechseln. Nicht aus Client-Adressen: die kann
 * jeder Client selbst wählen. Nur ein /64 mit globaler Adresse gilt, sonst null.
 */
function praefix6AusGateway(geraete) {
  for (const g of geraete || []) {
    for (const n of g.network_table || []) {
      if (Number(n.vlan) !== VERWALTUNG.vlan || !String(n.ip_subnet || '').startsWith(VERWALTUNG.netz4 + '.')) continue;
      for (const s of n.ipv6_subnets || []) {
        if (!/\/64$/.test(String(s))) continue;
        const p = praefix64(s);
        if (p) return p;
      }
    }
  }
  return null;
}

/**
 * MAC, auf die die feste Adresse des APs in UniFi reserviert wird. Nur wenn beides passt:
 * UniFi sieht an der Adresse genau diese MAC, und wg-control hat sie in VLAN 9 im Tunnel
 * dieses APs gelernt. So wird nie ein fremdes Gerät reserviert, das gerade die Adresse hat.
 */
function reservierungsMac(zeile, sta, l2) {
  const v = Number.isInteger(zeile?.verwaltung_ip) ? `${VERWALTUNG.netz4}.${zeile.verwaltung_ip}` : null;
  if (!v || !zeile.wg_peer_id) return null;
  const an = (sta || []).filter((c) => c.ip === v).map((c) => String(c.mac || '').toLowerCase());
  if (an.length !== 1) return null;
  const imTunnel = (l2 || []).some((g) => String(g.mac).toLowerCase() === an[0] && Number(g.vlan) === VERWALTUNG.vlan && g.peer_id === zeile.wg_peer_id);
  return imTunnel && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(an[0]) ? an[0] : null;
}

function abbildWahl(zeile, releases, freigaben) {
  if (!zeile || zeile.board !== ABBILD_BOARD) return null;
  const liste = (releases || []).filter((r) => ABBILD_MUSTER.test(r.kennung) && /^[0-9a-f]{64}$/.test(r.sha256 || ''));
  const jetzt = Boolean(zeile.update_jetzt);
  if (zeile.update_modus === 'halten' && !jetzt) return null;
  const ziel = zeile.vorkoster ? liste[0] : liste.find((r) => freigaben?.has(r.kennung));
  if (!ziel) return null;
  return { kennung: ziel.kennung, url: ziel.url, sha256: ziel.sha256, groesse: ziel.groesse, nachts: !jetzt };
}

/** Zwei Hex-Hashes vergleichen, ohne über die Laufzeit etwas zu verraten. */
function gleich(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/** Einmal-Code «XXXX-XXXX-XXXX» (12 Zeichen aus 31, rund 59 Bit). */
function neuerCode() {
  let s = '';
  while (s.length < 12) {
    const b = crypto.randomBytes(1)[0];
    if (b < 248) s += CODE_ZEICHEN[b % CODE_ZEICHEN.length]; // 248 = 8 × 31: ohne Schieflage
  }
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

/** So, wie der Code gehasht wird: gross, ohne Striche und Leerzeichen. */
function codeNormal(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
const codeHash = (code) => hash(`ap-code:${codeNormal(code)}`);
const codeOk = (code) => codeNormal(code).length === 12;

function neuesToken() {
  return TOKEN_PRAEFIX + crypto.randomBytes(32).toString('base64url');
}
const tokenHash = (token) => hash(`ap-token:${token}`);
const istToken = (t) => typeof t === 'string' && t.startsWith(TOKEN_PRAEFIX) && t.length >= 40 && t.length <= 80;

/** Öffentlicher WireGuard-Schlüssel: 32 Byte, base64. */
const wgSchluesselOk = (k) => typeof k === 'string' && /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(k);
const nameOk = (n) => typeof n === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{1,58}[\p{L}\p{N})]$/u.test(n.trim());
const modusOk = (m) => MODI.includes(m);
const anschlussOk = (a) => typeof a === 'string' && /^[a-zA-Z0-9]{2,15}$/.test(a);

/**
 * Name des Peers bei wg-control: nur unbedenkliche Zeichen (er steht dort in der wg0.conf),
 * mit der Nummer des Access Points, damit er eindeutig bleibt.
 */
function peerName(ap) {
  const rein = String(ap.name || '').normalize('NFKD').replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, 40);
  return `Access-Point ${ap.id}${rein ? ` ${rein}` : ''}`;
}

/**
 * Die Client-Konfiguration von wg-control lesen (Text wie für `wg-quick`).
 * -> { server_schluessel, vorab_schluessel, endpunkt, port, erlaubt[], dns } oder null.
 */
function tunnelAusConf(text) {
  const wert = (name) => {
    const m = String(text || '').match(new RegExp(`^${name}\\s*=\\s*(.+)$`, 'mi'));
    return m ? m[1].trim() : null;
  };
  const server = wert('PublicKey');
  const endpunkt = wert('Endpoint');
  const m = endpunkt && endpunkt.match(/^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/);
  if (!wgSchluesselOk(server) || !m) return null;
  const erlaubt = (wert('AllowedIPs') || '').split(',').map((s) => s.trim())
    // Der Access Point leitet nur Rosenweg-Netze in den Tunnel, nie «alles» – das Internet
    // der Geräte geht über seinen eigenen Uplink.
    .filter((s) => /^[0-9.]+\/\d{1,2}$/.test(s) && s !== '0.0.0.0/0');
  const dns = (wert('DNS') || '').split(',')[0].trim();
  return {
    server_schluessel: server,
    vorab_schluessel: wert('PresharedKey') || null,
    endpunkt: m[1],
    port: Number(m[2]),
    erlaubt,
    dns: /^[0-9.]+$/.test(dns) ? dns : null,
  };
}

/**
 * Netze eines Sondergeräts aus der Antwort von wg-control: [{vlan, tunnel_ip}].
 * Seit 14.12.2026 führt ein Sondergerät jedes VLAN als VXLAN (l2_vlans) und hat nur eine
 * Tunnel-Adresse; ältere Zugänge hatten je VLAN eine eigene (netze).
 */
function netzeAusPeer(peer) {
  const roh = Array.isArray(peer?.l2_vlans) && peer.l2_vlans.length
    ? peer.l2_vlans.map((vlan) => ({ ip: peer.assigned_ip, vlan }))
    : [{ ip: peer?.assigned_ip, vlan: peer?.vlan }, ...(Array.isArray(peer?.netze) ? peer.netze : [])];
  const gesehen = new Set();
  const netze = [];
  for (const n of roh) {
    const vlan = Number(n?.vlan);
    if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4094 || gesehen.has(vlan)) continue;
    if (typeof n.ip !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(n.ip)) continue;
    gesehen.add(vlan);
    netze.push({ vlan, tunnel_ip: n.ip });
  }
  return netze.sort((a, b) => a.vlan - b.vlan);
}

/**
 * Die Passwörter aus UniFi (wlanconf «Rosenweg» + networkconf) -> [{vlan, passwort, netz}].
 * Mehrere Passwörter je VLAN bleiben alle erhalten: jedes davon ist bei jemandem im Gebrauch.
 */
function ppskAusUnifi(netzconf, wlanconf) {
  const nachId = Object.fromEntries((netzconf || []).map((n) => [n._id, n]));
  const funknetz = (wlanconf || []).find((w) => w.name === SSID && w.enabled !== false);
  const liste = [];
  for (const p of funknetz?.private_preshared_keys || []) {
    const netz = nachId[p.networkconf_id];
    const vlan = Number(netz?.vlan);
    if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4094) continue;
    if (typeof p.password !== 'string' || p.password.length < 8 || p.password.length > 63) continue;
    liste.push({ vlan, passwort: p.password, netz: netz.name || null });
  }
  return liste.sort((a, b) => a.vlan - b.vlan || a.passwort.localeCompare(b.passwort));
}

/**
 * Die Vorgabe für `rosenweg-ap-einrichten`.
 *   ap    Zeile des Access Points (name, modus, netze, anschluss, tunnel)
 *   ppsk  [{vlan, passwort}] aus UniFi
 *   opts.mitVorabSchluessel  nur bei der Anmeldung: danach behält das Gerät seinen eigenen Stand
 * Im Tunnelbetrieb führt der Access Point nur VLANs, für die er eine Tunnel-Adresse hat; in der
 * Siedlung alle, für die es ein Passwort gibt.
 */
function vorgabeBauen(ap, ppsk, opts = {}) {
  const verwaltung = verwaltungBauen(ap, opts.praefix6);
  const tunnelbetrieb = ap.modus === 'tunnel';
  let netze;
  if (tunnelbetrieb) {
    netze = (ap.netze || []).map((n) => ({ vlan: n.vlan, tunnel_ip: n.tunnel_ip }));
  } else {
    netze = [...new Set(ppsk.map((p) => p.vlan))].sort((a, b) => a - b).map((vlan) => ({ vlan }));
  }
  const fuehrt = new Set(netze.map((n) => n.vlan));
  const vorgabe = {
    name: ap.name,
    modus: ap.modus,
    ssid: SSID,
    land: 'CH',
    netze,
    ppsk: ppsk.filter((p) => fuehrt.has(p.vlan)).map((p) => ({ vlan: p.vlan, passwort: p.passwort })),
  };
  if (verwaltung) vorgabe.verwaltung = verwaltung;
  if (tunnelbetrieb) {
    const t = ap.tunnel || {};
    vorgabe.tunnel = {
      schluessel_datei: SCHLUESSEL_DATEI,
      server_schluessel: t.server_schluessel,
      endpunkt: t.endpunkt,
      port: t.port,
      erlaubt: t.erlaubt,
      dns: t.dns,
      mtu: 1380,
    };
    if (opts.mitVorabSchluessel && opts.vorabSchluessel) vorgabe.tunnel.vorab_schluessel = opts.vorabSchluessel;
  } else {
    vorgabe.siedlung = { anschluss: ap.anschluss };
  }
  return vorgabe;
}

/** Fingerabdruck der Vorgabe: ändert er sich, wurde etwas Neues ausgeliefert (-> Protokoll). */
const vorgabeHash = (vorgabe) => hash(JSON.stringify(vorgabe));

/** Was die Technik-Seite von einem Access Point sieht – ohne Hashes und Schlüssel. */
function fuerListe(ap, jetzt = Date.now()) {
  const codeOffen = Boolean(ap.code_hash && ap.code_ablauf && new Date(ap.code_ablauf).getTime() > jetzt);
  return {
    id: ap.id,
    name: ap.name,
    modus: ap.modus,
    anschluss: ap.anschluss || null,
    status: ap.status,
    code_offen_bis: codeOffen ? new Date(ap.code_ablauf).toISOString() : null,
    netze: (ap.netze || []).map((n) => n.vlan),
    erstellt_von: ap.erstellt_von || null,
    erstellt_am: ap.erstellt_am || null,
    angemeldet_am: ap.angemeldet_am || null,
    letzter_abgleich_am: ap.letzter_abgleich_am || null,
    letzte_ip: ap.letzte_ip || null,
    dns_name: ap.dns_name || null,
    adresse: Number.isInteger(ap.verwaltung_ip) ? `${VERWALTUNG.netz4}.${ap.verwaltung_ip}` : null,
    abbild: ap.abbild_kennung || null,
    abbild_gemeldet_am: ap.abbild_gemeldet_am || null,
    update_modus: ap.update_modus || 'auto',
    update_jetzt: Boolean(ap.update_jetzt),
    vorkoster: Boolean(ap.vorkoster),
    reserviert: Boolean(ap.reserviert_mac),
    gesperrt_am: ap.gesperrt_am || null,
  };
}

module.exports = {
  CODE_GUELTIG_MS, TOKEN_PRAEFIX, MODI, DNS_ZONE, VERWALTUNG, ABBILD_BOARD, ABBILD_MUSTER,
  FREIGABE_STABIL_MS, FREIGABE_LUECKE_MS, TUNNEL_NETZ,
  dnsLabel, dnsNameFuer, freieEndziffer, verwaltungBauen, abbildWahl, praefix64, praefix6AusGateway, reservierungsMac,
  gleich, neuerCode, codeNormal, codeHash, codeOk, neuesToken, tokenHash, istToken,
  wgSchluesselOk, nameOk, modusOk, anschlussOk, peerName,
  tunnelAusConf, netzeAusPeer, ppskAusUnifi, vorgabeBauen, vorgabeHash, fuerListe,
};
