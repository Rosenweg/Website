// Usernetze mit VXLAN auf einem MikroTik-Router (RouterOS 7, REST), z. B. der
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
//                          Gegenstellen), Quelle im Hausnetz (wenn sie nicht schon da ist)
//   «rosenweg: un-<vlan>»  je Netz: VLAN-Interface un-<vlan> auf dem Uplink, Brückenport
//                          (pvid = Brücken-VID) und /interface/bridge/vlan
//
// Vor dem Bau auf der CRS309 zu prüfen (Entwurf; hier nur gegen die Attrappe getestet):
//   - Brücke im VRF, während local-address der VXLAN in main liegt
//   - Durchsatz: VXLAN und Software-Brücke laufen über die CPU
//   - Filter input: andere VNIs auf derselben Quelle/Port lassen sich nicht nach VNI trennen
'use strict';

const { brueckenVids } = require('./usernetz-vxlan');

const K = 'rosenweg:';
const kVx = vni => `${K} vx-${vni}`;
const kUn = v => `${K} un-${v}`;
const istWahr = v => v === true || v === 'true' || v === 'yes';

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
  const mtu = ganz(p.mtu, 1280, 1500, 'MTU');
  const cv = ganz(p.client_vlan, 2, 254, 'Client-VLAN');
  const quelle = ip4(p.quelle, 'Quelle');
  if (!quelle.startsWith(`100.64.${cv}.`)) throw new VxlanRouterosFehler(`Quelle ${quelle} liegt nicht im Hausnetz 100.64.${cv}.0/24`);
  if (!Array.isArray(p.gegenstellen)) throw new VxlanRouterosFehler('Gegenstellen fehlen');
  const gegenstellen = [...new Set(p.gegenstellen.map(g => ip4(g, 'Gegenstelle')))];
  if (gegenstellen.includes(quelle)) throw new VxlanRouterosFehler('Der Router ist nie seine eigene Gegenstelle');
  const netze = (p.netze || []).map(n => ({ vlan: ganz(n.vlan, 2, 4094, 'VLAN'), innen: n.innen === 'untagged' ? 'untagged' : ganz(n.innen, 1, 4094, 'innere ID') }));
  if (new Set(netze.map(n => n.vlan)).size !== netze.length) throw new VxlanRouterosFehler('VLAN doppelt');
  if (new Set(netze.map(n => String(n.innen))).size !== netze.length) throw new VxlanRouterosFehler('Innere ID oder ungetaggt doppelt');
  if (!p.uplink || !/^[A-Za-z0-9._-]{1,40}$/.test(String(p.uplink))) throw new VxlanRouterosFehler('Uplink fehlt');
  const vids = brueckenVids(netze);
  const untagged = netze.find(n => n.innen === 'untagged');
  return {
    vni, port, mtu, cv, quelle, gegenstellen, uplink: String(p.uplink), lernen: !!p.lernen,
    flut_pps: p.flut_pps ? ganz(p.flut_pps, 1, 1000000, 'Flut-Grenze') : null,
    vx: `vx-${vni}`, br: `br-vx${vni}`, vrf: `vx${vni}`, liste: `vx-${vni}-gegenstellen`,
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
    const [vlans, vxlans, vteps, bruecken, ports, bvlans, bfilter, vrfs, adr, liste, filter] = await Promise.all([
      get('/interface/vlan'), get('/interface/vxlan'), get('/interface/vxlan/vteps'), get('/interface/bridge'),
      get('/interface/bridge/port'), get('/interface/bridge/vlan'), get('/interface/bridge/filter'), get('/ip/vrf'),
      get('/ip/address'), get('/ip/firewall/address-list'), get('/ip/firewall/filter'),
    ]);
    const haus = hausIface(adr, x.cv);

    // Fremde Einträge mit unseren Namen: nie übernehmen (fail-closed)
    const fremd = (l, name, was) => { const f = l.find(e => e.name === name && e.comment !== c); if (f) throw new VxlanRouterosFehler(`${was} ${name} gibt es schon ohne Kommentar ${c}`); };
    fremd(vxlans, x.vx, 'VXLAN'); fremd(bruecken, x.br, 'Brücke'); fremd(vrfs, x.vrf, 'VRF');
    const andereVni = vxlans.find(e => Number(e.vni) === x.vni && e.name !== x.vx && Number(e.port || 4789) === x.port);
    if (andereVni) throw new VxlanRouterosFehler(`VNI ${x.vni} hat schon ${andereVni.name}`);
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

    // 2) Filter vor dem VXLAN: UDP an Quelle/Port nur von den Gegenstellen.
    //    accept vor jeden drop eines VXLANs (place-before), drop ans Ende.
    const inListe = liste.filter(e => e.list === x.liste && e.comment === c);
    for (const e of inListe) if (!x.gegenstellen.includes(e.address)) { await weg('/ip/firewall/address-list', e); s.push(`weg Gegenstelle ${e.address}`); }
    for (const g of x.gegenstellen) if (!inListe.some(e => e.address === g)) { await neu('/ip/firewall/address-list', { list: x.liste, address: g, comment: c }); s.push(`neu Gegenstelle ${g}`); }
    const fKey = ['chain', 'action'];
    const ziel = { chain: 'input', protocol: 'udp', 'dst-address': x.quelle, 'dst-port': String(x.port) };
    const ersterDrop = filter.find(e => /^rosenweg: vx-\d+$/.test(String(e.comment || '')) && e.action === 'drop');
    await sicher('/ip/firewall/filter', filter, c, { ...ziel, action: 'accept', 'src-address-list': x.liste }, fKey, s,
      ersterDrop ? { 'place-before': ersterDrop['.id'] } : {});
    await sicher('/ip/firewall/filter', filter, c, { ...ziel, action: 'drop' }, fKey, s);

    // 3) VXLAN und Gegenstellen (vteps)
    await sicher('/interface/vxlan', vxlans, c, { name: x.vx, vni: String(x.vni), port: String(x.port), 'local-address': x.quelle, mtu: String(x.mtu), learning: x.lernen ? 'yes' : 'no' }, ['name'], s);
    const eigeneVteps = vteps.filter(e => e.comment === c);
    for (const e of eigeneVteps) if (e.interface !== x.vx || !x.gegenstellen.includes(e['remote-ip'])) { await weg('/interface/vxlan/vteps', e); s.push(`weg vtep ${e['remote-ip']}`); }
    for (const g of x.gegenstellen) {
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
    return { ok: true, vni: x.vni, vxlan: x.vx, bruecke: x.br, vrf: x.vrf, haus_interface: haus, netze: x.netze.map(n => n.vlan), schritte: s };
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
    for (const p of ['/interface/bridge/port', '/ip/vrf', '/interface/bridge', '/interface/vxlan/vteps', '/interface/vxlan']) {
      for (const e of await get(p)) if (e.comment === c) { await weg(p, e); s.push(`weg ${p}`); }
    }
    const rest = (await get('/interface/vxlan')).filter(e => /^rosenweg: vx-\d+$/.test(String(e.comment || '')));
    for (const a of await get('/ip/address')) {
      if (a.comment !== c) continue;
      const ip = String(a.address).split('/')[0];
      const anderes = rest.find(e => e['local-address'] === ip);
      if (anderes) { await patch('/ip/address', a, { comment: anderes.comment }); s.push(`Quelle ${ip} bleibt für ${anderes.name}`); }
      else { await weg('/ip/address', a); s.push(`weg Quelle ${ip}`); }
    }
    return { ok: true, vni, schritte: s };
  }

  // Zustand für die ISP-Seite: VXLANs mit Gegenstellen und Netzen
  async function zustand() {
    const [vxlans, vteps, ports] = await Promise.all([get('/interface/vxlan'), get('/interface/vxlan/vteps'), get('/interface/bridge/port')]);
    return vxlans.filter(v => /^rosenweg: vx-\d+$/.test(String(v.comment || ''))).map(v => ({
      vni: Number(v.vni), interface: v.name, laeuft: istWahr(v.running), quelle: v['local-address'] || null,
      gegenstellen: vteps.filter(t => t.interface === v.name).map(t => t['remote-ip']),
      netze: ports.filter(p => p.bridge === `br-vx${v.vni}` && /^rosenweg: un-\d+$/.test(String(p.comment || ''))).map(p => p.interface),
    }));
  }

  return { einrichten, abbauen, zustand };
}

module.exports = { erstelleVxlanRouteros, plan, VxlanRouterosFehler };
