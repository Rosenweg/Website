#!/usr/bin/env node
// Rosenweg Router-LXC API
// Lauscht auf eth1 (VLAN 3, RK-Technik) und verwaltet User-VLANs auf eth0.
//   POST   /vlans          -> {vlan, gateway, mask, dhcp_from, dhcp_to[, einheit, ausgang[, vrf]][, prefix6][, dns6]}
//                             dns6 (nur mit einheit + prefix6): IPv6-DNS, den das RA nennt – die
//                             Adresse der UDM im Hausnetz (wie bei IPv4, wo DHCP das Haus-Gateway nennt).
//                             Ein unpassender dns6 wird uebergangen (Antwort: dns6_hinweis).
//                             Ohne Einheit macht der Router selbst DNS: das RA nennt <prefix6>::1.
//                             Mit einheit (1-25) und ausgang (.n0 im eth0-Netz): VRF, snat auf
//                             ausgang. vrf = Zuteilung (v<id> gewaehltes VRF der Wohnung,
//                             a<antrag> eigenes VRF des Antrags): Geraet vrf-<vrf>; mehrere
//                             VRFs einer Einheit teilen sich die .n0. Ohne vrf: vrf-e<n>.
//                             Mit prefix6 (/64 aus 2a02:16a:1400:f000::/52):
//                             IPv6 dazu, Gateway ::1, RA/SLAAC, kein NAT (siehe «IPv6»).
//                          -> {vlan, art:'vxlan', vxlan_id, vni, port, quelle, mtu, lernen,
//                              innen ('untagged'|1-4094), unterlage:'klar', gegenstellen[ip][, flut_pps]}
//                             oder unterlage:'wireguard', transfer '100.127.N.1/24',
//                              gegenstellen[{adresse, schluessel, transfer}]
//                             VLAN ohne Gateway/DHCP/NAT auf die Bruecke br-vx<vni> zum
//                             VXLAN vx<vni> im VRF vrf-vx<vni> (siehe «VXLAN»).
//                             Idempotent: bei bereits konfiguriertem VLAN
//                             sofort 200 mit applied:false. Sonst 202 mit
//                             {job_id} — Worker laeuft im Hintergrund.
//   GET    /jobs/:id       -> Job-Status: pending|done|failed (mit result/error)
//   DELETE /vlans/:vlan    -> Cleanup ip link + dnsmasq config + nftables rules
//   GET    /vlans          -> Liste aktuelle eth0.X Interfaces
//   PUT    /vlans/:vlan/portfreigaben -> {freigaben:[{id[, oeffentlicher_port, ziel_ip], ziel_port,
//                             protokoll tcp|udp|beide, umfang gbt|internet[, ziel_ip6]}]}
//                             IPv4 (oeffentlicher_port + ziel_ip) oder ziel_ip6, eines ist Pflicht.
//                             Soll-Liste je VLAN (nur VRF-Usernetze): DNAT .n0:<oeff.> ->
//                             Geraet:<Port>, IPv6 Firewall-Oeffnung (siehe «Portfreigaben»).
//                             Atomar (nft -f), neustartfest, ersetzt die bisherige Liste.
//   GET    /vlans/:vlan/portfreigaben -> gespeicherte Soll-Liste + Anzahl Regeln
//   GET    /health         -> hostname, aktive VLANs, ipv6_eth0 (globale SLAAC-Adresse
//                             auf eth0 = Next Hop der UDM-Route fuer das /60 des Hauses,
//                             nur aus dem Rosenweg-/48), ra_schutz (MAC der UDM, deren
//                             RAs allein angenommen werden; null = Schutz noch nicht aktiv)
// Auth: Bearer-Token aus /etc/rosenweg-router-api/token (chmod 600 root).
//
// Async-Apply: dnsmasq+nft Reload kann unter Last >15s dauern. Statt den
// HTTP-Request synchron warten zu lassen (Caller-Timeout = unklarer State
// im Router), gibt POST sofort job_id zurueck. API-Caller pollt /jobs/:id.

const http = require('http');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');
const net = require('net');

const TOKEN_FILE = '/etc/rosenweg-router-api/token';
const PORT = 8080;
const LISTEN = process.env.LISTEN_IP || '0.0.0.0';

function readToken() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); }
  catch (e) { console.error('Token-Datei fehlt:', TOKEN_FILE); process.exit(1); }
}
// Nur beim Start als Dienst lesen: die Tests laden die reinen Funktionen per require.
const ALS_DIENST = require.main === module;
const TOKEN = ALS_DIENST ? readToken() : '';

function sh(cmd) {
  return execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}
// Befehl mit stdin (nft -f -): die ganze Regel-Aenderung in einer Transaktion.
function shEingabe(cmd, input) {
  return execSync(cmd, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });
}
function shTry(cmd) {
  try { return { ok: true, out: sh(cmd) }; }
  catch (e) { return { ok: false, error: e.message, stderr: (e.stderr || '').toString() }; }
}

function listVlans() {
  const out = shTry("ip -o link show | awk -F': ' '{print $2}' | grep -oE 'eth0\\.[0-9]+' | sort -u");
  if (!out.ok) return [];
  return out.out.trim().split('\n').filter(Boolean).map(s => Number(s.replace('eth0.', '')));
}

// Idempotenz-Check: ist dieses VLAN bereits voll konfiguriert?
// Wenn Interface, dnsmasq-Conf UND alle nft-Regeln existieren, kann der
// Apply uebersprungen werden — der teure systemctl restart faellt weg.
function vlanFullyConfigured(vlan) {
  const iface = `eth0.${vlan}`;
  if (!shTry(`ip link show ${iface}`).ok) return false;
  if (!fs.existsSync(`/etc/dnsmasq.d/vlan-${vlan}.conf`)) return false;
  const fwd = shTry('nft list chain inet rosenweg forward').out || '';
  if (!fwd.includes(`"${iface}"`)) return false;
  return true;
}

// ---------------------------- Neustartfest ------------------------------
// Bis 14.12.2026 lebten Weiterleitung, nft-Regeln und VLAN-Interfaces nur zur
// Laufzeit: nach einem Neustart/HA-Umzug war das Usernetz tot, die Kern-API
// zeigte weiter «deployed». Jetzt: ip_forward fest in sysctl.d, je VLAN eine
// Zustandsdatei, beim Start alles neu anwenden.
const ZUSTAND_DIR = '/etc/rosenweg-router-api/vlans';

// IPv6: forwarding=1 schaltet auf eth0 die Annahme von RAs ab (Default-Route
// und SLAAC-Adresse verfielen). accept_ra=2 nimmt RAs auch beim Weiterleiten an
// und muss VOR forwarding gesetzt sein: beim Einschalten loescht der Kernel die
// RA-Default-Routen aller Interfaces ausser denen mit accept_ra=2.
const SYSCTL_DATEI = '/etc/sysctl.d/90-usernetz-router.conf';
const SYSCTL_INHALT = 'net.ipv4.ip_forward=1\nnet.ipv6.conf.eth0.accept_ra=2\nnet.ipv6.conf.all.forwarding=1\n';
function weiterleitungEin() {
  try { fs.writeFileSync(SYSCTL_DATEI, SYSCTL_INHALT); } catch (e) { console.error('sysctl.d:', e.message); }
  const r = shTry('sysctl -q -w net.ipv4.ip_forward=1');
  const vorher = umgebungV6().router;
  shTry('sysctl -q -w net.ipv6.conf.eth0.accept_ra=2');
  shTry('sysctl -q -w net.ipv6.conf.all.forwarding=1');
  // Sicherheitsnetz: ging die Default-Route doch verloren, bis zum naechsten RA ueberbruecken.
  if (vorher && !umgebungV6().router) {
    shTry(`ip -6 route replace default via ${vorher} dev eth0 metric 2048 expires 1800`);
  }
  return r;
}

function nftGrundlage() {
  // Tabelle und Ketten anlegen, falls sie fehlen (add ist idempotent).
  shTry('nft add table inet rosenweg');
  shTry(`nft 'add chain inet rosenweg forward { type filter hook forward priority filter; policy drop; }'`);
  shTry(`nft 'add chain inet rosenweg nat_post { type nat hook postrouting priority srcnat; policy accept; }'`);
  shTry(`nft 'add chain inet rosenweg input { type filter hook input priority filter; policy accept; }'`);
}

// ------------------------- VRF je Einheit ---------------------------------
// Entscheid Stefan 14.12.2026: Usernetze verschiedener Einheiten duerfen sich
// ueberschneiden (z. B. zweimal 192.168.99.0/29). Darum bekommt jede Einheit n
// ein eigenes VRF `vrf-e<n>` (Tabelle 1000+n), analog docs/usernetze-r9-crs309.md.
//   Hinweg:  eth0.<vlan> (im VRF) -> Default der VRF-Tabelle ueber das Haus-
//            Gateway auf eth0 -> snat auf die .n0 der Einheit (Zusatzadresse
//            auf eth0; die eigene .9 bleibt primaer und Quelle des CT).
//   Rueckweg: Antworten kommen an .n0. Hook-Reihenfolge prerouting:
//            raw (-300): ct zone n setzen (iif eth0.<vlan> bzw. daddr .n0)
//            conntrack (-200): findet die Verbindung in Zone n
//            mangle (-150): Hinweg (iif eth0.<vlan>) schreibt die Marke des VRF in
//                           die Verbindung; Rueckweg (iif eth0, Zone n) holt sie
//                           als meta mark von dort
//            dstnat (-100): Rueckuebersetzung .n0 -> Usernetz-Adresse
//            Routing: ip rule fwmark <Marke> -> Tabelle des VRF -> eth0.<vlan>
//   Zonen trennen die Conntrack-Eintraege gleicher Adressen verschiedener
//   Einheiten. DHCP: je VRF-VLAN eine eigene dnsmasq-Instanz nur fuer DHCP
//   (port=0, an eth0.<vlan> gebunden), DNS (Option 6) = Haus-Gateway.
// Ohne einheit bleibt alles wie bisher (Haupttabelle, masquerade auf .9).
const EINHEIT_MIN = 1;
const EINHEIT_MAX = 25;
const VRF_TABELLE_BASIS = 1000;
const REGEL_PREF_BASIS = 900;   // ip rule fwmark n: Prioritaet 900+n (vor main 32766)
// VRF je Zuteilung (Entscheid Stefan 16.12.2026, hier umgesetzt 24.12.2026): die
// Bewohner waehlen je Antrag ein VRF (v<id>), ohne Wahl bekommt der Antrag ein
// eigenes (a<antrag>) - gleiche Namen wie auf der CRS309 (api/lib/usernetz-routeros.js).
// Alle VRFs einer Wohnung gehen ueber dieselbe .n0 hinaus. Tabelle und Marke je VRF
// liegen ueber dem Bereich der VXLAN-Tabellen (2000 + VNI, VNI bis 16777215).
// Was diese router-api kann; die Kern-API fragt es ueber GET /health ab, BEVOR sie etwas
// aendert (eine aeltere router-api wuerde unbekannte Felder still uebergehen).
const FAEHIGKEITEN = ['vrf-je-zuteilung', 'dns6', 'pf-nur-ipv6'];
const VRF_NAME_RE = /^([va])([1-9]\d{0,7})$/;
const VRF_TABELLE_V = 100000000;   // v<id>  -> 100000000 + id
const VRF_TABELLE_A = 200000000;   // a<nr>  -> 200000000 + nr
const VRF_REGEL_PREF = 890;        // ip rule fwmark <Marke> lookup <Tabelle>, alle VRFs je Zuteilung
const DNSMASQ_VRF_DIR = '/etc/dnsmasq-usernetz';
const DNSMASQ_VRF_UNIT = '/etc/systemd/system/dnsmasq-usernetz@.service';

function ipZuZahl(ip) { return ip.split('.').reduce((n, o) => n * 256 + Number(o), 0); }
function zahlZuIp(n) { return [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.'); }
function netzVon(ip, maske) {
  const groesse = 2 ** (32 - maske);
  const start = Math.floor(ipZuZahl(ip) / groesse) * groesse;
  return { netz: zahlZuIp(start), maske, start, ende: start + groesse - 1, cidr: `${zahlZuIp(start)}/${maske}` };
}
function imNetz(ip, n) { const z = ipZuZahl(ip); return z >= n.start && z <= n.ende; }
function ueberschneiden(a, b) { return !(a.ende < b.start || a.start > b.ende); }

// Eingaben streng pruefen; sie landen in Shell-Befehlen, nft-Regeln und dnsmasq.
// Rueckgabe: normalisierte Parameter. Wirft bei jedem Fehler.
function eingabenPruefen(j) {
  j = j || {};
  if (j.art === 'vxlan') return vxlanEingabenPruefen(j);
  if (j.art !== undefined && j.art !== null && j.art !== '' && j.art !== 'vlan') throw new Error("art muss 'vlan' oder 'vxlan' sein");
  const vlan = Number(j.vlan);
  if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4094) throw new Error('vlan invalid');
  for (const k of ['gateway', 'dhcp_from', 'dhcp_to']) {
    if (typeof j[k] !== 'string' || !net.isIPv4(j[k])) throw new Error(`${k} ist keine IPv4-Adresse`);
  }
  const mask = Number(j.mask);
  if (j.mask === null || j.mask === '' || !Number.isInteger(mask) || mask < 8 || mask > 30) throw new Error('mask muss eine Praefixlaenge 8-30 sein');
  const leer = (x) => x === undefined || x === null || x === '';
  const v6 = leer(j.prefix6) ? {} : { prefix6: prefix6Pruefen(j.prefix6) };
  const p = { vlan, gateway: j.gateway, mask, dhcp_from: j.dhcp_from, dhcp_to: j.dhcp_to };
  if (leer(j.einheit)) {
    if (!leer(j.ausgang)) throw new Error('ausgang nur zusammen mit einheit');
    if (!leer(j.vrf)) throw new Error('vrf nur zusammen mit einheit');
    // dns6 ohne Einheit wird uebergangen (der Router ist selbst der DNS), siehe dns6Hinweis
    return { ...p, ...v6 };
  }
  const einheit = Number(j.einheit);
  if (!Number.isInteger(einheit) || einheit < EINHEIT_MIN || einheit > EINHEIT_MAX || String(j.einheit).trim() !== String(einheit)) {
    throw new Error(`einheit muss eine ganze Zahl ${EINHEIT_MIN}-${EINHEIT_MAX} sein`);
  }
  if (typeof j.ausgang !== 'string' || !net.isIPv4(j.ausgang)) throw new Error('ausgang ist keine IPv4-Adresse');
  if (Number(j.ausgang.split('.')[3]) !== einheit * 10) throw new Error(`ausgang muss die .${einheit * 10} der Einheit ${einheit} sein`);
  // Usernetz in sich stimmig: Gateway und DHCP-Bereich im Netz, Gateway nicht Netz/Broadcast.
  const un = netzVon(p.gateway, mask);
  const gz = ipZuZahl(p.gateway);
  if (gz === un.start || gz === un.ende) throw new Error('gateway ist Netz- oder Broadcastadresse');
  if (!imNetz(p.dhcp_from, un) || !imNetz(p.dhcp_to, un)) throw new Error('DHCP-Bereich liegt nicht im Usernetz');
  // vrf: Name der Zuteilung. Ohne Angabe (aeltere Kern-API) das VRF der Einheit wie bisher.
  let vrf = {};
  if (!leer(j.vrf)) {
    if (typeof j.vrf !== 'string' || !VRF_NAME_RE.test(j.vrf)) throw new Error('vrf muss v<Nummer> oder a<Nummer> sein');
    vrf = { vrf: j.vrf };
  }
  // dns6 (UDM im Hausnetz) ist eine Zugabe: ein fehlender oder unpassender Wert bricht
  // das Einrichten nicht ab, das Netz kommt dann ohne IPv6-DNS (dns6Hinweis sagt warum).
  let dns6 = {};
  if (!leer(j.dns6) && v6.prefix6) { try { dns6 = { dns6: dns6Pruefen(j.dns6) }; } catch {} }
  return { ...p, einheit, ausgang: j.ausgang, ...vrf, ...v6, ...dns6 };
}

// Warum ein mitgegebener dns6 nicht angekuendigt wird (null = wird angekuendigt oder keiner verlangt).
function dns6Hinweis(j, p) {
  const leer = (x) => x === undefined || x === null || x === '';
  if (!j || leer(j.dns6) || (p && p.dns6)) return null;
  if (!p || !p.prefix6) return 'dns6 uebergangen: Usernetz ohne IPv6';
  if (p.einheit === undefined) return 'dns6 uebergangen: ohne Einheit ist der Router selbst der IPv6-DNS';
  try { dns6Pruefen(j.dns6); } catch (e) { return `dns6 uebergangen: ${e.message}`; }
  return null;
}

// eth0 auslesen: primaere Adresse (nicht secondary) und Default-Gateway auf eth0.
//   addrOut: `ip -4 -o addr show dev eth0`, routeOut: `ip -4 route show default`
function eth0Parsen(addrOut, routeOut) {
  let adresse = null, maske = null;
  for (const z of String(addrOut || '').split('\n')) {
    const m = /\binet (\d+\.\d+\.\d+\.\d+)\/(\d+)/.exec(z);
    if (m && !/\bsecondary\b/.test(z)) { adresse = m[1]; maske = Number(m[2]); break; }
  }
  if (!adresse) throw new Error('eth0 hat keine IPv4-Adresse');
  let gateway = null;
  for (const z of String(routeOut || '').split('\n')) {
    const m = /^default via (\d+\.\d+\.\d+\.\d+) dev eth0\b/.exec(z.trim());
    if (m) { gateway = m[1]; break; }
  }
  if (!gateway) throw new Error('keine Default-Route ueber eth0 (Haus-Gateway unbekannt)');
  const n = netzVon(adresse, maske);
  if (!imNetz(gateway, n)) throw new Error(`Haus-Gateway ${gateway} liegt nicht im eth0-Netz ${n.cidr}`);
  return { adresse, maske, netz: n.cidr, gateway };
}

// Passt eine VRF-Anfrage zur Umgebung? umg = eth0Parsen(...) + vlansDerEinheit
// (andere VLANs derselben Einheit aus den Zustandsdateien: [{vlan, gateway, mask}]).
function vrfPruefen(p, umg) {
  const eth0 = netzVon(umg.adresse, umg.maske);
  if (!imNetz(p.ausgang, eth0)) throw new Error(`ausgang ${p.ausgang} liegt nicht im eth0-Netz ${eth0.cidr}`);
  if (p.ausgang === umg.adresse) throw new Error('ausgang darf nicht die eigene Adresse des Routers sein');
  if (p.ausgang === umg.gateway) throw new Error('ausgang darf nicht das Haus-Gateway sein');
  const un = netzVon(p.gateway, p.mask);
  if (ueberschneiden(un, eth0)) throw new Error(`Usernetz ${un.cidr} ueberschneidet das Hausnetz ${eth0.cidr}`);
  for (const a of umg.vlansDerEinheit || []) {
    if (Number(a.vlan) === p.vlan) continue;
    if (ueberschneiden(un, netzVon(a.gateway, Number(a.mask)))) {
      throw new Error(`Usernetz ${un.cidr} ueberschneidet VLAN ${a.vlan} derselben Einheit ${p.einheit}`);
    }
  }
}

// ------------------------------- IPv6 ---------------------------------------
// Entscheid Stefan 14.12.2026: Usernetze bekommen IPv6 gleichzeitig mit IPv4.
// Die Kern-API vergibt je Usernetz ein /64 aus dem /60 des Hauses
// (2a02:16a:1400:f<hh><i>::/64, api/lib/usernetz-ipv6.js); die UDM routet das
// /60 statisch an die globale eth0-Adresse dieses CT (GET /health ipv6_eth0).
//   Gateway ::1 auf eth0.<vlan>, RA/SLAAC ueber dnsmasq (enable-ra, ra-only).
//   Kein NAT: Rueckweg kommt ueber eth0 an. Ohne Einheit liegt das /64 in main;
//   mit Einheit im VRF -> `ip -6 rule iif eth0 to <p>/64 lookup 1000+n`, die
//   VRF-Tabelle hat default via <RA-Router fe80::> dev eth0 + unreachable.
//   nft: raus erlaubt, rein nur established/related + ICMPv6-Fehlermeldungen (kein Echo)
//   (Abbild der UDM: «rein nur established»). nat_post nimmt IPv6 aus
//   f000::/52 vor jedem masquerade aus (masquerade in inet gilt auch fuer IPv6).
const V6_BEREICH = '2a02:16a:1400:f000::/52';

// Gleiche Regel wie api/lib/usernetz-ipv6.js praefix64Pruefen (Test prueft das).
function prefix6Pruefen(text) {
  const m = /^([0-9a-fA-F:]{2,39})\/64$/.exec(String(text || '').trim());
  if (!m || !net.isIPv6(m[1])) throw new Error('prefix6 ist kein IPv6-/64');
  const s = m[1].toLowerCase();
  const [l, r] = s.includes('::') ? s.split('::') : [s, null];
  const ll = l ? l.split(':') : [], rr = r ? r.split(':') : [];
  const h = [...ll, ...Array(r === null ? 0 : 8 - ll.length - rr.length).fill('0'), ...rr].map(x => parseInt(x, 16));
  if (h.length !== 8 || h[0] !== 0x2a02 || h[1] !== 0x016a || h[2] !== 0x1400 || (h[3] & 0xf000) !== 0xf000) {
    throw new Error(`prefix6 liegt nicht in ${V6_BEREICH}`);
  }
  if (h[4] || h[5] || h[6] || h[7]) throw new Error('prefix6: Host-Teil muss 0 sein');
  return `2a02:16a:1400:${h[3].toString(16)}::/64`;
}
function gateway6(prefix6) { return prefix6.replace(/::\/64$/, '::1'); }

// IPv6-DNS fuer das RA eines Usernetzes im VRF: globale Adresse im Rosenweg-/48,
// nicht aus dem Usernetz-Bereich (dort antwortet im VRF niemand auf DNS). Nur
// Hex-Ziffern und Doppelpunkte: der Wert kommt in die dnsmasq-Konfiguration.
function dns6Pruefen(text) {
  const a = String(text || '').trim().toLowerCase();
  if (!/^[0-9a-f:]{3,39}$/.test(a) || !net.isIPv6(a)) throw new Error('dns6 ist keine IPv6-Adresse');
  const h = v6Hextets(a);
  if (!h || h[0] !== 0x2a02 || h[1] !== 0x016a || h[2] !== 0x1400) throw new Error('dns6 liegt nicht im Rosenweg-Netz 2a02:16a:1400::/48');
  if ((h[3] & 0xf000) === 0xf000) throw new Error(`dns6 liegt im Usernetz-Bereich ${V6_BEREICH}`);
  if (h.slice(4).every(x => x === 0)) throw new Error('dns6 ist eine Netzadresse');
  return a;
}

// Welchen IPv6-DNS das RA eines Usernetzes nennt (null = keinen). Reine Funktion,
// damit Antwort und Konfiguration nie auseinanderlaufen.
function angekuendigterDns6(p) {
  if (!p || !p.prefix6) return null;
  if (p.einheit === undefined || p.einheit === null) return gateway6(p.prefix6);
  return p.dns6 || null;
}

function v6Hextets(a) {
  const s = String(a || '').toLowerCase();
  if (!net.isIPv6(s)) return null;
  const [l, r] = s.includes('::') ? s.split('::') : [s, null];
  const ll = l ? l.split(':') : [], rr = r ? r.split(':') : [];
  return [...ll, ...Array(r === null ? 0 : 8 - ll.length - rr.length).fill('0'), ...rr].map(x => parseInt(x, 16));
}

// eth0 IPv6 auslesen. addrOut: `ip -6 -o addr show dev eth0 scope global`,
// routeOut: `ip -6 route show default` (main). adresse = globale, stabile
// Adresse (nicht temporary/deprecated/tentative) aus dem Rosenweg-/48, nicht aus
// f000::/52; router = Link-Local des RA-Routers (UDM) auf eth0. Beides null, wenn
// unbekannt. Schutz gegen fremde RAs im Haus-Client-VLAN: mit udmMac (MAC des
// IPv4-Gateways) zaehlt nur ein Router, dessen Nachbareintrag (neighOut:
// `ip -6 neigh show dev eth0`) diese MAC hat oder dessen fe80 die EUI-64 der MAC
// ist; sonst router = null. Ohne udmMac (noch nie ermittelt): erster Router.
const V6_HAUS = [0x2a02, 0x016a, 0x1400];   // 2a02:16a:1400::/48 (Init7, Rosenweg)
function eth0V6Parsen(addrOut, routeOut, { neighOut = '', udmMac = null } = {}) {
  let adresse = null;
  for (const z of String(addrOut || '').split('\n')) {
    const m = /\binet6 ([0-9a-f:]+)\/\d+ scope global\b/.exec(z);
    if (!m || /\b(temporary|deprecated|tentative|dadfailed)\b/.test(z)) continue;
    const h = v6Hextets(m[1]);
    if (!h || h[0] !== V6_HAUS[0] || h[1] !== V6_HAUS[1] || h[2] !== V6_HAUS[2]) continue;
    if ((h[3] & 0xf000) === 0xf000) continue;
    adresse = m[1]; break;
  }
  const kandidaten = [];
  for (const z of String(routeOut || '').split('\n')) {
    const re = /\bvia (fe80:[0-9a-f:]+) dev eth0\b/g;
    let m;
    while ((m = re.exec(z))) if (net.isIPv6(m[1]) && !kandidaten.includes(m[1])) kandidaten.push(m[1]);
  }
  let router = null;
  if (!udmMac) router = kandidaten[0] || null;
  else {
    const eui = v6Hextets(eui64LinkLocal(udmMac));
    const nachbarMac = {};
    for (const z of String(neighOut || '').split('\n')) {
      const m = /^(fe80:[0-9a-f:]+)\s.*\blladdr ([0-9a-f:]{17})\b/i.exec(z.trim());
      if (m) nachbarMac[m[1].toLowerCase()] = m[2].toLowerCase();
    }
    router = kandidaten.find(k => nachbarMac[k] === udmMac
      || (!nachbarMac[k] && JSON.stringify(v6Hextets(k)) === JSON.stringify(eui))) || null;
  }
  return { adresse, router };
}

// ---------------------- RA nur von der UDM ------------------------------------
// Im Haus-Client-VLAN koennen andere Geraete Router Advertisements senden. Der CT
// soll nur die der UDM annehmen (Default-Route, SLAAC-Adresse = Next Hop der
// UDM-Route). Vertrauensanker ist die MAC des IPv4-Gateways auf eth0 (ARP):
// diesem Geraet vertraut der CT fuer IPv4 ohnehin. nft input verwirft auf eth0
// RAs und Redirects mit anderer Absender-MAC, bevor der Kernel sie verarbeitet.
// Die MAC wird gespeichert (Neustart ohne ARP-Antwort: gespeicherte gilt) und bei
// jedem Start, Provisioning und alle 5 Minuten aus ARP nachgefuehrt.
const UDM_MAC_DATEI = '/etc/rosenweg-router-api/udm-mac';
const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
function macPruefen(mac) {
  const m = String(mac || '').trim().toLowerCase();
  if (!MAC_RE.test(m) || m === '00:00:00:00:00:00' || (parseInt(m.slice(0, 2), 16) & 1)) return null;
  return m;
}
// `ip -4 neigh show <gw> dev eth0` -> MAC oder null (FAILED/INCOMPLETE: null)
function macParsen(neighOut) {
  for (const z of String(neighOut || '').split('\n')) {
    const m = /\blladdr ([0-9a-fA-F:]{17})\b/.exec(z);
    if (m && !/\b(FAILED|INCOMPLETE)\b/.test(z)) return macPruefen(m[1]);
  }
  return null;
}
function eui64LinkLocal(mac) {
  const b = mac.split(':').map(x => parseInt(x, 16));
  b[0] ^= 2;
  const h = [b[0] << 8 | b[1], b[2] << 8 | 0xff, 0xfe00 | b[3], b[4] << 8 | b[5]];
  return `fe80::${h.map(x => x.toString(16)).join(':')}`;
}
function raSchutzTag(mac) { return `ra-nur-udm ${mac}`; }
// Reine Funktion; Ersatzskript: lib/usernetz-vrf.js raSchutzSkriptBefehle (Test).
function raSchutzBefehle(mac) {
  const m = macPruefen(mac);
  if (!m) return [];
  return [nftRegel('nft_ra_nur_udm', 'input', `iifname "eth0" icmpv6 type { nd-router-advert, nd-redirect } ether saddr != ${m} drop`, raSchutzTag(m))];
}
function udmMacLesen() { try { return macPruefen(fs.readFileSync(UDM_MAC_DATEI, 'utf8')); } catch { return null; } }

// RA-Schutz anwenden. Rueckgabe: MAC oder null (dann kein Filter, Warnung).
function raSchutz() {
  let gw = null;
  try { gw = umgebungErmitteln().gateway; } catch {}
  let mac = null;
  if (gw) {
    shTry(`ping -c1 -W1 ${gw}`);   // ARP-Eintrag auffrischen; Antwort egal
    mac = macParsen(shTry(`ip -4 neigh show ${gw} dev eth0`).out);
  }
  const gespeichert = udmMacLesen();
  if (!mac) mac = gespeichert;
  if (!mac) { console.error('router-api: MAC des Haus-Gateways unbekannt, RA-Schutz noch nicht aktiv'); return null; }
  if (mac !== gespeichert) {
    try { fs.mkdirSync('/etc/rosenweg-router-api', { recursive: true }); fs.writeFileSync(UDM_MAC_DATEI, mac + '\n', { mode: 0o600 }); }
    catch (e) { console.error('udm-mac:', e.message); }
    if (gespeichert) console.log(`router-api: MAC des Haus-Gateways ${gespeichert} -> ${mac}`);
  }
  nftGrundlage();
  // Regeln fuer eine alte MAC entfernen, eigene setzen
  const listing = shTry('nft -a list chain inet rosenweg input').out || '';
  for (const z of listing.split('\n')) {
    const h = /# handle (\d+)\s*$/.exec(z);
    if (h && z.includes('comment "ra-nur-udm ') && !z.includes(`comment "${raSchutzTag(mac)}"`)) {
      shTry(`nft delete rule inet rosenweg input handle ${h[1]}`);
    }
  }
  befehleAusfuehren(raSchutzBefehle(mac), []);
  // Default-Routen, die vor dem Filter aus fremden RAs entstanden, sofort entfernen
  // (nur wenn die Route der UDM selbst erkannt ist, sonst nichts anfassen).
  const routen = shTry('ip -6 route show default').out || '';
  const udm = eth0V6Parsen('', routen, { neighOut: shTry('ip -6 neigh show dev eth0').out, udmMac: mac }).router;
  if (udm) {
    for (const k of new Set([...routen.matchAll(/\bvia (fe80:[0-9a-f:]+) dev eth0\b/g)].map(m => m[1]))) {
      if (k !== udm && net.isIPv6(k)) shTry(`ip -6 route del default via ${k} dev eth0`);
    }
  }
  return mac;
}

function v6Suchtexte(vlan) { return [`comment "un-${vlan}-zone6"`, `comment "un-${vlan}-fwd6-`, `comment "un-${vlan}-quelle6"`]; }

// Reine Funktion: IPv6-Befehle fuer ein VLAN (nach den IPv4-Befehlen ausfuehren).
// umg6: eth0V6Parsen(...); mit Einheit ist umg6.router Pflicht.
function v6Befehle(p, umg6) {
  if (!p || !p.prefix6) return [];
  const v = p.vlan, iface = `eth0.${v}`, mitVrf = p.einheit !== undefined;
  const b = [
    { schritt: 'ip6_addr', cmd: `ip -6 addr replace ${gateway6(p.prefix6)}/64 dev ${iface}`, fatal: true },
    // vor jedem masquerade/snat: IPv6 der Usernetze nie uebersetzen
    nftRegel('nft_kein_nat6', 'nat_post', `oifname "eth0" ip6 saddr ${V6_BEREICH} accept`, 'usernetz6-kein-nat', { einfuegen: true }),
    // Quellenpruefung (vor VRF/Conntrack): aus dem Usernetz nur das eigene /64,
    // Link-Local und :: (DAD). Faengt auch gefaelschte Quellen aus einem anderen
    // Usernetz derselben Einheit ab (forward sieht dort das VRF-Geraet).
    { schritt: 'nft_raw_pre', cmd: `nft 'add chain inet rosenweg raw_pre { type filter hook prerouting priority raw; policy accept; }'`, fatal: true },
    nftRegel('nft_quelle6', 'raw_pre', `iifname "${iface}" ip6 saddr != { ${p.prefix6}, fe80::/10, ::/128 } drop`, `un-${v}-quelle6`),
  ];
  let ein = `iifname "${iface}"`;
  if (mitVrf) {
    if (!umg6 || !umg6.router) throw new Error('keine IPv6-Default-Route ueber eth0 (RA der UDM fehlt)');
    const { vrf, tabelle, pref, zone } = vrfNamen(p.einheit, p.vrf);
    ein = `iifname { "${iface}", "${vrf}" }`;
    b.push(
      { schritt: 'vrf6_unreachable', cmd: `ip -6 route replace table ${tabelle} unreachable default metric 4278198272` },
      { schritt: 'vrf6_default', cmd: `ip -6 route replace table ${tabelle} default via ${umg6.router} dev eth0`, fatal: true },
      // Rueckweg: Antworten an das /64 kommen ueber eth0 in main an -> ins VRF.
      // iif eth0: Verkehr aus anderen VRFs bleibt draussen (nur ueber die UDM).
      { schritt: 'ip6_rule', pruef: `ip -6 rule show pref ${pref} | grep -qE 'to ${p.prefix6} iif eth0 lookup ${tabelle}( |$)'`, cmd: `ip -6 rule add pref ${pref} iif eth0 to ${p.prefix6} lookup ${tabelle}`, fatal: true },
      // Conntrack-Zone wie beim Hinweg (raw_pre iif eth0.<vlan>), sonst fehlt «established»
      nftRegel('nft_zone6', 'raw_pre', `iifname "eth0" ip6 daddr ${p.prefix6} ct zone set ${zone}`, `un-${v}-zone6`),
    );
  }
  b.push(
    nftRegel('nft_fwd6_aus', 'forward', `${ein} oifname "eth0" ip6 saddr ${p.prefix6} accept`, `un-${v}-fwd6-aus`),
    nftRegel('nft_fwd6_ein', 'forward', `iifname "eth0" oifname "${iface}" ip6 daddr ${p.prefix6} ct state established,related accept`, `un-${v}-fwd6-ein`),
    // Von aussen nur die ICMPv6-Fehlermeldungen, die IPv6 braucht (PMTU usw.). Kein Echo-
    // Request (Entscheid Stefan 24.12.2026: Ping von aussen in Usernetze zu, wie bei IPv4).
    // Die fruehere Regel mit Echo (Kommentar un-<vlan>-fwd6-icmp) wird weggeraeumt.
    nftRegel('nft_fwd6_fehler', 'forward', `iifname "eth0" oifname "${iface}" ip6 daddr ${p.prefix6} icmpv6 type { destination-unreachable, packet-too-big, time-exceeded, parameter-problem } accept`, `un-${v}-fwd6-fehler`),
    { schritt: 'nft_fwd6_icmp_rm', pruef: `! nft list chain inet rosenweg forward | grep -qF 'comment "un-${v}-fwd6-icmp"'`,
      cmd: `for h in $(nft -a list chain inet rosenweg forward | sed -n 's/.*comment "un-${v}-fwd6-icmp" # handle \\([0-9]*\\)$/\\1/p'); do nft delete rule inet rosenweg forward handle $h; done` },
  );
  return b;
}

// IPv6 eines VLANs abbauen (prefix6 entfernt/geaendert oder VLAN geloescht).
function v6AbbauBefehle(alt) {
  if (!alt || !alt.prefix6) return [];
  const iface = `eth0.${Number(alt.vlan)}`;
  const b = [{ schritt: 'ip6_addr_del', pruef: `! ip -6 -o addr show dev ${iface} | grep -qF ' inet6 ${gateway6(alt.prefix6)}/64 '`, cmd: `ip -6 addr del ${gateway6(alt.prefix6)}/64 dev ${iface}` }];
  if (alt.einheit !== undefined && alt.einheit !== null) {
    const { tabelle, pref } = vrfNamen(alt.einheit, alt.vrf);
    b.push({ schritt: 'ip6_rule_del', pruef: `! ip -6 rule show pref ${pref} | grep -qF 'to ${alt.prefix6} '`, cmd: `ip -6 rule del pref ${pref} iif eth0 to ${alt.prefix6} lookup ${tabelle}` });
  }
  return b;
}

// RA/SLAAC im Usernetz ueber dieselbe dnsmasq-Instanz. constructor: Praefix aus
// der ::1/64 auf eth0.<vlan>. ra-only: nur SLAAC, kein DHCPv6.
// DNS im RA (Entscheid Stefan 24.12.2026, Dual Stack wie bei IPv4):
//   ohne VRF  der Router macht selbst DNS -> ausdruecklich <prefix6>::1 (sonst nennt
//             dnsmasq seine Link-Local-Adresse, die niemand von Hand eintragen kann)
//   im VRF    die Instanz hat kein DNS (port=0) -> dns6 der Kern-API (UDM im Hausnetz);
//             ohne dns6 bleibt die Option leer (kein RDNSS, Clients nutzen DNS aus DHCPv4).
function dnsmasqRaZeilen(p, { ohneDns = false } = {}) {
  if (!p.prefix6) return [];
  const dns = ohneDns ? (p.dns6 || null) : gateway6(p.prefix6);
  return [
    'enable-ra',
    `dhcp-range=::,constructor:eth0.${p.vlan},ra-only,64,12h`,
    dns ? `dhcp-option=option6:dns-server,[${dns}]` : 'dhcp-option=option6:dns-server',
  ];
}

// Namen und Nummern eines VRF. zone und tag gelten je Einheit (eine .n0, ein snat,
// eine Conntrack-Zone - die Netze einer Wohnung ueberschneiden sich nie, auch nicht
// ueber VRFs hinweg); Geraet, Tabelle, Marke und ip rule gelten je VRF.
//   ohne Namen (Zustand/Kern-API vor dem 24.12.2026): VRF der Einheit, Nummern wie bisher
function vrfNamen(einheit, vrfName) {
  const n = Number(einheit);
  const einh = { zone: n, tag: `e${n}` };
  const m = vrfName === undefined || vrfName === null || vrfName === '' ? null : VRF_NAME_RE.exec(String(vrfName));
  if (!m) {
    if (vrfName !== undefined && vrfName !== null && vrfName !== '') throw new Error('vrf muss v<Nummer> oder a<Nummer> sein');
    return { ...einh, name: `e${n}`, vrf: `vrf-e${n}`, tabelle: VRF_TABELLE_BASIS + n, pref: REGEL_PREF_BASIS + n, mark: n };
  }
  const nr = (m[1] === 'v' ? VRF_TABELLE_V : VRF_TABELLE_A) + Number(m[2]);
  return { ...einh, name: m[0], vrf: `vrf-${m[0]}`, tabelle: nr, pref: VRF_REGEL_PREF, mark: nr };
}
// ip rule fwmark eines VRF: pruefen, anlegen, loeschen (ip rule zeigt die Marke hexadezimal).
function vrfRegel(n) {
  const spez = `pref ${n.pref} fwmark ${n.mark} lookup ${n.tabelle}`;
  return {
    pruef: `ip rule show | grep -qE '^${n.pref}:.*fwmark 0x${n.mark.toString(16)} .*lookup ${n.tabelle}( |$)'`,
    add: `ip rule add ${spez}`, del: `ip rule del ${spez}`,
  };
}

// nft-Regel mit eindeutigem Kommentar; Idempotenz und Abbau laufen ueber den Kommentar.
function nftRegel(schritt, chain, regel, tag, { einfuegen = false } = {}) {
  return {
    schritt,
    pruef: `nft list chain inet rosenweg ${chain} | grep -qF 'comment "${tag}"'`,
    cmd: `nft '${einfuegen ? 'insert' : 'add'} rule inet rosenweg ${chain} ${regel} comment "${tag}"'`,
  };
}

// Reine Funktion: Befehlsliste fuer ein VLAN im VRF seiner Einheit.
// Jeder Eintrag: {schritt, cmd, pruef?, fatal?}. Liefert pruef Erfolg, wird cmd uebersprungen.
// p: eingabenPruefen(...) mit einheit; umg: eth0Parsen(...) (+ vlansDerEinheit).
function vrfBefehle(p, umg) {
  if (!p || p.einheit === undefined) return [];
  vrfPruefen(p, umg);
  const v = p.vlan, iface = `eth0.${v}`;
  const namen = vrfNamen(p.einheit, p.vrf);
  const { vrf, tabelle, zone, mark, tag } = namen;
  const regel = vrfRegel(namen);
  const un = netzVon(p.gateway, p.mask);
  return [
    // VRF-Geraet und VLAN-Interface (vor der Adresse ins VRF haengen)
    { schritt: 'vrf_add', pruef: `ip link show ${vrf}`, cmd: `ip link add ${vrf} type vrf table ${tabelle}`, fatal: true },
    { schritt: 'vrf_up', cmd: `ip link set ${vrf} up`, fatal: true },
    { schritt: 'ip_link_add', pruef: `ip link show ${iface}`, cmd: `ip link add link eth0 name ${iface} type vlan id ${v}`, fatal: true },
    { schritt: 'vrf_master', pruef: `ip -o link show ${iface} | grep -qF ' master ${vrf} '`, cmd: `ip link set ${iface} master ${vrf}`, fatal: true },
    { schritt: 'ip_link_up', cmd: `ip link set ${iface} up`, fatal: true },
    { schritt: 'ip_addr', cmd: `ip addr replace ${p.gateway}/${p.mask} dev ${iface}`, fatal: true },
    // VRF-Tabelle: Default ueber das Haus-Gateway auf eth0 (Route-Leak, onlink:
    // eth0 liegt in main), sonst nichts -> unreachable statt Durchfallen in main.
    { schritt: 'vrf_unreachable', cmd: `ip route replace table ${tabelle} unreachable default metric 4278198272` },
    { schritt: 'vrf_default', cmd: `ip route replace table ${tabelle} default via ${umg.gateway} dev eth0 onlink`, fatal: true },
    // .n0 nur als Zusatzadresse: noprefixroute, damit die Netzroute (src .9) bleibt
    // und .n0 nie bevorzugte Quelle des CT wird. Sie ist allein snat-Ziel.
    { schritt: 'ausgang_addr', pruef: `ip -4 -o addr show dev eth0 | grep -qF ' inet ${p.ausgang}/'`, cmd: `ip addr add ${p.ausgang}/${umg.maske} dev eth0 noprefixroute`, fatal: true },
    { schritt: 'ip_rule', pruef: regel.pruef, cmd: regel.add, fatal: true },
    // nft: zusaetzliche Ketten (add chain ist idempotent)
    { schritt: 'nft_raw_pre', cmd: `nft 'add chain inet rosenweg raw_pre { type filter hook prerouting priority raw; policy accept; }'`, fatal: true },
    { schritt: 'nft_raw_out', cmd: `nft 'add chain inet rosenweg raw_out { type filter hook output priority raw; policy accept; }'`, fatal: true },
    { schritt: 'nft_mangle_pre', cmd: `nft 'add chain inet rosenweg mangle_pre { type filter hook prerouting priority mangle; policy accept; }'`, fatal: true },
    // leere dstnat-Kette: haengt den NAT-Kern in prerouting ein (Rueckuebersetzung)
    { schritt: 'nft_nat_pre', cmd: `nft 'add chain inet rosenweg nat_pre { type nat hook prerouting priority dstnat; policy accept; }'`, fatal: true },
    nftRegel('nft_zone_vlan', 'raw_pre', `iifname "${iface}" ct zone set ${zone}`, `un-${v}-zone`),
    nftRegel('nft_zone_ein', 'raw_pre', `iifname "eth0" ip daddr ${p.ausgang} ct zone set ${zone}`, `${tag}-zone-ein`),
    nftRegel('nft_zone_aus', 'raw_out', `oifname "eth0" ip saddr ${p.ausgang} ct zone set ${zone}`, `${tag}-zone-aus`),
    // Marke je VRF: der Hinweg aus dem VLAN schreibt sie in die Verbindung, der Rueckweg
    // (eth0, Zone der Einheit) holt sie von dort -> ip rule fwmark -> Tabelle des VRF.
    // Vorher gab es eine Marke je Einheit (Kommentar e<n>-mark); addVlanVrf raeumt sie weg.
    nftRegel('nft_vrfmark', 'mangle_pre', `iifname "${iface}" ct mark set ${mark}`, `un-${v}-vrfmark-${namen.name}`),
    nftRegel('nft_markein', 'mangle_pre', `iifname "eth0" ct zone ${zone} meta mark set ct mark`, `${tag}-markein`),
    // forward: Eingangsgeraet ist je nach Hook das VLAN oder das VRF-Geraet
    nftRegel('nft_fwd_aus', 'forward', `iifname { "${iface}", "${vrf}" } oifname "eth0" ip saddr ${un.cidr} accept`, `un-${v}-fwd-aus`),
    nftRegel('nft_fwd_ein', 'forward', `iifname "eth0" oifname "${iface}" ct zone ${zone} ct state established,related accept`, `un-${v}-fwd-ein`),
    // Netze im selben VRF erreichen sich (Entscheid Stefan 16.12.2026): was aus einem VLAN
    // dieses VRF kommt, traegt dessen Marke in der Verbindung. Nicht von eth0 (dort traegt
    // auch eine Portfreigabe die Marke; fuer sie gelten nur die pf-Regeln mit Quellenpruefung).
    // Andere VRFs haben eine andere Marke und keine Route hierher. Gilt fuer IPv4 und IPv6.
    nftRegel('nft_fwd_vrf', 'forward', `iifname != "eth0" oifname "${iface}" ct mark ${mark} accept`, `un-${v}-fwd-vrf`),
    // snat vor einer allfaelligen masquerade-Regel des Altbestands (insert = oben)
    nftRegel('nft_snat', 'nat_post', `oifname "eth0" ct zone ${zone} snat ip to ${p.ausgang}`, `${tag}-snat`, { einfuegen: true }),
  ];
}

// Abbau eines VRF (nur wenn kein VLAN mehr in diesem VRF liegt).
function vrfAbbauBefehle(einheit, vrfName) {
  const namen = vrfNamen(einheit, vrfName);
  const regel = vrfRegel(namen);
  return [
    { schritt: 'ip_rule_del', pruef: `! ${regel.pruef}`, cmd: regel.del },
    { schritt: 'vrf_routen', cmd: `ip route flush table ${namen.tabelle}` },
    { schritt: 'vrf6_routen', cmd: `ip -6 route flush table ${namen.tabelle}` },
    { schritt: 'vrf_del', pruef: `! ip link show ${namen.vrf}`, cmd: `ip link delete ${namen.vrf}` },
  ];
}
// Abbau der .n0 einer Einheit (nur wenn kein VLAN der Einheit mehr da ist);
// nie die primaere Adresse. Die nft-Regeln e<n>-… loescht der Aufrufer.
function einheitAbbauBefehle(ausgang, eth0Maske) {
  const m = Number(eth0Maske);
  if (!ausgang || !net.isIPv4(String(ausgang)) || eth0Maske === null || !Number.isInteger(m) || m < 1 || m > 32) return [];
  return [{ schritt: 'ausgang_del', pruef: `! ip -4 -o addr show dev eth0 | grep -qF ' inet ${ausgang}/'`, cmd: `ip addr del ${ausgang}/${Number(eth0Maske)} dev eth0` }];
}

// dnsmasq nur fuer DHCP in einem VRF-VLAN. port=0: kein DNS (gleiche Gateway-
// Adresse kommt in mehreren VRFs vor, bind auf sie geht nicht). bind-interfaces
// + genau ein interface= -> dnsmasq bindet den DHCP-Socket per SO_BINDTODEVICE
// an eth0.<vlan>; so empfaengt er die Pakete aus dem VRF und antwortet hinein.
function dnsmasqVrfConf(p, umg) {
  const iface = `eth0.${p.vlan}`;
  return [
    `# router-api: Usernetz VLAN ${p.vlan}, Einheit ${p.einheit} (VRF ${vrfNamen(p.einheit, p.vrf).vrf}), nur DHCP`,
    'port=0',
    'bind-interfaces',
    `interface=${iface}`,
    `dhcp-range=${p.dhcp_from},${p.dhcp_to},12h`,
    `dhcp-option=3,${p.gateway}`,
    `dhcp-option=6,${umg.gateway}`,
    `dhcp-leasefile=/var/lib/misc/dnsmasq-usernetz-${p.vlan}.leases`,
    `pid-file=/run/dnsmasq-usernetz-${p.vlan}.pid`,
    ...dnsmasqRaZeilen(p, { ohneDns: true }),
  ].join('\n') + '\n';
}

const DNSMASQ_VRF_UNIT_INHALT = `[Unit]
Description=dnsmasq DHCP fuer Usernetz VLAN %i (VRF, router-api)
After=network.target

[Service]
Type=simple
ExecStart=/usr/sbin/dnsmasq --keep-in-foreground --conf-file=${DNSMASQ_VRF_DIR}/%i.conf
Restart=on-failure
RestartSec=5
`;

// Handles aller Regeln der Tabelle, deren Zeile einen der Suchtexte enthaelt.
// listing: `nft -a list table inet rosenweg`
function regelnFinden(listing, suchtexte) {
  const treffer = [];
  let chain = null;
  for (const z of String(listing || '').split('\n')) {
    const c = /^\s*chain (\S+) \{/.exec(z);
    if (c) { chain = c[1]; continue; }
    const h = /# handle (\d+)\s*$/.exec(z);
    if (chain && h && suchtexte.some(s => z.includes(s))) treffer.push({ chain, handle: Number(h[1]) });
  }
  return treffer;
}
// Suchtexte fuer die Regeln eines VLANs (alt: Interfacename; neu: Kommentar).
function vlanSuchtexte(vlan) { return [`"eth0.${vlan}"`, `comment "un-${vlan}-`, `comment "pf-${vlan}-`]; }
function einheitSuchtexte(einheit) { return [`comment "e${Number(einheit)}-`]; }

// Altbestand ohne Einheit: dnsmasq-Konfig und nft-Regeln wie bis 14.12.2026.
// Mit prefix6: RA/SLAAC; RDNSS = dnsmasq selbst (er macht hier DNS).
function dnsmasqAltConf({ vlan, gateway, dhcp_from, dhcp_to, prefix6 }) {
  const iface = `eth0.${vlan}`;
  return [
    `interface=${iface}`,
    `bind-interfaces`,
    `dhcp-range=${dhcp_from},${dhcp_to},12h`,
    `dhcp-option=tag:${iface},3,${gateway}`,
    `dhcp-option=tag:${iface},6,${gateway}`,
    ...dnsmasqRaZeilen({ vlan, prefix6 }),
  ].join('\n') + '\n';
}
// IPv4 nur aus dem eigenen Subnetz (forward in inet gilt sonst auch fuer IPv6:
// ein Geraet koennte IPv6 mit beliebiger Quelle ueber eth0 rausschicken) und
// masquerade nur fuer IPv4. IPv6 regelt v6Befehle (nur mit prefix6, eigenes /64).
function altRegeln({ vlan, gateway, mask }) {
  const iface = `eth0.${vlan}`;
  const un = netzVon(gateway, Number(mask)).cidr;
  return [
    [`forward`, `iifname "${iface}" oifname "eth0" ip saddr ${un} accept`],
    [`forward`, `iifname "eth0" oifname "${iface}" ip daddr ${un} ct state established,related accept`],
    [`nat_post`, `oifname "eth0" meta nfproto ipv4 masquerade`],
  ];
}
// Regeln des Altbestands bis 14.12.2026 (ohne Familie/Quelle): Suchtexte fuer
// regelnFinden; « # handle» am Ende trifft nur genau diese Form.
function altRegelnVeraltet(vlan) {
  const iface = `eth0.${vlan}`;
  return [
    `iifname "${iface}" oifname "eth0" accept # handle`,
    `iifname "eth0" oifname "${iface}" ct state established,related accept # handle`,
    `oifname "eth0" masquerade # handle`,
  ];
}

function zustandSchreiben(p) {
  fs.mkdirSync(ZUSTAND_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${ZUSTAND_DIR}/${p.vlan}.json`, JSON.stringify(p) + '\n', { mode: 0o600 });
}
function zustandLoeschen(vlan) { try { fs.unlinkSync(`${ZUSTAND_DIR}/${Number(vlan)}.json`); } catch {} }

// Altbestand ohne Zustandsdatei: aus Interface-Adresse und dnsmasq-Konfig ableiten.
function zustandAusAltbestand(vlan) {
  const a = shTry(`ip -4 -o addr show dev eth0.${vlan}`).out || '';
  const m = /inet (\d+\.\d+\.\d+\.\d+)\/(\d+)/.exec(a);
  let conf = '';
  try { conf = fs.readFileSync(`/etc/dnsmasq.d/vlan-${vlan}.conf`, 'utf8'); } catch { return null; }
  const r = /dhcp-range=([\d.]+),([\d.]+)/.exec(conf);
  const g = /dhcp-option=tag:[^,]+,3,([\d.]+)/.exec(conf);
  if (!r || !(m || g)) return null;
  return { vlan, gateway: m ? m[1] : g[1], mask: m ? Number(m[2]) : null, dhcp_from: r[1], dhcp_to: r[2] };
}

function zustandLesen(vlan) {
  try { return JSON.parse(fs.readFileSync(`${ZUSTAND_DIR}/${Number(vlan)}.json`, 'utf8')); } catch { return null; }
}
function alleZustaende() {
  let dateien = [];
  try { dateien = fs.readdirSync(ZUSTAND_DIR).filter(f => /^\d+\.json$/.test(f)); } catch {}
  return dateien.map(f => zustandLesen(Number(f.replace('.json', '')))).filter(Boolean);
}
function dateiGleich(pfad, soll) { try { return fs.readFileSync(pfad, 'utf8') === soll; } catch { return false; } }
function hatEinheit(z) { return !!z && z.einheit !== undefined && z.einheit !== null; }
function vlansDerEinheit(einheit, ohneVlan) {
  return alleZustaende().filter(z => hatEinheit(z) && Number(z.einheit) === Number(einheit) && Number(z.vlan) !== Number(ohneVlan));
}
// Reine Funktion: liegt in zustaende (ohne das VLAN selbst) noch ein VLAN im selben VRF?
function vrfNochGebraucht(zustaende, einheit, vrfName, ohneVlan) {
  const name = vrfNamen(einheit, vrfName).name;
  return (zustaende || []).some(z => hatEinheit(z) && Number(z.vlan) !== Number(ohneVlan)
    && vrfNamen(z.einheit, z.vrf).name === name);
}
// Reine Funktion: ein VRF-Name gehoert genau einer Einheit (einer Wohnung).
function vrfFremdeEinheit(zustaende, p) {
  if (!p || !p.vrf) return null;
  const z = (zustaende || []).find(x => hatEinheit(x) && x.vrf === p.vrf && Number(x.einheit) !== Number(p.einheit) && Number(x.vlan) !== Number(p.vlan));
  return z ? Number(z.einheit) : null;
}

function umgebungV6() {
  return eth0V6Parsen(shTry('ip -6 -o addr show dev eth0 scope global').out, shTry('ip -6 route show default').out,
    { neighOut: shTry('ip -6 neigh show dev eth0').out, udmMac: udmMacLesen() });
}

function umgebungErmitteln() {
  return eth0Parsen(shTry('ip -4 -o addr show dev eth0').out, shTry('ip -4 route show default').out);
}

function befehleAusfuehren(liste, steps) {
  for (const b of liste) {
    if (b.pruef && shTry(b.pruef).ok) { steps.push({ step: b.schritt, ok: true, skipped: 'exists' }); continue; }
    const r = shTry(b.cmd);
    steps.push(r.ok ? { step: b.schritt, ok: true } : { step: b.schritt, ok: false, error: (r.stderr || r.error || '').trim() });
    if (!r.ok && b.fatal) throw new Error(`${b.schritt}: ${(r.stderr || r.error || '').trim()}`);
  }
}

function regelnLoeschen(suchtexte) {
  const t = regelnFinden(shTry('nft -a list table inet rosenweg').out || '', suchtexte);
  for (const { chain, handle } of t) shTry(`nft delete rule inet rosenweg ${chain} handle ${handle}`);
  return t.length;
}

function dnsmasqVorlageSichern(steps) {
  let bisher = null;
  try { bisher = fs.readFileSync(DNSMASQ_VRF_UNIT, 'utf8'); } catch {}
  if (bisher === DNSMASQ_VRF_UNIT_INHALT) return;
  fs.writeFileSync(DNSMASQ_VRF_UNIT, DNSMASQ_VRF_UNIT_INHALT);
  const r = shTry('systemctl daemon-reload');
  steps.push({ step: 'dnsmasq_vrf_unit', ok: r.ok, error: r.ok ? undefined : r.error });
}

// VRF-Teile eines VLANs abbauen (Einheit oder VRF gewechselt, zurueck in den
// Altbestand oder VLAN wird geloescht). Das VRF geht nur, wenn kein anderes VLAN
// mehr darin liegt; die Teile der Einheit (.n0, snat, Zone) nur, wenn kein anderes
// VLAN dieser Einheit mehr einen Zustand hat (einheitBleibt: das VLAN zieht nur in
// ein anderes VRF derselben Einheit um).
function vrfVlanAbbauen(vlan, alt, steps, { einheitBleibt = false } = {}) {
  shTry(`systemctl stop dnsmasq-usernetz@${vlan}.service`);
  try { fs.unlinkSync(`${DNSMASQ_VRF_DIR}/${vlan}.conf`); } catch {}
  steps.push({ step: 'dnsmasq_vrf_rm', ok: true });
  shTry(`ip link set eth0.${vlan} nomaster`);
  steps.push({ step: 'nftables_vlan_rm', ok: true, removed: regelnLoeschen(vlanSuchtexte(vlan)) });
  const zustaende = alleZustaende();
  if (!vrfNochGebraucht(zustaende, alt.einheit, alt.vrf, vlan)) befehleAusfuehren(vrfAbbauBefehle(alt.einheit, alt.vrf), steps);
  if (einheitBleibt || vlansDerEinheit(alt.einheit, vlan).length > 0) return;
  steps.push({ step: 'nftables_einheit_rm', ok: true, removed: regelnLoeschen(einheitSuchtexte(alt.einheit)) });
  // Praefix der .n0 so, wie sie auf eth0 steht (nie die primaere Adresse anfassen).
  // Ist die .n0 Quelle eines VXLANs, bleibt sie (docs/usernetze-vxlan.md).
  let maske = null;
  const vxQuelle = zustaende.some(z => istVxlan(z) && z.quelle === alt.ausgang);
  if (alt.ausgang && net.isIPv4(String(alt.ausgang)) && !vxQuelle) {
    const m = new RegExp(` inet ${String(alt.ausgang).replace(/\./g, '\\.')}/(\\d+)`).exec(shTry('ip -4 -o addr show dev eth0').out || '');
    if (m) maske = Number(m[1]);
  }
  befehleAusfuehren(einheitAbbauBefehle(maske ? alt.ausgang : null, maske), steps);
}

// Ist ein VRF-VLAN schon genau so eingerichtet? Dann spart der POST den Job.
function vrfVollstaendig(p) {
  const z = zustandLesen(p.vlan);
  if (!z || JSON.stringify(z) !== JSON.stringify(p)) return false;
  const namen = vrfNamen(p.einheit, p.vrf);
  const { vrf, tag } = namen;
  const pruefungen = [
    `ip -o link show eth0.${p.vlan} | grep -qF ' master ${vrf} '`,
    `ip -4 -o addr show dev eth0 | grep -qF ' inet ${p.ausgang}/'`,
    vrfRegel(namen).pruef,
    `nft list table inet rosenweg | grep -qF 'comment "un-${p.vlan}-fwd-aus"'`,
    `nft list table inet rosenweg | grep -qF 'comment "un-${p.vlan}-vrfmark-${namen.name}"'`,
    `nft list table inet rosenweg | grep -qF 'comment "${tag}-markein"'`,
    `! nft list table inet rosenweg | grep -qF 'comment "${tag}-mark"'`,
    `nft list table inet rosenweg | grep -qF 'comment "${tag}-snat"'`,
    `systemctl is-active --quiet dnsmasq-usernetz@${p.vlan}.service`,
    ...(p.prefix6 ? [`ip -6 -o addr show dev eth0.${p.vlan} | grep -qF ' inet6 ${gateway6(p.prefix6)}/64 '`,
      `nft list chain inet rosenweg raw_pre | grep -qF 'comment "un-${p.vlan}-quelle6"'`] : []),
  ];
  return pruefungen.every(c => shTry(c).ok);
}

// ---------------------------- Portfreigaben ---------------------------------
// Entscheid Stefan 14.12.2026: Bewohner geben Geraete in ihrem Usernetz frei.
// Die Kern-API vergibt den oeffentlichen Port (Haus*1000+n) und schickt je VLAN
// die vollstaendige Soll-Liste (PUT /vlans/:vlan/portfreigaben). Nur fuer
// Usernetze im VRF (Einheit mit .n0); IPv4 ueber die .n0, IPv6 ohne NAT.
//   nat_pre:  iifname eth0 ip daddr <.n0> <proto> dport <oeff.> meta mark set <Marke>
//             ct mark set <Marke> dnat ip to <Geraet>:<Port>
//             (raw_pre hat fuer daddr .n0 schon ct zone n gesetzt; die Marke des
//             Ziel-VRF setzt die Regel selbst, weil eine neue Verbindung von aussen
//             noch keine hat -> Routing in die Tabelle des VRF; weitere Pakete
//             holen sie ueber e<n>-markein aus der Verbindung)
//   forward:  neue, per DNAT umgeleitete Verbindungen zum Geraet:<Port> in Zone n;
//             gbt nur aus den Netzen der gewaehlten Haeuser (quellen_v4), internet
//             von ausserhalb 100.64.0.0/10 (die UDM leitet WAN:<oeff.> ->
//             .n0:<oeff.> weiter; die Quelle bleibt erhalten) und aus quellen_v4
//   IPv6:     forward neu zu <ip6>:<Port>; gbt nur aus quellen_v6, internet von
//             ausserhalb 2a02:16a:1400::/48 und aus quellen_v6
//   Nur IPv6 (ohne ziel_ip/oeffentlicher_port): kein DNAT, nur die IPv6-Oeffnung.
//   Ohne quellen_v4/quellen_v6 (alte Kern-API, alte Zustandsdatei): wie zuvor
//             das ganze GBT. Die Kern-API schickt sie immer und verlangt in der
//             Antwort quellen: true (sonst gilt der CT als zu alt).
// Antworten laufen ueber die bestehenden Regeln (un-<vlan>-fwd-aus / -fwd6-aus,
// Rueckuebersetzung per Conntrack). Kommentare pf-<vlan>-<id>-…; Zustand in
// PF_DIR/<vlan>.json, beim Start und nach jedem addVlan neu angewandt.
const PF_DIR = '/etc/rosenweg-router-api/portfreigaben';
const PF_MAX = 200;
const PF_GBT_V4 = '100.64.0.0/10';
const PF_GBT_V6 = '2a02:16a:1400::/48';
const PF_QUELLEN_MAX = 64;

// Quellnetze einer Freigabe pruefen (landen in nft-Regeln): IPv4-CIDR in
// 100.64.0.0/10, IPv6-CIDR im Rosenweg-/48, Netzadresse (Host-Teil 0).
// undefined/null -> null (altes Format). Rueckgabe kanonisch, ohne Doppel.
function pfQuellen4(l) {
  if (l === undefined || l === null) return null;
  if (!Array.isArray(l) || l.length > PF_QUELLEN_MAX) throw new Error(`quellen_v4 muss eine Liste (hoechstens ${PF_QUELLEN_MAX}) sein`);
  const gbt = netzVon('100.64.0.0', 10);
  const aus = [];
  for (const x of l) {
    const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(x));
    if (!m || !net.isIPv4(m[1]) || Number(m[2]) < 10 || Number(m[2]) > 32) throw new Error(`quellen_v4: ${String(x).slice(0, 50)} ist kein IPv4-Netz`);
    const n = netzVon(m[1], Number(m[2]));
    if (n.netz !== m[1]) throw new Error(`quellen_v4: ${m[0]} ist keine Netzadresse`);
    if (!imNetz(n.netz, gbt) || !imNetz(zahlZuIp(n.ende), gbt)) throw new Error(`quellen_v4: ${m[0]} liegt nicht in 100.64.0.0/10`);
    if (!aus.includes(n.cidr)) aus.push(n.cidr);
  }
  return aus;
}
function pfQuellen6(l) {
  if (l === undefined || l === null) return null;
  if (!Array.isArray(l) || l.length > PF_QUELLEN_MAX) throw new Error(`quellen_v6 muss eine Liste (hoechstens ${PF_QUELLEN_MAX}) sein`);
  const aus = [];
  for (const x of l) {
    const m = /^([0-9a-fA-F:]+)\/(\d{1,3})$/.exec(String(x));
    const h = m ? v6Hextets(m[1]) : null;
    const len = m ? Number(m[2]) : 0;
    if (!h || h.length !== 8 || h.some(y => !Number.isInteger(y) || y < 0 || y > 0xffff) || len < 48 || len > 128) {
      throw new Error(`quellen_v6: ${String(x).slice(0, 60)} ist kein IPv6-Netz`);
    }
    if (h[0] !== 0x2a02 || h[1] !== 0x016a || h[2] !== 0x1400) throw new Error(`quellen_v6: ${m[0]} liegt nicht in ${PF_GBT_V6}`);
    for (let i = 0; i < 8; i++) {
      const frei = Math.min(16, Math.max(0, (i + 1) * 16 - len));   // Host-Bits in diesem Hextet
      if (frei && (h[i] & ((1 << frei) - 1))) throw new Error(`quellen_v6: ${m[0]} ist keine Netzadresse`);
    }
    const c = `${h.map(y => y.toString(16)).join(':')}/${len}`;
    if (!aus.includes(c)) aus.push(c);
  }
  return aus;
}

function pfPort(v, was) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535 || String(v).trim() !== String(n)) throw new Error(`${was} muss 1-65535 sein`);
  return n;
}

// Soll-Liste pruefen (Eingaben landen in nft-Regeln). z: Zustand des VLANs.
function portfreigabenPruefen(liste, z) {
  if (!z) throw new Error('VLAN unbekannt (kein Zustand)');
  if (!hatEinheit(z) || !z.ausgang) throw new Error('Portfreigaben nur fuer Usernetze im VRF (mit Einheit)');
  if (!Array.isArray(liste)) throw new Error('freigaben muss eine Liste sein');
  if (liste.length > PF_MAX) throw new Error(`hoechstens ${PF_MAX} Portfreigaben je VLAN`);
  const un = netzVon(z.gateway, Number(z.mask));
  const ids = new Set();
  const belegt = [];
  return liste.map((f) => {
    f = f || {};
    const id = Number(f.id);
    if (!Number.isInteger(id) || id < 1 || ids.has(id)) throw new Error('id fehlt, ungueltig oder doppelt');
    ids.add(id);
    const ziel_port = pfPort(f.ziel_port, 'ziel_port');
    if (!['tcp', 'udp', 'beide'].includes(f.protokoll)) throw new Error('protokoll muss tcp, udp oder beide sein');
    if (!['gbt', 'internet'].includes(f.umfang)) throw new Error('umfang muss gbt oder internet sein');
    // IPv4 oder IPv6, eines ist Pflicht; ohne ziel_ip nur die IPv6-Oeffnung
    const mit4 = f.ziel_ip !== undefined && f.ziel_ip !== null && f.ziel_ip !== '';
    const mit6 = f.ziel_ip6 !== undefined && f.ziel_ip6 !== null && f.ziel_ip6 !== '';
    if (!mit4 && !mit6) throw new Error('ziel_ip oder ziel_ip6 fehlt (eines ist Pflicht)');
    const aus = { id, ziel_port, protokoll: f.protokoll, umfang: f.umfang };
    if (mit4) {
      const oeffentlicher_port = pfPort(f.oeffentlicher_port, 'oeffentlicher_port');
      if (typeof f.ziel_ip !== 'string' || !net.isIPv4(f.ziel_ip)) throw new Error('ziel_ip ist keine IPv4-Adresse');
      if (!imNetz(f.ziel_ip, un)) throw new Error(`ziel_ip ${f.ziel_ip} liegt nicht im Usernetz ${un.cidr}`);
      const zz = ipZuZahl(f.ziel_ip);
      if (zz === un.start || zz === un.ende || f.ziel_ip === z.gateway) throw new Error('ziel_ip ist Netz-, Broadcast- oder Gateway-Adresse');
      for (const p of f.protokoll === 'beide' ? ['tcp', 'udp'] : [f.protokoll]) {
        if (belegt.includes(`${p}/${oeffentlicher_port}`)) throw new Error(`oeffentlicher_port ${oeffentlicher_port}/${p} doppelt`);
        belegt.push(`${p}/${oeffentlicher_port}`);
      }
      aus.oeffentlicher_port = oeffentlicher_port;
      aus.ziel_ip = f.ziel_ip;
    }
    const q4 = pfQuellen4(f.quellen_v4), q6 = pfQuellen6(f.quellen_v6);
    if ((q4 === null) !== (q6 === null)) throw new Error('quellen_v4 und quellen_v6 nur zusammen');
    if (q4 !== null) { aus.quellen_v4 = q4; aus.quellen_v6 = q6; }
    if (mit6) {
      if (!z.prefix6) throw new Error('ziel_ip6 nur, wenn das Usernetz IPv6 hat');
      const h = v6Hextets(f.ziel_ip6), p = v6Hextets(z.prefix6.replace(/\/64$/, ''));
      if (!h || !p || h.slice(0, 4).some((x, i) => x !== p[i])) throw new Error(`ziel_ip6 liegt nicht in ${z.prefix6}`);
      if (h.slice(4).every(x => x === 0) || (h.slice(4, 7).every(x => x === 0) && h[7] === 1)) throw new Error('ziel_ip6 ist Netz- oder Gateway-Adresse');
      aus.ziel_ip6 = h.map(x => x.toString(16)).join(':');
    }
    return aus;
  });
}

function pfTag(vlan, id, teil) { return `pf-${Number(vlan)}-${Number(id)}-${teil}`; }

// Reine Funktion: Regeln [chain, regel, tag] einer geprueften Soll-Liste.
function pfRegeln(z, liste) {
  const v = Number(z.vlan), iface = `eth0.${v}`;
  const { zone, mark } = vrfNamen(z.einheit, z.vrf);
  const r = [];
  const menge = (l) => `{ ${l.join(', ')} }`;
  for (const f of liste) {
    const gbt = f.umfang === 'gbt';
    const mitQuellen = Array.isArray(f.quellen_v4);
    const mit4 = !!f.ziel_ip;
    for (const p of f.protokoll === 'beide' ? ['tcp', 'udp'] : [f.protokoll]) {
      if (mit4) r.push(['nat_pre', `iifname "eth0" ip daddr ${z.ausgang} ${p} dport ${f.oeffentlicher_port} meta mark set ${mark} ct mark set ${mark} dnat ip to ${f.ziel_ip}:${f.ziel_port}`, pfTag(v, f.id, `dnat-${p}`)]);
      const fwd4 = (quelle, teil) => r.push(['forward', `iifname "eth0" oifname "${iface}" ct zone ${zone} ct status dnat ct state new ${quelle}ip daddr ${f.ziel_ip} ${p} dport ${f.ziel_port} accept`, pfTag(v, f.id, teil)]);
      const fwd6 = (quelle, teil) => r.push(['forward', `iifname "eth0" oifname "${iface}" ct state new ${quelle}ip6 daddr ${f.ziel_ip6} ${p} dport ${f.ziel_port} accept`, pfTag(v, f.id, teil)]);
      if (!mitQuellen) {
        // altes Format: gbt = ganzes GBT, internet = von ueberall
        if (mit4) fwd4(gbt ? `ip saddr ${PF_GBT_V4} ` : '', `fwd-${p}`);
        if (f.ziel_ip6) fwd6(gbt ? `ip6 saddr ${PF_GBT_V6} ` : '', `fwd6-${p}`);
        continue;
      }
      // internet: alles ausserhalb des GBT; dazu (beide Umfaenge) die gewaehlten Haeuser
      if (mit4 && !gbt) fwd4(`ip saddr != ${PF_GBT_V4} `, `fwd-${p}`);
      if (mit4 && f.quellen_v4.length) fwd4(`ip saddr ${menge(f.quellen_v4)} `, `fwd-haus-${p}`);
      if (f.ziel_ip6) {
        if (!gbt) fwd6(`ip6 saddr != ${PF_GBT_V6} `, `fwd6-${p}`);
        if (f.quellen_v6.length) fwd6(`ip6 saddr ${menge(f.quellen_v6)} `, `fwd6-haus-${p}`);
      }
    }
  }
  return r;
}

// Reine Funktion: nft-Skript fuer `nft -f -`. Loescht alle bisherigen Regeln
// pf-<vlan>-… (alt: regelnFinden) und setzt die Soll-Regeln — eine Transaktion:
// scheitert eine Zeile, bleibt alles wie vorher (nichts halb offen).
function pfSkript(z, liste, alt) {
  const zeilen = [
    'add table inet rosenweg',
    'add chain inet rosenweg forward { type filter hook forward priority filter; policy drop; }',
    'add chain inet rosenweg nat_pre { type nat hook prerouting priority dstnat; policy accept; }',
  ];
  for (const { chain, handle } of alt || []) zeilen.push(`delete rule inet rosenweg ${chain} handle ${Number(handle)}`);
  for (const [chain, regel, tag] of pfRegeln(z, liste)) zeilen.push(`add rule inet rosenweg ${chain} ${regel} comment "${tag}"`);
  return zeilen.join('\n') + '\n';
}
function pfSuchtexte(vlan) { return [`comment "pf-${Number(vlan)}-`]; }

// Die gespeicherte Liste gilt nur fuer genau das Usernetz, fuer das sie gesetzt
// wurde: Einheit, .n0, Netz und IPv6-Praefix werden mitgespeichert. Weicht etwas
// ab (Einheit/.n0 gewechselt, Netz geaendert, kein VRF mehr), wird sie verworfen.
function pfBindung(z) {
  return { einheit: Number(z.einheit), ausgang: String(z.ausgang), gateway: String(z.gateway), mask: Number(z.mask), prefix6: z.prefix6 || null };
}
// Reine Funktion: passt die gespeicherte Bindung zum aktuellen Zustand?
function pfBindungGleich(gespeichert, z) {
  if (!gespeichert || !z || !hatEinheit(z) || !z.ausgang) return false;
  return JSON.stringify(gespeichert) === JSON.stringify(pfBindung(z));
}
function pfZustandLesen(vlan) {
  try {
    const j = JSON.parse(fs.readFileSync(`${PF_DIR}/${Number(vlan)}.json`, 'utf8'));
    return j && Array.isArray(j.freigaben) ? j : null;   // altes Format (blosse Liste): ohne Bindung -> verwerfen
  } catch { return null; }
}
function pfZustandLoeschen(vlan) { try { fs.unlinkSync(`${PF_DIR}/${Number(vlan)}.json`); } catch {} }

// Soll-Liste anwenden und (speichern=true) festhalten. Wirft bei Fehler; dann
// gilt weiter die bisherige Liste (Regeln und Datei unveraendert).
function portfreigabenAnwenden(vlan, liste, { speichern = true } = {}) {
  vlan = Number(vlan);
  const z = zustandLesen(vlan);
  const soll = portfreigabenPruefen(liste, z);
  const alt = regelnFinden(shTry('nft -a list table inet rosenweg').out || '', pfSuchtexte(vlan));
  const datei = `${PF_DIR}/${vlan}.json`;
  const tmp = `${datei}.neu`;
  if (speichern) {
    fs.mkdirSync(PF_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify({ bindung: pfBindung(z), freigaben: soll }) + '\n', { mode: 0o600 });
  }
  try { shEingabe('nft -f -', pfSkript(z, soll, alt)); }
  catch (e) {
    if (speichern) { try { fs.unlinkSync(tmp); } catch {} }
    throw new Error(`nft: ${((e.stderr || '') + '').trim() || e.message}`);
  }
  if (speichern) {
    if (soll.length) fs.renameSync(tmp, datei);
    else { try { fs.unlinkSync(tmp); } catch {} pfZustandLoeschen(vlan); }
  }
  return { ok: true, vlan, freigaben: soll.length, entfernt: alt.length, regeln: pfRegeln(z, soll).length, quellen: true, nur_ipv6: true };
}

// Nach addVlan (Start, Provisioning): gespeicherte Freigaben wieder setzen, aber
// nur, wenn sie noch zu diesem Usernetz passen. Sonst und wenn das Setzen
// scheitert: alle pf-<vlan>-Regeln weg (fail-closed, nichts Veraltetes offen).
function portfreigabenWiederherstellen(vlan, steps, z) {
  const st = pfZustandLesen(vlan);
  const hatDatei = fs.existsSync(`${PF_DIR}/${Number(vlan)}.json`);
  if (!st || !pfBindungGleich(st.bindung, z)) {
    const weg = regelnLoeschen(pfSuchtexte(vlan));
    if (hatDatei) {
      pfZustandLoeschen(vlan);
      steps.push({ step: 'portfreigaben', ok: true, verworfen: 'Usernetz geaendert (Einheit/.n0/Netz/IPv6) oder kein VRF', entfernt: weg });
      console.error(`router-api: Portfreigaben VLAN ${vlan} verworfen (Usernetz geaendert), ${weg} Regeln entfernt`);
    } else if (weg) steps.push({ step: 'portfreigaben', ok: true, entfernt: weg });
    return;
  }
  if (!st.freigaben.length) return;
  try {
    const r = portfreigabenAnwenden(vlan, st.freigaben, { speichern: false });
    steps.push({ step: 'portfreigaben', ok: true, freigaben: r.freigaben });
  } catch (e) {
    const weg = regelnLoeschen(pfSuchtexte(vlan));
    steps.push({ step: 'portfreigaben', ok: false, error: e.message, entfernt: weg });
    console.error(`router-api: Portfreigaben VLAN ${vlan} nicht wiederhergestellt, ${weg} Regeln entfernt:`, e.message);
  }
}

function startWiederherstellen({ nurVlans = null } = {}) {
  weiterleitungEin();
  nftGrundlage();
  raSchutz();
  const vlans = new Set(alleZustaende().map(z => Number(z.vlan)));
  // Altbestand uebernehmen
  let confs = [];
  if (!nurVlans) {
    try { confs = fs.readdirSync('/etc/dnsmasq.d').map(f => /^vlan-(\d+)\.conf$/.exec(f)).filter(Boolean).map(m => Number(m[1])); } catch {}
  }
  for (const v of confs) {
    if (vlans.has(v)) continue;
    const z = zustandAusAltbestand(v);
    if (z && z.mask) { zustandSchreiben(z); vlans.add(v); console.log(`router-api: Altbestand VLAN ${v} uebernommen`); }
    else console.error(`router-api: VLAN ${v} ohne Zustand (Maske unbekannt) — bitte neu provisionieren`);
  }
  const fehler = [];
  for (const v of vlans) {
    if (nurVlans && !nurVlans.includes(v)) continue;
    try {
      addVlan(zustandLesen(v), { ohneZustand: true });
      console.log(`router-api: VLAN ${v} wiederhergestellt`);
    } catch (e) { fehler.push(v); console.error(`router-api: VLAN ${v} nicht wiederhergestellt:`, e.message); }
  }
  return fehler;
}

function addVlan(json, { ohneZustand = false } = {}) {
  const p = eingabenPruefen(json);
  const steps = [];
  const alt = zustandLesen(p.vlan);
  if (istVxlan(p)) {
    const r = addVlanVxlan(p, alt, steps);
    if (!ohneZustand) zustandSchreiben(p);
    vxlanGeschwisterNachfuehren(p);
    // Quellenwechsel (PUT, Besitzuebergabe): alte Quelle weg, wenn sonst unbenutzt
    if (istVxlan(alt) && alt.quelle !== p.quelle) quelleFreigeben(alt.quelle, r.steps);
    // Portfreigaben gibt es im VXLAN nicht (kein .n0-Ausgang): alte verwerfen
    portfreigabenWiederherstellen(p.vlan, r.steps, p);
    return r;
  }
  // Vor jedem Abbau pruefen, ob das Ziel-VRF ueberhaupt geht (Name frei, ausgang,
  // Ueberschneidung) - sonst stuende das Netz nach dem Abbau des alten ohne alles da.
  if (p.einheit !== undefined) {
    const fremd = vrfFremdeEinheit(alleZustaende(), p);
    if (fremd !== null) throw new Error(`VRF ${p.vrf} gehoert schon zur Einheit ${fremd}`);
    vrfPruefen(p, { ...umgebungErmitteln(), vlansDerEinheit: vlansDerEinheit(p.einheit, p.vlan) });
  }
  // Aus einem VXLAN zurueck ins geroutete Usernetz: zuerst aus der Bruecke
  if (istVxlan(alt)) vxlanVlanAbbauen(p.vlan, alt, steps, { schluesselWeg: true });
  // Einheit gewechselt oder zurueck ohne Einheit: alte VRF-Teile zuerst weg
  // IPv6 vorab pruefen (nichts halb anlegen): Einheit braucht den RA-Router
  // (nur der UDM: RA-Schutz vorher anwenden/nachfuehren).
  if (p.prefix6) raSchutz();
  const umg6 = umgebungV6();
  if (p.prefix6 && p.einheit !== undefined && !umg6.router) throw new Error('keine IPv6-Default-Route ueber eth0 (RA der UDM fehlt)');
  // prefix6 entfernt/geaendert oder Einheit gewechselt: altes IPv6 zuerst weg
  const vrfGleich = hatEinheit(alt) && p.einheit !== undefined && Number(alt.einheit) === p.einheit
    && vrfNamen(alt.einheit, alt.vrf).name === vrfNamen(p.einheit, p.vrf).name;
  if (alt && alt.prefix6 && (alt.prefix6 !== p.prefix6 || String(alt.einheit ?? '') !== String(p.einheit ?? '') || (hatEinheit(alt) && !vrfGleich))) {
    befehleAusfuehren(v6AbbauBefehle(alt), steps);
    steps.push({ step: 'nftables_v6_rm', ok: true, removed: regelnLoeschen(v6Suchtexte(p.vlan)) });
  }
  // Einheit oder VRF gewechselt: alte VRF-Teile zuerst weg (.n0 bleibt beim Wechsel
  // innerhalb derselben Einheit stehen).
  if (hatEinheit(alt) && !vrfGleich) vrfVlanAbbauen(p.vlan, alt, steps, { einheitBleibt: p.einheit !== undefined && Number(alt.einheit) === p.einheit });
  const r = p.einheit !== undefined ? addVlanVrf(p, steps, umg6) : addVlanAlt(p, steps, umg6);
  if (p.prefix6) r.gateway6 = gateway6(p.prefix6);
  r.dns6_angekuendigt = angekuendigterDns6(p);
  const hinweis = dns6Hinweis(json, p);
  if (hinweis) r.dns6_hinweis = hinweis;
  if (!ohneZustand) zustandSchreiben(p);
  // Portfreigaben (nur VRF): nach dem VLAN, weil sie Interface/Zone/.n0 brauchen.
  // Auch ohne Einheit aufrufen: dann werden alte Freigaben verworfen.
  portfreigabenWiederherstellen(p.vlan, r.steps, p);
  return r;
}

function addVlanVrf(p, steps, umg6) {
  const umg = { ...umgebungErmitteln(), vlansDerEinheit: vlansDerEinheit(p.einheit, p.vlan) };
  const befehle = vrfBefehle(p, umg);   // prueft ausgang/Ueberschneidungen, wirft vor jeder Aenderung
  const iface = `eth0.${p.vlan}`;
  const { vrf, tag } = vrfNamen(p.einheit, p.vrf);
  weiterleitungEin();
  nftGrundlage();
  // Marke je Einheit (Stand vor dem 24.12.2026) weg: sie wuerde die Marke je VRF ueberschreiben
  const altMarke = regelnLoeschen([`comment "${tag}-mark"`]);
  if (altMarke) steps.push({ step: 'nftables_einheit_marke_rm', ok: true, removed: altMarke });
  // Umzug aus dem Altbestand: Regeln ohne VRF und Eintrag im Haupt-dnsmasq entfernen
  if (!shTry(`ip -o link show ${iface} | grep -qF ' master ${vrf} '`).ok) {
    steps.push({ step: 'nftables_alt_rm', ok: true, removed: regelnLoeschen(vlanSuchtexte(p.vlan)) });
    if (fs.existsSync(`/etc/dnsmasq.d/vlan-${p.vlan}.conf`)) {
      fs.unlinkSync(`/etc/dnsmasq.d/vlan-${p.vlan}.conf`);
      const r = shTry('systemctl restart dnsmasq');
      steps.push({ step: 'dnsmasq_alt_rm', ok: r.ok, error: r.ok ? undefined : r.error });
    }
  }
  befehleAusfuehren(befehle, steps);
  // IPv6 nach dem Einhaengen ins VRF (das loescht IPv6-Adressen), vor dnsmasq
  befehleAusfuehren(v6Befehle(p, umg6), steps);
  // DHCP im VRF: eigene dnsmasq-Instanz je VLAN
  dnsmasqVorlageSichern(steps);
  fs.mkdirSync(DNSMASQ_VRF_DIR, { recursive: true });
  const pfad = `${DNSMASQ_VRF_DIR}/${p.vlan}.conf`;
  const conf = dnsmasqVrfConf(p, umg);
  let bisher = null;
  try { bisher = fs.readFileSync(pfad, 'utf8'); } catch {}
  if (bisher !== conf) fs.writeFileSync(pfad, conf);
  const ds = shTry(`systemctl ${bisher !== conf ? 'restart' : 'start'} dnsmasq-usernetz@${p.vlan}.service`);
  steps.push({ step: 'dnsmasq_vrf', ok: ds.ok, error: ds.ok ? undefined : ds.error });
  return { ok: true, ...p, iface, vrf, haus_gateway: umg.gateway, steps };
}

// Ohne Einheit: unveraendert wie vor dem VRF (Haupttabelle, masquerade auf .9).
function addVlanAlt({ vlan, gateway, mask, dhcp_from, dhcp_to, prefix6 }, steps, umg6) {
  const iface = `eth0.${vlan}`;
  // 1. Interface
  if (!shTry(`ip link show ${iface}`).ok) {
    const r = shTry(`ip link add link eth0 name ${iface} type vlan id ${vlan}`);
    steps.push({ step: 'ip_link_add', ok: r.ok, error: r.error });
    if (!r.ok) throw new Error(`ip link add: ${r.error}`);
  } else { steps.push({ step: 'ip_link_add', ok: true, skipped: 'exists' }); }
  shTry(`ip link set ${iface} up`);
  const ar = shTry(`ip addr replace ${gateway}/${mask} dev ${iface}`);
  steps.push({ step: 'ip_addr', ok: ar.ok, error: ar.error });
  if (!ar.ok) throw new Error(`ip addr: ${ar.error}`);
  // 2. dnsmasq
  // IPv6 (Adresse ::1, Regeln) vor dnsmasq: RA-constructor braucht die Adresse
  nftGrundlage();
  befehleAusfuehren(v6Befehle({ vlan, prefix6 }, umg6), steps);
  fs.writeFileSync(`/etc/dnsmasq.d/vlan-${vlan}.conf`, dnsmasqAltConf({ vlan, gateway, dhcp_from, dhcp_to, prefix6 }));
  // Clients bekommen ihr Gateway als DNS (Option 6 oben); der Router ist Forwarder.
  // AD-Namen zuverlässig an den DC; alles andere via resolv.conf-Upstream (.2.1 + 1.1.1.1).
  fs.writeFileSync('/etc/dnsmasq.d/00-forward.conf', 'server=/ad.rosenweg4303.ch/100.64.2.30\n');
  const ds = shTry('systemctl restart dnsmasq');
  steps.push({ step: 'dnsmasq', ok: ds.ok, error: ds.error });
  // 3. Weiterleitung + nftables
  weiterleitungEin();
  nftGrundlage();
  steps.push({ step: 'nftables_veraltet_rm', ok: true, removed: regelnLoeschen(altRegelnVeraltet(vlan)) });
  for (const [chain, rule] of altRegeln({ vlan, gateway, mask })) {
    const exists = shTry(`nft list chain inet rosenweg ${chain} | grep -F '${rule}'`).ok;
    if (!exists) shTry(`nft add rule inet rosenweg ${chain} ${rule}`);
  }
  steps.push({ step: 'nftables', ok: true });
  return { ok: true, vlan, gateway, mask, dhcp_from, dhcp_to, iface, steps };
}

function removeVlan(vlan) {
  vlan = Number(vlan);
  if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4094) throw new Error('vlan invalid');
  const iface = `eth0.${vlan}`;
  const steps = [];
  const z = zustandLesen(vlan);
  if (istVxlan(z)) vxlanVlanAbbauen(vlan, z, steps, { schluesselWeg: true });
  if (z && z.prefix6) befehleAusfuehren(v6AbbauBefehle(z), steps);
  if (hatEinheit(z)) vrfVlanAbbauen(vlan, z, steps);
  steps.push({ step: 'ip_link_del', ...shTry(`ip link delete ${iface}`) });
  if (fs.existsSync(`/etc/dnsmasq.d/vlan-${vlan}.conf`)) {
    try {
      fs.unlinkSync(`/etc/dnsmasq.d/vlan-${vlan}.conf`);
      steps.push({ step: 'dnsmasq_conf_rm', ok: true });
    } catch (e) { steps.push({ step: 'dnsmasq_conf_rm', ok: false, error: e.message }); }
    steps.push({ step: 'dnsmasq_restart', ...shTry('systemctl restart dnsmasq') });
  }
  // nftables: alle Regeln dieses VLANs in allen Ketten (alt: Interfacename, neu: Kommentar)
  steps.push({ step: 'nftables_rm', ok: true, removed: regelnLoeschen(vlanSuchtexte(vlan)) });
  zustandLoeschen(vlan);
  pfZustandLoeschen(vlan);
  return { ok: true, vlan, iface, steps };
}

// ------------------------------- VXLAN -------------------------------------
// Entwurf docs/usernetze-vxlan.md (Entscheide Stefan 18.12.2026): ein Usernetz
// der Art vxlan wird nicht geroutet, sondern auf eine Bruecke zu einem VXLAN
// gelegt, dessen Gegenstellen die Wohnung selbst angibt. Kein Gateway, kein
// DHCP, kein NAT. Je VXLAN (VNI):
//   vx<vni>      VXLAN ohne remote, local <quelle>, dstport <port>, [nolearning];
//                Flut-Eintraege 00:00:00:00:00:00 je Gegenstelle (Kopf-Replikation),
//                fremde Flut-Eintraege raeumt der Abgleich weg
//   br-vx<vni>   VLAN-faehige Bruecke ohne STP (vlan_filtering 1, vlan_default_pvid 0);
//                eth0.<vlan> je Netz mit seiner inneren ID (pvid untagged), vx<vni>
//                Mitglied aller inneren IDs (getaggt bzw. pvid untagged)
//   vrf-vx<vni>  eigenes VRF je VXLAN (Tabelle 2000+vni, nur unreachable): die
//                Bruecke hat keine Adresse, das VRF trennt sie trotzdem sauber
//   Quelle       Zusatzadresse auf eth0 (noprefixroute) wie die .n0; Unterlage = main
//   Unterlage    klar: vx<vni> local <quelle> dstport <port>, Flut-Eintraege auf die
//                Gegenstellen. wireguard (Vorgabe der Kern-API): wg-vx<vni> lauscht auf
//                <port>, Adresse <transfer .1>/24, je Gegenstelle ein Peer (Schluessel,
//                Endpunkt <adresse>:<port>, allowed-ips <transfer>/32); vx<vni> local
//                <transfer .1> dstport 4789, Flut-Eintraege auf die Transferadressen.
//                Den privaten Schluessel erzeugt der Router (WG_DIR/vx-<vxlan_id>.key,
//                0600); er verlaesst den Router nie, heraus geht nur der oeffentliche.
//   nft          inet rosenweg input: UDP an <quelle>:<port> nur von den Gegenstellen
//                (klar: mit dieser VNI; vx-<vni>-ein, oben eingefuegt), sonst drop
//                (vx-<vni>-zu, unten angehaengt; bei wireguard auf jeder Adresse, weil
//                WireGuard auf allen lauscht). wireguard: aus dem Tunnel nur VXLAN mit
//                dieser VNI an <transfer .1> (vx-<vni>-tunnel), sonst drop (vx-<vni>-tunnelzu);
//                weiterleiten aus dem Tunnel verwirft die forward-Kette (policy drop).
//                bridge rosenweg forward: keine BPDUs ueber die Bruecke (vx-<vni>-bpdu),
//                optional Grenzwert fuer Broadcast/Multicast (vx-<vni>-flut)
// Zustand je VLAN in ZUSTAND_DIR/<vlan>.json mit art=vxlan und den Feldern des
// VXLANs; die Kern-API schickt fuer jedes Netz des VXLANs ein POST /vlans.
// DELETE /vlans/<vlan> nimmt das VLAN aus der Bruecke; mit dem letzten VLAN
// gehen vx<vni>, br-vx<vni>, vrf-vx<vni>, Regeln und (wenn sonst unbenutzt) die Quelle.
const VXLAN_TABELLE_BASIS = 2000;
const VXLAN_GEGENSTELLEN_MAX = 32;
const FLUT_MAC = '00:00:00:00:00:00';
// UDP-Ports eigener Dienste (dnsmasq DNS/DHCP/DHCPv6, NTP …): nie VXLAN-/WireGuard-Port,
// sonst verwirft "-zu" den Dienst (Liste wie api/lib/usernetz-vxlan.js GESPERRTE_PORTS)
const VXLAN_GESPERRTE_PORTS = new Set([53, 67, 68, 69, 123, 161, 162, 500, 514, 546, 547, 1194, 1701, 1900, 2000, 3799, 4500, 5353, 5678, 20561]);
const VXLAN_TUNNEL_PORT = 4789;   // VXLAN im WireGuard-Tunnel (api/lib/usernetz-vxlan.js TUNNEL_PORT)
const WG_MTU = 1420;
const WG_DIR = '/etc/rosenweg-router-api/wg';
const WG_SCHLUESSEL_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

function istVxlan(z) { return !!z && z.art === 'vxlan'; }
function istWireguard(z) { return istVxlan(z) && z.unterlage === 'wireguard'; }
function vxlanNamen(vni) {
  const n = Number(vni);
  return { vx: `vx${n}`, br: `br-vx${n}`, vrf: `vrf-vx${n}`, wg: `wg-vx${n}`, tabelle: VXLAN_TABELLE_BASIS + n, tag: `vx-${n}` };
}
function wgSchluesselDatei(vxlanId) { return `${WG_DIR}/vx-${Number(vxlanId)}.key`; }
// Adressen der Gegenstellen in der Unterlage (Hausnetz)
function vxlanAdressen(p) { return (p.gegenstellen || []).map(g => (typeof g === 'object' ? g.adresse : g)); }
// Wohin das VXLAN sendet: klar direkt ueber das Hausnetz, wireguard ueber das Transfernetz
function vxlanUnterlage(p) {
  if (!istWireguard(p)) return { local: p.quelle, dstport: p.port, ziele: vxlanAdressen(p) };
  return { local: p.transfer.split('/')[0], dstport: VXLAN_TUNNEL_PORT, ziele: p.gegenstellen.map(g => g.transfer) };
}

function ganzImBereich(v, min, max, name) {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || typeof v === 'boolean' || !Number.isInteger(n) || n < min || n > max || String(v).trim() !== String(n)) {
    throw new Error(`${name} muss eine ganze Zahl ${min}-${max} sein`);
  }
  return n;
}

// Eingaben einer VXLAN-Anfrage streng pruefen (landen in ip/bridge/nft-Befehlen).
function vxlanEingabenPruefen(j) {
  const vlan = ganzImBereich(j.vlan, 1, 4094, 'vlan');
  const vxlan_id = ganzImBereich(j.vxlan_id, 1, 2 ** 31 - 1, 'vxlan_id');
  const vni = ganzImBereich(j.vni, 1, 16777215, 'vni');
  const port = ganzImBereich(j.port ?? 4789, 1, 65535, 'port');
  const mtu = ganzImBereich(j.mtu ?? 1500, 1280, 1500, 'mtu');
  if (typeof j.quelle !== 'string' || !net.isIPv4(j.quelle)) throw new Error('quelle ist keine IPv4-Adresse');
  if (j.lernen !== undefined && typeof j.lernen !== 'boolean') throw new Error('lernen muss true oder false sein');
  if (!Array.isArray(j.gegenstellen) || j.gegenstellen.length > VXLAN_GEGENSTELLEN_MAX) {
    throw new Error(`gegenstellen muss eine Liste (hoechstens ${VXLAN_GEGENSTELLEN_MAX}) sein`);
  }
  if (j.unterlage !== 'klar' && j.unterlage !== 'wireguard') throw new Error("unterlage muss 'klar' oder 'wireguard' sein");
  if (VXLAN_GESPERRTE_PORTS.has(port)) throw new Error(`port ${port} gehoert einem Dienst des Routers`);
  const wg = j.unterlage === 'wireguard';
  let transfer = null, tPraefix = null;
  if (wg) {
    const m = /^100\.127\.(\d{1,3})\.1\/24$/.exec(String(j.transfer || ''));
    if (!m || Number(m[1]) > 255 || String(Number(m[1])) !== m[1]) throw new Error('transfer muss 100.127.<n>.1/24 sein');
    transfer = j.transfer;
    tPraefix = `100.127.${m[1]}.`;
    if (port === VXLAN_TUNNEL_PORT) throw new Error(`port ${VXLAN_TUNNEL_PORT} ist bei wireguard der VXLAN-Port im Tunnel`);
  }
  const gegenstellen = [];
  for (const g of j.gegenstellen) {
    const adresse = wg ? g && g.adresse : g;
    if (typeof adresse !== 'string' || !net.isIPv4(adresse)) throw new Error(`gegenstelle ${String(adresse).slice(0, 40)} ist keine IPv4-Adresse`);
    if (adresse === j.quelle) throw new Error('der Router ist nie seine eigene Gegenstelle');
    if (vxlanAdressen({ gegenstellen }).includes(adresse)) continue;
    if (!wg) { gegenstellen.push(adresse); continue; }
    if (typeof g.schluessel !== 'string' || !WG_SCHLUESSEL_RE.test(g.schluessel)) throw new Error(`gegenstelle ${adresse}: schluessel ist kein oeffentlicher WireGuard-Schluessel`);
    const t = g.transfer;
    if (typeof t !== 'string' || !net.isIPv4(t) || !t.startsWith(tPraefix)) throw new Error(`gegenstelle ${adresse}: transfer liegt nicht in ${transfer}`);
    const letzte = Number(t.split('.')[3]);
    if (letzte < 2 || letzte > 254) throw new Error(`gegenstelle ${adresse}: transfer ${t} ist keine Geraeteadresse (.2-.254)`);
    if (gegenstellen.some(x => x.transfer === t)) throw new Error(`transfer ${t} doppelt`);
    if (gegenstellen.some(x => x.schluessel === g.schluessel)) throw new Error(`gegenstelle ${adresse}: schluessel doppelt`);
    gegenstellen.push({ adresse, schluessel: g.schluessel, transfer: t });
  }
  const innen = j.innen === 'untagged' ? 'untagged' : ganzImBereich(j.innen, 1, 4094, 'innen');
  const p = { vlan, art: 'vxlan', vxlan_id, vni, port, quelle: j.quelle, unterlage: j.unterlage, ...(wg ? { transfer } : {}), gegenstellen, mtu, lernen: j.lernen === true, innen };
  if (j.flut_pps !== undefined && j.flut_pps !== null) p.flut_pps = ganzImBereich(j.flut_pps, 1, 1000000, 'flut_pps');
  for (const k of ['einheit', 'ausgang', 'prefix6', 'gateway']) if (j[k] !== undefined && j[k] !== null && j[k] !== '') throw new Error(`${k} gibt es bei art vxlan nicht (kein Gateway, kein DHCP, kein NAT)`);
  return p;
}

// Passt eine VXLAN-Anfrage zur Umgebung? umg = eth0Parsen(...), andere =
// Zustaende der uebrigen VLANs. Wirft vor jeder Aenderung.
function vxlanUmgebungPruefen(p, umg, andere) {
  const eth0 = netzVon(umg.adresse, umg.maske);
  if (!imNetz(p.quelle, eth0)) throw new Error(`quelle ${p.quelle} liegt nicht im eth0-Netz ${eth0.cidr}`);
  if (p.quelle === umg.adresse) throw new Error('quelle darf nicht die eigene Adresse des Routers sein');
  if (p.quelle === umg.gateway) throw new Error('quelle darf nicht das Haus-Gateway sein');
  if (vxlanAdressen(p).includes(umg.adresse)) throw new Error('der Router ist nie seine eigene Gegenstelle');
  for (const z of andere || []) {
    if (!istVxlan(z)) continue;
    if (Number(z.vni) === p.vni && Number(z.vxlan_id) !== p.vxlan_id) throw new Error(`VNI ${p.vni} gehoert auf diesem Router schon zu VXLAN #${z.vxlan_id} (VLAN ${z.vlan})`);
    if (Number(z.vxlan_id) !== p.vxlan_id && Number(z.port) === p.port) {
      // WireGuard lauscht auf allen Adressen; ohne WireGuard trennt nur die Quelle
      if (z.quelle === p.quelle) throw new Error(`quelle ${p.quelle} und port ${p.port} hat schon VNI ${z.vni} (VLAN ${z.vlan})`);
      if (istWireguard(z) || istWireguard(p)) throw new Error(`port ${p.port} hat schon VNI ${z.vni} (VLAN ${z.vlan}, WireGuard lauscht auf allen Adressen)`);
    }
    if (istWireguard(p) && istWireguard(z) && Number(z.vxlan_id) !== p.vxlan_id && z.transfer === p.transfer) throw new Error(`transfer ${p.transfer} hat schon VNI ${z.vni}`);
    if (Number(z.vni) !== p.vni) continue;
    if (Number(z.vxlan_id) !== p.vxlan_id) throw new Error(`VNI ${p.vni} gehoert auf diesem Router schon zu VXLAN #${z.vxlan_id} (VLAN ${z.vlan})`);
    if (String(z.innen) === String(p.innen)) {
      throw new Error(p.innen === 'untagged' ? `ungetaggt ist in VNI ${p.vni} schon VLAN ${z.vlan}` : `innere ID ${p.innen} ist in VNI ${p.vni} schon VLAN ${z.vlan}`);
    }
  }
}

// Bruecken-VIDs aller Netze eines VXLANs. Getaggte Netze: VID = innere ID. Das
// eine ungetaggte Netz bekommt intern seine Rosenweg-ID, ist die schon innen
// belegt, die hoechste freie ID (deterministisch). mitglieder: [{vlan, innen}]
function vxlanVids(mitglieder) {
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

// Soll der Bruecken-VLANs je Port: eth0.<vlan> nur seine VID (pvid untagged),
// vx<vni> alle VIDs, das ungetaggte Netz als pvid untagged.
function vxlanBrueckeSoll(vni, mitglieder) {
  const { vx } = vxlanNamen(vni);
  const soll = { [vx]: [] };
  for (const [vlan, { vid, untagged }] of vxlanVids(mitglieder)) {
    soll[`eth0.${vlan}`] = [{ vid, pvid: true, untagged: true }];
    soll[vx].push({ vid, pvid: untagged, untagged });
  }
  soll[vx].sort((a, b) => a.vid - b.vid);
  return soll;
}

// `bridge -j vlan show` -> { ifname: [{vid, pvid, untagged}] } (Bereiche aufgeloest)
function bridgeVlansParsen(jsonText) {
  let j = [];
  try { j = JSON.parse(String(jsonText || '[]')); } catch { return {}; }
  const aus = {};
  for (const e of Array.isArray(j) ? j : []) {
    if (!e || !e.ifname) continue;
    const l = aus[e.ifname] = [];
    for (const v of e.vlans || []) {
      const f = (v.flags || []).map(String);
      for (let vid = Number(v.vlan); vid <= Number(v.vlanEnd || v.vlan); vid++) {
        l.push({ vid, pvid: f.includes('PVID'), untagged: f.includes('Egress Untagged') });
      }
    }
  }
  return aus;
}

// Befehle, um die VLANs der Ports auf das Soll zu bringen. Nur Ports, die schon
// in der Bruecke haengen (ist) oder fuer die es ein Soll gibt und die da sind.
function bridgeVlanAbgleichBefehle(soll, ist, vorhanden) {
  const b = [];
  for (const [dev, s] of Object.entries(soll)) {
    if (!vorhanden.includes(dev)) continue;
    const i = ist[dev] || [];
    for (const x of i) if (!s.some(y => y.vid === x.vid)) b.push({ schritt: 'br_vlan_del', cmd: `bridge vlan del dev ${dev} vid ${x.vid}` });
    for (const y of s) {
      const da = i.find(x => x.vid === y.vid);
      if (da && da.pvid === y.pvid && da.untagged === y.untagged) continue;
      // neu oder Flags aendern: add setzt pvid/untagged neu (ohne Flag: geloescht)
      b.push({ schritt: 'br_vlan_add', cmd: `bridge vlan add dev ${dev} vid ${y.vid}${y.pvid ? ' pvid' : ''}${y.untagged ? ' untagged' : ''}`, fatal: true });
    }
  }
  return b;
}

// `ip -d -o link show vx<vni>`: stimmen VNI, Quelle, Port, Lernen und gibt es kein remote/group?
function vxlanLinkStimmt(detailOut, p) {
  const s = String(detailOut || '');
  const u = vxlanUnterlage(p);
  const m = /\bvxlan id (\d+)\b/.exec(s);
  if (!m || Number(m[1]) !== p.vni) return false;
  if (!new RegExp(`\\blocal ${u.local.replace(/\./g, '\\.')}\\b`).test(s)) return false;
  if (/\b(remote|group) \d/.test(s)) return false;
  const d = /\bdstport (\d+)\b/.exec(s);
  if (!d || Number(d[1]) !== u.dstport) return false;
  return /\bnolearning\b/.test(s) === !p.lernen;
}

// `bridge fdb show dev vx<vni>` -> Ziele der Flut-Eintraege (00:00:00:00:00:00)
function fdbFlutParsen(out) {
  const aus = [];
  for (const z of String(out || '').split('\n')) {
    const m = /^00:00:00:00:00:00\s+dst\s+(\d+\.\d+\.\d+\.\d+)\b/.exec(z.trim());
    if (m && !aus.includes(m[1])) aus.push(m[1]);
  }
  return aus;
}
function fdbAbgleichBefehle(vx, ist, soll) {
  return [
    ...ist.filter(a => !soll.includes(a)).map(a => ({ schritt: 'vx_fdb_del', cmd: `bridge fdb del ${FLUT_MAC} dev ${vx} dst ${a}` })),
    ...soll.filter(a => !ist.includes(a)).map(a => ({ schritt: 'vx_fdb_add', cmd: `bridge fdb append ${FLUT_MAC} dev ${vx} dst ${a}`, fatal: true })),
  ];
}

// Reine Funktion: Geraete und Einhaengen fuer ein VLAN im VXLAN (ohne VIDs, FDB, nft).
// Reihenfolge: VRF, Quelle, VXLAN, Bruecke (im VRF), Ports; erst am Ende «up».
function vxlanBefehle(p, umg) {
  const { vx, br, vrf, tabelle } = vxlanNamen(p.vni);
  const iface = `eth0.${p.vlan}`;
  const unreachable = 'unreachable default metric 4278198272';
  const u = vxlanUnterlage(p);
  return [
    { schritt: 'vx_vrf_add', pruef: `ip link show ${vrf}`, cmd: `ip link add ${vrf} type vrf table ${tabelle}`, fatal: true },
    { schritt: 'vx_vrf_up', cmd: `ip link set ${vrf} up`, fatal: true },
    { schritt: 'vx_vrf_unreachable', cmd: `ip route replace table ${tabelle} ${unreachable}` },
    { schritt: 'vx_vrf_unreachable6', cmd: `ip -6 route replace table ${tabelle} ${unreachable}` },
    // Quelle nur als Zusatzadresse (noprefixroute), wie die .n0
    { schritt: 'vx_quelle', pruef: `ip -4 -o addr show dev eth0 | grep -qF ' inet ${p.quelle}/'`, cmd: `ip addr add ${p.quelle}/${umg.maske} dev eth0 noprefixroute`, fatal: true },
    ...(istWireguard(p) ? wgBefehle(p) : []),
    { schritt: 'vx_add', pruef: `ip link show ${vx}`, cmd: `ip link add ${vx} type vxlan id ${p.vni} local ${u.local} dstport ${u.dstport}${p.lernen ? ' learning' : ' nolearning'}`, fatal: true },
    { schritt: 'vx_mtu', cmd: `ip link set ${vx} mtu ${p.mtu}`, fatal: true },
    { schritt: 'br_add', pruef: `ip link show ${br}`, cmd: `ip link add ${br} type bridge vlan_filtering 1 vlan_default_pvid 0 stp_state 0`, fatal: true },
    { schritt: 'br_vlan_filtering', cmd: `ip link set ${br} type bridge vlan_filtering 1 stp_state 0`, fatal: true },
    { schritt: 'br_vrf', pruef: `ip -o link show ${br} | grep -qF ' master ${vrf} '`, cmd: `ip link set ${br} master ${vrf}`, fatal: true },
    { schritt: 'vx_master', pruef: `ip -o link show ${vx} | grep -qF ' master ${br} '`, cmd: `ip link set ${vx} master ${br}`, fatal: true },
    { schritt: 'ip_link_add', pruef: `ip link show ${iface}`, cmd: `ip link add link eth0 name ${iface} type vlan id ${p.vlan}`, fatal: true },
    // keine Adresse im VXLAN-Netz: Router macht kein Gateway
    { schritt: 'vlan_flush', cmd: `ip addr flush dev ${iface}` },
    { schritt: 'vlan_master', pruef: `ip -o link show ${iface} | grep -qF ' master ${br} '`, cmd: `ip link set ${iface} master ${br}`, fatal: true },
    { schritt: 'br_mtu', cmd: `ip link set ${br} mtu ${p.mtu}` },
    { schritt: 'vlan_up', cmd: `ip link set ${iface} up`, fatal: true },
    { schritt: 'vx_up', cmd: `ip link set ${vx} up`, fatal: true },
    { schritt: 'br_up', cmd: `ip link set ${br} up`, fatal: true },
  ];
}

// Abbau eines ganzen VXLANs (letztes VLAN draussen). quelleMaske: Praefix der
// Quelle auf eth0, wenn sie mit weg soll (sonst null).
function vxlanAbbauBefehle(vni, quelle, quelleMaske, { schluesselVon = null } = {}) {
  const { vx, br, vrf, wg, tabelle } = vxlanNamen(vni);
  const b = [
    { schritt: 'vx_del', pruef: `! ip link show ${vx}`, cmd: `ip link delete ${vx}` },
    { schritt: 'wg_del', pruef: `! ip link show ${wg}`, cmd: `ip link delete ${wg}` },
    { schritt: 'br_del', pruef: `! ip link show ${br}`, cmd: `ip link delete ${br}` },
    { schritt: 'vx_vrf_routen', cmd: `ip route flush table ${tabelle}` },
    { schritt: 'vx_vrf_routen6', cmd: `ip -6 route flush table ${tabelle}` },
    { schritt: 'vx_vrf_del', pruef: `! ip link show ${vrf}`, cmd: `ip link delete ${vrf}` },
  ];
  if (quelle && net.isIPv4(quelle) && Number.isInteger(Number(quelleMaske))) {
    b.push({ schritt: 'vx_quelle_del', pruef: `! ip -4 -o addr show dev eth0 | grep -qF ' inet ${quelle}/'`, cmd: `ip addr del ${quelle}/${Number(quelleMaske)} dev eth0` });
  }
  // Schluessel nur weg, wenn das VXLAN den Router ganz verlaesst (nicht beim VNI-Wechsel)
  if (schluesselVon !== null && Number.isInteger(Number(schluesselVon))) b.push({ schritt: 'wg_schluessel_del', cmd: `rm -f ${wgSchluesselDatei(schluesselVon)}` });
  return b;
}

// WireGuard-Schnittstelle des VXLANs (ohne Peers). Der private Schluessel entsteht
// auf dem Router (umask 077) und steht nie in einem Befehl oder einer Ausgabe.
function wgBefehle(p) {
  const { wg } = vxlanNamen(p.vni);
  const datei = wgSchluesselDatei(p.vxlan_id);
  return [
    { schritt: 'wg_schluessel', pruef: `test -s ${datei}`, cmd: `umask 077 && mkdir -p ${WG_DIR} && wg genkey > ${datei}`, fatal: true },
    { schritt: 'wg_add', pruef: `ip link show ${wg}`, cmd: `ip link add ${wg} type wireguard`, fatal: true },
    { schritt: 'wg_set', cmd: `wg set ${wg} listen-port ${p.port} private-key ${datei}`, fatal: true },
    { schritt: 'wg_addr', cmd: `ip addr replace ${p.transfer} dev ${wg}`, fatal: true },
    { schritt: 'wg_mtu', cmd: `ip link set ${wg} mtu ${WG_MTU}`, fatal: true },
    { schritt: 'wg_up', cmd: `ip link set ${wg} up`, fatal: true },
  ];
}

// `wg show <if> endpoints` und `wg show <if> allowed-ips` (je Zeile: Schluessel TAB Wert);
// bewusst nicht `dump`, das auch den privaten Schluessel ausgibt.
// -> [{ schluessel, endpoint, allowed }]
function wgPeersParsen(endpoints, allowed) {
  const zeilen = t => String(t || '').split('\n').map(z => z.trim().split('\t')).filter(t => t.length >= 2 && WG_SCHLUESSEL_RE.test(t[0]));
  const al = new Map(zeilen(allowed).map(t => [t[0], t[1].trim()]));
  return zeilen(endpoints).map(t => ({ schluessel: t[0], endpoint: t[1].trim(), allowed: al.get(t[0]) || '' }));
}
function wgPeersLesen(wg) {
  return wgPeersParsen(shTry(`wg show ${wg} endpoints`).out, shTry(`wg show ${wg} allowed-ips`).out);
}
// Peers auf das Soll bringen: fremde entfernen, jede Gegenstelle setzen (wg set ist idempotent)
function wgPeerBefehle(p, ist) {
  const { wg } = vxlanNamen(p.vni);
  const soll = p.gegenstellen;
  return [
    ...(ist || []).filter(x => !soll.some(g => g.schluessel === x.schluessel))
      .map(x => ({ schritt: 'wg_peer_del', cmd: `wg set ${wg} peer ${x.schluessel} remove` })),
    ...soll.map(g => ({ schritt: 'wg_peer', cmd: `wg set ${wg} peer ${g.schluessel} endpoint ${g.adresse}:${p.port} allowed-ips ${g.transfer}/32 persistent-keepalive 25`, fatal: true })),
  ];
}
function wgPeersStimmen(p, ist) {
  return ist.length === p.gegenstellen.length && p.gegenstellen.every(g => ist.some(x => x.schluessel === g.schluessel
    && x.allowed === `${g.transfer}/32` && x.endpoint === `${g.adresse}:${p.port}`));
}
function wgOeffentlich(vxlanId) {
  const r = shTry(`test -s ${wgSchluesselDatei(vxlanId)} && wg pubkey < ${wgSchluesselDatei(vxlanId)}`);
  const s = r.ok ? String(r.out).trim() : '';
  return WG_SCHLUESSEL_RE.test(s) ? s : null;
}

// Wird eine Quelle noch gebraucht (anderes VXLAN oder .n0-Ausgang einer Einheit)?
// zustaende: alle Zustaende, wie sie nach der Aenderung gelten.
function quelleGebraucht(quelle, zustaende, { ohneVni = null } = {}) {
  return (zustaende || []).some(z => (istVxlan(z) && z.quelle === quelle && (ohneVni === null || Number(z.vni) !== Number(ohneVni)))
    || (hatEinheit(z) && z.ausgang === quelle));
}
// Quelle von eth0 nehmen, wenn sie niemand mehr braucht (Quellenwechsel, Abbau)
function quelleFreigeben(quelle, steps, opt) {
  if (!quelle || !net.isIPv4(String(quelle)) || quelleGebraucht(quelle, alleZustaende(), opt)) return;
  const m = new RegExp(` inet ${String(quelle).replace(/\./g, '\\.')}/(\\d+)`).exec(shTry('ip -4 -o addr show dev eth0').out || '');
  if (m) steps.push({ step: 'vx_quelle_alt_del', ...shTry(`ip addr del ${quelle}/${Number(m[1])} dev eth0`) });
}

function vxlanSuchtexte(vni) { return [`comment "vx-${Number(vni)}-`]; }

// Reine Funktion: nft-Skript (eine Transaktion) fuer die Regeln eines VXLANs.
// altInet/altBridge: regelnFinden(...) der bisherigen vx-<vni>-Regeln.
function vxlanNftSkript(p, altInet, altBridge) {
  const { br, tag } = vxlanNamen(p.vni);
  const z = [
    'add table inet rosenweg',
    'add chain inet rosenweg input { type filter hook input priority filter; policy accept; }',
    'add chain inet rosenweg forward { type filter hook forward priority filter; policy drop; }',
    'add table bridge rosenweg',
    'add chain bridge rosenweg forward { type filter hook forward priority filter; policy accept; }',
  ];
  for (const { chain, handle } of altInet || []) z.push(`delete rule inet rosenweg ${chain} handle ${Number(handle)}`);
  for (const { chain, handle } of altBridge || []) z.push(`delete rule bridge rosenweg ${chain} handle ${Number(handle)}`);
  // Kein `ip daddr`: VXLAN und WireGuard lauschen auf 0.0.0.0 (Linux: ein Socket je
  // Port, er unterscheidet nur die VNI). Ein Filter auf die Quelle liesse Rahmen an
  // jede andere Adresse des Routers (Hauptadresse, .n0, Transfer) durch.
  // Annehmen nur aus der Unterlage (eth0, Hausnetz). Verwerfen auf jeder Schnittstelle:
  // der Socket nimmt auch aus den Usernetzen (eth0.<vlan>) an. Dienste des Routers
  // trifft das nicht, deren Ports sind gesperrt (VXLAN_GESPERRTE_PORTS).
  const port = `udp dport ${p.port}`;
  const adressen = vxlanAdressen(p);
  // VNI im VXLAN-Kopf: UDP-Nutzlast Byte 4-6 = Transport-Kopf Bit 96, 24 Bit
  const vniTreffer = `@th,96,24 ${p.vni}`;
  if (istWireguard(p)) {
    // Nur von den Gegenstellen, an jede Adresse: der Router antwortet von seiner
    // Hauptadresse (die Quelle ist noprefixroute), die Gegenstelle roamt dorthin.
    // WireGuard prueft ohnehin jeden Rahmen kryptografisch.
    const { wg } = vxlanNamen(p.vni);
    const t = p.transfer.split('/')[0];
    if (adressen.length) z.push(`insert rule inet rosenweg input iifname "eth0" ${port} ip saddr { ${adressen.join(', ')} } accept comment "${tag}-ein"`);
    z.push(`insert rule inet rosenweg input iifname "${wg}" ip daddr ${t} udp dport ${VXLAN_TUNNEL_PORT} ${vniTreffer} accept comment "${tag}-tunnel"`);
    z.push(`add rule inet rosenweg input ${port} drop comment "${tag}-zu"`);
    // VXLAN im Tunnel lauscht auf allen Adressen: 4789 nur ueber den Tunnel
    z.push(`add rule inet rosenweg input udp dport ${VXLAN_TUNNEL_PORT} drop comment "${tag}-tunnelport"`);
    z.push(`add rule inet rosenweg input iifname "${wg}" drop comment "${tag}-tunnelzu"`);
  } else {
    if (adressen.length) z.push(`insert rule inet rosenweg input iifname "eth0" ${port} ${vniTreffer} ip saddr { ${adressen.join(', ')} } accept comment "${tag}-ein"`);
    z.push(`add rule inet rosenweg input ${port} drop comment "${tag}-zu"`);
  }
  // nur wirksam, wenn br_netfilter geladen ist: dann nicht an policy drop scheitern
  z.push(`add rule inet rosenweg forward iifname "${br}" oifname "${br}" accept comment "${tag}-bruecke"`);
  z.push(`add rule bridge rosenweg forward meta ibrname "${br}" ether daddr 01:80:c2:00:00:00 drop comment "${tag}-bpdu"`);
  if (p.flut_pps) z.push(`add rule bridge rosenweg forward meta ibrname "${br}" meta pkttype { broadcast, multicast } limit rate over ${Number(p.flut_pps)}/second drop comment "${tag}-flut"`);
  return z.join('\n') + '\n';
}

// Uebersicht fuer /health: je VNI die VLANs
function vxlanUebersicht(zustaende, oeffentlich = () => null) {
  const m = {};
  for (const z of zustaende || []) {
    if (!istVxlan(z)) continue;
    const e = m[z.vni] || (m[z.vni] = { vni: z.vni, vxlan_id: z.vxlan_id, quelle: z.quelle, port: z.port, unterlage: z.unterlage || 'klar',
      gegenstellen: z.gegenstellen.length, ...(istWireguard(z) ? { wg_schluessel: oeffentlich(z.vxlan_id) } : {}), vlans: [] });
    e.vlans.push({ vlan: z.vlan, innen: z.innen });
  }
  return Object.values(m);
}

function vxlanMitglieder(vni, ohneVlan) {
  return alleZustaende().filter(z => istVxlan(z) && Number(z.vni) === Number(vni) && Number(z.vlan) !== Number(ohneVlan));
}

// VIDs der Bruecke auf das Soll bringen (alle Netze dieses VXLANs)
function vxlanVidsAbgleichen(vni, mitglieder, steps) {
  const soll = vxlanBrueckeSoll(vni, mitglieder);
  const ist = bridgeVlansParsen(shTry('bridge -j vlan show').out);
  const { br } = vxlanNamen(vni);
  const vorhanden = Object.keys(soll).filter(dev => shTry(`ip -o link show ${dev} | grep -qF ' master ${br} '`).ok);
  befehleAusfuehren(bridgeVlanAbgleichBefehle(soll, ist, vorhanden), steps);
}

// Regeln eines VXLANs setzen (eine Transaktion; scheitert sie, bleibt alles wie vorher)
function vxlanRegelnSetzen(p, steps) {
  const altInet = regelnFinden(shTry('nft -a list table inet rosenweg').out || '', vxlanSuchtexte(p.vni));
  const altBridge = regelnFinden(shTry('nft -a list table bridge rosenweg').out || '', vxlanSuchtexte(p.vni));
  try { shEingabe('nft -f -', vxlanNftSkript(p, altInet, altBridge)); steps.push({ step: 'vx_nft', ok: true }); }
  catch (e) { throw new Error(`vx_nft: ${((e.stderr || '') + '').trim() || e.message}`); }
}
function vxlanRegelnLoeschen(vni) {
  let n = 0;
  for (const fam of ['inet', 'bridge']) {
    const t = regelnFinden(shTry(`nft -a list table ${fam} rosenweg`).out || '', vxlanSuchtexte(vni));
    for (const { chain, handle } of t) shTry(`nft delete rule ${fam} rosenweg ${chain} handle ${handle}`);
    n += t.length;
  }
  return n;
}

// Geroutetes Usernetz (Altbestand oder VRF) dieses VLANs abbauen, bevor es in die Bruecke geht.
function l3Abbauen(vlan, alt, steps) {
  if (alt.prefix6) {
    befehleAusfuehren(v6AbbauBefehle(alt), steps);
    regelnLoeschen(v6Suchtexte(vlan));
  }
  if (hatEinheit(alt)) vrfVlanAbbauen(vlan, alt, steps);
  if (fs.existsSync(`/etc/dnsmasq.d/vlan-${vlan}.conf`)) {
    try { fs.unlinkSync(`/etc/dnsmasq.d/vlan-${vlan}.conf`); } catch {}
    steps.push({ step: 'dnsmasq_alt_rm', ...shTry('systemctl restart dnsmasq') });
  }
  steps.push({ step: 'nftables_vlan_rm', ok: true, removed: regelnLoeschen(vlanSuchtexte(vlan)) });
}

function addVlanVxlan(p, alt, steps) {
  const umg = umgebungErmitteln();
  const andere = alleZustaende().filter(z => Number(z.vlan) !== p.vlan);
  vxlanUmgebungPruefen(p, umg, andere);   // wirft vor jeder Aenderung
  nftGrundlage();
  if (alt && !istVxlan(alt)) l3Abbauen(p.vlan, alt, steps);
  if (istVxlan(alt) && Number(alt.vni) !== p.vni) vxlanVlanAbbauen(p.vlan, alt, steps);
  const { vx, br, vrf, wg } = vxlanNamen(p.vni);
  // Parameter geaendert (Quelle, Port, Lernen, Unterlage): VXLAN neu anlegen
  const det = shTry(`ip -d -o link show ${vx}`);
  if (det.ok && !vxlanLinkStimmt(det.out, p)) steps.push({ step: 'vx_neu', ...shTry(`ip link delete ${vx}`) });
  // Unterlage klar: eine WireGuard-Schnittstelle von frueher weg (der Schluessel bleibt)
  if (!istWireguard(p) && shTry(`ip link show ${wg}`).ok) steps.push({ step: 'wg_del', ...shTry(`ip link delete ${wg}`) });
  // Regeln zuerst: das VXLAN lauscht ab dem Hochfahren auf allen Adressen
  vxlanRegelnSetzen(p, steps);
  befehleAusfuehren(vxlanBefehle(p, umg), steps);
  if (istWireguard(p)) befehleAusfuehren(wgPeerBefehle(p, wgPeersLesen(wg)), steps);
  befehleAusfuehren(fdbAbgleichBefehle(vx, fdbFlutParsen(shTry(`bridge fdb show dev ${vx}`).out), vxlanUnterlage(p).ziele), steps);
  vxlanVidsAbgleichen(p.vni, [p, ...andere.filter(z => istVxlan(z) && Number(z.vni) === p.vni)], steps);
  return { ok: true, vlan: p.vlan, art: 'vxlan', vni: p.vni, vxlan: vx, bruecke: br, vrf, unterlage: p.unterlage,
    ...(istWireguard(p) ? { wireguard: wg, wg_schluessel: wgOeffentlich(p.vxlan_id) } : {}), steps };
}

// Ein VLAN aus seinem VXLAN nehmen; mit dem letzten VLAN alles des VXLANs weg.
// schluesselWeg: das VXLAN verlaesst den Router (DELETE, zurueck ins geroutete
// Usernetz); beim VNI-Wechsel bleibt der WireGuard-Schluessel.
function vxlanVlanAbbauen(vlan, alt, steps, { schluesselWeg = false } = {}) {
  const iface = `eth0.${Number(vlan)}`;
  steps.push({ step: 'vx_vlan_nomaster', ...shTry(`ip link set ${iface} nomaster`) });
  const rest = vxlanMitglieder(alt.vni, vlan);
  if (rest.length) { vxlanVidsAbgleichen(alt.vni, rest, steps); return; }
  steps.push({ step: 'vx_nft_rm', ok: true, removed: vxlanRegelnLoeschen(alt.vni) });
  // Quelle weg, wenn kein anderes VXLAN und keine Einheit (.n0) sie braucht
  const alle = alleZustaende().filter(z => Number(z.vlan) !== Number(vlan));
  const gebraucht = quelleGebraucht(alt.quelle, alle, { ohneVni: alt.vni });
  let maske = null;
  if (!gebraucht && net.isIPv4(String(alt.quelle))) {
    const m = new RegExp(` inet ${String(alt.quelle).replace(/\./g, '\\.')}/(\\d+)`).exec(shTry('ip -4 -o addr show dev eth0').out || '');
    if (m) maske = Number(m[1]);
  }
  const nochDa = alle.some(z => istVxlan(z) && Number(z.vxlan_id) === Number(alt.vxlan_id));
  befehleAusfuehren(vxlanAbbauBefehle(alt.vni, maske ? alt.quelle : null, maske, { schluesselVon: schluesselWeg && !nochDa ? alt.vxlan_id : null }), steps);
}

// Felder des VXLANs (nicht vlan/innen) in den Zustaenden der anderen VLANs
// desselben VXLANs nachfuehren, damit ein Neustart ueberall dasselbe anlegt.
// Andere VNI: nicht anfassen (das VLAN zieht mit seinem eigenen POST um).
function vxlanGeschwisterNachfuehren(p) {
  for (const z of vxlanMitglieder(p.vni, p.vlan)) {
    if (Number(z.vxlan_id) !== p.vxlan_id) continue;
    const neu = { ...p, vlan: z.vlan, innen: z.innen };
    if (JSON.stringify(neu) !== JSON.stringify(z)) { try { zustandSchreiben(neu); } catch (e) { console.error('vxlan Zustand:', e.message); } }
  }
}

// Ist ein VXLAN-VLAN schon genau so eingerichtet? Dann spart der POST den Job.
function vxlanVollstaendig(p) {
  const z = zustandLesen(p.vlan);
  if (!z || JSON.stringify(z) !== JSON.stringify(p)) return false;
  const { vx, br, vrf, tag } = vxlanNamen(p.vni);
  const ok = [
    `ip -o link show eth0.${p.vlan} | grep -qF ' master ${br} '`,
    `ip -o link show ${vx} | grep -qF ' master ${br} '`,
    `ip -o link show ${br} | grep -qF ' master ${vrf} '`,
    `ip -4 -o addr show dev eth0 | grep -qF ' inet ${p.quelle}/'`,
    `nft list chain inet rosenweg input | grep -qF 'comment "${tag}-zu"'`,
  ].every(c => shTry(c).ok);
  if (!ok) return false;
  const det = shTry(`ip -d -o link show ${vx}`);
  if (!det.ok || !vxlanLinkStimmt(det.out, p)) return false;
  if (istWireguard(p) && !wgPeersStimmen(p, wgPeersLesen(vxlanNamen(p.vni).wg))) return false;
  const ziele = vxlanUnterlage(p).ziele;
  const ist = fdbFlutParsen(shTry(`bridge fdb show dev ${vx}`).out);
  return ist.length === ziele.length && ziele.every(g => ist.includes(g));
}

// ----------------------------------- Job-Queue --------------------------
// In-memory Map: job_id -> {status, result?, error?, started_at, finished_at?}
// Pro VLAN gibt's nur einen aktiven Job zur gleichen Zeit (Coalescing).
const jobs = new Map();
const vlanJobs = new Map(); // vlan -> job_id (nur fuer aktive Jobs)

function newJobId() { return crypto.randomBytes(8).toString('hex'); }

function runJob(jobId, fn) {
  jobs.set(jobId, { status: 'pending', started_at: Date.now() });
  setImmediate(() => {
    try {
      const result = fn();
      jobs.set(jobId, { status: 'done', result, started_at: Date.now(), finished_at: Date.now() });
    } catch (e) {
      jobs.set(jobId, { status: 'failed', error: e.message, started_at: Date.now(), finished_at: Date.now() });
    }
  });
}

// Cleanup: Jobs > 5 Min fertig oder > 10 Min pending (zombie) loeschen.
setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) {
    const stale = (j.finished_at && now - j.finished_at > 5 * 60 * 1000)
               || (!j.finished_at && now - j.started_at > 10 * 60 * 1000);
    if (stale) {
      jobs.delete(id);
      for (const [v, jid] of vlanJobs) if (jid === id) vlanJobs.delete(v);
    }
  }
}, 60 * 1000).unref?.();

// ----------------------------------- HTTP -------------------------------

const TOKEN_DIGEST = crypto.createHash('sha256').update(`Bearer ${TOKEN}`).digest();
function tokenOk(header) {
  if (!TOKEN || typeof header !== 'string') return false;
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(header).digest(), TOKEN_DIGEST);
}

function serverStarten() {
const server = http.createServer((req, res) => {
  // Zeitkonstanter Token-Vergleich (D-12/D-15).
  if (!tokenOk(req.headers.authorization)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'unauthorized' }));
  }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 65536) req.destroy(); });
  req.on('end', () => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const json = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && path === '/health') {
        const v6 = umgebungV6();
        return res.end(JSON.stringify({ ok: true, hostname: os.hostname(), vlans: listVlans(), uptime_s: Math.floor(os.uptime()),
          ipv6_eth0: v6.adresse, ipv6_router: v6.router, ra_schutz: udmMacLesen(), faehigkeiten: FAEHIGKEITEN, vxlans: vxlanUebersicht(alleZustaende(), wgOeffentlich) }));
      }
      if (req.method === 'GET' && path === '/vlans') {
        return res.end(JSON.stringify({ vlans: listVlans() }));
      }
      if (req.method === 'POST' && path === '/vlans') {
        let p;
        try { p = eingabenPruefen(json); }
        catch (e) { res.writeHead(400); return res.end(JSON.stringify({ error: e.message })); }
        const vlan = p.vlan;
        // Schritt 1: Idempotenz — wenn VLAN bereits voll konfiguriert ist,
        // sofort done. Spart 1-3s systemctl-restart. Ohne Einheit nur, wenn das
        // VLAN nicht noch in einem VRF steckt (sonst muss der Job es abbauen).
        const z = zustandLesen(vlan);
        const fertig = istVxlan(p) ? vxlanVollstaendig(p) : istVxlan(z) ? false : p.einheit === undefined
          ? (vlanFullyConfigured(vlan) && !hatEinheit(z) && ((z && z.prefix6) || null) === (p.prefix6 || null)
             && dateiGleich(`/etc/dnsmasq.d/vlan-${vlan}.conf`, dnsmasqAltConf(p))
             && altRegeln(p).every(([c, r]) => shTry(`nft list chain inet rosenweg ${c} | grep -qF '${r}'`).ok)
             && (!p.prefix6 || shTry(`nft list chain inet rosenweg raw_pre | grep -qF 'comment "un-${vlan}-quelle6"'`).ok)
             && (!p.prefix6 || shTry(`ip -6 -o addr show dev eth0.${vlan} | grep -qF ' inet6 ${gateway6(p.prefix6)}/64 '`).ok))
          : vrfVollstaendig(p);
        if (fertig) {
          // Zustand trotzdem festhalten, damit ein Neustart das VLAN wiederherstellt.
          try { zustandSchreiben(p); } catch {}
          weiterleitungEin();
          return res.end(JSON.stringify({
            ok: true, vlan, applied: false, skipped: 'already_configured', dns6_angekuendigt: angekuendigterDns6(p),
            ...(dns6Hinweis(json, p) ? { dns6_hinweis: dns6Hinweis(json, p) } : {}),
            ...(p.einheit !== undefined && !istVxlan(p) ? { vrf: vrfNamen(p.einheit, p.vrf).vrf } : {}),
          }));
        }
        // Schritt 2: Job-Coalescing — wenn fuer dieses VLAN schon ein Job
        // laeuft, dessen ID zurueckgeben. Verhindert doppelte konkurrente
        // Apply-Versuche bei retry-happy Callern.
        const existingJobId = vlanJobs.get(vlan);
        if (existingJobId && jobs.has(existingJobId)) {
          const j = jobs.get(existingJobId);
          if (j.status === 'pending') {
            res.writeHead(202);
            return res.end(JSON.stringify({ job_id: existingJobId, status: 'pending', coalesced: true }));
          }
        }
        // Schritt 3: neuer Job — sofort 202 + job_id zurueck, Apply async.
        const jobId = newJobId();
        vlanJobs.set(vlan, jobId);
        runJob(jobId, () => addVlan(p));
        res.writeHead(202);
        return res.end(JSON.stringify({ job_id: jobId, status: 'pending' }));
      }
      const jm = /^\/jobs\/([0-9a-f]+)$/.exec(path);
      if (req.method === 'GET' && jm) {
        const j = jobs.get(jm[1]);
        if (!j) { res.writeHead(404); return res.end(JSON.stringify({ error: 'job_not_found' })); }
        return res.end(JSON.stringify({ job_id: jm[1], ...j }));
      }
      const pm = /^\/vlans\/(\d+)\/portfreigaben$/.exec(path);
      if (pm) {
        const v = Number(pm[1]);
        if (!Number.isInteger(v) || v < 1 || v > 4094) { res.writeHead(400); return res.end(JSON.stringify({ error: 'vlan invalid' })); }
        if (req.method === 'GET') {
          const listing = shTry('nft list table inet rosenweg').out || '';
          // quellen/nur_ipv6: dieser CT kennt die Haeuserwahl und Freigaben nur fuer IPv6
          return res.end(JSON.stringify({ vlan: v, freigaben: (pfZustandLesen(v) || { freigaben: [] }).freigaben,
            regeln: listing.split('\n').filter(z => z.includes(`comment "pf-${v}-`)).length, quellen: true, nur_ipv6: true }));
        }
        if (req.method === 'PUT') {
          // nicht gleichzeitig mit einem laufenden VLAN-Job (der baut Regeln um)
          const jid = vlanJobs.get(v);
          if (jid && jobs.has(jid) && jobs.get(jid).status === 'pending') {
            res.writeHead(409); return res.end(JSON.stringify({ error: 'VLAN-Job laeuft noch, spaeter erneut' }));
          }
          try { portfreigabenPruefen(json.freigaben, zustandLesen(v)); }
          catch (e) { res.writeHead(400); return res.end(JSON.stringify({ error: e.message })); }
          return res.end(JSON.stringify(portfreigabenAnwenden(v, json.freigaben)));
        }
      }
      const dm = /^\/vlans\/(\d+)$/.exec(path);
      if (req.method === 'DELETE' && dm) {
        const v = Number(dm[1]);
        if (!Number.isInteger(v) || v < 1 || v > 4094) { res.writeHead(400); return res.end(JSON.stringify({ error: 'vlan invalid' })); }
        return res.end(JSON.stringify(removeVlan(v)));
      }
      res.writeHead(404); return res.end(JSON.stringify({ error: 'not_found' }));
    } catch (e) {
      res.writeHead(500); res.end(JSON.stringify({ error: e.message }));
    }
  });
});

server.listen(PORT, LISTEN, () => console.log(`router-api ${LISTEN}:${PORT}`));
}

if (ALS_DIENST) {
  const fehler = startWiederherstellen();
  // eth0/Default-Route kann beim Start noch fehlen: fehlgeschlagene VLANs einmal nachholen.
  if (fehler.length) setTimeout(() => startWiederherstellen({ nurVlans: fehler }), 30_000).unref?.();
  // RA-Schutz nachfuehren (ARP beim Start evtl. noch leer, UDM getauscht)
  setInterval(() => { try { raSchutz(); } catch (e) { console.error('raSchutz:', e.message); } }, 5 * 60 * 1000).unref?.();
  serverStarten();
}

module.exports = {
  eingabenPruefen, eth0Parsen, vrfPruefen, vrfNamen, vrfBefehle, vrfAbbauBefehle,
  dnsmasqVrfConf, dnsmasqAltConf, altRegeln, altRegelnVeraltet, regelnFinden, vlanSuchtexte, einheitSuchtexte, netzVon,
  FAEHIGKEITEN, vrfRegel, einheitAbbauBefehle, vrfNochGebraucht, vrfFremdeEinheit, dns6Hinweis,
  prefix6Pruefen, gateway6, dns6Pruefen, angekuendigterDns6, eth0V6Parsen, v6Befehle, v6AbbauBefehle, v6Suchtexte, dnsmasqRaZeilen, SYSCTL_INHALT,
  macParsen, macPruefen, eui64LinkLocal, raSchutzBefehle, raSchutzTag,
  portfreigabenPruefen, pfQuellen4, pfQuellen6, pfRegeln, pfSkript, pfSuchtexte, pfTag, pfBindung, pfBindungGleich,
  vxlanEingabenPruefen, vxlanNamen, vxlanUmgebungPruefen, vxlanVids, vxlanBrueckeSoll, bridgeVlansParsen, bridgeVlanAbgleichBefehle,
  vxlanLinkStimmt, fdbFlutParsen, fdbAbgleichBefehle, vxlanBefehle, vxlanAbbauBefehle, vxlanNftSkript, vxlanSuchtexte, vxlanUebersicht, istVxlan,
  istWireguard, vxlanUnterlage, wgBefehle, wgPeersParsen, wgPeerBefehle, wgPeersStimmen, wgSchluesselDatei, quelleGebraucht,
};
