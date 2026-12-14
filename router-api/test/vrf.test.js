// node --test router-api/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../server.js');

const UMG = r.eth0Parsen(
  '2: eth0    inet 100.64.99.9/24 brd 100.64.99.255 scope global eth0\n' +
  '2: eth0    inet 100.64.99.30/24 scope global secondary noprefixroute eth0\n',
  'default via 100.64.99.1 dev eth0 onlink\n');

const P = r.eingabenPruefen({ vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6', einheit: 3, ausgang: '100.64.99.30' });

test('eth0 auslesen: primaere Adresse, nicht die .n0, und Haus-Gateway', () => {
  assert.deepEqual(UMG, { adresse: '100.64.99.9', maske: 24, netz: '100.64.99.0/24', gateway: '100.64.99.1' });
  assert.throws(() => r.eth0Parsen('', 'default via 100.64.99.1 dev eth0'), /keine IPv4/);
  assert.throws(() => r.eth0Parsen('inet 100.64.99.9/24 scope global eth0', 'default via 100.64.3.1 dev eth1'), /Default-Route/);
});

test('Befehlsfolge: VRF vor Adresse, Route-Leak, .n0 als Zusatzadresse, Regeln', () => {
  const b = r.vrfBefehle(P, UMG);
  const cmd = b.map(x => x.cmd);
  const i = (s) => cmd.findIndex(c => c.includes(s));
  assert.equal(cmd[0], 'ip link add vrf-e3 type vrf table 1003');
  assert.ok(i('master vrf-e3') < i('ip addr replace 192.168.99.1/29 dev eth0.901'), 'erst ins VRF, dann Adresse');
  assert.ok(cmd.includes('ip route replace table 1003 default via 100.64.99.1 dev eth0 onlink'));
  assert.ok(cmd.includes('ip route replace table 1003 unreachable default metric 4278198272'));
  assert.ok(cmd.includes('ip addr add 100.64.99.30/24 dev eth0 noprefixroute'));
  assert.ok(cmd.includes('ip rule add pref 903 fwmark 3 lookup 1003'));
  assert.ok(cmd.some(c => c.includes('raw_pre { type filter hook prerouting priority raw;')));
  assert.ok(cmd.some(c => c.includes('mangle_pre { type filter hook prerouting priority mangle;')));
  assert.ok(cmd.some(c => c.includes('nat_pre { type nat hook prerouting priority dstnat;')));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg raw_pre iifname "eth0.901" ct zone set 3 comment "un-901-zone"'`));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg raw_pre iifname "eth0" ip daddr 100.64.99.30 ct zone set 3 comment "e3-zone-ein"'`));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg raw_out oifname "eth0" ip saddr 100.64.99.30 ct zone set 3 comment "e3-zone-aus"'`));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg mangle_pre ct zone 3 ct mark set 3 meta mark set 3 comment "e3-mark"'`));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg forward iifname { "eth0.901", "vrf-e3" } oifname "eth0" ip saddr 192.168.99.0/29 accept comment "un-901-fwd-aus"'`));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg forward iifname "eth0" oifname "eth0.901" ct zone 3 ct state established,related accept comment "un-901-fwd-ein"'`));
  // snat oben einfuegen, damit eine masquerade-Regel des Altbestands nicht vorher greift
  assert.ok(cmd.includes(`nft 'insert rule inet rosenweg nat_post oifname "eth0" ct zone 3 snat ip to 100.64.99.30 comment "e3-snat"'`));
  assert.ok(!cmd.some(c => /masquerade/.test(c)));
});

test('Idempotenz: alles Anlegende hat eine Pruefung oder ist von Natur aus idempotent', () => {
  for (const b of r.vrfBefehle(P, UMG)) {
    const idempotent = /^ip link set |^ip addr replace |^ip route replace |^nft 'add chain /.test(b.cmd);
    assert.ok(b.pruef || idempotent, `ohne Pruefung: ${b.cmd}`);
    if (/rule inet rosenweg/.test(b.cmd)) {
      const tag = /comment "([^"]+)"/.exec(b.cmd)[1];
      assert.ok(b.pruef.includes(`comment "${tag}"`));
    }
  }
  const aus = r.vrfBefehle(P, UMG).find(b => b.schritt === 'ausgang_addr');
  assert.equal(aus.pruef, `ip -4 -o addr show dev eth0 | grep -qF ' inet 100.64.99.30/'`);
});

test('Zwei Einheiten mit demselben Usernetz: getrennte VRF, Zone, Mark, Ausgang', () => {
  const p7 = r.eingabenPruefen({ vlan: 902, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6', einheit: 7, ausgang: '100.64.99.70' });
  const c7 = r.vrfBefehle(p7, UMG).map(x => x.cmd).join('\n');
  assert.match(c7, /vrf-e7 type vrf table 1007/);
  assert.match(c7, /ct zone 7 snat ip to 100\.64\.99\.70/);
  assert.match(c7, /fwmark 7 lookup 1007/);
  assert.doesNotMatch(c7, /vrf-e3|100\.64\.99\.30/);
});

test('Validierung: Eingaben landen in Shell-Befehlen', () => {
  const basis = { vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6' };
  assert.throws(() => r.eingabenPruefen({ ...basis, einheit: 3, ausgang: '100.64.99.30; reboot' }), /ausgang/);
  assert.throws(() => r.eingabenPruefen({ ...basis, einheit: '3;id', ausgang: '100.64.99.30' }), /einheit/);
  assert.throws(() => r.eingabenPruefen({ ...basis, einheit: 0, ausgang: '100.64.99.0' }), /einheit/);
  assert.throws(() => r.eingabenPruefen({ ...basis, einheit: 26, ausgang: '100.64.99.260' }), /einheit/);
  assert.throws(() => r.eingabenPruefen({ ...basis, einheit: 3.5, ausgang: '100.64.99.30' }), /einheit/);
  assert.throws(() => r.eingabenPruefen({ ...basis, einheit: 3, ausgang: '100.64.99.40' }), /\.30/);
  assert.throws(() => r.eingabenPruefen({ ...basis, einheit: 3 }), /ausgang/);
  assert.throws(() => r.eingabenPruefen({ ...basis, ausgang: '100.64.99.30' }), /nur zusammen/);
  assert.throws(() => r.eingabenPruefen({ ...basis, gateway: '192.168.99.1 dev lo' }), /gateway/);
  assert.throws(() => r.eingabenPruefen({ ...basis, mask: '29; ls' }), /mask/);
  assert.throws(() => r.eingabenPruefen({ ...basis, vlan: '901 x' }), /vlan/);
  assert.throws(() => r.eingabenPruefen({ ...basis, einheit: 3, ausgang: '100.64.99.30', dhcp_to: '192.168.99.9' }), /DHCP-Bereich/);
  assert.throws(() => r.eingabenPruefen({ ...basis, einheit: 3, ausgang: '100.64.99.30', gateway: '192.168.99.0' }), /Netz- oder Broadcast/);
});

test('Validierung gegen die Umgebung', () => {
  const ok = { vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6' };
  // .n0 ausserhalb des eth0-Netzes
  assert.throws(() => r.vrfBefehle(r.eingabenPruefen({ ...ok, einheit: 3, ausgang: '100.64.98.30' }), UMG), /eth0-Netz/);
  // Usernetz ueberschneidet das Hausnetz
  assert.throws(() => r.vrfBefehle(r.eingabenPruefen({ vlan: 901, gateway: '100.64.99.33', mask: 29, dhcp_from: '100.64.99.34', dhcp_to: '100.64.99.38', einheit: 3, ausgang: '100.64.99.30' }), UMG), /Hausnetz/);
  // Ueberschneidung innerhalb derselben Einheit verboten, gleiche Einheit anderes VLAN
  const umg = { ...UMG, vlansDerEinheit: [{ vlan: 905, gateway: '192.168.99.1', mask: 28 }] };
  assert.throws(() => r.vrfBefehle(P, umg), /VLAN 905 derselben Einheit/);
  // eigenes VLAN zaehlt nicht
  assert.ok(r.vrfBefehle(P, { ...UMG, vlansDerEinheit: [{ vlan: 901, gateway: '192.168.99.1', mask: 29 }] }).length > 0);
});

test('Altbestand ohne Einheit: keine VRF-Befehle, Konfig und Regeln wie bisher', () => {
  const p = r.eingabenPruefen({ vlan: 901, gateway: '192.168.99.1', mask: '24', dhcp_from: '192.168.99.100', dhcp_to: '192.168.99.200' });
  assert.deepEqual(p, { vlan: 901, gateway: '192.168.99.1', mask: 24, dhcp_from: '192.168.99.100', dhcp_to: '192.168.99.200' });
  assert.deepEqual(r.vrfBefehle(p, UMG), []);
  assert.equal(r.dnsmasqAltConf(p), 'interface=eth0.901\nbind-interfaces\ndhcp-range=192.168.99.100,192.168.99.200,12h\n' +
    'dhcp-option=tag:eth0.901,3,192.168.99.1\ndhcp-option=tag:eth0.901,6,192.168.99.1\n');
  // IPv4 nur aus dem eigenen Subnetz, masquerade nur IPv4 (sonst gilt inet auch fuer IPv6)
  assert.deepEqual(r.altRegeln(p), [
    ['forward', 'iifname "eth0.901" oifname "eth0" ip saddr 192.168.99.0/24 accept'],
    ['forward', 'iifname "eth0" oifname "eth0.901" ip daddr 192.168.99.0/24 ct state established,related accept'],
    ['nat_post', 'oifname "eth0" meta nfproto ipv4 masquerade'],
  ]);
});

test('dnsmasq im VRF: nur DHCP, an das VLAN gebunden, DNS = Haus-Gateway', () => {
  const c = r.dnsmasqVrfConf(P, UMG);
  assert.match(c, /^port=0$/m);
  assert.match(c, /^bind-interfaces$/m);
  assert.match(c, /^interface=eth0\.901$/m);
  assert.equal((c.match(/^interface=/gm) || []).length, 1, 'genau ein Interface -> SO_BINDTODEVICE');
  assert.match(c, /^dhcp-option=3,192\.168\.99\.1$/m);
  assert.match(c, /^dhcp-option=6,100\.64\.99\.1$/m);
  assert.match(c, /^dhcp-leasefile=\/var\/lib\/misc\/dnsmasq-usernetz-901\.leases$/m);
});

test('Abbau: nur .n0 entfernen, ip rule, Tabelle, VRF-Geraet', () => {
  const b = r.vrfAbbauBefehle(3, '100.64.99.30', 24).map(x => x.cmd);
  assert.deepEqual(b, ['ip addr del 100.64.99.30/24 dev eth0', 'ip rule del pref 903', 'ip route flush table 1003', 'ip -6 route flush table 1003', 'ip link delete vrf-e3']);
  assert.ok(!b.some(c => c.includes('100.64.99.9')));
  // ohne bekannte Maske keine Adresse anfassen
  assert.ok(!r.vrfAbbauBefehle(3, null, null).some(x => /addr del/.test(x.cmd)));
});

test('Regeln finden: Kommentare und alte Interfacenamen, ueber alle Ketten', () => {
  const listing = `table inet rosenweg { # handle 5
	chain forward { # handle 1
		type filter hook forward priority filter; policy drop;
		iifname "eth0.901" oifname "eth0" accept # handle 4
		iifname { "eth0.9011", "vrf-e3" } oifname "eth0" ip saddr 192.168.99.0/29 accept comment "un-9011-fwd-aus" # handle 7
		iifname "eth0" oifname "eth0.901" ct zone 3 ct state established,related accept comment "un-901-fwd-ein" # handle 8
	}
	chain nat_post { # handle 2
		oifname "eth0" ct zone 3 snat ip to 100.64.99.30 comment "e3-snat" # handle 11
		oifname "eth0" masquerade # handle 6
	}
	chain raw_pre { # handle 9
		iifname "eth0.901" ct zone set 3 comment "un-901-zone" # handle 10
		iifname "eth0" ip daddr 100.64.99.130 ct zone set 13 comment "e13-zone-ein" # handle 12
	}
}`;
  assert.deepEqual(r.regelnFinden(listing, r.vlanSuchtexte(901)), [
    { chain: 'forward', handle: 4 }, { chain: 'forward', handle: 8 }, { chain: 'raw_pre', handle: 10 },
  ]);
  assert.deepEqual(r.regelnFinden(listing, r.einheitSuchtexte(3)), [{ chain: 'nat_post', handle: 11 }]);
});

test('Altbestand: veraltete Regeln (ohne Familie/Quelle) werden gefunden, neue nicht', () => {
  const listing = `table inet rosenweg {
	chain forward {
		iifname "eth0.901" oifname "eth0" accept # handle 3
		iifname "eth0" oifname "eth0.901" ct state established,related accept # handle 4
		iifname "eth0.901" oifname "eth0" ip saddr 192.168.99.0/24 accept # handle 5
		iifname "eth0" oifname "eth0.901" ip daddr 192.168.99.0/24 ct state established,related accept # handle 6
		iifname "eth0.902" oifname "eth0" accept # handle 7
		iifname "eth0.901" oifname "eth0" ip6 saddr 2a02:16a:1400:f090::/64 accept comment "un-901-fwd6-aus" # handle 8
	}
	chain nat_post {
		oifname "eth0" masquerade # handle 9
		oifname "eth0" meta nfproto ipv4 masquerade # handle 10
		oifname "eth0" ct zone 3 snat ip to 100.64.99.30 comment "e3-snat" # handle 11
	}
}`;
  assert.deepEqual(r.regelnFinden(listing, r.altRegelnVeraltet(901)), [
    { chain: 'forward', handle: 3 }, { chain: 'forward', handle: 4 }, { chain: 'nat_post', handle: 9 },
  ]);
});
