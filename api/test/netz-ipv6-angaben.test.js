// node --test api/test/netz-ipv6-angaben.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const n6 = require('../lib/netz-ipv6-angaben');
const c = require('../lib/client-router-ipv6');

// Aufbau wie stat/device der UDM (network_table); die Link-Local-Adresse ist erfunden.
const TABELLE = [
  { name: 'Inter-Building Network', vlan_enabled: false, ip_subnet: '100.64.0.1/24', ipv6_ra_enabled: true,
    ipv6_client_address_assignment: 'slaac', ipv6_link_local_address: 'fe80::1:2ff:fe03:405', ipv6_subnets: ['2a02:16a:1400::1/64'] },
  { name: 'RW9-Clients', vlan_enabled: true, vlan: 99, ip_subnet: '100.64.99.1/24', ipv6_ra_enabled: true,
    ipv6_client_address_assignment: 'slaac', ipv6_link_local_address: 'fe80::1:2ff:fe03:405', ipv6_subnets: ['2a02:16a:1400:15::1/64'] },
  { name: 'RW9-Kameras', vlan_enabled: true, vlan: 92, ip_subnet: '100.64.92.1/24', ipv6_ra_enabled: true,
    ipv6_interface_type: 'none', ipv6_link_local_address: 'fe80::1:2ff:fe03:405' },
];

test('Hausnetz: Präfix, Länge, Gateway (global und Link-Local), DNS = Gateway', () => {
  const a = n6.ipv6FuerNetz(TABELLE, { name: 'RW9-Clients', vlan: 99, ip_subnet: '100.64.99.1/24', dhcpdv6_dns_auto: true });
  assert.deepStrictEqual(a, {
    praefix: '2a02:16a:1400:15::/64', praefixlaenge: 64,
    gateway: '2a02:16a:1400:15::1', gateway_link_local: 'fe80::1:2ff:fe03:405',
    dns: ['2a02:16a:1400:15::1'], automatisch: true,
  });
});

test('Netz ohne VLAN-Tag wird über die IPv4-Adresse des Gateways gefunden', () => {
  const a = n6.ipv6FuerNetz(TABELLE, { name: 'Inter-Building Network', ip_subnet: '100.64.0.1/24' });
  assert.strictEqual(a.praefix, '2a02:16a:1400::/64');
  assert.strictEqual(a.gateway, '2a02:16a:1400::1');
});

test('Eigene DNS-Server im Netz statt «automatisch»', () => {
  const a = n6.ipv6FuerNetz(TABELLE, { vlan: 99, dhcpdv6_dns_auto: false, dhcpdv6_dns_1: '2606:4700:4700:0::1111', dhcpdv6_dns_2: '', dhcpdv6_dns_3: 'kaputt' });
  assert.deepStrictEqual(a.dns, ['2606:4700:4700::1111']);
});

test('Nichts geraten: ohne IPv6 im Netz, ohne Tabelle oder ohne Treffer gibt es null', () => {
  assert.strictEqual(n6.ipv6FuerNetz(TABELLE, { vlan: 92, ip_subnet: '100.64.92.1/24' }), null);
  assert.strictEqual(n6.ipv6FuerNetz([], { vlan: 99 }), null);
  assert.strictEqual(n6.ipv6FuerNetz(TABELLE, { vlan: 901 }), null);
  assert.strictEqual(n6.ipv6FuerNetz(TABELLE, null), null);
  // nur Link-Local oder kein /64: kein Gateway
  assert.strictEqual(n6.ipv6Angaben({}, { ipv6_subnets: ['fe80::1/64'] }), null);
  assert.strictEqual(n6.ipv6Angaben({}, { ipv6_subnets: ['2a02:16a:1400:15::1/60'] }), null);
  // ohne Link-Local-Angabe bleibt das Feld leer
  assert.strictEqual(n6.ipv6Angaben({}, { ipv6_subnets: ['2a02:16a:1400:15::1/64'] }).gateway_link_local, null);
  // RA aus: nicht automatisch
  assert.strictEqual(n6.ipv6Angaben({}, { ipv6_subnets: ['2a02:16a:1400:15::1/64'], ipv6_ra_enabled: false }).automatisch, false);
});

test('Lieber nichts als falsch: mehrere /64, unbelegter DNS, alter Stand', () => {
  // zwei verschiedene globale /64 im selben Netz: nicht «das erste», sondern nichts
  assert.strictEqual(n6.ipv6Angaben({ dhcpdv6_dns_auto: true }, { ipv6_subnets: ['2a02:16a:1400:15::1/64', '2a02:16a:1400:16::1/64'] }), null);
  // dasselbe /64 doppelt (oder daneben Link-Local) ist eindeutig
  assert.strictEqual(n6.ipv6Angaben({ dhcpdv6_dns_auto: true }, { ipv6_subnets: ['fe80::1/64', '2a02:16a:1400:15::1/64', '2a02:16a:1400:15::1/64'] }).gateway, '2a02:16a:1400:15::1');
  // DNS «automatisch» nur, wenn es ausdrücklich gesetzt ist
  assert.deepStrictEqual(n6.ipv6Angaben({}, { ipv6_subnets: ['2a02:16a:1400:15::1/64'] }).dns, []);
  assert.deepStrictEqual(n6.ipv6Angaben({ dhcpdv6_dns_auto: 'true' }, { ipv6_subnets: ['2a02:16a:1400:15::1/64'] }).dns, []);
  assert.deepStrictEqual(n6.ipv6Angaben({ dhcpdv6_dns_auto: true }, { ipv6_subnets: ['2a02:16a:1400:15::1/64'] }).dns, ['2a02:16a:1400:15::1']);
  // alter Stand der UDM: höchstens eine Stunde seit dem letzten erfolgreichen Abruf
  const h = n6.STAND_HOECHSTENS_MS;
  assert.strictEqual(h, 3600000);
  assert.deepStrictEqual(n6.gueltigerStand(TABELLE, 1000, 1000 + h), TABELLE);
  assert.deepStrictEqual(n6.gueltigerStand(TABELLE, 1000, 1001 + h), []);
  assert.deepStrictEqual(n6.gueltigerStand(TABELLE, 0, 5), []);   // nie erfolgreich
});

test('server.js: alter Stand wird verworfen, Fehler nach aussen neutral', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /return netzV6\.gueltigerStand\(c\.data, c\.erfolg, Date\.now\(\)\)/);
  const i = src.indexOf("app.get('/api/isp/ipv6-client/me'");
  const stueck = src.slice(i, src.indexOf("app.post('/api/isp/ipv6-client/me'", i));
  assert.ok(i > 0 && !/error: err\.message/.test(stueck));
});

test('gatewayTabelle nimmt das Gerät mit network_table', () => {
  assert.deepStrictEqual(n6.gatewayTabelle([{ type: 'usw' }, { type: 'udm', network_table: TABELLE }]), TABELLE);
  assert.deepStrictEqual(n6.gatewayTabelle([{ type: 'usw' }]), []);
  assert.deepStrictEqual(n6.gatewayTabelle(null), []);
});

test('Adressen lesen und kanonisch schreiben', () => {
  assert.strictEqual(n6.text(n6.hextets('2A02:016A:1400:0015:0000:0000:0000:0001')), '2a02:16a:1400:15::1');
  assert.strictEqual(n6.text(n6.hextets('::')), '::');
  assert.strictEqual(n6.text(n6.hextets('2a02:16a:1400::')), '2a02:16a:1400::');
  assert.strictEqual(n6.hextets('1:2:3'), null);
  assert.strictEqual(n6.hextets('1::2::3'), null);
  assert.strictEqual(n6.hextets('100.64.99.1'), null);
});

test('Eigener Router: WAN-Angaben des Hausnetzes und die geroutete Adresse', () => {
  const wan = n6.ipv6FuerNetz(TABELLE, { vlan: 99, dhcpdv6_dns_auto: true });
  const e = c.einrichtungsHinweis('2a02:16a:1400:f900::/60', { wan, wanAdresse: '2a02:16a:1400:15:0211:22ff:fe33:4455' });
  assert.strictEqual(e.praefixlaenge, 60);
  assert.deepStrictEqual(e.wan, {
    adresse: '2a02:16a:1400:15:0211:22ff:fe33:4455', praefix: '2a02:16a:1400:15::/64', praefixlaenge: 64,
    gateway: '2a02:16a:1400:15::1', gateway_link_local: 'fe80::1:2ff:fe03:405', dns: ['2a02:16a:1400:15::1'],
  });
  assert.ok(e.hinweise.some(h => h.includes('fe80::1:2ff:fe03:405')));
  // ohne bekannte Werte: kein erfundenes Gateway
  const o = c.einrichtungsHinweis('2a02:16a:1400:f900::/60');
  assert.strictEqual(o.wan, null);
  assert.ok(o.hinweise.some(h => /Link-Local/.test(h)));
});

test('server.js: die Angaben hängen an Anschluss, Adressblock und eigenem Router', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /ipv6: gwNetze \? netzV6\.ipv6FuerNetz\(gwNetze, netz\) : null/);
  assert.match(src, /netzAngaben\(netz, sub\.fixed_ip, sicht && sicht\.gwNetze\)/);
  assert.match(src, /netzAngaben\(hausNetz, null, sicht && sicht\.gwNetze\)/);
  assert.match(src, /wan: sicht \? hausNetzV6\(sicht, z\.haus\) : null/);
});
