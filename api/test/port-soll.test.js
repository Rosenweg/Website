// node --test api/test/port-soll.test.js — Soll-Zustand eines Anschluss-Ports (lib/port-soll.js):
// eine gemeinsame Stelle fuer die Port-Optionen, getaggte Netze an Wohnungsdosen ausdruecklich
// gesperrt, Handarbeit der Technik gemeldet statt ueberschrieben, Switch-Name mit Leerzeichen.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const p = require('../lib/port-soll');

const GAST = 8;
const NETZE = [
  { _id: 'n-mgmt', name: 'Default', purpose: 'corporate' }, // Vorgabenetz ohne VLAN-Nummer
  { _id: 'n-haus', name: 'RW13', vlan: 113 },
  { _id: 'n-gast', name: 'Gast', vlan: GAST },
  { _id: 'n-user', name: 'vlan-901', vlan: 901 },
  { _id: 'n-vpn', name: 'VPN', purpose: 'remote-user-vpn' }, // ohne VLAN
];
const MAC = '94:2a:6f:1c:3b:af';
const kopie = o => JSON.parse(JSON.stringify(o));

const setzen0 = src => { const a = src.indexOf('async function unifiSetPortConfigJetzt('); return src.slice(a, src.indexOf('\n}\n', a)); };
const neu = (entry, netze, opts) => { const e = kopie(entry); const r = p.unifiPortEintrag(e, netze, opts, GAST); return { e, hinweis: r.hinweis }; };
const eigenesGast = () => ({ port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt', 'n-user', 'n-vpn'] });
const handarbeit = () => ({ port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt', 'n-gast'] }); // 901 von Hand erlaubt
const handMitGast = () => ({ port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt'] }); // 901 und Gast erlaubt

test('portOptionen: gleiche Optionen wie die beiden frueheren Aufrufer', () => {
  const zeile = { id: 7, mac_dot1x: MAC, vlan: 113, port_profile_id: null, gastnetz: true, switch_name: 's', switch_port: '2' };
  assert.deepEqual(p.portOptionen(zeile, ['aa:bb:cc:dd:ee:01']),
    { mac: MAC, vlan: 113, portProfileId: null, zusatzMacs: ['aa:bb:cc:dd:ee:01'], gastnetz: true });
  // portFreigabeNachziehen las gastnetz immer aus der Zeile (!!), syncSubscriberToUnifi liess es
  // undefined, wenn die Zeile es nicht nennt – beides bleibt.
  assert.equal(p.portOptionen({ vlan: 113, gastnetz: false }).gastnetz, false);
  assert.equal(p.portOptionen({ vlan: 113, gastnetz: null }).gastnetz, false);
  assert.equal(p.portOptionen({ vlan: 113 }).gastnetz, undefined);
  assert.deepEqual(p.portOptionen(null), { mac: undefined, vlan: undefined, portProfileId: undefined, zusatzMacs: [], gastnetz: undefined });
  assert.deepEqual(p.portOptionen({ vlan: 113 }, null).zusatzMacs, []);
});

test('Wohnungsdose ohne Gastnetz und ohne Port-Profil: getaggte Netze gesperrt, jeder Wechsel gemeldet', () => {
  // neu erfasste Dose: kein Eintrag -> in UniFi waeren alle Netze getaggt erlaubt
  for (const gastnetz of [false, undefined]) {
    const { e, hinweis } = neu({ port_idx: 2 }, NETZE, { vlan: 113, gastnetz });
    assert.equal(e.native_networkconf_id, 'n-haus');
    assert.equal(e.tagged_vlan_mgmt, 'block_all');
    assert.equal(e.forward, 'native');
    assert.deepEqual(e.excluded_networkconf_ids, []);
    assert.equal(hinweis, 'getaggte Netze gesperrt (vorher: alle erlaubt)', 'auch ein leeres Feld wird gemeldet');
  }
  const r = neu({ port_idx: 2, tagged_vlan_mgmt: 'auto', forward: 'all' }, NETZE, { vlan: 113, gastnetz: false });
  assert.equal(r.e.tagged_vlan_mgmt, 'block_all');
  assert.equal(r.e.forward, 'native');
  assert.equal(r.hinweis, 'getaggte Netze gesperrt (vorher: alle erlaubt)');
  // schon gesperrt: bleibt, kein Hinweis; forward wird passend nachgefuehrt
  const s = neu({ port_idx: 2, tagged_vlan_mgmt: 'block_all', excluded_networkconf_ids: [] }, NETZE, { vlan: 113, gastnetz: false });
  assert.equal(s.e.tagged_vlan_mgmt, 'block_all');
  assert.equal(s.e.forward, 'native');
  assert.equal(s.hinweis, null);
});

test('Handarbeit der Technik (custom, nicht von uns): nicht ueberschrieben, aber gemeldet', () => {
  for (const gastnetz of [false, undefined]) {
    const { e, hinweis } = neu(handarbeit(), NETZE, { vlan: 113, gastnetz });
    assert.equal(e.tagged_vlan_mgmt, 'custom');
    assert.deepEqual(e.excluded_networkconf_ids, ['n-mgmt', 'n-gast']);
    assert.match(hinweis, /von Hand eingestellt/);
  }
  // Gastnetz ausdruecklich an: wie bisher setzt die Kern-API ihre Liste
  const an = neu(handarbeit(), NETZE, { vlan: 113, gastnetz: true });
  assert.deepEqual(an.e.excluded_networkconf_ids, ['n-mgmt', 'n-user', 'n-vpn']);
  assert.equal(an.hinweis, null);
});

test('Gastnetz: an setzt nur das Gastnetz getaggt, aus sperrt wieder, unbekannt laesst es stehen', () => {
  const an = neu({ port_idx: 2 }, NETZE, { vlan: 113, gastnetz: true });
  assert.equal(an.e.tagged_vlan_mgmt, 'custom');
  assert.equal(an.e.forward, 'customize');
  assert.deepEqual(an.e.excluded_networkconf_ids, ['n-mgmt', 'n-user', 'n-vpn']);
  assert.equal(an.hinweis, null);
  const aus = neu(an.e, NETZE, { vlan: 113, gastnetz: false });
  assert.equal(aus.e.tagged_vlan_mgmt, 'block_all');
  assert.equal(aus.e.forward, 'native');
  assert.deepEqual(aus.e.excluded_networkconf_ids, []);
  assert.equal(aus.hinweis, 'getaggte Netze gesperrt (vorher: Auswahl)');
  const unbekannt = neu(an.e, NETZE, { vlan: 113 });
  assert.equal(unbekannt.e.tagged_vlan_mgmt, 'custom');
  assert.deepEqual(unbekannt.e.excluded_networkconf_ids, ['n-mgmt', 'n-user', 'n-vpn']);
  assert.equal(unbekannt.hinweis, null);
  assert.throws(() => neu({ port_idx: 2 }, NETZE.filter(x => x.vlan !== GAST), { vlan: 113, gastnetz: true }), /nicht angelegt/);
  assert.throws(() => neu({ port_idx: 2 }, NETZE, { portProfileId: 'prof', gastnetz: true }), /nur mit VLAN/);
});

test('eigenes Gast-Tagging: WAN/VPN ohne VLAN zaehlen nicht, andere Netze ohne VLAN-Nummer schon', () => {
  const netze = [...NETZE, { _id: 'n-wan', name: 'Internet 1', purpose: 'wan' }, { _id: 'n-ib', name: 'Inter-Building Network', purpose: 'corporate' }];
  // gesetzt, als es n-vpn und n-wan noch nicht gab: sie stehen nicht in der Ausschlussliste
  const eigen = { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt', 'n-user', 'n-ib'] };
  const aus = neu(eigen, netze, { vlan: 113, gastnetz: false });
  assert.equal(aus.e.tagged_vlan_mgmt, 'block_all');
  // von Hand: Gast UND das Netz ohne VLAN-Nummer (corporate) erlaubt -> nicht unser Tagging
  const hand = { ...eigen, excluded_networkconf_ids: ['n-mgmt', 'n-user'] };
  const bleibt = neu(hand, netze, { vlan: 113 });
  assert.equal(bleibt.e.tagged_vlan_mgmt, 'custom');
  assert.deepEqual(bleibt.e.excluded_networkconf_ids, ['n-mgmt', 'n-user']);
  assert.match(bleibt.hinweis, /von Hand/);
  // ein neues Netz MIT VLAN, das nicht ausgeschlossen ist, macht es ebenfalls zu «nicht von uns»
  const mehr = neu(eigen, [...netze, { _id: 'n-neu', vlan: 902 }], { vlan: 113, gastnetz: false });
  assert.equal(mehr.e.tagged_vlan_mgmt, 'custom');
  assert.match(mehr.hinweis, /von Hand/);
  assert.equal(p.ohneWirkung({ purpose: 'wan' }), true);
  assert.equal(p.ohneWirkung({ purpose: 'remote-user-vpn' }), true);
  assert.equal(p.ohneWirkung({ purpose: 'site-vpn' }), true);
  assert.equal(p.ohneWirkung({ purpose: 'corporate' }), false);
  assert.equal(p.ohneWirkung({}), false, 'unbekannter Zweck zaehlt (fail-closed)');
  assert.equal(p.ohneWirkung({ purpose: 'remote-user-vpn', vlan: 20 }), false);
});

test('Port-Profil: eigene Netz-Einstellungen am Port gehen weg, auch eine alte Sperre', () => {
  for (const alt of [eigenesGast(), handarbeit(), { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'block_all', excluded_networkconf_ids: [], forward: 'native' }]) {
    const { e, hinweis } = neu(alt, NETZE, { portProfileId: 'prof-1', gastnetz: false, mac: MAC });
    assert.equal(e.portconf_id, 'prof-1');
    for (const feld of ['native_networkconf_id', 'tagged_vlan_mgmt', 'excluded_networkconf_ids', 'forward']) assert.equal(feld in e, false, feld);
    assert.equal(e.port_security_enabled, true);
    assert.equal(hinweis, null);
  }
});

test('Freigeben: nur noch das Gastnetz ungetaggt, getaggt nichts, MAC-Sperre aus', () => {
  const belegt = { port_idx: 2, native_networkconf_id: 'n-haus', portconf_id: 'x', tagged_vlan_mgmt: 'block_all', forward: 'native',
    port_security_enabled: true, port_security_mac_address: [MAC] };
  for (const opts of [{}, { gastnetz: false }, { gastnetz: undefined, mac: null }]) {
    const { e, hinweis } = neu(belegt, NETZE, opts);
    assert.equal(e.native_networkconf_id, 'n-gast', 'nie ohne natives Netz: das waere das Vorgabenetz');
    assert.equal('portconf_id' in e, false);
    assert.equal(e.tagged_vlan_mgmt, 'block_all');
    assert.equal(e.forward, 'native');
    assert.deepEqual(e.excluded_networkconf_ids, []);
    assert.equal(e.port_security_enabled, false);
    assert.deepEqual(e.port_security_mac_address, []);
    assert.equal(hinweis, 'Port freigegeben: liefert nur noch das Gastnetz');
  }
  // neuer Port ohne Eintrag und Port mit «alle erlaubt»
  const leer = neu({ port_idx: 3 }, NETZE, {});
  assert.equal(leer.e.native_networkconf_id, 'n-gast');
  assert.equal(leer.e.tagged_vlan_mgmt, 'block_all');
  assert.match(leer.hinweis, /getaggte Netze gesperrt \(vorher: alle erlaubt\); Port freigegeben/);
  // eigenes Gast-Tagging und Handarbeit: beides weg, Handarbeit eigens gemeldet
  const eigen = neu(eigenesGast(), NETZE, {});
  assert.equal(eigen.e.tagged_vlan_mgmt, 'block_all');
  assert.doesNotMatch(eigen.hinweis, /von Hand/);
  const hand = neu(handarbeit(), NETZE, {});
  assert.equal(hand.e.tagged_vlan_mgmt, 'block_all');
  assert.deepEqual(hand.e.excluded_networkconf_ids, []);
  assert.match(hand.hinweis, /von Hand eingestellte getaggte Netze beim Freigeben entfernt/);
});

test('Freigeben ohne Gastnetz oder ohne Netzliste: Fehler, Eintrag bleibt beim bisherigen Netz', () => {
  const frisch = () => ({ port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt'] });
  const e1 = frisch();
  assert.throws(() => p.unifiPortEintrag(e1, NETZE.filter(x => x.vlan !== GAST), {}, GAST), /Gastnetz \(VLAN 8\) ist in UniFi nicht angelegt – Port nicht freigegeben/);
  const e2 = frisch();
  assert.throws(() => p.unifiPortEintrag(e2, null, {}, GAST), /Netzliste nicht lesbar – Port nicht freigegeben/);
  for (const e of [e1, e2]) {
    assert.equal(e.native_networkconf_id, 'n-haus');
    assert.equal(e.tagged_vlan_mgmt, 'custom');
    assert.deepEqual(e.excluded_networkconf_ids, ['n-mgmt']);
  }
});

test('unifiPortGeschuetzt: Uplink und Port mit UniFi-Geraet werden nicht umgestellt', () => {
  const sw = { type: 'usw', name: 'PoE-Switch1 ', mac: 'AA:AA:AA:00:00:01', uplink: { port_idx: 9, uplink_mac: 'bb:bb:bb:00:00:01' },
    port_table: [{ port_idx: 1 }, { port_idx: 2 }, { port_idx: 8, is_uplink: true }, { port_idx: 9 }] };
  const ap = { type: 'uap', name: 'AP Keller', mac: 'cc:cc:cc:00:00:01', uplink: { uplink_mac: 'aa:aa:aa:00:00:01', uplink_remote_port: 2 } };
  const fremd = { type: 'uap', name: 'AP anderswo', uplink: { uplink_mac: 'dd:dd:dd:00:00:01', uplink_remote_port: 1 } };
  const funk = { type: 'uap', name: 'AP per Funk', uplink: { uplink_mac: 'aa:aa:aa:00:00:01', type: 'wireless' } };
  const alle = [sw, ap, fremd, funk];
  assert.equal(p.unifiPortGeschuetzt(sw, 1, alle), null);
  assert.deepEqual(p.unifiPortGeschuetzt(sw, 2, alle), { art: 'geraet', text: 'an Port 2 hängt das UniFi-Gerät "AP Keller"' });
  assert.deepEqual(p.unifiPortGeschuetzt(sw, '8', alle), { art: 'uplink', text: 'Port 8 ist ein Uplink von "PoE-Switch1"' });
  assert.equal(p.unifiPortGeschuetzt(sw, 9, alle).art, 'uplink', 'aus dem uplink-Feld des Switch');
  assert.equal(p.unifiPortGeschuetzt({ type: 'usw', name: 'x' }, 1, null), null);
  assert.equal(p.unifiPortGeschuetzt({ type: 'usw', name: 'x', port_table: [{ port_idx: 1, is_uplink: false }] }, 1, [{ uplink: { uplink_remote_port: 1 } }]), null, 'ohne MAC kein Treffer');
});

test('MAC-Sperre: Haupt-MAC und Reservierungen klein und ohne Doppelte, ohne MAC offen', () => {
  const { e } = neu({ port_idx: 2 }, NETZE, { vlan: 113, mac: MAC.toUpperCase(), zusatzMacs: [MAC, 'AA:BB:CC:DD:EE:01', 'x', null] });
  assert.equal(e.port_security_enabled, true);
  assert.deepEqual(e.port_security_mac_address, [MAC, 'aa:bb:cc:dd:ee:01']);
  assert.equal(e.dot1x_ctrl, 'force_authorized');
  const offen = neu(e, NETZE, { vlan: 113 });
  assert.equal(offen.e.port_security_enabled, false);
  assert.deepEqual(offen.e.port_security_mac_address, []);
});

test('unifiSwitchFinden: genau, sonst ohne Leerzeichen am Rand, nie geraten', () => {
  const g = [
    { type: 'usw', name: 'PoE-Switch1 R13 Heizungsraum ', _id: 'a' },
    { type: 'usw', name: 'SFP+-Switch1', _id: 'b' },
    { type: 'uap', name: 'SFP+-Switch1', _id: 'ap' },
    { type: 'usw', _id: 'ohne-name' },
  ];
  assert.equal(p.unifiSwitchFinden(g, 'SFP+-Switch1')._id, 'b');
  assert.equal(p.unifiSwitchFinden(g, 'PoE-Switch1 R13 Heizungsraum ')._id, 'a');
  assert.equal(p.unifiSwitchFinden(g, 'PoE-Switch1 R13 Heizungsraum')._id, 'a', 'Leerzeichen am Ende in UniFi');
  assert.equal(p.unifiSwitchFinden(g, ' SFP+-Switch1 ')._id, 'b', 'Leerzeichen am Anschluss');
  assert.equal(p.unifiSwitchFinden(g, 'sfp+-switch1'), null, 'Gross-/Kleinschreibung zaehlt weiter');
  assert.equal(p.unifiSwitchFinden(g, ''), null);
  assert.equal(p.unifiSwitchFinden(g, '   '), null);
  assert.equal(p.unifiSwitchFinden(g, null), null);
  assert.equal(p.unifiSwitchFinden(null, 'x'), null);
  const doppelt = [{ type: 'usw', name: 'A ', _id: '1' }, { type: 'usw', name: ' A', _id: '2' }];
  assert.throws(() => p.unifiSwitchFinden(doppelt, 'A'), /mehrfach/);
  assert.throws(() => p.unifiSwitchFinden([{ type: 'usw', name: 'A' }, { type: 'usw', name: 'A' }], 'A'), /mehrfach/);
  // genauer Treffer gewinnt vor aehnlichen
  assert.equal(p.unifiSwitchFinden([{ type: 'usw', name: 'A', _id: '1' }, { type: 'usw', name: 'A ', _id: '2' }], 'A')._id, '1');
});

test('server.js: beide Abgleich-Wege nehmen die Optionen aus lib/port-soll.js', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const stueck = (von, bis) => { const a = src.indexOf(von); assert.ok(a > 0, von); return src.slice(a, src.indexOf(bis, a)); };
  const nachziehen = stueck('async function portFreigabeNachziehen(', '\n}\n');
  const sync = stueck('async function syncSubscriberToUnifi(', '\n}\n');
  // Der Stand wird erst gelesen, wenn der Port an der Reihe ist, und enthaelt die Wahl «Netze an der Dose».
  assert.match(nachziehen, /switchPortSetzen\(s\.switch_name, s\.switch_port, async \(\) => \{[\s\S]*portSoll\.portOptionen\(jetzt, await reservierteMacs\(jetzt\.id\), await doseSoll\(jetzt, dosenWahl\)\)/);
  assert.match(sync, /switchPortSetzen\(newSw, newPort, async \(\) => portSoll\.portOptionen\(newRow,\s+newRow\.id \? await reservierteMacs\(newRow\.id\) : \[\], newRow\.id \? await doseSoll\(newRow\) : undefined\)\)/);
  // ausser dem Freigeben des alten Ports ({}) baut niemand mehr eigene Optionen
  const aufrufe = [...src.matchAll(/switchPortSetzen\(([^\n]*)/g)].map(m => m[1]).filter(a => !a.startsWith('switchName, port, opts'));
  assert.equal(aufrufe.length, 3, aufrufe.join('\n'));
  assert.ok(aufrufe.some(a => a.startsWith('oldSw, oldPort, {})')));
  assert.match(setzen0(src), /portSoll\.unifiPortGeschuetzt\(sw, idx, d\.data\)[\s\S]*port_overrides: overrides/, 'Schutz vor dem Schreiben');
  assert.match(setzen0(src), /schutz\.art === 'uplink'\) throw/);
  assert.match(setzen0(src), /if \(schutz\) \{\s+if \(!vlan && !portProfileId\) throw[^\n]*\n\s+if \(!portSoll\.netzGleich\(vorher, entry\)\) \{\s+throw[\s\S]*uebersprungen: 'unifi_geraet'[\s\S]*\}\s+[\s\S]*try \{ await unifiCall\('PUT'/, 'UniFi-Geraet am Port: nie schreiben');
  assert.match(setzen0(src), /keine Portliste/);
  const setzen = stueck('async function unifiSetPortConfigJetzt(', '\n}\n');
  assert.match(setzen, /portSoll\.unifiSwitchFinden\(d\.data, switchName\)/);
  assert.match(setzen, /portSoll\.unifiPortEintrag\(entry, /);
});

test('«Gastnetz aus» bei Handarbeit: Gastnetz kommt auf die Ausschlussliste, der Rest bleibt', () => {
  const aus = neu(handMitGast(), NETZE, { vlan: 113, gastnetz: false });
  assert.equal(aus.e.tagged_vlan_mgmt, 'custom');
  assert.deepEqual(aus.e.excluded_networkconf_ids, ['n-mgmt', 'n-gast']);
  assert.match(aus.hinweis, /nur das Gastnetz ausgeschlossen/);
  // Schalter unbekannt: nichts anfassen
  const unbekannt = neu(handMitGast(), NETZE, { vlan: 113 });
  assert.deepEqual(unbekannt.e.excluded_networkconf_ids, ['n-mgmt']);
  assert.match(unbekannt.hinweis, /nicht geändert/);
});

test('VLAN des Anschlusses fehlt in UniFi: Fehler, Eintrag bleibt beim bisherigen Netz', () => {
  const e = { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'block_all' };
  assert.throws(() => p.unifiPortEintrag(e, NETZE, { vlan: 999, gastnetz: false }, GAST), /VLAN 999 ist in UniFi nicht angelegt/);
  assert.equal(e.native_networkconf_id, 'n-haus');
  // neuer Port: bekaeme sonst kein natives Netz, also das Vorgabenetz von UniFi
  assert.throws(() => p.unifiPortEintrag({ port_idx: 3 }, NETZE, { vlan: 999 }, GAST), /nicht angelegt/);
});

test('server.js: Kette je Switch haengt am Namen ohne Leerzeichen am Rand', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf('function unifiSetPortConfig(');
  const f = src.slice(a, src.indexOf('\n}\n', a));
  assert.match(f, /const kette = String\(switchName == null \? '' : switchName\)\.trim\(\);/);
  assert.match(f, /portConfigKette\.get\(kette\)/);
  assert.match(f, /portConfigKette\.set\(kette, /);
});

test('server.js: Nachziehen merkt den Stand auch bei Dauerfehlern und wiederholt nur Gescheiterte', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf('async function gastnetzPortsNachziehen(');
  const f = src.slice(a, src.indexOf('\n}\n', a));
  assert.doesNotMatch(f, /throw /, 'einzelne Fehler werfen nicht mehr');
  assert.match(f, /return \{ anzahl: ids\.length, fehlgeschlagen \}/);
  assert.match(src, /if \(stand !== gastNetzStand\) \{ gastNetzOffen = \(await gastnetzPortsNachziehen\(\)\)\.fehlgeschlagen; gastNetzStand = stand; \}/);
  assert.match(src, /else if \(gastNetzOffen\.length\) gastNetzOffen = \(await gastnetzPortsNachziehen\(gastNetzOffen\)\)\.fehlgeschlagen;/);
});

test('server.js: Reservierung loesen meldet, wenn die MAC an der Dose freigegeben bleibt', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /steht noch auf der Freigabeliste der Dose/);
  assert.match(src, /return \[200, \{ ok: true, \.\.\.\(warnung \? \{ warnung \} : \{\}\), /);
  assert.doesNotMatch(src, /nurFreigeben/, 'Freigeben ohne Netzliste gibt es nicht mehr');
});

test('server.js: Anschluss loeschen meldet einen nicht freigegebenen Port', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf("app.delete('/api/isp/subscribers/:id'");
  assert.ok(a > 0);
  const f = src.slice(a, src.indexOf('\n});\n', a));
  assert.match(f, /sync\.errors\.filter\(e => e\.step === 'clear_old_port'\)/);
  assert.match(f, /console\.error\(/);
  assert.match(f, /warnung: `Der Anschluss ist gelöscht, der Port /);
});

test('netzGleich: nur Netz-Einstellungen zaehlen, MAC-Sperre nicht', () => {
  const alt = { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'block_all', excluded_networkconf_ids: [] };
  // typischer Fall: Reservierung an einer Dose mit Access Point – Netz stimmt, nur die MAC-Liste waere neu
  const { e } = neu(alt, NETZE, { vlan: 113, gastnetz: false, zusatzMacs: [MAC] });
  assert.equal(e.port_security_enabled, true);
  assert.equal(p.netzGleich(alt, e), true, 'forward fehlt im alten Eintrag und zaehlt dann nicht');
  assert.equal(p.netzGleich({ ...alt, forward: 'all' }, e), false);
  assert.equal(p.netzGleich({ ...alt, forward: 'native' }, e), true);
  // anderes Netz, anderes Tagging, Profil, Freigeben
  assert.equal(p.netzGleich(alt, neu(alt, NETZE, { vlan: 901, gastnetz: false }).e), false);
  assert.equal(p.netzGleich(alt, neu(alt, NETZE, { vlan: 113, gastnetz: true }).e), false);
  assert.equal(p.netzGleich(alt, neu(alt, NETZE, { portProfileId: 'prof-1' }).e), false);
  assert.equal(p.netzGleich(alt, neu(alt, NETZE, {}).e), false);
  assert.equal(p.netzGleich({ port_idx: 2 }, neu({ port_idx: 2 }, NETZE, { vlan: 113 }).e), false, 'neuer Port: Netz muesste gesetzt werden');
  // Port-Profil: leeres und fehlendes natives Netz sind dasselbe; ohne Profil nicht
  for (const native_networkconf_id of ['', null, undefined]) {
    const mitProfil = { portconf_id: 'prof-1', native_networkconf_id };
    assert.equal(p.netzGleich(mitProfil, neu(mitProfil, NETZE, { portProfileId: 'prof-1' }).e), true);
  }
  assert.equal(p.netzGleich({ portconf_id: 'prof-1', native_networkconf_id: 'n-haus' }, { portconf_id: 'prof-1' }), false);
  assert.equal(p.netzGleich({ native_networkconf_id: '' }, {}), false);
  // Reihenfolge der Ausschlussliste ist gleichgueltig
  assert.equal(p.netzGleich({ tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['a', 'b'] }, { tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['b', 'a'] }), true);
});

test('isp-admin.html: Löschen und Reservierung lösen zeigen die Warnung des Servers', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'isp-admin.html'), 'utf8');
  const stueck = name => { const a = html.indexOf(`async function ${name}(`); assert.ok(a > 0, name); return html.slice(a, html.indexOf('\n  }\n', a)); };
  assert.match(stueck('delSub'), /if \(d\.warnung\) alert\(d\.warnung\)/);
  assert.match(stueck('adminReservierungLoesen'), /\[d\.warnung, d\.sperre_text\]/);
});

test('vonHandText: sagt der Technik genau, was am Port mit UniFi-Geraet einzustellen ist', () => {
  const { vonHandText, unifiPortEintrag } = require('../lib/port-soll');
  const netze = [{ _id: 'n1', name: 'Default', purpose: 'corporate' }, { _id: 'n8', name: 'Gast', vlan: 8 }, { _id: 'n99', name: 'Haus 9 ', vlan: 99 }, { _id: 'wan', name: 'WAN', purpose: 'wan' }];
  const text = (alt, opts) => { const neu = { ...alt }; unifiPortEintrag(neu, netze, opts, 8); return vonHandText(alt, neu, netze); };
  // Access Point, leeres Tagging-Feld: nur das getaggte fehlt
  const leer = text({ port_idx: 2, native_networkconf_id: 'n99' }, { vlan: 99, gastnetz: false });
  assert.match(leer, /getaggte Netze auf «Block All» stellen/);
  assert.doesNotMatch(leer, /natives Netz|Port-Profil/);
  // mit Gastnetz
  assert.match(text({ native_networkconf_id: 'n99', tagged_vlan_mgmt: 'block_all' }, { vlan: 99, gastnetz: true }), /auf «Custom» stellen und nur «Gast» \(VLAN 8\) zulassen/);
  // falsches natives Netz und Port-Profil
  const falsch = text({ native_networkconf_id: 'n1', portconf_id: 'p1', tagged_vlan_mgmt: 'block_all', forward: 'native' }, { vlan: 99, gastnetz: false });
  assert.match(falsch, /das Port-Profil entfernen; als natives Netz «Haus 9» \(VLAN 99\) wählen/);
  assert.doesNotMatch(falsch, /getaggte Netze/);
  // Profil plus altes block_all
  const profil = text({ portconf_id: 'p1', tagged_vlan_mgmt: 'block_all' }, { portProfileId: 'p1' });
  assert.match(profil, /eigene Netz-Einstellungen am Port entfernen/);
  assert.doesNotMatch(profil, /Port-Profil des Anschlusses wählen/);
});

test('server.js: Port mit UniFi-Geraet und falschem Netz bleibt ein Fehler, mit Anleitung', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /if \(!portSoll\.netzGleich\(vorher, entry\)\) \{\s+throw new portSoll\.PortNichtUmgestellt\(`\$\{schutz\.text\}[^`]*\$\{portSoll\.vonHandText\(vorher, entry, n\.data\)\}`\)/);
  assert.match(src, /if \(!vlan && !portProfileId\) throw new portSoll\.PortNichtUmgestellt\(/);
});
