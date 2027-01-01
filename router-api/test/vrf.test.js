// node --test router-api/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../server.js');

const UMG = r.eth0Parsen(
  '2: eth0    inet 100.64.99.9/24 brd 100.64.99.255 scope global eth0\n' +
  '2: eth0    inet 100.64.99.30/24 scope global secondary noprefixroute eth0\n',
  'default via 100.64.99.1 dev eth0 onlink\n');

const UMG90 = r.eth0Parsen('2: eth0    inet 100.64.99.9/24 brd 100.64.99.255 scope global eth0\n', 'default via 100.64.99.1 dev eth0 onlink\n');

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
  // Marke je VRF: Hinweg schreibt sie in die Verbindung, Rueckweg holt sie von dort
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg mangle_pre iifname "eth0.901" ct mark set 3 comment "un-901-vrfmark-e3"'`));
  assert.ok(cmd.includes(`nft 'add rule inet rosenweg mangle_pre iifname "eth0" ct zone 3 meta mark set ct mark comment "e3-markein"'`));
  assert.ok(!cmd.some(c => c.includes('comment "e3-mark"')), 'keine Marke je Einheit mehr');
  assert.equal(b.find(x => x.schritt === 'ip_rule').pruef, `ip rule show | grep -qE '^903:.*fwmark 0x3 .*lookup 1003( |$)'`);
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
  const b = r.vrfAbbauBefehle(3).map(x => x.cmd);
  assert.deepEqual(b, ['ip rule del pref 903 fwmark 3 lookup 1003', 'ip route flush table 1003', 'ip -6 route flush table 1003', 'ip link delete vrf-e3']);
  assert.deepEqual(r.einheitAbbauBefehle('100.64.99.30', 24).map(x => x.cmd), ['ip addr del 100.64.99.30/24 dev eth0']);
  // ohne bekannte Maske keine Adresse anfassen
  assert.deepEqual(r.einheitAbbauBefehle(null, null), []);
  assert.deepEqual(r.einheitAbbauBefehle('100.64.99.30', null), []);
});

// ---------------- VRF je Zuteilung (Entscheid 16.12.2026) -------------------
const BASIS9 = { einheit: 9, ausgang: '100.64.99.90' };
const N1 = { vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6', ...BASIS9 };
const N2 = { vlan: 902, gateway: '192.168.50.1', mask: 24, dhcp_from: '192.168.50.10', dhcp_to: '192.168.50.200', ...BASIS9 };

test('vrf: Name v<id> oder a<antrag>, nur mit Einheit; ohne Angabe das VRF der Einheit wie bisher', () => {
  assert.equal(r.eingabenPruefen({ ...N1, vrf: 'v12' }).vrf, 'v12');
  assert.equal(r.eingabenPruefen({ ...N1, vrf: 'a4' }).vrf, 'a4');
  assert.equal(r.eingabenPruefen(N1).vrf, undefined);
  for (const v of ['e9', 'v0', 'a', 'v01', 'v123456789', 'a4; reboot', 'vrf-a4', 4, ' a4'])
    assert.throws(() => r.eingabenPruefen({ ...N1, vrf: v }), /vrf/, String(v));
  const { einheit, ausgang, ...ohne } = N1;
  assert.throws(() => r.eingabenPruefen({ ...ohne, vrf: 'a4' }), /vrf nur zusammen mit einheit/);
  assert.deepEqual(r.vrfNamen(9), { zone: 9, tag: 'e9', name: 'e9', vrf: 'vrf-e9', tabelle: 1009, pref: 909, mark: 9 });
  assert.deepEqual(r.vrfNamen(9, 'v12'), { zone: 9, tag: 'e9', name: 'v12', vrf: 'vrf-v12', tabelle: 100000012, pref: 890, mark: 100000012 });
  assert.deepEqual(r.vrfNamen(9, 'a4'), { zone: 9, tag: 'e9', name: 'a4', vrf: 'vrf-a4', tabelle: 200000004, pref: 890, mark: 200000004 });
  // Geraetename hoechstens 15 Zeichen; Tabellen ueber dem VXLAN-Bereich (2000 + 16777215)
  assert.ok(r.vrfNamen(9, 'v99999999').vrf.length <= 15);
  assert.ok(r.vrfNamen(9, 'v1').tabelle > 2000 + 16777215);
  assert.ok(r.vrfNamen(9, 'a99999999').tabelle < 2 ** 32 && r.vrfNamen(9, 'v99999999').tabelle < r.vrfNamen(9, 'a1').tabelle);
  assert.throws(() => r.vrfNamen(9, 'x1'), /vrf/);
});

test('zwei VRFs einer Wohnung: eigenes Geraet, Tabelle, Marke und Regel; gemeinsam .n0, Zone und snat', () => {
  const a = r.vrfBefehle(r.eingabenPruefen({ ...N1, vrf: 'a4' }), UMG90);
  const b = r.vrfBefehle(r.eingabenPruefen({ ...N2, vrf: 'v12' }), { ...UMG90, vlansDerEinheit: [N1] });
  const ca = a.map(x => x.cmd), cb = b.map(x => x.cmd);
  assert.equal(ca[0], 'ip link add vrf-a4 type vrf table 200000004');
  assert.equal(cb[0], 'ip link add vrf-v12 type vrf table 100000012');
  assert.ok(ca.includes('ip rule add pref 890 fwmark 200000004 lookup 200000004'));
  assert.ok(cb.includes('ip rule add pref 890 fwmark 100000012 lookup 100000012'));
  // die Pruefung trifft nur die Regel genau dieses VRF (alle teilen die Prioritaet 890)
  assert.equal(a.find(x => x.schritt === 'ip_rule').pruef, `ip rule show | grep -qE '^890:.*fwmark 0xbebc204 .*lookup 200000004( |$)'`);
  assert.equal(b.find(x => x.schritt === 'ip_rule').pruef, `ip rule show | grep -qE '^890:.*fwmark 0x5f5e10c .*lookup 100000012( |$)'`);
  assert.ok(ca.includes('ip route replace table 200000004 default via 100.64.99.1 dev eth0 onlink'));
  assert.ok(ca.includes(`nft 'add rule inet rosenweg mangle_pre iifname "eth0.901" ct mark set 200000004 comment "un-901-vrfmark-a4"'`));
  assert.ok(cb.includes(`nft 'add rule inet rosenweg mangle_pre iifname "eth0.902" ct mark set 100000012 comment "un-902-vrfmark-v12"'`));
  assert.ok(ca.includes(`nft 'add rule inet rosenweg forward iifname { "eth0.901", "vrf-a4" } oifname "eth0" ip saddr 192.168.99.0/29 accept comment "un-901-fwd-aus"'`));
  // gemeinsam je Einheit: gleiche Befehle in beiden Listen
  for (const gemeinsam of [
    'ip addr add 100.64.99.90/24 dev eth0 noprefixroute',
    `nft 'add rule inet rosenweg raw_pre iifname "eth0" ip daddr 100.64.99.90 ct zone set 9 comment "e9-zone-ein"'`,
    `nft 'add rule inet rosenweg mangle_pre iifname "eth0" ct zone 9 meta mark set ct mark comment "e9-markein"'`,
    `nft 'insert rule inet rosenweg nat_post oifname "eth0" ct zone 9 snat ip to 100.64.99.90 comment "e9-snat"'`,
  ]) { assert.ok(ca.includes(gemeinsam), gemeinsam); assert.ok(cb.includes(gemeinsam), gemeinsam); }
  // Netze im selben VRF erreichen sich: was aus einem VLAN des VRF kommt (Marke in der
  // Verbindung), darf in jedes VLAN desselben VRF - nie von eth0 (Portfreigaben haben eigene Regeln)
  assert.ok(ca.includes(`nft 'add rule inet rosenweg forward iifname != "eth0" oifname "eth0.901" ct mark 200000004 accept comment "un-901-fwd-vrf"'`));
  assert.ok(cb.includes(`nft 'add rule inet rosenweg forward iifname != "eth0" oifname "eth0.902" ct mark 100000012 accept comment "un-902-fwd-vrf"'`));
  assert.deepEqual(r.FAEHIGKEITEN, ['vrf-je-zuteilung', 'dns6', 'pf-nur-ipv6']);
  // kein direkter Weg zwischen den VRFs: jede Tabelle hat nur Default (UDM) und unreachable
  assert.ok(!ca.some(c => c.includes('192.168.50.')) && !cb.some(c => c.includes('192.168.99.')));
});

test('Netze einer Wohnung ueberschneiden sich nie, auch nicht ueber VRFs hinweg; zwischen Wohnungen schon', () => {
  const gleich = { ...N2, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6' };
  assert.throws(() => r.vrfBefehle(r.eingabenPruefen({ ...gleich, vrf: 'v12' }), { ...UMG90, vlansDerEinheit: [{ ...N1, vrf: 'a4' }] }), /ueberschneidet VLAN 901 derselben Einheit 9/);
  const andere = r.eingabenPruefen({ ...gleich, einheit: 7, ausgang: '100.64.99.70', vrf: 'a5' });
  assert.ok(r.vrfBefehle(andere, { ...UMG90, vlansDerEinheit: [] }).length > 0);
});

test('Abbau je VRF: Geraet, Tabelle und genau die eigene Regel; VRF bleibt, solange ein VLAN darin liegt', () => {
  assert.deepEqual(r.vrfAbbauBefehle(9, 'a4').map(x => x.cmd),
    ['ip rule del pref 890 fwmark 200000004 lookup 200000004', 'ip route flush table 200000004', 'ip -6 route flush table 200000004', 'ip link delete vrf-a4']);
  const zust = [{ ...N1, vrf: 'a4' }, { ...N2, vrf: 'a4' }, { vlan: 903, einheit: 9, ausgang: '100.64.99.90', vrf: 'v12' }, { vlan: 904, einheit: 7, ausgang: '100.64.99.70' }, { vlan: 905 }];
  assert.equal(r.vrfNochGebraucht(zust, 9, 'a4', 901), true);
  assert.equal(r.vrfNochGebraucht(zust, 9, 'v12', 903), false);
  assert.equal(r.vrfNochGebraucht(zust, 9, 'v12', 901), true);
  assert.equal(r.vrfNochGebraucht(zust, 7, undefined, 904), false);
  assert.equal(r.vrfNochGebraucht(zust, 7, undefined, 901), true);
  assert.equal(r.vrfNochGebraucht([], 9, 'a4', 901), false);
});

test('ein VRF gehoert genau einer Einheit', () => {
  const zust = [{ ...N1, vrf: 'v12' }];
  assert.equal(r.vrfFremdeEinheit(zust, { vlan: 950, einheit: 7, vrf: 'v12' }), 9);
  assert.equal(r.vrfFremdeEinheit(zust, { vlan: 950, einheit: 9, vrf: 'v12' }), null);
  assert.equal(r.vrfFremdeEinheit(zust, { vlan: 901, einheit: 7, vrf: 'v12' }), null, 'das VLAN selbst zieht um');
  assert.equal(r.vrfFremdeEinheit(zust, { vlan: 950, einheit: 7 }), null);
});

test('dnsmasq im VRF je Zuteilung nennt das VRF im Kopf', () => {
  assert.match(r.dnsmasqVrfConf(r.eingabenPruefen({ ...N1, vrf: 'a4' }), UMG90), /^# router-api: Usernetz VLAN 901, Einheit 9 \(VRF vrf-a4\), nur DHCP$/m);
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
