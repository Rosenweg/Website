// Usernetze auf einem MikroTik-Router (RouterOS 7, API über api-ssl, lib/routeros.js) statt im Router-CT.
// Erster Fall: CRS309 «r9-wohnungen» übernimmt die Usernetze von Haus 9
// (Entscheid Stefan 14.12.2026, docs/usernetze-r9-crs309.md). Zielbild wie im
// CT (router-api/server.js): VRFs, Ausgang über .n0 der Einheit, DHCP,
// IPv6 /64 aus dem /60 des Routers mit RA/SLAAC, rein nur established.
// VRFs (Entscheid Stefan 16.12.2026): Bewohner legen VRFs an und teilen jedem
// Antrag eines zu; ohne Wahl bekommt das Netz ein eigenes VRF. Netze im selben
// VRF erreichen sich, verschiedene VRFs nicht. Alle VRFs einer Wohnung gehen
// über deren .n0 hinaus; Netze einer Wohnung überschneiden sich nie (prüft die
// Kern-API), Netze verschiedener Wohnungen dürfen das.
//
// Durchsatz geprüft 16.12.2026: NAT+VRF ~875/835 Mbit/s (Internetgrenze),
// CPU 2-7 % (ohne Filterregeln); mit den Regeln hier 863/875 Mbit/s, CPU ~10 %.
//
// Einträge und Kommentare (nur solche werden geändert oder gelöscht):
//   «rosenweg: un-<vlan>»      je Usernetz: VLAN-Interface un-<vlan> auf dem
//                              Uplink, Gateway-Adresse, Pool, DHCP-Server,
//                              Markierung, Filter (IPv4+IPv6), IPv6-Adresse,
//                              Rückroute des /64 aus main ins VRF
//   «rosenweg: vrf <name>»     je VRF: VRF, Default-Routen (IPv4+IPv6),
//                              Rückweg-Markierung, src-nat auf .n0
//   «rosenweg: e<n>»           je Einheit: .n0 im Hausnetz (bleibt, solange
//                              ein VRF der Einheit darauf src-nat macht)
//   «rosenweg: un-<a>,un-<b>»  DHCP-Netz (global, ohne VRF): gleiche Netze in
//                              mehreren Einheiten teilen sich den Eintrag, wenn
//                              Gateway und DNS gleich sind, sonst Fehler
//
// Rückweg: Verbindungen aus un-<vlan> bekommen die Verbindungsmarke <vrf>;
// srcnat auf .n0 nach dieser Marke (Usernetze verschiedener Einheiten dürfen
// sich überschneiden). Antworten kommen im Hausnetz an .n0 an, tragen dieselbe
// Verbindungsmarke und werden per mark-routing ins richtige VRF geschickt.
'use strict';

const vrfLib = require('./usernetz-vrf');
const v6Lib = require('./usernetz-ipv6');

const K = 'rosenweg:';
const kUn = v => `${K} un-${v}`;
const kE = n => `${K} e${n}`;
const kV = name => `${K} vrf ${name}`;
const VRF_NAME_RE = /^[a-z][a-z0-9]{1,14}$/;
const istWahr = v => v === true || v === 'true';

class UsernetzRouterosFehler extends Error {}

function ganz(v, min, max, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsernetzRouterosFehler(`${name} ungültig: ${v}`);
  return n;
}
function ip4(v, name) {
  const s = String(v || '').trim();
  if (!/^(\d{1,3})(\.\d{1,3}){3}$/.test(s) || s.split('.').some(o => Number(o) > 255)) throw new UsernetzRouterosFehler(`${name} ungültig: ${v}`);
  return s;
}

// Eingaben prüfen und alle abgeleiteten Namen/Werte rechnen.
// p: { vlan, gateway, mask, dhcp_from, dhcp_to, einheit, ausgang, client_vlan, vrf, prefix6?, dns6? }
// dns6: IPv6-DNS fuers Router Advertisement (UDM im Hausnetz, wie bei IPv4 hausGw).
// Der Switch macht selbst kein DNS (Dienste bleiben Winbox, api-ssl, SSH).
// vrf: Name auf dem Router (Kern-API: v<id> fuer gewaehlte, a<antrag> fuer eigene)
function plan(p) {
  const vlan = ganz(p.vlan, 2, 4094, 'VLAN');
  const n = ganz(p.einheit, 1, 99, 'Einheit');
  const mask = ganz(p.mask, 8, 30, 'Maske');
  const cv = ganz(p.client_vlan, 2, 254, 'Client-VLAN');
  const gateway = ip4(p.gateway, 'Gateway');
  const ausgang = ip4(p.ausgang, 'Ausgang');
  if (!ausgang.startsWith(`100.64.${cv}.`)) throw new UsernetzRouterosFehler(`Ausgang ${ausgang} liegt nicht im Hausnetz 100.64.${cv}.0/24`);
  const b = vrfLib.cidrBereich(`${gateway}/${mask}`);
  const netz = `${[24, 16, 8, 0].map(s => Math.floor(b.start / 2 ** s) % 256).join('.')}/${mask}`;
  const prefix6 = p.prefix6 ? v6Lib.praefix64Pruefen(String(p.prefix6)) : null;
  const vrf = String(p.vrf || '');
  if (!VRF_NAME_RE.test(vrf) || vrf === 'main') throw new UsernetzRouterosFehler(`VRF-Name ungültig: ${p.vrf}`);
  return {
    vlan, n, mask, gateway, netz, ausgang, cv,
    dhcp_from: ip4(p.dhcp_from, 'DHCP von'), dhcp_to: ip4(p.dhcp_to, 'DHCP bis'),
    iface: `un-${vlan}`, vrf, hausGw: `100.64.${cv}.1`, dns: `100.64.${cv}.1`,
    prefix6, gw6: prefix6 ? v6Lib.gateway64(prefix6) : null,
    ...dns6Plan(prefix6, p.dns6),
  };
}

// Kommentar-Liste «rosenweg: un-1,un-2» lesen/schreiben (DHCP-Netz)
function unListe(comment) {
  const s = String(comment || '');
  if (!s.startsWith(K)) return null;
  return s.slice(K.length).trim().split(',').map(x => x.trim()).filter(x => /^un-\d+$/.test(x));
}

// dns6 ist eine Zugabe: ein fehlender oder unpassender Wert bricht das Einrichten nicht
// ab; das Netz kommt dann ohne IPv6-DNS, dns6_hinweis sagt warum.
function dns6Plan(prefix6, roh) {
  if (roh === undefined || roh === null || roh === '') return { dns6: null, dns6_hinweis: null };
  if (!prefix6) return { dns6: null, dns6_hinweis: 'dns6 übergangen: Usernetz ohne IPv6' };
  try { return { dns6: dns6Pruefen(roh), dns6_hinweis: null }; }
  catch (e) { return { dns6: null, dns6_hinweis: `dns6 übergangen: ${e.message}` }; }
}
// IPv6-DNS fuers RA: globale Adresse im Rosenweg-/48, nicht aus dem Usernetz-Bereich.
function dns6Pruefen(adresse) {
  let a;
  try { a = v6Lib.nexthopPruefen(String(adresse || '')); }
  catch (e) { throw new UsernetzRouterosFehler(`IPv6-DNS ungültig: ${e.message}`); }
  if (!/^[0-9a-f:]{3,39}$/.test(a)) throw new UsernetzRouterosFehler(`IPv6-DNS ungültig: ${adresse}`);
  return a;
}

// RouterOS gibt Ja/Nein-Werte je nach Feld und Weg als yes/no oder true/false zurueck:
// fuer den Vergleich Soll/Ist gleichsetzen (sonst wuerde jeder Lauf «geaendert» melden).
function wertNorm(w) {
  const t = String(w);
  return t === 'yes' ? 'true' : t === 'no' ? 'false' : t;
}
// Werte des ND-Eintrags «all», die ein eigener Eintrag je Schnittstelle uebernimmt: der
// eigene Eintrag loest «all» fuer diese Schnittstelle ab, angepasste Werte gingen sonst verloren.
const ND_UEBERNEHMEN = ['ra-interval', 'ra-delay', 'ra-lifetime', 'ra-preference', 'advertise-mac-address',
  'managed-address-configuration', 'other-configuration', 'mtu', 'reachable-time', 'retransmit-interval', 'hop-limit'];
function ndVonAll(nd) {
  const all = (nd || []).find(e => e.interface === 'all');
  const r = {};
  if (!all) return r;
  for (const f of ND_UEBERNEHMEN) {
    const w = all[f];
    if (w !== undefined && w !== null && w !== '' && String(w) !== 'unspecified' && /^[A-Za-z0-9:.,-]{1,40}$/.test(String(w))) r[f] = String(w);
  }
  return r;
}

function erstelleUsernetzRouteros({ anfrage, warte = ms => new Promise(r => setTimeout(r, ms)) }) {
  // anfrage(methode, pfad, body) -> JSON (lib/routeros.js, Switch schon gewählt)
  const get = async pfad => (await anfrage('GET', pfad)) || [];
  const id = x => encodeURIComponent(x['.id']);
  const neu = async (pfad, body) => anfrage('PUT', pfad, body);
  const patch = async (pfad, x, body) => anfrage('PATCH', `${pfad}/${id(x)}`, body);
  const weg = async (pfad, x) => anfrage('DELETE', `${pfad}/${id(x)}`);

  // Eintrag mit genau diesem Kommentar und passenden Schlüsselfeldern
  // sicherstellen; abweichende Felder werden nachgeführt.
  async function sicher(pfad, liste, comment, body, schluessel, schritte) {
    const da = liste.find(x => x.comment === comment && schluessel.every(f => String(x[f]) === String(body[f])));
    if (!da) {
      const r = await neu(pfad, { ...body, comment });
      liste.push({ ...body, comment, '.id': r && r['.id'] });
      schritte.push(`neu ${pfad} ${comment}`);
      return;
    }
    const anders = {};
    for (const [f, w] of Object.entries(body)) if (wertNorm(da[f]) !== wertNorm(w)) anders[f] = w;
    if (Object.keys(anders).length) { await patch(pfad, da, anders); schritte.push(`geändert ${pfad} ${comment}`); }
  }

  // Filterregeln eines Usernetzes (alle mit demselben Kommentar) auf den Soll-Satz bringen:
  // fehlende anlegen (forward-Regeln VOR das abschliessende drop des Satzes, anhaengen
  // wuerde sie wirkungslos machen), eigene Regeln, die nicht mehr zum Soll gehoeren, loeschen.
  // RouterOS kann icmp-options anders zurueckgeben, als es gesetzt wurde -> nur den Typ
  // vergleichen (sonst kaeme bei jedem Lauf eine weitere Regel dazu).
  const F_FELDER = ['chain', 'action', 'in-interface', 'out-interface', 'protocol', 'dst-port', 'src-address',
    'src-address-list', 'connection-state', 'icmp-options'];
  const fTyp = w => (w === undefined || w === null ? '' : String(w).split(':')[0]);
  const fGleich = (e, r) => F_FELDER.every(f => (f === 'icmp-options' ? fTyp(e[f]) === fTyp(r[f]) : String(e[f]) === String(r[f])));
  // Ein frisch angelegtes VRF ist fuer die Firewall nicht sofort als Schnittstelle bekannt
  // (CRS309 24.12.2026: erste Regel mit in-interface=v1 direkt nach «/ip vrf add» abgelehnt,
  // Usernetz blieb aus). Darum (a) nach dem Anlegen warten, bis /interface das VRF zeigt,
  // (b) eine abgelehnte Regel einige Male wiederholen, bevor der Lauf abbricht.
  async function vrfAbwarten(name) {
    for (let i = 0; i < 20; i++) {
      if ((await get('/interface')).some(e => e.name === name && e.type === 'vrf')) return true;
      await warte(500);
    }
    return false;
  }
  // Wiederholt wird NUR, wenn das Geraet den Befehl abgelehnt hat (art 'trap': nichts
  // angelegt). Nach Zeitlimit oder Verbindungsabbruch ist offen, ob die Regel schon steht -
  // ein zweiter Versuch koennte sie doppelt anlegen; dann bricht der Lauf ab, und der
  // naechste Lauf liest den Bestand neu.
  async function geduldig(fn, versuche = 4) {
    for (let i = 1; ; i++) {
      try { return await fn(); }
      catch (e) { if (i >= versuche || !e || e.art !== 'trap') throw e; await warte(1500); }
    }
  }
  async function filterAbgleich(pfad, liste, comment, soll, schluss, s) {
    for (const r of soll) {
      if (liste.some(e => e.comment === comment && fGleich(e, r))) continue;
      const vor = schluss && r.chain === 'forward' ? liste.find(e => e.comment === comment && fGleich(e, schluss)) : null;
      const neuE = await geduldig(() => neu(pfad, { ...r, comment, ...(vor ? { 'place-before': vor['.id'] } : {}) }));
      liste.push({ ...r, comment, '.id': neuE && neuE['.id'] });
      s.push(`neu ${pfad} ${comment}`);
    }
    for (const e of liste.filter(e => e.comment === comment && !soll.some(r => fGleich(e, r)))) {
      await weg(pfad, e); liste.splice(liste.indexOf(e), 1); s.push(`weg ${pfad} ${comment} (veraltet)`);
    }
  }

  // Interface des Hausnetzes: trägt die eigene Adresse in 100.64.<cv>.0/24
  function hausIface(adressen, cv, ausgang) {
    const a = adressen.find(x => String(x.address || '').startsWith(`100.64.${cv}.`)
      && !String(x.address).startsWith(`${ausgang}/`) && !istWahr(x.disabled));
    if (!a) throw new UsernetzRouterosFehler(`Router hat keine Adresse im Hausnetz 100.64.${cv}.0/24`);
    return a.interface;
  }

  const ifListe = v => String((v && v.interfaces) || '').split(',').filter(Boolean);
  const unserVrf = v => String((v && v.comment) || '').startsWith(`${K} vrf `);

  // .n0 einer Einheit weg, wenn kein VRF mehr darauf src-nat macht
  async function n0Aufraeumen(ausgang, s) {
    const nat = await get('/ip/firewall/nat');
    if (nat.some(e => unserVrf(e) && e['to-addresses'] === ausgang)) return;
    for (const a of await get('/ip/address')) {
      if (/^rosenweg: e\d+$/.test(String(a.comment || '')) && String(a.address).startsWith(`${ausgang}/`)) { await weg('/ip/address', a); s.push(`weg .n0 ${ausgang}`); }
    }
  }
  // Interface aus einem VRF nehmen; leeres VRF samt seinen Einträgen weg
  async function ausVrf(v, iface, s, { n0Behalten = false } = {}) {
    const rest = ifListe(v).filter(i => i !== iface);
    if (rest.length) { await patch('/ip/vrf', v, { interfaces: rest.join(',') }); s.push(`VRF ${v.name} - ${iface}`); return; }
    const ausgang = ((await get('/ip/firewall/nat')).find(e => e.comment === v.comment) || {})['to-addresses'] || null;
    for (const p of ['/ip/firewall/nat', '/ip/firewall/mangle', '/ip/route', '/ipv6/route']) {
      for (const e of await get(p)) if (e.comment === v.comment) { await weg(p, e); s.push(`weg ${p} ${v.comment}`); }
    }
    await weg('/ip/vrf', v); s.push(`weg VRF ${v.name}`);
    if (ausgang && !n0Behalten) await n0Aufraeumen(ausgang, s);
  }

  async function einrichten(eingabe) {
    const x = plan(eingabe);
    const s = [];
    const [vlans, vrfs, adr, pools, dhcp, netze, mangle, nat, filter, routen] = await Promise.all([
      get('/interface/vlan'), get('/ip/vrf'), get('/ip/address'), get('/ip/pool'), get('/ip/dhcp-server'),
      get('/ip/dhcp-server/network'), get('/ip/firewall/mangle'), get('/ip/firewall/nat'),
      get('/ip/firewall/filter'), get('/ip/route'),
    ]);
    const haus = hausIface(adr, x.cv, x.ausgang);

    // Fremde Einträge mit unserem Namen: nie übernehmen (fail-closed)
    const fremdVlan = vlans.find(v => (v.name === x.iface || (Number(v['vlan-id']) === x.vlan && v.interface === eingabe.uplink)) && v.comment !== kUn(x.vlan));
    if (fremdVlan) throw new UsernetzRouterosFehler(`VLAN ${x.vlan}: fremdes Interface ${fremdVlan.name} auf dem Router`);
    const fremdVrf = vrfs.find(v => v.name === x.vrf && v.comment !== kV(x.vrf));
    if (fremdVrf) throw new UsernetzRouterosFehler(`VRF ${x.vrf} gibt es schon ohne Kommentar ${kV(x.vrf)}`);
    // VRF gehört einer anderen Einheit (anderes .n0): nie mischen
    const vrfNat = nat.find(e => e.comment === kV(x.vrf));
    if (vrfNat && vrfNat['to-addresses'] !== x.ausgang) throw new UsernetzRouterosFehler(`VRF ${x.vrf} geht über ${vrfNat['to-addresses']} hinaus, nicht über ${x.ausgang}`);

    // .n0 darf nie gleichzeitig auf einem anderen Gerät liegen (CT 509).
    // Ping geht über REST nicht (RouterOS 7.22: «not enough permissions» auch
    // mit test/local/reboot/policy, 16.12.2026), darum ARP: kennt der Router
    // für .n0 eine MAC, hat sie ein anderes Gerät -> Abbruch. Zweite Sicherung:
    // der Umzug entfernt .n0 zuerst auf dem alten Router-CT (Entscheid Stefan).
    const n0da = adr.some(a => a.comment === kE(x.n) && String(a.address).startsWith(`${x.ausgang}/`));
    if (!n0da) {
      const arp = await get('/ip/arp');
      const fremd = arp.find(e => e.address === x.ausgang && e['mac-address'] && !['failed', 'incomplete'].includes(String(e.status || '')));
      if (fremd) throw new UsernetzRouterosFehler(`Ausgang ${x.ausgang} gehört im Hausnetz schon ${fremd['mac-address']} — zuerst vom alten Router entfernen`);
    }

    // DHCP-Netz: global, darum gegen andere Einheiten prüfen
    const gleichesNetz = netze.find(e => e.address === x.netz);
    if (gleichesNetz) {
      const tags = unListe(gleichesNetz.comment);
      if (!tags) throw new UsernetzRouterosFehler(`DHCP-Netz ${x.netz} gibt es schon ohne rosenweg-Kommentar`);
      if (gleichesNetz.gateway !== x.gateway || gleichesNetz['dns-server'] !== x.dns) {
        throw new UsernetzRouterosFehler(`DHCP-Netz ${x.netz} gibt es schon mit Gateway ${gleichesNetz.gateway} (${tags.join(', ')}) — gleiche Netze brauchen dasselbe Gateway`);
      }
    }

    // 1) VLAN-Interface zuerst ausgeschaltet; erst am Ende einschalten
    let vl = vlans.find(v => v.comment === kUn(x.vlan));
    if (!vl) {
      const r = await neu('/interface/vlan', { name: x.iface, interface: eingabe.uplink, 'vlan-id': String(x.vlan), disabled: 'true', comment: kUn(x.vlan) });
      vl = { '.id': r && r['.id'], name: x.iface, disabled: 'true' };
      s.push(`neu VLAN ${x.iface}`);
    }

    // 2) VRF: aus einem anderen VRF zuerst heraus (VRF-Wechsel), dann ins gewählte
    for (const v of vrfs) {
      if (!unserVrf(v) || v.name === x.vrf || !ifListe(v).includes(x.iface)) continue;
      // Erst das Usernetz ausschalten: waehrend des Wechsels fehlen seine Filterregeln.
      // Bricht ein Schritt ab, bleibt das Netz aus statt ungeschuetzt; Schritt 7 schaltet
      // es erst wieder ein, wenn alle Regeln des neuen VRF stehen.
      if (!istWahr(vl.disabled)) { await patch('/interface/vlan', vl, { disabled: 'true' }); vl = { ...vl, disabled: 'true' }; s.push(`${x.iface} aus (VRF-Wechsel)`); }
      // Filterregeln dieses Usernetzes nennen die VRF-Schnittstelle: vor dem VRF weg
      for (const p of ['/ip/firewall/filter', '/ipv6/firewall/filter']) {
        const l = p === '/ip/firewall/filter' ? filter : await get(p);
        for (const e of l.filter(e => e.comment === kUn(x.vlan) && e['in-interface'] === v.name)) {
          await weg(p, e); l.splice(l.indexOf(e), 1); s.push(`weg ${p} ${kUn(x.vlan)} (VRF ${v.name})`);
        }
      }
      await ausVrf(v, x.iface, s, { n0Behalten: true });
    }
    const vrf = vrfs.find(v => v.name === x.vrf);
    if (!vrf) {
      await neu('/ip/vrf', { name: x.vrf, interfaces: x.iface, comment: kV(x.vrf) }); s.push(`neu VRF ${x.vrf}`);
      if (!await vrfAbwarten(x.vrf)) s.push(`VRF ${x.vrf} erscheint nicht unter /interface – weiter mit Wiederholen`);
    }
    else if (!ifListe(vrf).includes(x.iface)) { await patch('/ip/vrf', vrf, { interfaces: [...ifListe(vrf), x.iface].join(',') }); s.push(`VRF ${x.vrf} + ${x.iface}`); }

    // 3) Filter vor jedem Verkehr: der Router selbst ist aus dem Usernetz nur
    //    fuer DHCP und ICMP erreichbar. Die Regeln nennen die VRF-Schnittstelle:
    //    mit einem Mitglied des VRF (un-<vlan>) in in-interface ist eine Regel
    //    auf RouterOS UNGUELTIG und greift nie («in/out-interface matcher not
    //    possible when interface (un-901) belongs to vrf - use 'a3' interface
    //    instead», gelesen am CRS309 24.12.2026). Mehrere Usernetze im selben
    //    VRF haben darum gleiche Regeln (je Kommentar ein Satz) - gewollt, so
    //    bleibt der Schutz, wenn eines abgebaut wird.
    //    IPv4-Forward braucht keine Regel: das VRF hat nur die Default-Route
    //    zur UDM, von aussen gibt es wegen NAT und sich ueberschneidender Netze
    //    keinen Weg hinein; Netze im selben VRF erreichen sich in beide
    //    Richtungen (Entscheid Stefan 16.12.2026). Kein fasttrack: der wuerde
    //    die Rueckweg-Markierung (mark-routing) ueberspringen.
    const regeln4 = [
      { chain: 'input', action: 'accept', 'in-interface': x.vrf, protocol: 'udp', 'dst-port': '67' },
      { chain: 'input', action: 'accept', 'in-interface': x.vrf, protocol: 'icmp' },
      { chain: 'input', action: 'drop', 'in-interface': x.vrf },
    ];
    await filterAbgleich('/ip/firewall/filter', filter, kUn(x.vlan), regeln4, null, s);

    // 4) Adresse, Pool, DHCP
    await sicher('/ip/address', adr, kUn(x.vlan), { address: `${x.gateway}/${x.mask}`, interface: x.iface }, ['interface'], s);
    await sicher('/ip/pool', pools, kUn(x.vlan), { name: x.iface, ranges: `${x.dhcp_from}-${x.dhcp_to}` }, ['name'], s);
    await sicher('/ip/dhcp-server', dhcp, kUn(x.vlan), { name: x.iface, interface: x.iface, 'address-pool': x.iface, 'lease-time': '12h' }, ['name'], s);
    if (!gleichesNetz) { await neu('/ip/dhcp-server/network', { address: x.netz, gateway: x.gateway, 'dns-server': x.dns, comment: kUn(x.vlan) }); s.push(`neu DHCP-Netz ${x.netz}`); }
    else {
      const tags = unListe(gleichesNetz.comment);
      if (!tags.includes(x.iface)) { await patch('/ip/dhcp-server/network', gleichesNetz, { comment: `${K} ${[...tags, x.iface].join(',')}` }); s.push(`DHCP-Netz ${x.netz} geteilt`); }
    }

    // 5) Markierung je Usernetz (Marke = VRF), Einheit: .n0; VRF: Route,
    //    Rückweg, src-nat. Je Kommentar gibt es genau einen Eintrag, darum
    //    Schlüssel ohne Marke: ein VRF-Wechsel ändert die Marke in place.
    const mKey = ['chain', 'action'];
    await sicher('/ip/firewall/mangle', mangle, kUn(x.vlan), { chain: 'prerouting', action: 'mark-connection', 'in-interface': x.iface, 'connection-state': 'new', 'new-connection-mark': x.vrf, passthrough: 'yes' }, mKey, s);
    await sicher('/ip/firewall/mangle', mangle, kV(x.vrf), { chain: 'prerouting', action: 'mark-routing', 'in-interface': haus, 'connection-mark': x.vrf, 'new-routing-mark': x.vrf, passthrough: 'no' }, mKey, s);
    await sicher('/ip/address', adr, kE(x.n), { address: `${x.ausgang}/24`, interface: haus }, ['interface'], s);
    await sicher('/ip/route', routen, kV(x.vrf), { 'dst-address': '0.0.0.0/0', gateway: `${x.hausGw}@main`, 'routing-table': x.vrf }, ['dst-address', 'routing-table'], s);
    await sicher('/ip/firewall/nat', nat, kV(x.vrf), { chain: 'srcnat', action: 'src-nat', 'connection-mark': x.vrf, 'out-interface': haus, 'to-addresses': x.ausgang }, ['chain'], s);

    // 6) IPv6
    let nexthop6 = null;
    if (x.prefix6) {
      const [adr6, routen6, filter6] = await Promise.all([get('/ipv6/address'), get('/ipv6/route'), get('/ipv6/firewall/filter')]);
      const def6 = routen6.find(r => r['dst-address'] === '::/0' && (r['routing-table'] || 'main') === 'main' && istWahr(r.active));
      if (!def6) throw new UsernetzRouterosFehler('Router hat keine aktive IPv6-Default-Route (RA der UDM im Hausnetz annehmen)');
      const glob = adr6.find(a => a.interface === haus && !String(a.address).toLowerCase().startsWith('fe80') && !istWahr(a.disabled));
      if (!glob) throw new UsernetzRouterosFehler(`Router hat keine globale IPv6-Adresse auf ${haus}`);
      nexthop6 = String(glob.address).split('/')[0];
      // Verkehr AUS dem Usernetz erkennt der Filter an der VRF-Schnittstelle, nicht an
      // un-<vlan> (am CRS309 gemessen 24.12.2026: in-interface=un-901 zaehlte in forward
      // 0 Pakete, waehrend der Rueckweg ueber out-interface=un-901 zaehlte). Verkehr INS
      // Usernetz traegt un-<vlan> als out-interface. Welche Quellen zum VRF gehoeren,
      // steht in der Adressliste rosenweg-<vrf> (ein Eintrag je Usernetz).
      const liste6 = `rosenweg-${x.vrf}`;
      const adrListe = await get('/ipv6/firewall/address-list');
      await sicher('/ipv6/firewall/address-list', adrListe, kUn(x.vlan), { list: liste6, address: x.prefix6 }, [], s);
      // Die anderen Usernetze desselben VRF gleich mit eintragen (Praefix aus ihrer Route):
      // sonst wuerde die Quellpruefung unten ihren Verkehr sperren, bis sie selbst neu
      // provisioniert sind (Bestand von vor dem 24.12.2026 hat noch keine Listeneintraege).
      const vrfJetzt = (await get('/ip/vrf')).find(v => v.name === x.vrf);
      for (const i of ifListe(vrfJetzt).filter(i => i !== x.iface && /^un-\d+$/.test(i))) {
        const c = kUn(i.slice(3));
        const route = routen6.find(r => r.comment === c && /^[0-9a-f:]+\/64$/.test(String(r['dst-address'])));
        if (route) await sicher('/ipv6/firewall/address-list', adrListe, c, { list: liste6, address: route['dst-address'] }, [], s);
      }
      const schluss6 = { chain: 'forward', action: 'drop', 'out-interface': x.iface };
      const regeln6 = [
        // fremde Quelladressen aus dem VRF nie weiterleiten
        { chain: 'forward', action: 'drop', 'in-interface': x.vrf, 'src-address-list': `!${liste6}` },
        { chain: 'forward', action: 'accept', 'out-interface': x.iface, 'connection-state': 'established,related' },
        // Von aussen nur die ICMPv6-Fehlermeldungen, die IPv6 braucht (1 unreachable, 2 packet
        // too big, 3 time exceeded, 4 parameter problem). Kein Echo-Request (Entscheid Stefan
        // 24.12.2026: Ping von aussen in Usernetze zu, wie bei IPv4).
        ...[1, 2, 3, 4].map(t => ({ chain: 'forward', action: 'accept', 'out-interface': x.iface, protocol: 'icmpv6', 'icmp-options': `${t}:0-255` })),
        // Netze im selben VRF erreichen sich (Entscheid Stefan 16.12.2026) - in BEIDE
        // Richtungen, egal welches zuerst angelegt wurde: jeder Satz laesst sein VRF selbst
        // herein, bevor sein drop kommt (Entscheid Stefan 24.12.2026 «Ja, jetzt beheben»).
        { chain: 'forward', action: 'accept', 'in-interface': x.vrf, 'out-interface': x.iface, 'src-address-list': liste6 },
        schluss6,
        // Router selbst: nur ICMPv6. Je einmal fuer die VRF-Schnittstelle und fuer un-<vlan>
        // (link-lokaler Verkehr wie die Nachbarsuche zaehlt am CRS309 auf un-<vlan>).
        { chain: 'input', action: 'accept', 'in-interface': x.vrf, protocol: 'icmpv6' },
        { chain: 'input', action: 'accept', 'in-interface': x.iface, protocol: 'icmpv6' },
        { chain: 'input', action: 'drop', 'in-interface': x.vrf },
        { chain: 'input', action: 'drop', 'in-interface': x.iface },
      ];
      // Der Abgleich entfernt auch fruehere Regeln dieses Usernetzes: «alles ICMPv6 von
      // aussen» (mit Echo) und die wirkungslosen forward-Regeln mit in-interface=un-<vlan>.
      await filterAbgleich('/ipv6/firewall/filter', filter6, kUn(x.vlan), regeln6, schluss6, s);
      await sicher('/ipv6/address', adr6, kUn(x.vlan), { address: `${x.gw6}/64`, interface: x.iface, advertise: 'yes' }, ['interface'], s);
      const gw6 = String(def6.gateway || '');
      await sicher('/ipv6/route', routen6, kV(x.vrf), { 'dst-address': '::/0', gateway: gw6.includes('@') ? gw6 : `${gw6}@main`, 'routing-table': x.vrf }, ['dst-address', 'routing-table'], s);
      await sicher('/ipv6/route', routen6, kUn(x.vlan), { 'dst-address': x.prefix6, gateway: `${x.iface}@${x.vrf}` }, ['dst-address'], s);
      // DNS im Router Advertisement (Entscheid Stefan 24.12.2026): eigener ND-Eintrag
      // fuer diese Schnittstelle, der die UDM im Hausnetz nennt. Ohne dns6 kein Eintrag
      // (ein frueherer wird entfernt): dann gilt wieder der Eintrag «all» des Switches.
      const nd = await get('/ipv6/nd');
      if (x.dns6) {
        // /ipv6/nd kennt keinen Kommentar (RouterOS 7.22 legt den Eintrag ohne an, gemessen
        // 24.12.2026) und laesst je Schnittstelle nur einen Eintrag zu («configuration for
        // this interface already exists»): unser Eintrag ist der mit interface un-<vlan>.
        const soll = { ...ndVonAll(nd), interface: x.iface, 'advertise-dns': 'yes', dns: x.dns6 };
        const da = nd.find(e => e.interface === x.iface);
        if (!da) { await neu('/ipv6/nd', soll); s.push(`neu /ipv6/nd ${x.iface}`); }
        else {
          const anders = {};
          for (const [f, w] of Object.entries(soll)) if (wertNorm(da[f]) !== wertNorm(w)) anders[f] = w;
          if (Object.keys(anders).length) { await patch('/ipv6/nd', da, anders); s.push(`geändert /ipv6/nd ${x.iface}`); }
        }
      } else {
        for (const e of nd) if (e.interface === x.iface) { await weg('/ipv6/nd', e); s.push(`weg /ipv6/nd ${x.iface}`); }
      }
    }

    // 7) einschalten
    if (istWahr(vl.disabled)) { await patch('/interface/vlan', vl, { disabled: 'false' }); s.push(`${x.iface} ein`); }
    return { ok: true, interface: x.iface, vrf: x.vrf, ausgang: x.ausgang, haus_interface: haus, prefix6: x.prefix6, nexthop6,
      dns6_angekuendigt: x.prefix6 ? x.dns6 : null, ...(x.dns6_hinweis ? { dns6_hinweis: x.dns6_hinweis } : {}), schritte: s };
  }

  // Usernetz abbauen; VRF-Einträge, wenn das VRF leer wird; .n0, wenn die
  // Einheit kein VRF mehr hat.
  async function abbauen(vlanRoh) {
    const vlan = ganz(vlanRoh, 2, 4094, 'VLAN');
    const iface = `un-${vlan}`, c = kUn(vlan), s = [];
    // ND-Eintrag: ohne Kommentar, ueber die Schnittstelle (siehe einrichten)
    for (const e of await get('/ipv6/nd')) if (e.interface === iface) { await weg('/ipv6/nd', e); s.push('weg /ipv6/nd'); }
    const pfade = ['/ipv6/route', '/ipv6/address', '/ipv6/firewall/filter', '/ipv6/firewall/address-list', '/ip/firewall/mangle', '/ip/dhcp-server',
      '/ip/pool', '/ip/address', '/ip/firewall/filter'];
    for (const p of pfade) for (const e of await get(p)) if (e.comment === c) { await weg(p, e); s.push(`weg ${p}`); }
    for (const e of await get('/ip/dhcp-server/network')) {
      const tags = unListe(e.comment);
      if (!tags || !tags.includes(iface)) continue;
      const rest = tags.filter(t => t !== iface);
      if (rest.length) await patch('/ip/dhcp-server/network', e, { comment: `${K} ${rest.join(',')}` });
      else await weg('/ip/dhcp-server/network', e);
      s.push(`DHCP-Netz ${e.address}${rest.length ? ' geteilt, bleibt' : ' weg'}`);
    }
    for (const v of await get('/ip/vrf')) if (unserVrf(v) && ifListe(v).includes(iface)) await ausVrf(v, iface, s);
    for (const e of await get('/interface/vlan')) if (e.comment === c) { await weg('/interface/vlan', e); s.push(`weg VLAN ${iface}`); }
    return { ok: true, vlan, schritte: s };
  }

  // Zustand für die ISP-Seite: welche Usernetze sind eingerichtet und laufen
  async function zustand() {
    const [vlans, vrfs] = await Promise.all([get('/interface/vlan'), get('/ip/vrf')]);
    return vlans.filter(v => /^rosenweg: un-\d+$/.test(String(v.comment || ''))).map(v => ({
      vlan: Number(v['vlan-id']), interface: v.name, aktiv: !istWahr(v.disabled), laeuft: istWahr(v.running),
      vrf: (vrfs.find(r => String(r.interfaces || '').split(',').includes(v.name)) || {}).name || null,
    }));
  }

  return { einrichten, abbauen, zustand };
}

module.exports = { erstelleUsernetzRouteros, plan, unListe, UsernetzRouterosFehler };
