// node --test router-api/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../server.js');

const BASIS = { vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6' };
const VRF = { ...BASIS, einheit: 3, ausgang: '100.64.99.30' };
const P6 = '2a02:16a:1400:f090::/64';
const UMG6 = { adresse: '2a02:16a:1400:15:be24:11ff:fe00:509', router: 'fe80::e638:83ff:fe4d:2e5' };

test('eth0 IPv6: stabile globale Adresse und RA-Router', () => {
  const addr = [
    '2: eth0    inet6 2a02:16a:1400:15:1111:2222:3333:4444/64 scope global temporary dynamic \\       valid_lft 86000sec',
    '2: eth0    inet6 2a02:16a:1400:15:be24:11ff:fe00:509/64 scope global dynamic mngtmpaddr proto kernel_ra \\       valid_lft 3598sec',
  ].join('\n');
  const route = 'default via fe80::e638:83ff:fe4d:2e5 dev eth0 proto ra metric 1024 expires 1797sec hoplimit 64 pref medium\n';
  assert.deepEqual(r.eth0V6Parsen(addr, route), UMG6);
  // Mehrere Router (multipath) und fehlende Angaben
  assert.equal(r.eth0V6Parsen('', 'default proto ra metric 1024 pref medium\n\tnexthop via fe80::1 dev eth0 weight 1\n').router, 'fe80::1');
  assert.deepEqual(r.eth0V6Parsen('', ''), { adresse: null, router: null });
  assert.equal(r.eth0V6Parsen('inet6 2a02:16a:1400:f090::1/64 scope global', '').adresse, null, 'nie eine Usernetz-Adresse');
  assert.equal(r.eth0V6Parsen('inet6 fd00::1/64 scope global', '').adresse, null, 'nur global unicast');
});

test('Eingabe prefix6 optional, streng, im Zustand', () => {
  assert.equal(r.eingabenPruefen(BASIS).prefix6, undefined);
  assert.equal(r.eingabenPruefen({ ...BASIS, prefix6: '2A02:16A:1400:F090::/64' }).prefix6, P6);
  assert.equal(r.eingabenPruefen({ ...VRF, prefix6: P6 }).prefix6, P6);
  assert.throws(() => r.eingabenPruefen({ ...BASIS, prefix6: '2a02:16a:1400:f090::/60' }), /prefix6/);
  assert.throws(() => r.eingabenPruefen({ ...BASIS, prefix6: '2a02:16a:1400:1::/64' }), /prefix6/);
  assert.throws(() => r.eingabenPruefen({ ...BASIS, prefix6: "2a02:16a:1400:f090::/64' ; id" }), /prefix6/);
  assert.equal(r.gateway6(P6), '2a02:16a:1400:f090::1');
});

test('sysctl: accept_ra=2 vor forwarding=1', () => {
  const z = r.SYSCTL_INHALT.split('\n');
  assert.ok(z.includes('net.ipv4.ip_forward=1'));
  assert.ok(z.indexOf('net.ipv6.conf.eth0.accept_ra=2') >= 0);
  assert.ok(z.indexOf('net.ipv6.conf.eth0.accept_ra=2') < z.indexOf('net.ipv6.conf.all.forwarding=1'));
});

test('IPv6-Befehle ohne Einheit: Adresse, kein NAT, raus erlaubt, rein nur established + ICMPv6', () => {
  const cmd = r.v6Befehle(r.eingabenPruefen({ ...BASIS, prefix6: P6 }), {}).map(b => b.cmd);
  assert.equal(cmd[0], 'ip -6 addr replace 2a02:16a:1400:f090::1/64 dev eth0.901');
  assert.ok(cmd.includes(`nft 'insert rule inet rosenweg nat_post oifname "eth0" ip6 saddr 2a02:16a:1400:f000::/52 accept comment "usernetz6-kein-nat"'`));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg forward iifname "eth0.901" oifname "eth0" ip6 saddr ${P6} accept comment "un-901-fwd6-aus"'`));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg forward iifname "eth0" oifname "eth0.901" ip6 daddr ${P6} ct state established,related accept comment "un-901-fwd6-ein"'`));
  assert.ok(!cmd.some(c => /nft '(add|insert) rule.*echo-request/.test(c)), 'kein Echo-Request von aussen');
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg forward iifname "eth0" oifname "eth0.901" ip6 daddr ${P6} icmpv6 type { destination-unreachable, packet-too-big, time-exceeded, parameter-problem } accept comment "un-901-fwd6-fehler"'`));
  assert.ok(cmd.some(c => c.includes(`comment "un-901-fwd6-icmp" # handle`) && c.includes('nft delete rule inet rosenweg forward handle $h')), 'alte Regel mit Echo wird entfernt');
  assert.ok(!cmd.some(c => /ip -6 rule|table 10/.test(c)), 'Altbestand: main, keine Regel');
  assert.deepEqual(r.v6Befehle(r.eingabenPruefen(BASIS), {}), []);
});

test('IPv6-Befehle mit Einheit: VRF-Default ueber RA-Router, unreachable, Rueckweg per ip -6 rule, Zone', () => {
  const b = r.v6Befehle(r.eingabenPruefen({ ...VRF, prefix6: P6 }), UMG6);
  const cmd = b.map(x => x.cmd);
  assert.ok(cmd.includes('ip -6 route replace table 1003 default via fe80::e638:83ff:fe4d:2e5 dev eth0'));
  assert.ok(cmd.includes('ip -6 route replace table 1003 unreachable default metric 4278198272'));
  assert.ok(cmd.includes(`ip -6 rule add pref 903 iif eth0 to ${P6} lookup 1003`));
  assert.equal(b.find(x => x.schritt === 'ip6_rule').pruef, `ip -6 rule show pref 903 | grep -qE 'to ${P6} iif eth0 lookup 1003( |$)'`);
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg raw_pre iifname "eth0" ip6 daddr ${P6} ct zone set 3 comment "un-901-zone6"'`));
  assert.ok(cmd.some(c => c.includes(`iifname { "eth0.901", "vrf-e3" } oifname "eth0" ip6 saddr ${P6} accept`)));
  assert.throws(() => r.v6Befehle(r.eingabenPruefen({ ...VRF, prefix6: P6 }), { router: null }), /RA/);
  for (const x of b) {
    const idempotent = /^ip -6 addr replace |^ip -6 route replace |^nft 'add chain /.test(x.cmd);
    assert.ok(x.pruef || idempotent, `ohne Pruefung: ${x.cmd}`);
  }
});

test('IPv6-Abbau und Suchtexte', () => {
  const p = r.eingabenPruefen({ ...VRF, prefix6: P6 });
  assert.deepEqual(r.v6AbbauBefehle(p).map(x => x.cmd), [
    'ip -6 addr del 2a02:16a:1400:f090::1/64 dev eth0.901',
    `ip -6 rule del pref 903 iif eth0 to ${P6} lookup 1003`,
  ]);
  assert.deepEqual(r.v6AbbauBefehle(r.eingabenPruefen(BASIS)), []);
  const listing = `table inet rosenweg {
	chain forward {
		iifname "eth0.902" oifname "eth0" ip6 saddr 2a02:16a:1400:f091::/64 accept comment "un-902-fwd6-aus" # handle 3
		iifname "eth0.901" oifname "eth0" ip6 saddr ${P6} accept comment "un-901-fwd6-aus" # handle 4
	}
	chain nat_post {
		oifname "eth0" ip6 saddr 2a02:16a:1400:f000::/52 accept comment "usernetz6-kein-nat" # handle 5
	}
	chain raw_pre {
		iifname "eth0" ip6 daddr ${P6} ct zone set 3 comment "un-901-zone6" # handle 6
	}
}`;
  assert.deepEqual(r.regelnFinden(listing, r.v6Suchtexte(901)), [{ chain: 'forward', handle: 4 }, { chain: 'raw_pre', handle: 6 }]);
  // gemeinsame kein-NAT-Regel bleibt beim Loeschen eines VLANs
  assert.deepEqual(r.regelnFinden(listing, r.vlanSuchtexte(901)).map(x => x.handle), [4, 6]);
});

test('dnsmasq: RA/SLAAC; ohne VRF RDNSS = eigenes Gateway, VRF-Instanz nur mit dns6', () => {
  const alt = r.dnsmasqAltConf(r.eingabenPruefen({ ...BASIS, prefix6: P6 }));
  assert.match(alt, /^enable-ra$/m);
  assert.match(alt, /^dhcp-range=::,constructor:eth0\.901,ra-only,64,12h$/m);
  // ausdruecklich die globale Adresse des Routers, nicht mehr die Link-Local-Vorgabe von dnsmasq
  assert.match(alt, /^dhcp-option=option6:dns-server,\[2a02:16a:1400:f090::1\]$/m);
  const umg = { adresse: '100.64.99.9', maske: 24, netz: '100.64.99.0/24', gateway: '100.64.99.1' };
  const vrf = r.dnsmasqVrfConf(r.eingabenPruefen({ ...VRF, prefix6: P6 }), umg);
  assert.match(vrf, /^dhcp-range=::,constructor:eth0\.901,ra-only,64,12h$/m);
  assert.match(vrf, /^dhcp-option=option6:dns-server$/m);
  const vrfDns = r.dnsmasqVrfConf(r.eingabenPruefen({ ...VRF, prefix6: P6, dns6: '2a02:16a:1400:15::1' }), umg);
  assert.match(vrfDns, /^dhcp-option=option6:dns-server,\[2a02:16a:1400:15::1\]$/m);
  assert.doesNotMatch(vrfDns, /^dhcp-option=option6:dns-server$/m);
  assert.doesNotMatch(r.dnsmasqAltConf(r.eingabenPruefen(BASIS)), /enable-ra|option6/);
});

test('dns6: nur im VRF, nur mit prefix6, nur globale Adresse aus dem /48 ausserhalb der Usernetze', () => {
  assert.equal(r.eingabenPruefen({ ...VRF, prefix6: P6, dns6: '2A02:16A:1400:15::1' }).dns6, '2a02:16a:1400:15::1');
  assert.equal(r.eingabenPruefen({ ...VRF, prefix6: P6 }).dns6, undefined);
  // Ein unpassender dns6 bricht das Einrichten nicht ab: er wird uebergangen, mit Hinweis.
  const ohne = (j) => { const p = r.eingabenPruefen(j); assert.equal(p.dns6, undefined, JSON.stringify(j.dns6)); return r.dns6Hinweis(j, p); };
  assert.match(ohne({ ...BASIS, prefix6: P6, dns6: '2a02:16a:1400:15::1' }), /ohne Einheit/);
  assert.match(ohne({ ...VRF, dns6: '2a02:16a:1400:15::1' }), /ohne IPv6/);
  for (const d of ['fe80::1', '2001:db8::1', '2a02:16a:1400:f090::1', '2a02:16a:1400:15::', '::1', 'x', '2a02:16a:1400:15::1]\nserver=1.1.1.1', 5]) {
    assert.match(ohne({ ...VRF, prefix6: P6, dns6: d }), /^dns6 uebergangen: /, String(d));
    assert.throws(() => r.dns6Pruefen(d), /dns6/, String(d));
  }
  const gut = { ...VRF, prefix6: P6, dns6: '2a02:16a:1400:15::1' };
  assert.equal(r.dns6Hinweis(gut, r.eingabenPruefen(gut)), null);
  assert.equal(r.dns6Hinweis({ ...VRF, prefix6: P6 }, r.eingabenPruefen({ ...VRF, prefix6: P6 })), null);
});

test('IPv6 im VRF je Zuteilung: Tabelle und Regel des VRF, Zone der Einheit', () => {
  const p = r.eingabenPruefen({ ...VRF, vrf: 'a4', prefix6: P6 });
  const b = r.v6Befehle(p, UMG6);
  const cmd = b.map(x => x.cmd);
  assert.ok(cmd.includes('ip -6 route replace table 200000004 default via fe80::e638:83ff:fe4d:2e5 dev eth0'));
  assert.ok(cmd.includes(`ip -6 rule add pref 890 iif eth0 to ${P6} lookup 200000004`));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg raw_pre iifname "eth0" ip6 daddr ${P6} ct zone set 3 comment "un-901-zone6"'`));
  assert.ok(cmd.some(c => c.includes(`iifname { "eth0.901", "vrf-a4" } oifname "eth0" ip6 saddr ${P6} accept`)));
  assert.deepEqual(r.v6AbbauBefehle(p).map(x => x.cmd).slice(1), [`ip -6 rule del pref 890 iif eth0 to ${P6} lookup 200000004`]);
});

test('dns6_angekuendigt: ohne VRF das eigene Gateway, im VRF nur ein gesetzter dns6, ohne IPv6 nichts', () => {
  assert.equal(r.angekuendigterDns6(r.eingabenPruefen({ ...BASIS, prefix6: P6 })), '2a02:16a:1400:f090::1');
  assert.equal(r.angekuendigterDns6(r.eingabenPruefen({ ...VRF, prefix6: P6 })), null);
  assert.equal(r.angekuendigterDns6(r.eingabenPruefen({ ...VRF, prefix6: P6, dns6: '2a02:16a:1400:15::1' })), '2a02:16a:1400:15::1');
  assert.equal(r.angekuendigterDns6(r.eingabenPruefen(BASIS)), null);
  assert.equal(r.angekuendigterDns6(r.eingabenPruefen(VRF)), null);
  assert.equal(r.angekuendigterDns6(null), null);
});

// ---------------- Sicherheitspruefung 14.12.2026 ---------------------------

test('Quellenfaelschung IPv6: nur eigenes /64, Link-Local und :: aus dem Usernetz (mit und ohne Einheit)', () => {
  for (const j of [{ ...BASIS, prefix6: P6 }, { ...VRF, prefix6: P6 }]) {
    const b = r.v6Befehle(r.eingabenPruefen(j), UMG6);
    const q = b.find(x => x.schritt === 'nft_quelle6');
    assert.equal(q.cmd, `nft 'add rule inet rosenweg raw_pre iifname "eth0.901" ip6 saddr != { ${P6}, fe80::/10, ::/128 } drop comment "un-901-quelle6"'`);
    // raw_pre-Kette vor der Regel anlegen (Altbestand hat sonst keine)
    assert.ok(b.findIndex(x => x.schritt === 'nft_raw_pre') < b.indexOf(q));
    // Forward raus nur mit eigener Quelle
    assert.ok(b.some(x => x.schritt === 'nft_fwd6_aus' && x.cmd.includes(`oifname "eth0" ip6 saddr ${P6} accept`)));
  }
  assert.ok(r.v6Suchtexte(901).includes('comment "un-901-quelle6"'), 'Abbau bei prefix6-Wechsel');
});

test('Quellenfaelschung: kein Forward-Accept ohne Familie/Quelle (Altbestand und VRF)', () => {
  const alt = r.eingabenPruefen(BASIS);
  for (const [, regel] of r.altRegeln(alt)) {
    assert.match(regel, /\bip [sd]addr 192\.168\.99\.0\/29\b|meta nfproto ipv4/, regel);
  }
  const UMG = { adresse: '100.64.99.9', maske: 24, netz: '100.64.99.0/24', gateway: '100.64.99.1' };
  const fwdAus = r.vrfBefehle(r.eingabenPruefen(VRF), UMG).find(x => x.schritt === 'nft_fwd_aus');
  assert.match(fwdAus.cmd, /oifname "eth0" ip saddr 192\.168\.99\.0\/29 accept/);
});

test('RA nur von der UDM: MAC aus ARP, EUI-64, nft-Regel', () => {
  assert.equal(r.macParsen('100.64.99.1 lladdr E4:38:83:4D:02:E5 REACHABLE\n'), 'e4:38:83:4d:02:e5');
  assert.equal(r.macParsen('100.64.99.1 lladdr e4:38:83:4d:02:e5 STALE'), 'e4:38:83:4d:02:e5');
  assert.equal(r.macParsen('100.64.99.1  FAILED'), null);
  assert.equal(r.macParsen('100.64.99.1 lladdr e4:38:83:4d:02:e5 INCOMPLETE'), null);
  assert.equal(r.macParsen(''), null);
  assert.equal(r.macPruefen('ff:ff:ff:ff:ff:ff'), null, 'Multicast/Broadcast nie');
  assert.equal(r.macPruefen("e4:38:83:4d:02:e5' ; id"), null);
  assert.equal(r.eui64LinkLocal('e4:38:83:4d:02:e5'), 'fe80::e638:83ff:fe4d:2e5');
  assert.deepEqual(r.raSchutzBefehle('e4:38:83:4d:02:e5'), [{
    schritt: 'nft_ra_nur_udm',
    pruef: `nft list chain inet rosenweg input | grep -qF 'comment "ra-nur-udm e4:38:83:4d:02:e5"'`,
    cmd: `nft 'add rule inet rosenweg input iifname "eth0" icmpv6 type { nd-router-advert, nd-redirect } ether saddr != e4:38:83:4d:02:e5 drop comment "ra-nur-udm e4:38:83:4d:02:e5"'`,
  }]);
  assert.deepEqual(r.raSchutzBefehle(null), []);
  assert.deepEqual(r.raSchutzBefehle('kaputt'), []);
});

test('RA nur von der UDM: Router-Auswahl nach MAC, fremder Router zaehlt nicht', () => {
  const UDM = 'e4:38:83:4d:02:e5';
  const route = [
    'default via fe80::bad dev eth0 proto ra metric 1024 expires 1700sec hoplimit 64 pref high',
    'default via fe80::e638:83ff:fe4d:2e5 dev eth0 proto ra metric 1024 expires 1797sec hoplimit 64 pref medium',
  ].join('\n');
  const neigh = [
    'fe80::bad lladdr 02:00:00:00:0b:ad router STALE',
    'fe80::e638:83ff:fe4d:2e5 lladdr e4:38:83:4d:02:e5 router STALE',
  ].join('\n');
  assert.equal(r.eth0V6Parsen('', route, { neighOut: neigh, udmMac: UDM }).router, 'fe80::e638:83ff:fe4d:2e5');
  // ohne Nachbareintrag: EUI-64 der UDM-MAC
  assert.equal(r.eth0V6Parsen('', route, { neighOut: '', udmMac: UDM }).router, 'fe80::e638:83ff:fe4d:2e5');
  // nur der fremde Router da: keiner
  assert.equal(r.eth0V6Parsen('', route.split('\n')[0], { neighOut: neigh, udmMac: UDM }).router, null);
  // UDM mit nicht-EUI-64 Link-Local, Nachbareintrag entscheidet; fremder mit UDM-EUI aber anderer MAC nicht
  assert.equal(r.eth0V6Parsen('', 'default via fe80::1 dev eth0 proto ra\n', { neighOut: 'fe80::1 lladdr e4:38:83:4d:02:e5 router REACHABLE', udmMac: UDM }).router, 'fe80::1');
  assert.equal(r.eth0V6Parsen('', 'default via fe80::e638:83ff:fe4d:2e5 dev eth0 proto ra\n', { neighOut: 'fe80::e638:83ff:fe4d:2e5 lladdr 02:00:00:00:0b:ad router STALE', udmMac: UDM }).router, null);
  // multipath
  assert.equal(r.eth0V6Parsen('', 'default proto ra metric 1024 pref medium\n\tnexthop via fe80::bad dev eth0 weight 1\n\tnexthop via fe80::e638:83ff:fe4d:2e5 dev eth0 weight 1\n', { neighOut: neigh, udmMac: UDM }).router, 'fe80::e638:83ff:fe4d:2e5');
  // ohne bekannte MAC wie bisher: erster Router
  assert.equal(r.eth0V6Parsen('', route).router, 'fe80::bad');
});

test('ipv6_eth0 nur aus dem Rosenweg-/48 (fremdes Praefix aus einem fremden RA nie)', () => {
  const addr = [
    '2: eth0    inet6 2001:db8:66::be24:11ff:fe00:509/64 scope global dynamic mngtmpaddr proto kernel_ra',
    '2: eth0    inet6 2a02:16a:1400:15:be24:11ff:fe00:509/64 scope global dynamic mngtmpaddr proto kernel_ra',
  ].join('\n');
  assert.equal(r.eth0V6Parsen(addr, '').adresse, '2a02:16a:1400:15:be24:11ff:fe00:509');
  assert.equal(r.eth0V6Parsen(addr.split('\n')[0], '').adresse, null);
  assert.equal(r.eth0V6Parsen('inet6 2a02:16a:1401:15::9/64 scope global', '').adresse, null);
});
