// node --test api/test/stationwaechter.test.js — Anschluss-Wächter und doppelte Station (lib/stationwaechter.js)
const test = require('node:test');
const assert = require('node:assert/strict');
const w = require('../lib/stationwaechter');

const SW = 'aa:00:00:00:00:01';
const SW2 = 'aa:00:00:00:00:02';
const AP1 = 'bb:00:00:00:00:01';
const AP2 = 'bb:00:00:00:00:02';
const devices = [
  { mac: SW, name: 'R9-UG-Switch', port_table: [{ port_idx: 7, name: 'Büro' }, { port_idx: 8, name: 'Port 8' }] },
  { mac: SW2, name: 'R13-Switch', port_table: [] },
  { mac: AP1, name: 'R9-EG-AP' },
  { mac: AP2, name: 'R9-1OG-AP' },
];
const kabel = (port, sw = SW) => w.anschlussAus({ mac: '11:22:33:44:55:66', is_wired: true, sw_mac: sw, sw_port: port }, devices);
const wlan = (ap) => w.anschlussAus({ mac: '11:22:33:44:55:77', is_wired: false, ap_mac: ap }, devices);

test('MACs aus dem Inventar: klein, gültig, ohne Nullen und Doppelte', () => {
  assert.deepEqual(
    w.stationsMacs({ macs: { enp1s0: '11:22:33:44:55:66', wlp2s0: '11:22:33:44:55:77', lo: '00:00:00:00:00:00', x: 'kaputt', y: '11:22:33:44:55:66' } }),
    ['11:22:33:44:55:66', '11:22:33:44:55:77']);
  assert.deepEqual(w.stationsMacs({}), []);
  assert.deepEqual(w.stationsMacs(null), []);
});

test('Client finden: Kabel vor WLAN, sonst der zuletzt gesehene', () => {
  const clients = [
    { mac: '11:22:33:44:55:77', is_wired: false, ap_mac: AP1, last_seen: 200 },
    { mac: '11:22:33:44:55:66', is_wired: true, sw_mac: SW, sw_port: 7, last_seen: 100 },
    { mac: 'ff:ff:ff:ff:ff:ff', is_wired: true, sw_mac: SW, sw_port: 1, last_seen: 300 },
  ];
  assert.equal(w.clientFinden(clients, ['11:22:33:44:55:66', '11:22:33:44:55:77']).is_wired, true);
  assert.equal(w.clientFinden(clients, ['11:22:33:44:55:77']).ap_mac, AP1);
  assert.equal(w.clientFinden(clients, ['00:11:22:33:44:55']), null);
});

test('Anschluss als Text: Switch-Name, Port, Portname nur wenn sprechend', () => {
  assert.equal(w.anschlussText(kabel(7)), 'R9-UG-Switch Port 7 (Büro)');
  assert.equal(w.anschlussText(kabel(8)), 'R9-UG-Switch Port 8');
  assert.equal(w.anschlussText(wlan(AP1)), 'WLAN über R9-EG-AP');
  // Unbekannter Switch: MAC statt Name
  assert.equal(w.anschlussText(kabel(3, 'cc:00:00:00:00:09')), 'cc:00:00:00:00:09 Port 3');
  // Kabel ohne sw_mac sagt nichts
  assert.equal(w.anschlussAus({ mac: '11:22:33:44:55:66', is_wired: true }, devices), null);
});

test('Erstes Lernen ohne Sperre', () => {
  assert.equal(w.anschlussPruefen({ gelernt: null, aktuell: kabel(7) }).aktion, 'lernen');
  assert.equal(w.anschlussPruefen({ gelernt: [], aktuell: kabel(7) }).aktion, 'lernen');
});

test('Nicht im Netz -> nichts zu tun', () => {
  assert.equal(w.anschlussPruefen({ gelernt: [kabel(7)], aktuell: null }).aktion, 'unbekannt');
});

test('Gleicher Anschluss -> gleich (auch wenn der Name im UniFi geändert wurde)', () => {
  const umbenannt = { ...kabel(7), geraet_name: 'Neuer Name' };
  assert.equal(w.anschlussPruefen({ gelernt: [umbenannt], aktuell: kabel(7) }).aktion, 'gleich');
});

test('Anderer Port: erst vormerken, beim zweiten Mal in Folge sperren', () => {
  const e1 = w.anschlussPruefen({ gelernt: [kabel(7)], aktuell: kabel(8) });
  assert.equal(e1.aktion, 'vormerken');
  assert.equal(e1.kandidat.mal, 1);
  const e2 = w.anschlussPruefen({ gelernt: [kabel(7)], kandidat: e1.kandidat, aktuell: kabel(8) });
  assert.equal(e2.aktion, 'sperren');
  assert.equal(e2.grund, 'an anderem Anschluss aufgetaucht: R9-UG-Switch Port 8 statt R9-UG-Switch Port 7 (Büro)');
});

test('Kandidat an einem dritten Port zählt neu', () => {
  const e1 = w.anschlussPruefen({ gelernt: [kabel(7)], aktuell: kabel(8) });
  const e2 = w.anschlussPruefen({ gelernt: [kabel(7)], kandidat: e1.kandidat, aktuell: kabel(3, SW2) });
  assert.equal(e2.aktion, 'vormerken');
  assert.equal(e2.kandidat.mal, 1);
});

test('Schon gesperrt für genau diesen Anschluss -> bleibt (kein zweites Sperren)', () => {
  assert.equal(w.anschlussPruefen({ gelernt: [kabel(7)], abweichung: kabel(8), aktuell: kabel(8) }).aktion, 'bleibt');
});

test('Wechsel Kabel -> WLAN ist ein anderer Anschluss', () => {
  const e1 = w.anschlussPruefen({ gelernt: [kabel(7)], aktuell: wlan(AP1) });
  const e2 = w.anschlussPruefen({ gelernt: [kabel(7)], kandidat: e1.kandidat, aktuell: wlan(AP1) });
  assert.equal(e2.aktion, 'sperren');
  assert.match(e2.grund, /WLAN über R9-EG-AP statt R9-UG-Switch Port 7/);
});

test('Übernehmen: Kabel ersetzt, WLAN sammelt APs, Artwechsel beginnt neu', () => {
  assert.deepEqual(w.uebernehmen([kabel(7)], kabel(8)), [kabel(8)]);
  const zwei = w.uebernehmen([wlan(AP1)], wlan(AP2));
  assert.deepEqual(zwei.map(w.anschlussText), ['WLAN über R9-EG-AP', 'WLAN über R9-1OG-AP']);
  assert.equal(w.anschlussPruefen({ gelernt: zwei, aktuell: wlan(AP1) }).aktion, 'gleich');
  assert.equal(w.uebernehmen(zwei, wlan(AP1)).length, 2);      // kein Doppel
  assert.deepEqual(w.uebernehmen(zwei, kabel(7)), [kabel(7)]);
  assert.deepEqual(w.uebernehmen([kabel(7)], wlan(AP1)), [wlan(AP1)]);
  assert.deepEqual(w.uebernehmen(null, kabel(7)), [kabel(7)]);
});

// ─── VMs auf den PVE-Hosts ───────────────────────────────────────────

const PSW = 'aa:00:00:00:00:09';
const pveDevices = [...devices, {
  mac: PSW, name: 'Server-Switch',
  port_table: [
    { port_idx: 1 }, { port_idx: 2, aggregated_by: 1 }, // LAG Host A
    { port_idx: 3 }, { port_idx: 4, aggregated_by: 3 }, // LAG Host B
    { port_idx: 5 }, { port_idx: 6, aggregated_by: 5 }, // LAG Host C
    { port_idx: 9 },                                     // irgendein anderer Port
    { port_idx: 26 },                                    // Uplink zu einem weiteren Switch
  ],
}];
// fest konfiguriert: Hosts an 1, 3, 5 samt LAG-Partnern 2 und 4 — Port 6 fehlt absichtlich
const PVE_KONFIG = `${PSW}:1, ${PSW}:2 ${PSW}:3,${PSW}:4  ${PSW}:5 kaputt aa:bb:99`;
const vmAn = (port, sw = PSW) => w.anschlussAus({ mac: 'bc:24:11:00:00:01', is_wired: true, sw_mac: sw, sw_port: port }, pveDevices);

test('VM erkennen: QEMU/Q35 im Inventar oder Proxmox-MAC', () => {
  assert.equal(w.istVm({ hersteller: 'QEMU', modell: 'Standard PC (Q35 + ICH9, 2009)', macs: { ens18: 'bc:24:11:36:12:38' } }), true);
  assert.equal(w.istVm({ macs: { Ethernet: 'BC:24:11:6F:9C:FD' } }), true);   // Windows-Agent: nur MACs
  assert.equal(w.istVm({ hersteller: 'LENOVO', modell: 'ThinkCentre', macs: { enp1s0: '11:22:33:44:55:66' } }), false);
  assert.equal(w.istVm(null), false);
});

test('PVE-Uplinks nur aus der festen Liste; LAG-Partner nur, wenn eingetragen; Ungültiges fällt weg', () => {
  const ports = w.pveUplinks(PVE_KONFIG, pveDevices).map((a) => `${a.geraet_mac}|${a.port}`);
  assert.deepEqual(ports, [1, 2, 3, 4, 5].map((p) => `${PSW}|${p}`));
  assert.equal(w.pveUplinks(PVE_KONFIG, pveDevices)[0].geraet_name, 'Server-Switch');
  assert.equal(w.pveUplinks(`${PSW.toUpperCase()}:7`, pveDevices)[0].geraet_mac, PSW);
  assert.deepEqual(w.pveUplinks('', pveDevices), []);
  assert.deepEqual(w.pveUplinks(undefined, pveDevices), []);
});

test('Keine Liste -> Funktion aus, VM-Umzug wird wie bisher gesperrt', () => {
  const pve = w.pveUplinks('', pveDevices);
  const e1 = w.anschlussPruefen({ gelernt: [vmAn(3)], aktuell: vmAn(5), pve });
  assert.equal(e1.aktion, 'vormerken');
  assert.equal(w.anschlussPruefen({ gelernt: [vmAn(3)], kandidat: e1.kandidat, aktuell: vmAn(5), pve }).aktion, 'sperren');
});

test('LAG-Partner, der nicht in der Liste steht, gilt nicht', () => {
  const pve = w.pveUplinks(PVE_KONFIG, pveDevices);
  assert.equal(w.anschlussPruefen({ gelernt: [vmAn(3)], aktuell: vmAn(6), pve }).aktion, 'vormerken');
});

test('VM zieht auf einen anderen PVE-Host um -> gleich, keine Sperre', () => {
  const pve = w.pveUplinks(PVE_KONFIG, pveDevices);
  const e = w.anschlussPruefen({ gelernt: [vmAn(3)], aktuell: vmAn(5), pve });
  assert.equal(e.aktion, 'gleich');
  assert.equal(e.pve, true);
  // auch über den LAG-Partner und mit offener Abweichung von früher
  assert.equal(w.anschlussPruefen({ gelernt: [vmAn(1)], abweichung: vmAn(3), aktuell: vmAn(4), pve }).aktion, 'gleich');
});

test('VM an einem Port ausserhalb der PVE-Uplinks -> weiterhin sperren', () => {
  const pve = w.pveUplinks(PVE_KONFIG, pveDevices);
  const e1 = w.anschlussPruefen({ gelernt: [vmAn(3)], aktuell: vmAn(9), pve });
  assert.equal(e1.aktion, 'vormerken');
  const e2 = w.anschlussPruefen({ gelernt: [vmAn(3)], kandidat: e1.kandidat, aktuell: vmAn(9), pve });
  assert.equal(e2.aktion, 'sperren');
  // auch an einem anderen Switch, hinter dem weitere VMs hängen
  assert.equal(w.anschlussPruefen({ gelernt: [vmAn(3)], aktuell: vmAn(26), pve }).aktion, 'vormerken');
});

test('Gelernt an einem Nicht-PVE-Port: Umzug an einen PVE-Uplink bleibt eine Abweichung', () => {
  const pve = w.pveUplinks(PVE_KONFIG, pveDevices);
  assert.equal(w.anschlussPruefen({ gelernt: [vmAn(9)], aktuell: vmAn(3), pve }).aktion, 'vormerken');
});

test('Ohne pve (keine VM) zählt nur der gelernte Port', () => {
  assert.equal(w.anschlussPruefen({ gelernt: [vmAn(3)], aktuell: vmAn(5) }).aktion, 'vormerken');
  assert.equal(w.anschlussPruefen({ gelernt: [vmAn(3)], aktuell: vmAn(5), pve: null }).aktion, 'vormerken');
});

// ─── Doppelte Station ───────────────────────────────────────────────
const T0 = Date.parse('2026-11-26T10:00:00Z');
const MIN = 60 * 1000;
// Lebenszeichen eines Geräts: Minute m, Adresse, Startzeit (Minuten vor T0)
const lz = (m, ip, bootVorMin, lokal = ip) => ({
  zeit: new Date(T0 + m * MIN), quelle_ip: ip, lokal_ip: lokal,
  boot: bootVorMin == null ? null : new Date(T0 - bootVorMin * MIN + (m % 2) * 2000), // leichtes Zittern
});

test('Ein Gerät, regelmässig -> nichts', () => {
  assert.equal(w.doppelteErkennen([0, 5, 10, 15, 20].map((m) => lz(m, '10.9.0.5', 60))), null);
});

test('Ein Gerät startet neu -> zwei Absender nacheinander, nichts', () => {
  const vorher = [0, 5, 10].map((m) => lz(m, '10.9.0.5', 600));
  const nachher = [12, 17, 22].map((m) => lz(m, '10.9.0.5', -11));
  assert.equal(w.doppelteErkennen([...vorher, ...nachher]), null);
});

test('Ein Gerät bekommt eine neue Adresse -> nichts', () => {
  const a = [0, 5, 10].map((m) => lz(m, '10.9.0.5', 60));
  const b = [15, 20].map((m) => lz(m, '10.9.0.77', 60));
  assert.equal(w.doppelteErkennen([...a, ...b]), null);
});

test('Zwei Geräte mit verschiedenen Adressen im Wechsel -> gemeldet', () => {
  const a = [0, 5, 10, 15].map((m) => lz(m, '10.9.0.5', 60));
  const b = [2, 7, 12].map((m) => lz(m, '10.9.0.77', 3000));
  const f = w.doppelteErkennen([...a, ...b]);
  assert.ok(f);
  assert.equal(f.quellen.length, 2);
  assert.deepEqual(f.quellen.map((q) => q.quelle_ip).sort(), ['10.9.0.5', '10.9.0.77']);
});

test('Zwei Geräte hinter derselben Adresse, verschiedene Startzeit -> gemeldet', () => {
  const a = [0, 5, 10].map((m) => lz(m, '85.1.2.3', 60, '192.168.1.10'));
  const b = [3, 8].map((m) => lz(m, '85.1.2.3', 3000, '192.168.1.10'));
  assert.ok(w.doppelteErkennen([...a, ...b]));
});

test('Gestellte Uhr: ein Ausreisser bei der Startzeit, gleiche Adressen -> nichts (win11-1, 28.11.2026)', () => {
  const a = [0, 5, 10, 15, 20].map((m) => lz(m, '10.9.0.5', 60));
  const b = [7].map((m) => lz(m, '10.9.0.5', 58.5)); // Startzeit 90 s später, einmal
  assert.equal(w.doppelteErkennen([...a, ...b]), null);
});

test('Ohne Laufzeit (alter Agent) zählt die Adresse allein', () => {
  const a = [0, 5, 10].map((m) => lz(m, '10.9.0.5', null));
  assert.equal(w.doppelteErkennen(a), null);
  const b = [3, 8].map((m) => lz(m, '10.9.0.6', null));
  assert.ok(w.doppelteErkennen([...a, ...b]));
});

test('Einzelnes fremdes Lebenszeichen ausserhalb der Spanne -> nichts', () => {
  const a = [5, 10].map((m) => lz(m, '10.9.0.5', 60));
  const b = [0].map((m) => lz(m, '10.9.0.77', 3000));
  assert.equal(w.doppelteErkennen([...a, ...b]), null);
});

test('IPv4 statt IPv6: gleiche Startzeit und lokale Adresse -> dasselbe Gerät (desktop-test, 03.12.2026)', () => {
  const V6 = '2001:db8:12::6ed6';
  const a = [0, 5, 10, 15, 20, 25].map((m) => lz(m, V6, 900, '10.9.0.128'));
  const b = [7].map((m) => lz(m, '10.9.0.128', 900, '10.9.0.128')); // einmal direkt über IPv4
  assert.equal(w.doppelteErkennen([...a, ...b]), null);
  // auch wenn es mehrmals passiert: dasselbe Gerät, ein Absender
  const c = [7, 17].map((m) => lz(m, '10.9.0.128', 900, '10.9.0.128'));
  assert.equal(w.doppelteErkennen([...a, ...c]), null);
  assert.equal(w.absenderGruppen([...a, ...c]).length, 1);
});

test('Lebenszeichen ohne lokale Adresse passt zum Absender (win11-1, 06.12.2026)', () => {
  const V6 = '2001:db8:12::4246';
  const a = [0, 3, 6, 9, 12, 15, 18].map((m) => lz(m, V6, 13000, '10.9.0.67'));
  const b = [7, 14].map((m) => lz(m, V6, 13000, null));
  assert.equal(w.doppelteErkennen([...a, ...b]), null);
  assert.equal(w.absenderGruppen([...a, ...b]).length, 1);
});

test('Echtes zweites Gerät (andere Startzeit, andere lokale Adresse, gleiche Quelle) -> weiter gemeldet', () => {
  const Q = '2001:db8:12::1';
  const a = [0, 5, 10, 15].map((m) => lz(m, Q, 60, '10.9.0.5'));
  const b = [2, 7, 12].map((m) => lz(m, Q, 3000, '10.9.0.77'));
  const f = w.doppelteErkennen([...a, ...b]);
  assert.ok(f);
  assert.deepEqual(f.quellen.map((q) => q.lokal_ip).sort(), ['10.9.0.5', '10.9.0.77']);
  // geklont mit gleicher lokaler Adresse, aber anderer Startzeit: auch gemeldet
  const c = [2, 7, 12].map((m) => lz(m, Q, 3000, '10.9.0.5'));
  assert.ok(w.doppelteErkennen([...a, ...c]));
});

test('Zweites Gerät erst ab zwei Lebenszeichen gemeldet', () => {
  const a = [0, 5, 10, 15].map((m) => lz(m, '10.9.0.5', 60));
  assert.equal(w.doppelteErkennen([...a, lz(7, '10.9.0.77', 3000)]), null);
  assert.ok(w.doppelteErkennen([...a, lz(7, '10.9.0.77', 3000), lz(12, '10.9.0.77', 3000)]));
});

test('Absender als Text', () => {
  assert.equal(w.quelleText({ quelle_ip: '10.9.0.5', lokal_ip: '10.9.0.5' }), '10.9.0.5');
  assert.equal(w.quelleText({ quelle_ip: '85.1.2.3', lokal_ip: '192.168.1.10' }), '192.168.1.10 über 85.1.2.3');
  assert.equal(w.quelleText({}), 'unbekannte Adresse');
});
