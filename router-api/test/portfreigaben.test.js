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
  assert.deepEqual(t('pf-901-7-dnat-tcp'), ['nat_pre', 'iifname "eth0" ip daddr 100.64.99.90 tcp dport 9001 dnat ip to 192.168.99.5:80', 'pf-901-7-dnat-tcp']);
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
  assert.ok(zeilen.includes('add rule inet rosenweg nat_pre iifname "eth0" ip daddr 100.64.99.90 tcp dport 9001 dnat ip to 192.168.99.5:80 comment "pf-901-7-dnat-tcp"'));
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
