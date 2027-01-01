// Usernetze mit VXLAN auf einem MikroTik-Router (RouterOS 7, API über api-ssl, lib/routeros.js), z. B. der
// CRS309 «r9-wohnungen» (Entwurf docs/usernetze-vxlan.md, Entscheide Stefan
// 18.12.2026). Gegenstück zu router-api/server.js «VXLAN» im Router-CT:
// Brücke zwischen den Rosenweg-VLANs der Netze und einem VXLAN, dessen
// Gegenstellen die Wohnung angibt; eigenes VRF je VXLAN, kein Gateway, kein
// DHCP, kein NAT.
//
// Einträge und Kommentare (nur solche werden geändert oder gelöscht):
//   «rosenweg: vx-<vni>»   alles, was zum VXLAN gehört: /interface/vxlan vx-<vni>,
//                          vteps je Gegenstelle, Brücke br-vx<vni> (vlan-filtering,
//                          ohne STP), Brückenport vx-<vni>, VRF vx<vni>, Brückenfilter
//                          (keine BPDUs, optional Flut-Grenze), Adressliste
//                          vx-<vni>-gegenstellen, Filter input (UDP nur von den
//                          Gegenstellen), keine Queue (wirkt nicht, siehe unten),
//                          Quelle im Hausnetz (wenn sie nicht schon da ist)
//                          und ihr Eintrag in der Adressliste vx-<vni>-quelle (wer sie braucht);
//                          bei unterlage wireguard zusätzlich /interface/wireguard wg-vx<vni>,
//                          Peers je Gegenstelle und die Transferadresse <transfer .1>/24
//   «rosenweg: un-<vlan>»  je Netz: VLAN-Interface un-<vlan> auf dem Uplink, Brückenport
//                          (pvid = Brücken-VID) und /interface/bridge/vlan
//
// Unterlage wireguard: RouterOS erzeugt den privaten Schlüssel beim Anlegen selbst;
// heraus geht nur «public-key» (private-key wird nie gelesen weitergegeben). VXLAN
// läuft dann mit local-address <transfer .1> und Port 4789 im Tunnel, vteps auf die
// Transferadressen; der Port des VXLANs ist der von WireGuard (lauscht auf allen Adressen).
//
// Vor dem Bau auf der CRS309 zu prüfen (Entwurf; hier nur gegen die Attrappe getestet):
//   - Brücke im VRF, während local-address der VXLAN in main liegt
//   - Durchsatz: VXLAN und Software-Brücke laufen über die CPU
//   - Filter input: RouterOS sieht die VNI nicht; darum ist der Port je Router eindeutig
//     (auch bei klar), und die Filter prüfen keine Zieladresse (VXLAN und WireGuard
//     lauschen auf allen Adressen). Port 4789 nimmt der Filter nur aus dem Tunnel an
//     <transfer .1> an; ein klares VXLAN auf 4789 schliesst darum WireGuard aus.
//   - WireGuard: Felder endpoint-address/endpoint-port/allowed-address/persistent-keepalive
//     (RouterOS 7.x), VXLAN mit local-address auf einer WireGuard-Adresse, MTU 1420.
'use strict';

const { brueckenVids, TUNNEL_PORT, WG_MTU, SCHLUESSEL_RE, portGesperrt } = require('./usernetz-vxlan');

const K = 'rosenweg:';
const kVx = vni => `${K} vx-${vni}`;
const kUn = v => `${K} un-${v}`;
const istWahr = v => v === true || v === 'true' || v === 'yes';
// Adressliste je VXLAN: welche Quelle es braucht (je VXLAN eigene Liste, denn RouterOS
// lehnt dieselbe Adresse zweimal in einer Liste ab, und zwei VXLANs teilen oft die .n0)
const quellenListe = vni => `vx-${vni}-quelle`;
const QUELLEN_RE = /^vx-\d+-quelle$/;
// WireGuard-Schnittstellen nur mit diesen Feldern lesen: nie den privaten Schlüssel
const WG_FELDER = '/interface/wireguard?.proplist=.id,name,comment,listen-port,mtu,public-key';
// Keine Bandbreitengrenze je VXLAN auf RouterOS (Hardware-Test #429, 01.01.2027):
// VXLAN-Verkehr läuft nur durch die Brücke (Layer 2). simple queue und queue tree
// zählen ihn nicht (auch ohne FastPath), Interface-Queues lehnt RouterOS auf VXLAN-,
// VLAN- und Brückenschnittstellen ab. Eine früher angelegte Queue vx-<vni> mit unserem
// Kommentar räumt einrichten/abbauen weg.
const queueName = vni => `vx-${vni}`;
// Dienste, die RouterOS für Schnittstellen selbst (dynamic) in /ip/service anlegt
const SCHNITTSTELLEN_DIENSTE = ['vxlan', 'wireguard'];
// Belegte Ports eines VXLANs auf RouterOS: aussen (Filter) und im Tunnel
const portsVon = (unterlage, port) => (unterlage === 'wireguard' ? { aussen: [port], tunnel: [TUNNEL_PORT] } : { aussen: [port], tunnel: [] });

class VxlanRouterosFehler extends Error {}

function ganz(v, min, max, name) {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isInteger(n) || n < min || n > max) throw new VxlanRouterosFehler(`${name} ungültig: ${v}`);
  return n;
}
function ip4(v, name) {
  const s = String(v || '').trim();
  if (!/^(\d{1,3})(\.\d{1,3}){3}$/.test(s) || s.split('.').some(o => Number(o) > 255)) throw new VxlanRouterosFehler(`${name} ungültig: ${v}`);
  return s;
}

// Eingaben prüfen und Namen rechnen. p: { vxlan_id, vni, port, quelle, mtu, lernen,
// gegenstellen[], netze[{vlan, innen}], client_vlan, uplink[, flut_pps] }
function plan(p) {
  const vni = ganz(p.vni, 1, 16777215, 'VNI');
  const port = ganz(p.port, 1, 65535, 'Port');
  if (portGesperrt(port)) throw new VxlanRouterosFehler(`Port ${port} gehört einem Dienst des Routers (${portGesperrt(port)})`);
  const mtu = ganz(p.mtu, 1280, 1500, 'MTU');
  const cv = ganz(p.client_vlan, 2, 254, 'Client-VLAN');
  const quelle = ip4(p.quelle, 'Quelle');
  if (!quelle.startsWith(`100.64.${cv}.`)) throw new VxlanRouterosFehler(`Quelle ${quelle} liegt nicht im Hausnetz 100.64.${cv}.0/24`);
  if (!Array.isArray(p.gegenstellen)) throw new VxlanRouterosFehler('Gegenstellen fehlen');
  if (p.unterlage !== 'klar' && p.unterlage !== 'wireguard') throw new VxlanRouterosFehler("Unterlage muss 'klar' oder 'wireguard' sein");
  const wg = p.unterlage === 'wireguard';
  let transfer = null, peers = [];
  if (wg) {
    const m = /^100\.127\.(\d{1,3})\.1\/24$/.exec(String(p.transfer || ''));
    if (!m || Number(m[1]) > 255) throw new VxlanRouterosFehler('Transfernetz ungültig (100.127.<n>.1/24)');
    if (port === TUNNEL_PORT) throw new VxlanRouterosFehler(`Port ${TUNNEL_PORT} ist bei WireGuard der VXLAN-Port im Tunnel`);
    transfer = `100.127.${Number(m[1])}.1`;
    for (const g of p.gegenstellen) {
      const adresse = ip4(g && g.adresse, 'Gegenstelle');
      if (!SCHLUESSEL_RE.test(String(g.schluessel || ''))) throw new VxlanRouterosFehler(`Gegenstelle ${adresse}: Schlüssel ungültig`);
      const t = ip4(g.transfer, 'Transferadresse');
      const letzte = Number(t.split('.')[3]);
      if (!t.startsWith(`100.127.${Number(m[1])}.`) || letzte < 2 || letzte > 254) throw new VxlanRouterosFehler(`Gegenstelle ${adresse}: Transferadresse ${t} nicht im Transfernetz`);
      if (peers.some(x => x.adresse === adresse || x.transfer === t || x.schluessel === g.schluessel)) throw new VxlanRouterosFehler(`Gegenstelle ${adresse} doppelt`);
      peers.push({ adresse, schluessel: String(g.schluessel), transfer: t });
    }
  }
  const gegenstellen = wg ? peers.map(x => x.adresse) : [...new Set(p.gegenstellen.map(g => ip4(g, 'Gegenstelle')))];
  if (gegenstellen.includes(quelle)) throw new VxlanRouterosFehler('Der Router ist nie seine eigene Gegenstelle');
  const netze = (p.netze || []).map(n => ({ vlan: ganz(n.vlan, 2, 4094, 'VLAN'), innen: n.innen === 'untagged' ? 'untagged' : ganz(n.innen, 1, 4094, 'innere ID') }));
  if (new Set(netze.map(n => n.vlan)).size !== netze.length) throw new VxlanRouterosFehler('VLAN doppelt');
  if (new Set(netze.map(n => String(n.innen))).size !== netze.length) throw new VxlanRouterosFehler('Innere ID oder ungetaggt doppelt');
  if (!p.uplink || !/^[A-Za-z0-9._-]{1,40}$/.test(String(p.uplink))) throw new VxlanRouterosFehler('Uplink fehlt');
  const vids = brueckenVids(netze);
  const untagged = netze.find(n => n.innen === 'untagged');
  return {
    vni, port, mtu, cv, quelle, gegenstellen, uplink: String(p.uplink), lernen: !!p.lernen,
    unterlage: p.unterlage, transfer, peers,
    // wohin das VXLAN sendet: klar direkt, wireguard über das Transfernetz
    local: wg ? transfer : quelle, vxPort: wg ? TUNNEL_PORT : port, vteps: wg ? peers.map(x => x.transfer) : gegenstellen,
    flut_pps: p.flut_pps ? ganz(p.flut_pps, 1, 1000000, 'Flut-Grenze') : null,
    vx: `vx-${vni}`, br: `br-vx${vni}`, vrf: `vx${vni}`, wg: `wg-vx${vni}`, liste: `vx-${vni}-gegenstellen`,
    netze: netze.map(n => ({ ...n, iface: `un-${n.vlan}`, ...vids.get(n.vlan) })),
    pvidVx: untagged ? vids.get(untagged.vlan).vid : 1,
  };
}

function erstelleVxlanRouteros({ anfrage }) {
  const get = async pfad => (await anfrage('GET', pfad)) || [];
  const id = x => encodeURIComponent(x['.id']);
  const neu = async (pfad, body) => anfrage('PUT', pfad, body);
  const patch = async (pfad, x, body) => anfrage('PATCH', `${pfad}/${id(x)}`, body);
  const weg = async (pfad, x) => anfrage('DELETE', `${pfad}/${id(x)}`);

  // Eintrag mit diesem Kommentar und passenden Schlüsselfeldern sicherstellen
  async function sicher(pfad, liste, comment, body, schluessel, s, extra = {}) {
    const da = liste.find(x => x.comment === comment && schluessel.every(f => String(x[f]) === String(body[f])));
    if (!da) {
      const r = await neu(pfad, { ...body, comment, ...extra });
      liste.push({ ...body, comment, '.id': r && r['.id'] });
      s.push(`neu ${pfad} ${comment}`);
      return;
    }
    const anders = {};
    for (const [f, w] of Object.entries(body)) if (String(da[f] ?? '') !== String(w)) anders[f] = w;
    if (Object.keys(anders).length) { await patch(pfad, da, anders); Object.assign(da, anders); s.push(`geändert ${pfad} ${comment}`); }
  }

  // Firewall-Einträge eines VXLANs (accept/drop), damit sich die Quelle wiederfinden lässt
  const istVxKommentar = e => /^rosenweg: vx-\d+$/.test(String(e.comment || ''));
  // Erste Regel in input, die nicht zu einem VXLAN gehört und nicht «established» annimmt:
  // davor kommen unsere Regeln, damit weder eine allgemeine Drop-Regel die Gegenstellen
  // noch eine allgemeine Accept-Regel fremde Absender durchlässt.
  const anker = filter => filter.find(e => e.chain === 'input' && !istVxKommentar(e)
    && !(e.action === 'accept' && /established/.test(String(e['connection-state'] || ''))));

  function hausIface(adressen, cv) {
    const a = adressen.find(x => String(x.address || '').startsWith(`100.64.${cv}.`) && !istWahr(x.disabled) && !istWahr(x.dynamic)
      && !/^rosenweg: (e\d+|vx-\d+)$/.test(String(x.comment || '')));
    if (!a) throw new VxlanRouterosFehler(`Router hat keine Adresse im Hausnetz 100.64.${cv}.0/24`);
    return a.interface;
  }

  async function einrichten(eingabe) {
    const x = plan(eingabe);
    const s = [];
    const c = kVx(x.vni);
    const [vlans, vxlans, vteps, bruecken, ports, bvlans, bfilter, vrfs, adr, liste, filter, wgs, wgPeers, dienste, queues] = await Promise.all([
      get('/interface/vlan'), get('/interface/vxlan'), get('/interface/vxlan/vteps'), get('/interface/bridge'),
      get('/interface/bridge/port'), get('/interface/bridge/vlan'), get('/interface/bridge/filter'), get('/ip/vrf'),
      get('/ip/address'), get('/ip/firewall/address-list'), get('/ip/firewall/filter'),
      get(WG_FELDER), x.unterlage === 'wireguard' ? get('/interface/wireguard/peers') : Promise.resolve([]),
      get('/ip/service?.proplist=name,port,disabled,dynamic'),
      get('/queue/simple'),
    ]);
    const haus = hausIface(adr, x.cv);

    // Fremde Einträge mit unseren Namen: nie übernehmen (fail-closed)
    const fremd = (l, name, was) => { const f = l.find(e => e.name === name && e.comment !== c); if (f) throw new VxlanRouterosFehler(`${was} ${name} gibt es schon ohne Kommentar ${c}`); };
    fremd(vxlans, x.vx, 'VXLAN'); fremd(bruecken, x.br, 'Brücke'); fremd(vrfs, x.vrf, 'VRF'); fremd(wgs, x.wg, 'WireGuard');
    // VNI je Router eindeutig (auch über verschiedene Ports)
    const andereVni = vxlans.find(e => Number(e.vni) === x.vni && e.name !== x.vx);
    if (andereVni) throw new VxlanRouterosFehler(`VNI ${x.vni} ist auf diesem Router belegt`);
    // Port, den der Router schon selbst braucht: fremde WireGuard-Schnittstellen und
    // eingeschaltete Dienste (/ip/service, auch wenn TCP: lieber nicht doppelt)
    const eigenePorts = [x.port, ...(x.unterlage === 'wireguard' ? [TUNNEL_PORT] : [])];
    const fremdWg = wgs.find(e => !/^rosenweg: vx-\d+$/.test(String(e.comment || '')) && eigenePorts.includes(Number(e['listen-port'])));
    if (fremdWg) throw new VxlanRouterosFehler(`Port ${fremdWg['listen-port']} belegt die WireGuard-Schnittstelle ${fremdWg.name} des Routers`);
    // RouterOS 7.22 führt jede VXLAN- und WireGuard-Schnittstelle selbst als dynamischen
    // Dienst «vxlan» bzw. «wireguard» auf (Hardware-Test #429, 01.01.2027). Die gehören zu
    // Schnittstellen; deren Ports prüfen die Abfragen oben und unten (auch fremde).
    const dienst = dienste.find(e => !istWahr(e.disabled) && eigenePorts.includes(Number(e.port))
      && !(istWahr(e.dynamic) && SCHNITTSTELLEN_DIENSTE.includes(String(e.name))));
    if (dienst) throw new VxlanRouterosFehler(`Port ${dienst.port} belegt der Dienst ${dienst.name} des Routers`);
    // Fremde VXLAN-Schnittstelle (ohne unseren Kommentar) auf einem unserer Ports
    const fremdVx = vxlans.find(e => !/^rosenweg: vx-\d+$/.test(String(e.comment || '')) && eigenePorts.includes(Number(e.port)));
    if (fremdVx) throw new VxlanRouterosFehler(`Port ${fremdVx.port} belegt die VXLAN-Schnittstelle ${fremdVx.name} des Routers`);
    // RouterOS trennt VXLANs im Tunnel (alle auf 4789) nicht nach der VNI: bis zum
    // Hardware-Test höchstens ein VXLAN mit WireGuard je Router
    if (x.unterlage === 'wireguard' && vxlans.some(v => /^rosenweg: vx-\d+$/.test(String(v.comment || '')) && v.name !== x.vx && String(v['local-address'] || '').startsWith('100.127.'))) {
      throw new VxlanRouterosFehler('Auf diesem Router gibt es schon ein VXLAN mit WireGuard — vorerst nur eines je RouterOS-Router');
    }
    // Port je Router eindeutig (RouterOS filtert nicht nach VNI): aussen der Port des
    // VXLANs bzw. von WireGuard, im Tunnel 4789 (nur WireGuard-VXLANs teilen ihn)
    const belegt = portsVon(x.unterlage, x.port);
    for (const v of vxlans.filter(e => /^rosenweg: vx-\d+$/.test(String(e.comment || '')) && e.name !== x.vx)) {
      const istWg = String(v['local-address'] || '').startsWith('100.127.');
      const w = wgs.find(e => e.name === `wg-vx${v.vni}`);
      const andere = portsVon(istWg ? 'wireguard' : 'klar', istWg ? Number(w && w['listen-port']) : Number(v.port));
      if (belegt.aussen.some(p => andere.aussen.includes(p) || andere.tunnel.includes(p)) || belegt.tunnel.some(p => andere.aussen.includes(p))) {
        throw new VxlanRouterosFehler(`Port ${x.port} ist auf diesem Router belegt (RouterOS trennt VXLANs nur nach dem Port)`);
      }
    }
    for (const n of x.netze) {
      const v = vlans.find(e => e.name === n.iface || (Number(e['vlan-id']) === n.vlan && e.interface === x.uplink));
      if (v && v.comment !== kUn(n.vlan)) throw new VxlanRouterosFehler(`VLAN ${n.vlan}: fremdes Interface ${v.name} auf dem Router`);
      // Ein geroutetes Usernetz (lib/usernetz-routeros.js) zuerst abbauen
      if (adr.some(a => a.comment === kUn(n.vlan)) || vrfs.some(f => String(f.interfaces || '').split(',').includes(n.iface))) {
        throw new VxlanRouterosFehler(`VLAN ${n.vlan} ist noch als geroutetes Usernetz eingerichtet — zuerst abbauen`);
      }
      const p = ports.find(e => e.interface === n.iface && e.bridge !== x.br);
      if (p) throw new VxlanRouterosFehler(`${n.iface} hängt schon an der Brücke ${p.bridge}`);
    }

    // 1) Quelle im Hausnetz: wenn nicht schon auf dem Router, darf sie kein anderes Gerät haben
    if (!adr.some(a => String(a.address).startsWith(`${x.quelle}/`))) {
      const arp = await get('/ip/arp');
      const f = arp.find(e => e.address === x.quelle && e['mac-address'] && !['failed', 'incomplete'].includes(String(e.status || '')));
      if (f) throw new VxlanRouterosFehler(`Quelle ${x.quelle} gehört im Hausnetz schon ${f['mac-address']}`);
      await neu('/ip/address', { address: `${x.quelle}/24`, interface: haus, comment: c });
      s.push(`neu Quelle ${x.quelle}`);
    }
    // Quellenwechsel: eine alte Quelle dieses VXLANs abbauen (oder an ein anderes
    // VXLAN weitergeben, das sie noch braucht)
    for (const a of adr.filter(e => e.comment === c && e.interface !== x.wg)) {
      const ip = String(a.address).split('/')[0];
      if (ip !== x.quelle) await quelleLoesen(a, ip, c, liste, s);
    }

    // 2) Filter vor dem VXLAN: UDP an Quelle/Port nur von den Gegenstellen.
    //    accept vor jeden drop eines VXLANs (place-before), drop ans Ende.
    const inListe = liste.filter(e => e.list === x.liste && e.comment === c);
    for (const e of inListe) if (!x.gegenstellen.includes(e.address)) { await weg('/ip/firewall/address-list', e); s.push(`weg Gegenstelle ${e.address}`); }
    for (const g of x.gegenstellen) if (!inListe.some(e => e.address === g)) { await neu('/ip/firewall/address-list', { list: x.liste, address: g, comment: c }); s.push(`neu Gegenstelle ${g}`); }
    // Welche Quelle dieses VXLAN braucht (für Quellenwechsel und Abbau)
    const ql = quellenListe(x.vni);
    for (const e of liste.filter(e => e.list === ql && e.comment === c && e.address !== x.quelle)) await weg('/ip/firewall/address-list', e);
    if (!liste.some(e => e.list === ql && e.comment === c && e.address === x.quelle)) await neu('/ip/firewall/address-list', { list: ql, address: x.quelle, comment: c });
    // Soll der Filter, ohne Zieladresse (VXLAN und WireGuard lauschen auf allen Adressen):
    // Port nur von den Gegenstellen, sonst drop; wireguard: aus dem Tunnel nur UDP 4789
    // an <transfer .1>, 4789 von aussen drop, sonst aus dem Tunnel drop.
    const fSoll = [
      // annehmen nur aus dem Hausnetz (Unterlage); verwerfen auf jeder Schnittstelle
      { chain: 'input', 'in-interface': haus, protocol: 'udp', 'dst-port': String(x.port), action: 'accept', 'src-address-list': x.liste },
      { chain: 'input', protocol: 'udp', 'dst-port': String(x.port), action: 'drop' },
    ];
    if (x.unterlage === 'wireguard') {
      fSoll.push({ chain: 'input', 'in-interface': x.wg, protocol: 'udp', 'dst-address': x.transfer, 'dst-port': String(TUNNEL_PORT), action: 'accept' });
      fSoll.push({ chain: 'input', protocol: 'udp', 'dst-port': String(TUNNEL_PORT), action: 'drop' });
      fSoll.push({ chain: 'input', 'in-interface': x.wg, action: 'drop' });
    }
    const fKey = ['chain', 'action', 'protocol', 'dst-address', 'dst-port', 'src-address-list', 'in-interface'];
    const fSchl = r => fKey.map(f => String(r[f] ?? '')).join('|');
    for (const e of filter.filter(e => e.comment === c)) {
      if (!fSoll.some(r => fSchl(r) === fSchl(e))) { await weg('/ip/firewall/filter', e); filter.splice(filter.indexOf(e), 1); s.push(`weg Filter ${e.action}`); }
    }
    // Regeln anlegen; die für die WireGuard-Schnittstelle erst, wenn es sie gibt (RouterOS
    // lehnt eine Regel für eine unbekannte Schnittstelle ab), aber vor den Peers
    const filterAnlegen = async nur => { for (const r of fSoll.filter(nur)) {
      if (filter.some(e => e.comment === c && fSchl(e) === fSchl(r))) continue;
      // accept vor jeden drop eines VXLANs und vor die erste allgemeine Regel; drop vor die allgemeine Regel
      const vor = r.action === 'accept' ? (filter.find(e => istVxKommentar(e) && e.action === 'drop') || anker(filter)) : anker(filter);
      const neuE = await neu('/ip/firewall/filter', { ...r, comment: c, ...(vor ? { 'place-before': vor['.id'] } : {}) });
      const e = { ...r, comment: c, '.id': neuE && neuE['.id'] };
      const i = vor ? filter.indexOf(vor) : -1;
      if (i >= 0) filter.splice(i, 0, e); else filter.push(e);
      s.push(`neu Filter ${r.action}`);
    } };
    await filterAnlegen(r => r['in-interface'] !== x.wg);

    // 2b) WireGuard: Schnittstelle (Schlüssel erzeugt RouterOS), Transferadresse, Peers
    let wgSchluessel = null;
    if (x.unterlage === 'wireguard') {
      await sicher('/interface/wireguard', wgs, c, { name: x.wg, 'listen-port': String(x.port), mtu: String(WG_MTU) }, ['name'], s);
      await filterAnlegen(r => r['in-interface'] === x.wg);
      await sicher('/ip/address', adr, c, { address: `${x.transfer}/24`, interface: x.wg }, ['interface'], s);
      const eigenePeers = wgPeers.filter(e => e.comment === c);
      for (const e of eigenePeers) if (e.interface !== x.wg || !x.peers.some(g => g['schluessel'] === e['public-key'])) { await weg('/interface/wireguard/peers', e); s.push('weg Peer'); }
      for (const g of x.peers) {
        await sicher('/interface/wireguard/peers', eigenePeers.filter(e => e.interface === x.wg), c, { interface: x.wg, 'public-key': g.schluessel,
          'endpoint-address': g.adresse, 'endpoint-port': String(x.port), 'allowed-address': `${g.transfer}/32`, 'persistent-keepalive': '25s' }, ['interface', 'public-key'], s);
      }
      // nur den öffentlichen Schlüssel lesen und weitergeben
      const w = (await get(WG_FELDER)).find(e => e.name === x.wg && e.comment === c);
      wgSchluessel = w && SCHLUESSEL_RE.test(String(w['public-key'] || '')) ? String(w['public-key']) : null;
    } else {
      // zurück auf klar: WireGuard-Teile dieses VXLANs weg
      for (const pf of ['/interface/wireguard/peers', '/interface/wireguard']) for (const e of await get(pf === '/interface/wireguard' ? WG_FELDER : pf)) if (e.comment === c) { await weg(pf, e); s.push(`weg ${pf}`); }
      for (const a of adr.filter(e => e.comment === c && e.interface === x.wg)) { await weg('/ip/address', a); s.push('weg Transferadresse'); }
    }

    // 3) VXLAN und Gegenstellen (vteps)
    await sicher('/interface/vxlan', vxlans, c, { name: x.vx, vni: String(x.vni), port: String(x.vxPort), 'local-address': x.local, mtu: String(x.mtu), learning: x.lernen ? 'yes' : 'no' }, ['name'], s);
    // wirkungslose Queue aus einer früheren Version weg (nur unsere, mit Kommentar)
    for (const e of queues) if (e.comment === c && e.name === queueName(x.vni)) { await weg('/queue/simple', e); s.push('weg /queue/simple'); }
    const eigeneVteps = vteps.filter(e => e.comment === c);
    for (const e of eigeneVteps) if (e.interface !== x.vx || !x.vteps.includes(e['remote-ip'])) { await weg('/interface/vxlan/vteps', e); s.push(`weg vtep ${e['remote-ip']}`); }
    for (const g of x.vteps) {
      if (!eigeneVteps.some(e => e.interface === x.vx && e['remote-ip'] === g)) { await neu('/interface/vxlan/vteps', { interface: x.vx, 'remote-ip': g, comment: c }); s.push(`neu vtep ${g}`); }
    }

    // 4) Brücke (VLAN-fähig, ohne STP), VRF, Filter in der Brücke
    await sicher('/interface/bridge', bruecken, c, { name: x.br, 'vlan-filtering': 'yes', 'protocol-mode': 'none', mtu: String(x.mtu) }, ['name'], s);
    await sicher('/ip/vrf', vrfs, c, { name: x.vrf, interfaces: x.br }, ['name'], s);
    const bfKey = ['chain', 'action', 'in-bridge', 'packet-type', 'dst-mac-address'];
    const bfSoll = [{ chain: 'forward', 'in-bridge': x.br, 'dst-mac-address': '01:80:C2:00:00:00/FF:FF:FF:FF:FF:FF', action: 'drop' }];
    if (x.flut_pps) {
      for (const t of ['broadcast', 'multicast']) {
        bfSoll.push({ chain: 'forward', 'in-bridge': x.br, 'packet-type': t, action: 'accept', limit: `${x.flut_pps}/1s,${x.flut_pps}` });
        bfSoll.push({ chain: 'forward', 'in-bridge': x.br, 'packet-type': t, action: 'drop' });
      }
    }
    const bfSchluessel = r => bfKey.map(f => String(r[f] ?? '')).join('|');
    for (const e of bfilter.filter(e => e.comment === c)) {
      if (!bfSoll.some(r => bfSchluessel(r) === bfSchluessel(e))) { await weg('/interface/bridge/filter', e); s.push('weg Brückenfilter'); }
    }
    for (const r of bfSoll) await sicher('/interface/bridge/filter', bfilter.filter(e => e.comment === c && bfSchluessel(e) === bfSchluessel(r)), c, r, bfKey, s);

    // 5) Netze heraus, die nicht mehr dazugehören (Port, Brücken-VLAN, VLAN-Interface)
    const soll = new Set(x.netze.map(n => n.iface));
    for (const p of ports.filter(e => e.bridge === x.br && /^rosenweg: un-\d+$/.test(String(e.comment || '')) && !soll.has(e.interface))) {
      await netzHeraus(Number(String(p.comment).replace(`${K} un-`, '')), x.br, s);
    }

    // 6) Brückenport vx-<vni>, je Netz VLAN-Interface, Port und Brücken-VLAN
    await sicher('/interface/bridge/port', ports, c, { bridge: x.br, interface: x.vx, pvid: String(x.pvidVx),
      'frame-types': x.netze.some(n => n.untagged) ? 'admit-all' : 'admit-only-vlan-tagged', 'ingress-filtering': 'yes' }, ['bridge', 'interface'], s);
    for (const n of x.netze) {
      if (!vlans.some(e => e.comment === kUn(n.vlan))) {
        await neu('/interface/vlan', { name: n.iface, interface: x.uplink, 'vlan-id': String(n.vlan), comment: kUn(n.vlan) });
        s.push(`neu VLAN ${n.iface}`);
      }
      await sicher('/interface/bridge/port', ports, kUn(n.vlan), { bridge: x.br, interface: n.iface, pvid: String(n.vid),
        'frame-types': 'admit-only-untagged-and-priority-tagged', 'ingress-filtering': 'yes' }, ['bridge', 'interface'], s);
      await sicher('/interface/bridge/vlan', bvlans, kUn(n.vlan), { bridge: x.br, 'vlan-ids': String(n.vid),
        tagged: n.untagged ? '' : x.vx, untagged: n.untagged ? `${n.iface},${x.vx}` : n.iface }, ['bridge'], s);
    }
    return { ok: true, vni: x.vni, vxlan: x.vx, bruecke: x.br, vrf: x.vrf, haus_interface: haus, netze: x.netze.map(n => n.vlan),
      unterlage: x.unterlage, ...(x.unterlage === 'wireguard' ? { wireguard: x.wg, wg_schluessel: wgSchluessel } : {}), schritte: s };
  }

  // Eine Quelle (Adresse mit Kommentar c) freigeben: braucht ein anderes VXLAN sie
  // noch (Eintrag in vx-<vni>-quelle eines anderen VXLANs), bekommt sie dessen Kommentar, sonst weg.
  async function quelleLoesen(a, ip, c, liste, s) {
    const anderes = liste.find(e => QUELLEN_RE.test(String(e.list || '')) && /^rosenweg: vx-\d+$/.test(String(e.comment || '')) && e.comment !== c && e.address === ip);
    if (anderes) { await patch('/ip/address', a, { comment: anderes.comment }); s.push(`Quelle ${ip} bleibt für ${anderes.comment.replace(`${K} `, '')}`); }
    else { await weg('/ip/address', a); s.push(`weg Quelle ${ip}`); }
  }

  // Ein Netz aus einer Brücke nehmen: Port, Brücken-VLAN und sein VLAN-Interface
  // (nur, wenn es kein geroutetes Usernetz ist).
  async function netzHeraus(vlan, br, s) {
    const cu = kUn(vlan);
    for (const e of await get('/interface/bridge/vlan')) if (e.comment === cu && e.bridge === br) { await weg('/interface/bridge/vlan', e); s.push(`weg Brücken-VLAN un-${vlan}`); }
    for (const e of await get('/interface/bridge/port')) if (e.comment === cu && e.bridge === br) { await weg('/interface/bridge/port', e); s.push(`weg Port un-${vlan}`); }
    const l3 = (await get('/ip/address')).some(a => a.comment === cu);
    if (!l3) for (const e of await get('/interface/vlan')) if (e.comment === cu) { await weg('/interface/vlan', e); s.push(`weg VLAN un-${vlan}`); }
  }

  // VXLAN ganz abbauen (alle Netze heraus). Die Quelle bleibt, wenn ein anderes
  // VXLAN sie noch braucht (dann bekommt sie dessen Kommentar).
  async function abbauen(vniRoh) {
    const vni = ganz(vniRoh, 1, 16777215, 'VNI');
    const c = kVx(vni), br = `br-vx${vni}`, s = [];
    for (const p of ['/ip/firewall/filter', '/ip/firewall/address-list', '/interface/bridge/filter']) {
      for (const e of await get(p)) if (e.comment === c) { await weg(p, e); s.push(`weg ${p}`); }
    }
    for (const e of await get('/interface/bridge/port')) {
      const m = /^rosenweg: un-(\d+)$/.exec(String(e.comment || ''));
      if (m && e.bridge === br) await netzHeraus(Number(m[1]), br, s);
    }
    for (const p of ['/interface/bridge/port', '/ip/vrf', '/interface/bridge', '/queue/simple', '/interface/vxlan/vteps', '/interface/vxlan', '/interface/wireguard/peers']) {
      for (const e of await get(p)) if (e.comment === c) { await weg(p, e); s.push(`weg ${p}`); }
    }
    const wgName = `wg-vx${vni}`;
    const liste = await get('/ip/firewall/address-list');
    for (const a of await get('/ip/address')) {
      if (a.comment !== c) continue;
      if (a.interface === wgName) { await weg('/ip/address', a); s.push('weg Transferadresse'); continue; }
      await quelleLoesen(a, String(a.address).split('/')[0], c, liste, s);
    }
    for (const e of await get(WG_FELDER)) if (e.comment === c) { await weg('/interface/wireguard', e); s.push('weg /interface/wireguard'); }
    return { ok: true, vni, schritte: s };
  }

  // Zustand für die ISP-Seite: VXLANs mit Gegenstellen und Netzen
  async function zustand() {
    const [vxlans, vteps, ports] = await Promise.all([get('/interface/vxlan'), get('/interface/vxlan/vteps'), get('/interface/bridge/port')]);
    return vxlans.filter(v => /^rosenweg: vx-\d+$/.test(String(v.comment || ''))).map(v => ({
      vni: Number(v.vni), interface: v.name, laeuft: istWahr(v.running), quelle: v['local-address'] || null,
      unterlage: String(v['local-address'] || '').startsWith('100.127.') ? 'wireguard' : 'klar',
      gegenstellen: vteps.filter(t => t.interface === v.name).map(t => t['remote-ip']),
      netze: ports.filter(p => p.bridge === `br-vx${v.vni}` && /^rosenweg: un-\d+$/.test(String(p.comment || ''))).map(p => p.interface),
    }));
  }

  return { einrichten, abbauen, zustand };
}

module.exports = { erstelleVxlanRouteros, plan, VxlanRouterosFehler };
