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
  assert.ok(cmd.some(c => /icmpv6 type \{ echo-request, destination-unreachable, packet-too-big, time-exceeded, parameter-problem \} accept comment "un-901-fwd6-icmp"/.test(c)));
  assert.ok(!cmd.some(c => /ip -6 rule|table 10/.test(c)), 'Altbestand: main, keine Regel');
  assert.deepEqual(r.v6Befehle(r.eingabenPruefen(BASIS), {}), []);
});

test('IPv6-Befehle mit Einheit: VRF-Default ueber RA-Router, unreachable, Rueckweg per ip -6 rule, Zone', () => {
  const b = r.v6Befehle(r.eingabenPruefen({ ...VRF, prefix6: P6 }), UMG6);
  const cmd = b.map(x => x.cmd);
  assert.ok(cmd.includes('ip -6 route replace table 1003 default via fe80::e638:83ff:fe4d:2e5 dev eth0'));
  assert.ok(cmd.includes('ip -6 route replace table 1003 unreachable default metric 4278198272'));
  assert.ok(cmd.includes(`ip -6 rule add pref 903 iif eth0 to ${P6} lookup 1003`));
  assert.equal(b.find(x => x.schritt === 'ip6_rule').pruef, `ip -6 rule show pref 903 | grep -qF 'to ${P6} iif eth0 lookup 1003'`);
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg raw_pre iifname "eth0" ip6 daddr ${P6} ct zone set 3 comment "un-901-zone6"'`));
  assert.ok(cmd.some(c => c.includes(`iifname { "eth0.901", "vrf-e3" } oifname "eth0" ip6 saddr ${P6} accept`)));
  assert.throws(() => r.v6Befehle(r.eingabenPruefen({ ...VRF, prefix6: P6 }), { router: null }), /RA/);
  for (const x of b) {
    const idempotent = /^ip -6 addr replace |^ip -6 route replace /.test(x.cmd);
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

test('dnsmasq: RA/SLAAC; Altbestand mit RDNSS (DNS im CT), VRF-Instanz ohne', () => {
  const alt = r.dnsmasqAltConf(r.eingabenPruefen({ ...BASIS, prefix6: P6 }));
  assert.match(alt, /^enable-ra$/m);
  assert.match(alt, /^dhcp-range=::,constructor:eth0\.901,ra-only,64,12h$/m);
  assert.doesNotMatch(alt, /option6:dns-server/);
  const umg = { adresse: '100.64.99.9', maske: 24, netz: '100.64.99.0/24', gateway: '100.64.99.1' };
  const vrf = r.dnsmasqVrfConf(r.eingabenPruefen({ ...VRF, prefix6: P6 }), umg);
  assert.match(vrf, /^dhcp-range=::,constructor:eth0\.901,ra-only,64,12h$/m);
  assert.match(vrf, /^dhcp-option=option6:dns-server$/m);
  assert.doesNotMatch(r.dnsmasqAltConf(r.eingabenPruefen(BASIS)), /enable-ra/);
});
