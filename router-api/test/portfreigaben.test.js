// node --test router-api/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../server.js');

// Zustand eines VRF-Usernetzes (Einheit 9, .n0 = 100.64.99.90)
const Z = { vlan: 901, gateway: '192.168.99.1', mask: 29, dhcp_from: '192.168.99.2', dhcp_to: '192.168.99.6',
  einheit: 9, ausgang: '100.64.99.90', prefix6: '2a02:16a:1400:f090::/64' };
const F = { id: 7, oeffentlicher_port: 9001, ziel_ip: '192.168.99.5', ziel_port: 80, protokoll: 'tcp', umfang: 'gbt' };

test('Soll-Liste pruefen: nur VRF, Ziel im Usernetz, Ports, keine Doppel', () => {
  assert.deepEqual(r.portfreigabenPruefen([F], Z), [F]);
  assert.throws(() => r.portfreigabenPruefen([F], null), /kein Zustand/);
  assert.throws(() => r.portfreigabenPruefen([F], { ...Z, einheit: undefined }), /nur fuer Usernetze im VRF/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, ziel_ip: '192.168.99.9' }], Z), /nicht im Usernetz/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, ziel_ip: '192.168.99.1' }], Z), /Gateway/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, ziel_ip: '192.168.99.7' }], Z), /Broadcast/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, ziel_port: 0 }], Z), /ziel_port/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, oeffentlicher_port: '9001; drop' }], Z), /oeffentlicher_port/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, protokoll: 'icmp' }], Z), /protokoll/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, umfang: 'welt' }], Z), /umfang/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, ziel_ip: '192.168.99.5"; flush ruleset; "' }], Z), /keine IPv4/);
  assert.throws(() => r.portfreigabenPruefen([F, { ...F }], Z), /doppelt/);
  assert.throws(() => r.portfreigabenPruefen([F, { ...F, id: 8, protokoll: 'beide' }], Z), /9001\/tcp doppelt/);
  // gleicher Port, anderes Protokoll geht
  assert.equal(r.portfreigabenPruefen([F, { ...F, id: 8, protokoll: 'udp' }], Z).length, 2);
  assert.throws(() => r.portfreigabenPruefen('x', Z), /Liste/);
});

test('IPv6-Ziel nur im /64 des Usernetzes, nicht ::1', () => {
  const ok = r.portfreigabenPruefen([{ ...F, ziel_ip6: '2a02:16a:1400:f090::5' }], Z);
  assert.equal(ok[0].ziel_ip6, '2a02:16a:1400:f090:0:0:0:5');
  assert.throws(() => r.portfreigabenPruefen([{ ...F, ziel_ip6: '2a02:16a:1400:f091::5' }], Z), /nicht in/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, ziel_ip6: '2a02:16a:1400:f090::1' }], Z), /Gateway/);
  assert.throws(() => r.portfreigabenPruefen([{ ...F, ziel_ip6: '2a02:16a:1400:f090::5' }], { ...Z, prefix6: undefined }), /IPv6/);
});

test('nft-Regeln: DNAT auf der .n0, forward je Umfang, IPv6 ohne NAT', () => {
  const soll = r.portfreigabenPruefen([F, { id: 8, oeffentlicher_port: 9002, ziel_ip: '192.168.99.6', ziel_port: 51820,
    protokoll: 'beide', umfang: 'internet', ziel_ip6: '2a02:16a:1400:f090::6' }], Z);
  const regeln = r.pfRegeln(Z, soll);
  const t = (tag) => regeln.find(x => x[2] === tag);
  assert.deepEqual(t('pf-901-7-dnat-tcp'), ['nat_pre', 'iifname "eth0" ip daddr 100.64.99.90 tcp dport 9001 meta mark set 9 ct mark set 9 dnat ip to 192.168.99.5:80', 'pf-901-7-dnat-tcp']);
  assert.equal(t('pf-901-7-fwd-tcp')[1], 'iifname "eth0" oifname "eth0.901" ct zone 9 ct status dnat ct state new ip saddr 100.64.0.0/10 ip daddr 192.168.99.5 tcp dport 80 accept');
  assert.equal(t('pf-901-7-fwd6-tcp'), undefined, 'ohne IPv6-Adresse keine IPv6-Regel');
  // internet: ohne Quellenbeschraenkung, beide Protokolle, IPv6 auf den echten Port
  assert.equal(t('pf-901-8-fwd-udp')[1], 'iifname "eth0" oifname "eth0.901" ct zone 9 ct status dnat ct state new ip daddr 192.168.99.6 udp dport 51820 accept');
  assert.ok(t('pf-901-8-dnat-tcp') && t('pf-901-8-dnat-udp'));
  assert.equal(t('pf-901-8-fwd6-udp')[1], 'iifname "eth0" oifname "eth0.901" ct state new ip6 daddr 2a02:16a:1400:f090:0:0:0:6 udp dport 51820 accept');
  assert.equal(regeln.length, 2 + 6);
  // gbt-IPv6: nur aus dem Rosenweg-/48
  const g6 = r.pfRegeln(Z, r.portfreigabenPruefen([{ ...F, ziel_ip6: '2a02:16a:1400:f090::5' }], Z)).find(x => x[2] === 'pf-901-7-fwd6-tcp');
  assert.match(g6[1], /ct state new ip6 saddr 2a02:16a:1400::\/48 ip6 daddr /);
});

test('nft-Skript: alte Regeln weg, neue rein, eine Transaktion', () => {
  const listing = [
    'table inet rosenweg {',
    '  chain nat_pre {',
    '    iifname "eth0" ip daddr 100.64.99.90 tcp dport 9001 dnat ip to 192.168.99.5:22 comment "pf-901-7-dnat-tcp" # handle 41',
    '    iifname "eth0" ip daddr 100.64.99.90 tcp dport 9003 dnat ip to 192.168.98.5:22 comment "pf-9011-1-dnat-tcp" # handle 42',
    '  }',
    '  chain forward {',
    '    iifname "eth0" oifname "eth0.901" ct zone 9 ct state established,related accept comment "un-901-fwd-ein" # handle 5',
    '    iifname "eth0" oifname "eth0.901" ct zone 9 ct status dnat ct state new ip daddr 192.168.99.5 tcp dport 22 accept comment "pf-901-7-fwd-tcp" # handle 43',
    '  }',
    '}',
  ].join('\n');
  const alt = r.regelnFinden(listing, r.pfSuchtexte(901));
  assert.deepEqual(alt, [{ chain: 'nat_pre', handle: 41 }, { chain: 'forward', handle: 43 }], 'nur VLAN 901, nicht 9011');
  const skript = r.pfSkript(Z, [F], alt);
  const zeilen = skript.trim().split('\n');
  assert.ok(zeilen.includes('delete rule inet rosenweg nat_pre handle 41'));
  assert.ok(zeilen.includes('delete rule inet rosenweg forward handle 43'));
  assert.ok(zeilen.indexOf('delete rule inet rosenweg forward handle 43') < zeilen.findIndex(z => z.startsWith('add rule')), 'erst loeschen, dann setzen');
  assert.ok(zeilen.includes('add rule inet rosenweg nat_pre iifname "eth0" ip daddr 100.64.99.90 tcp dport 9001 meta mark set 9 ct mark set 9 dnat ip to 192.168.99.5:80 comment "pf-901-7-dnat-tcp"'));
  // leere Liste: nur abbauen
  const leer = r.pfSkript(Z, [], alt);
  assert.ok(!leer.includes('add rule'));
  assert.ok(leer.includes('delete rule inet rosenweg nat_pre handle 41'));
});

test('VLAN-Abbau findet auch die Portfreigaben (Kommentar pf-<vlan>-)', () => {
  assert.ok(r.vlanSuchtexte(901).includes('comment "pf-901-'));
  const listing = 'table inet rosenweg {\n  chain nat_pre {\n    iifname "eth0" ip daddr 100.64.99.90 tcp dport 9001 dnat ip to 192.168.99.5:80 comment "pf-901-7-dnat-tcp" # handle 41\n  }\n}';
  assert.deepEqual(r.regelnFinden(listing, r.vlanSuchtexte(901)), [{ chain: 'nat_pre', handle: 41 }]);
});

test('Gespeicherte Freigaben gelten nur fuer dasselbe Usernetz (Bindung)', () => {
  const b = r.pfBindung(Z);
  assert.deepEqual(b, { einheit: 9, ausgang: '100.64.99.90', gateway: '192.168.99.1', mask: 29, prefix6: '2a02:16a:1400:f090::/64' });
  assert.equal(r.pfBindungGleich(b, Z), true);
  assert.equal(r.pfBindungGleich(b, { ...Z, einheit: 8, ausgang: '100.64.99.80' }), false, 'Einheit/.n0 gewechselt');
  assert.equal(r.pfBindungGleich(b, { ...Z, gateway: '192.168.98.1' }), false, 'Netz geaendert');
  assert.equal(r.pfBindungGleich(b, { ...Z, mask: 28 }), false, 'Maske geaendert');
  assert.equal(r.pfBindungGleich(b, { ...Z, prefix6: '2a02:16a:1400:f091::/64' }), false, 'IPv6-Praefix geaendert');
  assert.equal(r.pfBindungGleich(b, { ...Z, einheit: undefined, ausgang: undefined }), false, 'kein VRF mehr');
  assert.equal(r.pfBindungGleich(undefined, Z), false, 'altes Format ohne Bindung');
});

test('Quellnetze pruefen: nur Netze im GBT, Netzadresse, kanonisch', () => {
  assert.equal(r.pfQuellen4(undefined), null);
  assert.deepEqual(r.pfQuellen4(['100.64.99.0/24', '100.64.9.0/24', '100.64.99.0/24']), ['100.64.99.0/24', '100.64.9.0/24']);
  for (const x of ['10.0.0.0/8', '100.64.99.1/24', '100.64.0.0/9', '100.64.99.0/24; flush ruleset', '100.64.99.0', 'x']) {
    assert.throws(() => r.pfQuellen4([x]), /quellen_v4/, x);
  }
  assert.throws(() => r.pfQuellen4('100.64.99.0/24'), /Liste/);
  assert.deepEqual(r.pfQuellen6(['2a02:16a:1400:99::/64', '2a02:16a:1400:f090::/60']),
    ['2a02:16a:1400:99:0:0:0:0/64', '2a02:16a:1400:f090:0:0:0:0/60']);
  for (const x of ['2001:db8::/64', '2a02:16a:1400:99::1/64', '2a02:16a:1400:f091::/60', '2a02:16a::/32', '2a02:16a:1400:99::/64"', 'x/64']) {
    assert.throws(() => r.pfQuellen6([x]), /quellen_v6/, x);
  }
  assert.throws(() => r.portfreigabenPruefen([{ ...F, quellen_v4: ['100.64.99.0/24'] }], Z), /nur zusammen/);
});

test('nft-Regeln mit Haeuserwahl: gbt nur aus den Haeusern, internet ausserhalb GBT + Haeuser', () => {
  const q = { quellen_v4: ['100.64.139.0/24', '100.64.9.0/24'], quellen_v6: ['2a02:16a:1400:139::/64', '2a02:16a:1400:f130::/60'] };
  const soll = r.portfreigabenPruefen([{ ...F, ...q, ziel_ip6: '2a02:16a:1400:f090::5' },
    { id: 8, oeffentlicher_port: 9002, ziel_ip: '192.168.99.6', ziel_port: 443, protokoll: 'tcp', umfang: 'internet',
      ziel_ip6: '2a02:16a:1400:f090::6', quellen_v4: [], quellen_v6: [] }], Z);
  const regeln = r.pfRegeln(Z, soll);
  const t = (tag) => (regeln.find(x => x[2] === tag) || [])[1];
  assert.equal(t('pf-901-7-fwd-tcp'), undefined, 'gbt: keine Regel ohne Quellen');
  assert.equal(t('pf-901-7-fwd-haus-tcp'), 'iifname "eth0" oifname "eth0.901" ct zone 9 ct status dnat ct state new ip saddr { 100.64.139.0/24, 100.64.9.0/24 } ip daddr 192.168.99.5 tcp dport 80 accept');
  assert.equal(t('pf-901-7-fwd6-haus-tcp'), 'iifname "eth0" oifname "eth0.901" ct state new ip6 saddr { 2a02:16a:1400:139:0:0:0:0/64, 2a02:16a:1400:f130:0:0:0:0/60 } ip6 daddr 2a02:16a:1400:f090:0:0:0:5 tcp dport 80 accept');
  assert.equal(t('pf-901-7-fwd6-tcp'), undefined);
  // internet ohne Haeuser: nur ausserhalb des GBT
  assert.equal(t('pf-901-8-fwd-tcp'), 'iifname "eth0" oifname "eth0.901" ct zone 9 ct status dnat ct state new ip saddr != 100.64.0.0/10 ip daddr 192.168.99.6 tcp dport 443 accept');
  assert.equal(t('pf-901-8-fwd6-tcp'), 'iifname "eth0" oifname "eth0.901" ct state new ip6 saddr != 2a02:16a:1400::/48 ip6 daddr 2a02:16a:1400:f090:0:0:0:6 tcp dport 443 accept');
  assert.equal(t('pf-901-8-fwd-haus-tcp'), undefined);
  // internet mit Haeusern: beides
  const mit = r.pfRegeln(Z, r.portfreigabenPruefen([{ ...F, umfang: 'internet', ...q }], Z)).map(x => x[2]);
  assert.deepEqual(mit, ['pf-901-7-dnat-tcp', 'pf-901-7-fwd-tcp', 'pf-901-7-fwd-haus-tcp']);
  // Suchtext fuer den Abbau trifft auch die neuen Tags
  assert.ok(regeln.every(x => x[2].startsWith('pf-901-')));
});

test('Nur IPv6: kein DNAT, nur die IPv6-Oeffnung, Faehigkeit gemeldet', () => {
  const f6 = { id: 9, ziel_port: 8080, protokoll: 'tcp', umfang: 'internet', ziel_ip6: '2a02:16a:1400:f090::7',
    quellen_v4: ['100.64.19.0/24'], quellen_v6: ['2a02:16a:1400:1::/64'] };
  const soll = r.portfreigabenPruefen([f6, F], Z);
  assert.equal('ziel_ip' in soll[0], false);
  assert.equal('oeffentlicher_port' in soll[0], false);
  const regeln = r.pfRegeln(Z, soll).filter(x => x[2].startsWith('pf-901-9-'));
  assert.deepEqual(regeln.map(x => x[2]).sort(), ['pf-901-9-fwd6-haus-tcp', 'pf-901-9-fwd6-tcp']);
  assert.ok(regeln.every(x => x[0] === 'forward' && !/dnat|ip daddr/.test(x[1])));
  assert.throws(() => r.portfreigabenPruefen([{ id: 9, ziel_port: 80, protokoll: 'tcp', umfang: 'gbt' }], Z), /eines ist Pflicht/);
  assert.throws(() => r.portfreigabenPruefen([{ ...f6, ziel_ip6: undefined, oeffentlicher_port: 9001 }], Z), /eines ist Pflicht/);
  // oeffentlicher Port ohne ziel_ip wird ignoriert, nicht doppelt belegt
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /'pf-nur-ipv6'/);
  assert.match(src, /quellen: true, nur_ipv6: true \}\)\);/);
});
