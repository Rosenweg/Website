// node --test api/test/usernetz-vrf.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { usernetzEinheit, belegteSubnetze, subnetzKollision, vrfSkriptBefehle, routerLxcSkript } = require('../lib/usernetz-vrf');

test('Einheit nur, wenn der Block im Hausnetz des Routers liegt', () => {
  assert.deepEqual(usernetzEinheit({ haus: 9, einheit_nr: 9 }, 99), { einheit: 9, ausgang: '100.64.99.90', schluessel: '9:9' });
  assert.deepEqual(usernetzEinheit({ haus: 13, einheit_nr: 1 }, 139), { einheit: 1, ausgang: '100.64.139.10', schluessel: '13:1' });
  assert.equal(usernetzEinheit({ haus: 13, einheit_nr: 1 }, 99), null);   // anderer Router
  assert.equal(usernetzEinheit({ haus: 9, einheit_nr: null }, 99), null);
  assert.equal(usernetzEinheit({ haus: null, einheit_nr: 3 }, 99), null);
  assert.equal(usernetzEinheit(null, 99), null);
});

const ROWS = [
  { id: 1, subnet_v4: '192.168.99.0/29', haus: 9, einheit_nr: 3 },
  { id: 2, subnet_v4: '192.168.99.16/28', haus: 9, einheit_nr: 7 },
  { id: 3, subnet_v4: '192.168.99.64/28', haus: null, einheit_nr: null },   // Altbestand
];

test('Kollision mit Einheit: nur innerhalb derselben Einheit', () => {
  const e7 = usernetzEinheit({ haus: 9, einheit_nr: 7 }, 99);
  assert.equal(subnetzKollision('192.168.99.0/29', ROWS, e7, 99), null, 'gleiches Netz wie Einheit 3 ist erlaubt');
  assert.equal(subnetzKollision('192.168.99.64/28', ROWS, e7, 99), null, 'Altbestand in main stoert das VRF nicht');
  assert.equal(subnetzKollision('192.168.99.16/29', ROWS, e7, 99).id, 2);
  assert.deepEqual(belegteSubnetze(ROWS, e7, 99).map(r => r.id), [2]);
});

test('Kollision ohne Einheit: alle Netze des Routers wie bisher', () => {
  assert.equal(subnetzKollision('192.168.99.0/28', ROWS, null, 99).id, 1);
  assert.equal(subnetzKollision('192.168.99.64/30', ROWS, null, 99).id, 3);
  assert.equal(subnetzKollision('192.168.99.128/28', ROWS, null, 99), null);
  assert.deepEqual(belegteSubnetze(ROWS, null, 99).map(r => r.id), [1, 2, 3]);
});

test('Ersatzskript-Befehle entsprechen router-api vrfBefehle', () => {
  const r = require('../../router-api/server.js');
  const p = r.eingabenPruefen({ vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6', einheit: 9, ausgang: '100.64.99.90' });
  const umg = { adresse: '100.64.99.9', maske: 24, netz: '100.64.99.0/24', gateway: '100.64.99.1' };
  const api = r.vrfBefehle(p, umg).map(b => [b.pruef || null, b.cmd]);
  const skript = vrfSkriptBefehle(p).map(b => [b.pruef || null, b.cmd.replace('$HGW', '100.64.99.1').replace('$M0', '24')]);
  assert.deepEqual(skript, api);
});

test('Ersatzskript VRF je Zuteilung: Befehle wie router-api (v<id>, a<antrag>), Namen gleich, Zustand mit vrf und dns6', () => {
  const r = require('../../router-api/server.js');
  const { vrfNamen, v6SkriptBefehle } = require('../lib/usernetz-vrf');
  const umg = { adresse: '100.64.99.9', maske: 24, netz: '100.64.99.0/24', gateway: '100.64.99.1' };
  for (const vrf of ['a4', 'v12']) {
    const p = r.eingabenPruefen({ vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6', einheit: 9, ausgang: '100.64.99.90', vrf, prefix6: '2a02:16a:1400:f090::/64' });
    assert.deepEqual(vrfSkriptBefehle(p).map(b => [b.pruef || null, b.cmd.replace('$HGW', '100.64.99.1').replace('$M0', '24')]), r.vrfBefehle(p, umg).map(b => [b.pruef || null, b.cmd]));
    assert.deepEqual(v6SkriptBefehle(p).map(b => [b.pruef || null, b.cmd.replace('$R6', 'fe80::1')]), r.v6Befehle(p, { router: 'fe80::1' }).map(b => [b.pruef || null, b.cmd]));
    const { zone, tag, ...namen } = r.vrfNamen(9, vrf);
    assert.deepEqual(vrfNamen(9, vrf), namen);
  }
  const { zone, tag, ...alt } = r.vrfNamen(9);
  assert.deepEqual(vrfNamen(9), alt);
  assert.throws(() => vrfNamen(9, 'x; reboot'), /vrf/);
  const s = routerLxcSkript({ id: 4, name: 'Test', vlan: '901', subnet: '192.168.99.0/29', gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6', lxc: '513',
    einheit: 9, ausgang: '100.64.99.90', vrf: 'a4', prefix6: '2a02:16a:1400:f090::/64', dns6: '2a02:16a:1400:15::1' });
  assert.match(s, /\(VRF vrf-a4\), nur DHCP/);
  assert.match(s, /"einheit":9,"ausgang":"100\.64\.99\.90","vrf":"a4","prefix6":"2a02:16a:1400:f090::\/64","dns6":"2a02:16a:1400:15::1"\}/);
  assert.match(s, /grep -F 'comment "e9-mark"'/);
  // der Zustand des Skripts ist genau das, was die router-api beim naechsten POST erwartet (sonst baut sie neu)
  const z = JSON.parse(/echo '(\{[^']+\})' > \/etc\/rosenweg-router-api\/vlans\/901\.json/.exec(s)[1]);
  assert.deepEqual(z, r.eingabenPruefen({ ...z }));
  assert.equal(JSON.stringify(z), JSON.stringify(r.eingabenPruefen({ ...z })));
});

const BASIS = { id: 3, name: 'Test', vlan: '901', subnet: '192.168.99.0/29', gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6', lxc: '509' };

test('Ersatzskript ohne Einheit: eth0 statt eth0.<client_vlan>, ip_forward, Zustand', () => {
  const s = routerLxcSkript(BASIS);
  assert.doesNotMatch(s, /eth0\.99\b/);
  assert.match(s, /nft 'add rule inet rosenweg nat_post oifname "eth0" meta nfproto ipv4 masquerade'/);
  assert.match(s, /nft 'add rule inet rosenweg forward iifname "eth0\.901" oifname "eth0" ip saddr 192\.168\.99\.0\/29 accept'/);
  assert.doesNotMatch(s, /'add rule inet rosenweg forward iifname "eth0\.901" oifname "eth0" accept'/);
  assert.match(s, /net\.ipv4\.ip_forward=1/);
  assert.match(s, /dhcp-option=tag:eth0\.901,6,192\.168\.99\.1/);
  assert.match(s, /echo '\{"vlan":901,"gateway":"192\.168\.99\.1","mask":29,"dhcp_from":"192\.168\.99\.2","dhcp_to":"192\.168\.99\.6"\}' > \/etc\/rosenweg-router-api\/vlans\/901\.json/);
  assert.doesNotMatch(s, /vrf/);
});

test('Ersatzskript mit Einheit: VRF, snat auf .n0, DHCP-Instanz, DNS = Haus-Gateway', () => {
  const s = routerLxcSkript({ ...BASIS, einheit: 9, ausgang: '100.64.99.90' });
  assert.match(s, /ip link add vrf-e9 type vrf table 1009/);
  assert.match(s, /snat ip to 100\.64\.99\.90/);
  assert.match(s, /ip addr add 100\.64\.99\.90\/\$M0 dev eth0 noprefixroute/);
  assert.match(s, /dhcp-option=6,\$HGW/);
  assert.match(s, /^port=0$/m);
  assert.match(s, /"einheit":9,"ausgang":"100\.64\.99\.90"/);
  assert.doesNotMatch(s, /masquerade/);
});

test('Ersatzskript IPv6-Befehle entsprechen router-api v6Befehle (mit und ohne Einheit)', () => {
  const { v6SkriptBefehle } = require('../lib/usernetz-vrf');
  const r = require('../../router-api/server.js');
  const basis = { vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6', prefix6: '2a02:16a:1400:f090::/64' };
  for (const j of [basis, { ...basis, einheit: 9, ausgang: '100.64.99.90' }]) {
    const p = r.eingabenPruefen(j);
    const api = r.v6Befehle(p, { router: 'fe80::1' }).map(b => [b.pruef || null, b.cmd]);
    const skript = v6SkriptBefehle(p).map(b => [b.pruef || null, b.cmd.replace('$R6', 'fe80::1')]);
    assert.deepEqual(skript, api);
  }
});

test('Ersatzskript mit IPv6: sysctl-Reihenfolge, RA, Zustand, UDM-Hinweis', () => {
  const v6 = { prefix6: '2a02:16a:1400:f090::/64', praefix60: '2a02:16a:1400:f090::/60' };
  const alt = routerLxcSkript({ ...BASIS, ...v6 });
  assert.ok(alt.indexOf('net.ipv6.conf.eth0.accept_ra=2') < alt.indexOf('net.ipv6.conf.all.forwarding=1'));
  assert.ok(alt.indexOf('ip -6 addr replace 2a02:16a:1400:f090::1/64 dev eth0.901') < alt.indexOf('systemctl restart dnsmasq'));
  assert.match(alt, /^dhcp-range=::,constructor:eth0\.901,ra-only,64,12h$/m);
  assert.match(alt, /"prefix6":"2a02:16a:1400:f090::\/64"\}' > \/etc\/rosenweg-router-api\/vlans\/901\.json/);
  assert.match(alt, /rosenweg: usernetze CT 509/);
  const vrf = routerLxcSkript({ ...BASIS, einheit: 9, ausgang: '100.64.99.90', ...v6 });
  assert.match(vrf, /for k in \$\(ip -6 route show default/);
  assert.match(vrf, /ip -6 neigh show "\$k" dev eth0 \| grep -qF "lladdr \$UDMMAC"/);
  assert.match(vrf, /ip -6 route replace table 1009 default via \$R6 dev eth0/);
  assert.match(vrf, /^dhcp-option=option6:dns-server$/m);
  // IPv6-DNS (24.12.2026): ohne VRF das eigene Gateway, im VRF nur ein mitgegebener dns6
  assert.match(alt, /^dhcp-option=option6:dns-server,\[2a02:16a:1400:f090::1\]$/m);
  const vrfDns = routerLxcSkript({ ...BASIS, einheit: 9, ausgang: '100.64.99.90', ...v6, dns6: '2a02:16a:1400:15::1' });
  assert.match(vrfDns, /^dhcp-option=option6:dns-server,\[2a02:16a:1400:15::1\]$/m);
  const boese = routerLxcSkript({ ...BASIS, einheit: 9, ausgang: '100.64.99.90', ...v6, dns6: '2a02:16a:1400:15::1]; reboot #' });
  assert.doesNotMatch(boese, /reboot/);
  assert.match(boese, /^dhcp-option=option6:dns-server$/m);
  assert.match(routerLxcSkript(BASIS), /IPv6: +FEHLT/);
});

test('Ersatzskript Altbestand-Regeln entsprechen router-api altRegeln/altRegelnVeraltet', () => {
  const { altSkriptRegeln, altSkriptVeraltet } = require('../lib/usernetz-vrf');
  const r = require('../../router-api/server.js');
  const p = r.eingabenPruefen({ vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6' });
  assert.deepEqual(altSkriptRegeln({ vlan: 901, subnet: '192.168.99.0/29' }), r.altRegeln(p));
  assert.deepEqual(altSkriptRegeln({ vlan: 901, subnet: '192.168.99.1/29' }), r.altRegeln(p), 'Host-Bits weg');
  assert.deepEqual(altSkriptVeraltet(901).map(([, t]) => t), r.altRegelnVeraltet(901));
  const s = routerLxcSkript(BASIS);
  for (const [c, t] of altSkriptVeraltet(901)) assert.ok(s.includes(`nft -a list chain inet rosenweg ${c} | grep -F '${t}'`), t);
  // veraltete zuerst entfernen, dann neue Regeln
  assert.ok(s.indexOf('masquerade # handle') < s.indexOf('meta nfproto ipv4 masquerade'));
});

test('Ersatzskript RA-Schutz entspricht router-api raSchutzBefehle, R6 nur von der UDM', () => {
  const { raSchutzSkriptBefehle } = require('../lib/usernetz-vrf');
  const r = require('../../router-api/server.js');
  const mac = 'e4:38:83:4d:02:e5';
  const api = r.raSchutzBefehle(mac).map(b => [b.pruef, b.cmd]);
  const skript = raSchutzSkriptBefehle().map(b => [b.pruef, b.cmd].map(x => x.split(`'"$UDMMAC"'`).join(mac)));
  assert.deepEqual(skript, api);
  for (const s of [routerLxcSkript(BASIS), routerLxcSkript({ ...BASIS, einheit: 9, ausgang: '100.64.99.90' })]) {
    assert.match(s, /^UDMMAC=\$\( \{ \[ -n "\$HGW4" \] && ip -4 neigh show "\$HGW4" dev eth0; \}/m);
    assert.match(s, /\/etc\/rosenweg-router-api\/udm-mac/);
    assert.ok(s.indexOf('ra-nur-udm') < s.indexOf('# Zustand für router-api'));
  }
});
