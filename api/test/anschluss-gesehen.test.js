// node --test api/test/anschluss-gesehen.test.js — ISP-App Welle C (Entscheid Stefan 25.12.2026):
// «Gerät anschliessen» zeigt die Geraete, die die Anlage per Kabel an der EIGENEN Dose sieht.
// Nur der eigene Anschluss (wer dort wohnt, kein Admin-Weg), nur dieser Switch-Port, nur vier Angaben.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const g = require('../lib/anschluss-gesehen');

const sub = { id: 1, switch_name: 'sw-haus9', switch_port: '12' };
const devices = [{ mac: 'AA:AA:AA:00:00:09', name: 'SW-Haus9' }, { mac: 'aa:aa:aa:00:00:13', name: 'sw-haus13' }];
const kabel = (mac, port, mehr = {}) => ({ mac, is_wired: true, sw_mac: 'aa:aa:aa:00:00:09', sw_port: port, last_seen: 1798200000, ...mehr });

test('nur Geraete am Kabel an genau diesem Switch und Port', () => {
  const sicht = { devices, clients: [
    kabel('94:2A:6F:1C:3B:AF', 12, { hostname: 'fritzbox', oui: 'AVM GmbH', ip: '100.64.99.50', last_seen: 1798200100 }),
    kabel('02:00:00:00:00:01', 13, { hostname: 'nachbar-port' }),                       // anderer Port
    kabel('02:00:00:00:00:02', 12, { sw_mac: 'aa:aa:aa:00:00:13', hostname: 'anderes-haus' }), // anderer Switch, gleiche Portnummer
    { mac: '02:00:00:00:00:03', is_wired: false, sw_mac: 'aa:aa:aa:00:00:09', sw_port: 12, hostname: 'handy-im-wlan' },
    { mac: '02:00:00:00:00:04', sw_mac: 'aa:aa:aa:00:00:09', sw_port: 12, hostname: 'ohne-angabe' }, // is_wired fehlt: nicht zeigen
    { mac: '02:00:00:00:00:05', is_wired: true, vlan: 99, hostname: 'gleiches-vlan-ohne-port' },
  ] };
  const r = g.geraeteAnDose(sub, sicht, []);
  assert.deepEqual(r.geraete.map(x => x.mac), ['94:2a:6f:1c:3b:af']);
  assert.equal(r.text, null);
});

test('je Geraet nur MAC, Name, Hersteller, zuletzt, eingetragen – keine IP, kein Netz', () => {
  const sicht = { devices, clients: [kabel('94:2a:6f:1c:3b:af', '12', { name: 'Router Büro', hostname: 'fritzbox', oui: 'AVM GmbH', ip: '100.64.99.50', vlan: 99, network: 'RW9-Clients', tx_bytes: 5 })] };
  const [x] = g.geraeteAnDose(sub, sicht, ['94:2A:6F:1C:3B:AF']).geraete;
  assert.deepEqual(Object.keys(x).sort(), ['eingetragen', 'hersteller', 'mac', 'name', 'zuletzt']);
  assert.deepEqual(x, { mac: '94:2a:6f:1c:3b:af', name: 'Router Büro', hersteller: 'AVM GmbH', zuletzt: new Date(1798200000 * 1000).toISOString(), eingetragen: true });
});

test('zuletzt Gesehene zuerst, doppelte MAC einmal, hoechstens 50, kaputte MAC faellt weg', () => {
  const clients = [
    kabel('02:00:00:00:00:0a', 12, { last_seen: 100 }),
    kabel('02:00:00:00:00:0b', 12, { last_seen: 300 }),
    kabel('02:00:00:00:00:0a', 12, { last_seen: 200 }),
    kabel('keine-mac', 12),
    kabel('', 12),
  ];
  const r = g.geraeteAnDose(sub, { devices, clients }, null);
  assert.deepEqual(r.geraete.map(x => x.mac), ['02:00:00:00:00:0b', '02:00:00:00:00:0a']);
  assert.equal(r.geraete[1].zuletzt, new Date(200000).toISOString());
  const viele = Array.from({ length: 80 }, (_, i) => kabel('02:00:00:00:01:' + i.toString(16).padStart(2, '0'), 12, { last_seen: 1000 + i }));
  assert.equal(g.geraeteAnDose(sub, { devices, clients: viele }, []).geraete.length, g.MAX);
});

test('Namen aus dem Netz: Steuerzeichen weg, gekuerzt; leer wird null', () => {
  const sicht = { devices, clients: [kabel('02:00:00:00:00:0a', 12, { hostname: 'a\u0000b\n\u001b[31mc' + 'x'.repeat(100), oui: '  ' })] };
  const [x] = g.geraeteAnDose(sub, sicht, []).geraete;
  assert.equal(x.name.length, 60);
  assert.ok(!/[\u0000-\u001f\u007f]/.test(x.name));
  assert.equal(x.hersteller, null);
  assert.equal(g.sauber(null, 10), null);
});

test('keine Auskunft: Anlage nicht erreichbar -> null; Dose nicht erfasst oder nichts gesehen -> leer mit Text', () => {
  for (const sicht of [null, undefined, {}, { clients: null }]) {
    const r = g.geraeteAnDose(sub, sicht, []);
    assert.equal(r.geraete, null);
    assert.match(r.text, /nicht erreichbar/);
  }
  const clients = [kabel('02:00:00:00:00:0a', 12)];
  for (const s of [{ switch_name: null, switch_port: '12' }, { switch_name: 'sw-haus9', switch_port: null }, { switch_name: ' ', switch_port: '' }, null]) {
    const r = g.geraeteAnDose(s, { devices, clients }, []);
    assert.deepEqual(r.geraete, []);
    assert.match(r.text, /Dose nicht erfasst/);
  }
  const leer = g.geraeteAnDose(sub, { devices, clients: [] }, []);
  assert.deepEqual(leer.geraete, []);
  assert.match(leer.text, /kein Gerät/);
});

test('Switch ohne Namen: der Vergleich faellt auf dessen MAC zurueck, nie auf «irgendein Switch»', () => {
  const sicht = { devices: [{ mac: 'aa:aa:aa:00:00:09' }], clients: [kabel('02:00:00:00:00:0a', 12)] };
  assert.deepEqual(g.geraeteAnDose(sub, sicht, []).geraete, []);
  assert.equal(g.geraeteAnDose({ switch_name: 'AA:AA:AA:00:00:09', switch_port: 12 }, sicht, []).geraete.length, 1);
  // unbekannter Switch (nicht in der Geraeteliste): kein Treffer
  assert.deepEqual(g.geraeteAnDose(sub, { devices: [], clients: [kabel('02:00:00:00:00:0a', 12)] }, []).geraete, []);
});

test('Switch-Name nicht eindeutig (zwei UniFi-Geraete, nur anders geschrieben): nichts liefern', () => {
  // Probe des Pruefers: «SW-Haus9» und «sw-haus9 » – am Port 12 beider haengen fremde Geraete
  const sicht = {
    devices: [{ mac: 'aa:aa:aa:00:00:09', name: 'SW-Haus9' }, { mac: 'bb:bb:bb:00:00:09', name: 'sw-haus9 ' }],
    clients: [
      { mac: '02:00:00:00:00:0a', is_wired: true, sw_mac: 'aa:aa:aa:00:00:09', sw_port: 12, last_seen: 1798275600 },
      { mac: '02:00:00:00:00:0b', is_wired: true, sw_mac: 'bb:bb:bb:00:00:09', sw_port: 12, last_seen: 1798275600 },
    ],
  };
  const r = g.geraeteAnDose({ switch_name: 'sw-haus9', switch_port: 12 }, sicht, []);
  assert.deepEqual(r.geraete, []);
  assert.match(r.text, /nicht eindeutig/);
  assert.match(r.text, /von Hand/);
  // auch wenn der Anschluss den Namen anders schreibt
  const r2 = g.geraeteAnDose({ switch_name: 'SW-HAUS9', switch_port: 12 }, { devices: sicht.devices, clients: [sicht.clients[0]] }, []);
  assert.deepEqual(r2.geraete, []);
  // eindeutig: genau ein Geraet mit dem Namen -> wie bisher
  const r3 = g.geraeteAnDose({ switch_name: 'sw-haus9', switch_port: 12 }, { devices: [sicht.devices[0], { mac: 'cc:cc:cc:00:00:01', name: 'sw-haus13' }], clients: sicht.clients }, []);
  assert.deepEqual(r3.geraete.map(x => x.mac), ['02:00:00:00:00:0a']);
});

test('Alter des UniFi-Stands: nur eine gelungene Abfrage der letzten zwei Minuten gilt als Auskunft', () => {
  const jetzt = 1798275600000;
  assert.equal(g.standFrisch(jetzt, jetzt), true);
  assert.equal(g.standFrisch(jetzt - g.STAND_MAX_MS, jetzt), true);
  assert.equal(g.standFrisch(jetzt - g.STAND_MAX_MS - 1, jetzt), false);
  assert.equal(g.standFrisch(undefined, jetzt), false); // nach einem Neustart nie gelungen
  assert.equal(g.standFrisch(0, jetzt), false);
  assert.equal(g.standFrisch(null, jetzt), false);
  assert.equal(g.standFrisch(jetzt + 5000, jetzt), false);
  // ohne Auskunft meldet die Bewertung «nicht erreichbar», nicht «kein Geraet»
  const r = g.geraeteAnDose({ switch_name: 'sw-haus9', switch_port: 12 }, null, []);
  assert.equal(r.geraete, null);
  assert.match(r.text, /nicht erreichbar/);
});

test('Namen aus UniFi: Steuer- und Richtungszeichen (U+202E …) kommen nicht bis zum Bewohner', () => {
  assert.equal(g.sauber('Dru\u202Ecker\u200F \u2066x\u2069\u0007', 60), 'Drucker x');
  assert.equal(g.sauber('\u202E\u200B', 60), null);
  const sicht = { devices, clients: [kabel('02:00:00:00:00:0a', 12, { name: '\u202Egpj.exe<b>' })] };
  assert.equal(g.geraeteAnDose(sub, sicht, []).geraete[0].name, 'gpj.exe<b>'); // HTML bleibt Text: der Client zeigt nur Text
});

// --- Die Route: Berechtigung allein auf dem Server ---
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const von = server.indexOf("app.get('/api/isp/subscribers/me/:id/gesehen'");
const route = server.slice(von, server.indexOf('\napp.', von + 10));

test('Route: angemeldet, nur der eigene Anschluss (wer dort wohnt), kein Admin-Weg', () => {
  assert.ok(von >= 0, 'Route fehlt');
  assert.match(route, /^app\.get\('\/api\/isp\/subscribers\/me\/:id\/gesehen', authMiddleware,/);
  const i = route.indexOf('wohnAnschluss(req, id)'), j = route.indexOf('unifiSicht()'), k = route.indexOf('403');
  assert.ok(i >= 0 && k > i && j > k, 'erst die Besitzpruefung mit 403, dann UniFi');
  assert.ok(!/ispIsAdmin|isTechnik|isPraesident|admin/i.test(route), 'kein Admin-Weg in der Bewohner-Sicht');
  // wohnAnschluss prueft «wohnt dort» und kennt selbst keinen Admin-Weg
  const w = server.slice(server.indexOf('async function wohnAnschluss('), server.indexOf('async function reservierungAnlegen('));
  assert.match(w, /ispZugang\.wohntSql\('k', 'w2'\)/);
  assert.match(w, /WHERE s\.id = \$1 AND s\.wohnung_id IN \(/);
  assert.ok(!/admin|isTechnik|isPraesident/i.test(w.split('\n').filter(z => !z.trim().startsWith('//')).join('\n')));
});

test('Route: nur Auskunft – schreibt nichts, gibt nur das Ergebnis der Bewertung zurueck', () => {
  assert.ok(!/INSERT|UPDATE|DELETE|unifiCall|unifiPut|unifiPost/.test(route));
  assert.match(route, /res\.json\(anschlussGesehen\.geraeteAnDose\(sub, sicht, /);
  assert.match(route, /subscriber_id = \$1/);
  assert.match(route, /no-store/);
  // schon eingetragen: Reservierungen UND die Geraete-MAC des Anschlusses
  assert.match(route, /UNION SELECT mac_dot1x FROM isp_subscribers WHERE id = \$1/);
  // alter oder nie gelungener UniFi-Stand = keine Auskunft
  assert.match(route, /standFrisch\(unifiSichtCache\.erfolg, Date\.now\(\)\) \? stand : null/);
  assert.match(server, /unifiSichtCache\.erfolg = Date\.now\(\);/);
  assert.ok(!route.includes('err.message'), 'kein roher Fehlertext an den Client');
  assert.match(route, /\^\\d\{1,9\}\$/);
});
