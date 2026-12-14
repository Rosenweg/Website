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
    gesperrt_am: ap.gesperrt_am || null,
  };
}

module.exports = {
  CODE_GUELTIG_MS, TOKEN_PRAEFIX, MODI,
  gleich, neuerCode, codeNormal, codeHash, codeOk, neuesToken, tokenHash, istToken,
  wgSchluesselOk, nameOk, modusOk, anschlussOk, peerName,
  tunnelAusConf, netzeAusPeer, ppskAusUnifi, vorgabeBauen, vorgabeHash, fuerListe,
};
