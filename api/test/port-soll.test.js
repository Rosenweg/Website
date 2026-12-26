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
  { _id: 'n-mgmt', name: 'Default' },                 // Vorgabenetz ohne VLAN
  { _id: 'n-haus', name: 'RW13', vlan: 113 },
  { _id: 'n-gast', name: 'Gast', vlan: GAST },
  { _id: 'n-user', name: 'vlan-901', vlan: 901 },
  { _id: 'n-vpn', name: 'VPN', purpose: 'remote-user-vpn' }, // ohne VLAN
];
const MAC = '94:2a:6f:1c:3b:af';
const kopie = o => JSON.parse(JSON.stringify(o));

// Stand vor diesem PR (unifiSetPortConfigJetzt, main cf3374c), wortgleich bis auf die Huelle –
// als Vergleich: fuer alles ausser den gewollten Aenderungen muss dasselbe herauskommen.
function alt(entry, netze, { mac, vlan, portProfileId, zusatzMacs, gastnetz } = {}) {
  const n = netze ? { data: netze } : null;
  const liste = [mac, ...(Array.isArray(zusatzMacs) ? zusatzMacs : [])]
    .map(m => String(m || '').toLowerCase()).filter(m => /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(m));
  if (liste.length) { entry.port_security_enabled = true; entry.port_security_mac_address = [...new Set(liste)]; }
  else { entry.port_security_enabled = false; entry.port_security_mac_address = []; }
  entry.dot1x_ctrl = 'force_authorized';
  const netzeAlle = (n && Array.isArray(n.data)) ? n.data : [];
  const gastNetz = netzeAlle.find(x => Number(x.vlan) === GAST);
  const eigenesGastTagging = () => {
    if (entry.tagged_vlan_mgmt !== 'custom' || !gastNetz) return false;
    const ex = new Set(entry.excluded_networkconf_ids || []);
    const erlaubt = netzeAlle.filter(x => !ex.has(x._id) && x._id !== entry.native_networkconf_id).map(x => x._id);
    return erlaubt.length === 1 && erlaubt[0] === gastNetz._id;
  };
  const warEigenesGast = eigenesGastTagging();
  const gastTaggingWeg = () => {
    const ohneListe = !(n && Array.isArray(n.data));
    if (warEigenesGast || (ohneListe && entry.tagged_vlan_mgmt === 'custom')) {
      entry.tagged_vlan_mgmt = 'block_all'; entry.excluded_networkconf_ids = [];
    }
  };
  if (portProfileId) {
    if (gastnetz === true) throw new Error('Gastnetz geht nur mit VLAN, nicht mit Port-Profil');
    gastTaggingWeg();
    entry.portconf_id = portProfileId;
    delete entry.native_networkconf_id;
  } else if (vlan) {
    const net = (n.data || []).find(x => Number(x.vlan) === Number(vlan));
    if (net) entry.native_networkconf_id = net._id;
    delete entry.portconf_id;
    if (gastnetz === true) {
      if (!gastNetz) throw new Error(`Gastnetz (VLAN ${GAST}) ist in UniFi nicht angelegt`);
      entry.tagged_vlan_mgmt = 'custom';
      entry.excluded_networkconf_ids = netzeAlle.map(x => x._id).filter(id => id !== gastNetz._id && id !== entry.native_networkconf_id);
    } else if (gastnetz === false) {
      gastTaggingWeg();
    }
  } else {
    gastTaggingWeg();
    delete entry.portconf_id;
    delete entry.native_networkconf_id;
  }
  return entry;
}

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

test('unifiPortEintrag: ausser den gewollten Aenderungen dasselbe Ergebnis wie vorher', () => {
  const eintraege = [
    { port_idx: 2 },
    { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'block_all', excluded_networkconf_ids: [] },
    { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'auto' },
    { port_idx: 2, portconf_id: 'prof-1' },
    handarbeit(),
    handMitGast(),
    // eigenes Gast-Tagging, wie es entsteht, solange es kein Netz ohne VLAN neben dem Vorgabenetz gibt
    { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt', 'n-user', 'n-vpn'] },
  ];
  const optionen = [];
  for (const gastnetz of [true, false, undefined]) for (const mac of [MAC, null]) {
    optionen.push({ vlan: 113, gastnetz, mac, zusatzMacs: ['AA:BB:CC:DD:EE:01', 'kaputt'] });
    optionen.push({ portProfileId: 'prof-2', gastnetz: gastnetz === true ? false : gastnetz, mac });
    optionen.push({ gastnetz, mac }); // Port freigeben
  }
  let verglichen = 0, gewollt = 0;
  for (const e of eintraege) for (const o of optionen) for (const netze of [NETZE, null]) {
    if (!netze && (o.vlan || o.gastnetz === true)) continue; // ohne Netzliste bricht server.js vorher ab
    const vorher = alt(kopie(e), netze, o);
    const { e: nachher } = neu(e, netze, o);
    // Gewollt anders: «Gastnetz aus» bei Handarbeit (vorher blieb custom stehen), in der das Gastnetz noch erlaubt ist
    if (o.vlan && o.gastnetz === false && vorher.tagged_vlan_mgmt === 'custom' && !(e.excluded_networkconf_ids || []).includes('n-gast')) {
      gewollt++;
      assert.deepEqual(nachher, { ...vorher, excluded_networkconf_ids: [...e.excluded_networkconf_ids, 'n-gast'] });
      continue;
    }
    // Gewollt anders: Dose mit VLAN, ohne Profil, ohne Gastnetz und ohne custom-Tagging -> block_all
    const neueRegel = o.vlan && !o.portProfileId && o.gastnetz !== true && e.tagged_vlan_mgmt !== 'custom';
    if (neueRegel) {
      gewollt++;
      assert.equal(nachher.tagged_vlan_mgmt, 'block_all');
      assert.deepEqual(nachher.excluded_networkconf_ids, []);
      assert.deepEqual({ ...nachher, tagged_vlan_mgmt: undefined, excluded_networkconf_ids: undefined },
        { ...vorher, tagged_vlan_mgmt: undefined, excluded_networkconf_ids: undefined });
    } else {
      verglichen++;
      assert.deepEqual(nachher, vorher, JSON.stringify({ e, o, netze: !!netze }));
    }
  }
  assert.ok(verglichen > 40 && gewollt > 10, `${verglichen}/${gewollt}`);
});

test('Wohnungsdose ohne Gastnetz und ohne Port-Profil: getaggte Netze ausdruecklich gesperrt', () => {
  // neu erfasste Dose: kein Eintrag -> in UniFi waeren alle Netze getaggt erlaubt
  for (const gastnetz of [false, undefined]) {
    const { e, hinweis } = neu({ port_idx: 2 }, NETZE, { vlan: 113, gastnetz });
    assert.equal(e.native_networkconf_id, 'n-haus');
    assert.equal(e.tagged_vlan_mgmt, 'block_all');
    assert.deepEqual(e.excluded_networkconf_ids, []);
    assert.equal(hinweis, null);
  }
  // ausdruecklich «alle erlaubt»: wird gesperrt und gemeldet
  const r = neu({ port_idx: 2, tagged_vlan_mgmt: 'auto' }, NETZE, { vlan: 113, gastnetz: false });
  assert.equal(r.e.tagged_vlan_mgmt, 'block_all');
  assert.match(r.hinweis, /jetzt gesperrt/);
  // schon gesperrt: bleibt, kein Hinweis
  const s = neu({ port_idx: 2, tagged_vlan_mgmt: 'block_all', excluded_networkconf_ids: [] }, NETZE, { vlan: 113, gastnetz: false });
  assert.equal(s.e.tagged_vlan_mgmt, 'block_all');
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
  assert.deepEqual(an.e.excluded_networkconf_ids, ['n-mgmt', 'n-user', 'n-vpn']);
  const aus = neu(an.e, NETZE, { vlan: 113, gastnetz: false });
  assert.equal(aus.e.tagged_vlan_mgmt, 'block_all');
  assert.deepEqual(aus.e.excluded_networkconf_ids, []);
  assert.equal(aus.hinweis, null);
  const unbekannt = neu(an.e, NETZE, { vlan: 113 });
  assert.equal(unbekannt.e.tagged_vlan_mgmt, 'custom');
  assert.deepEqual(unbekannt.e.excluded_networkconf_ids, ['n-mgmt', 'n-user', 'n-vpn']);
  assert.equal(unbekannt.hinweis, null);
  assert.throws(() => neu({ port_idx: 2 }, NETZE.filter(x => x.vlan !== GAST), { vlan: 113, gastnetz: true }), /nicht angelegt/);
  assert.throws(() => neu({ port_idx: 2 }, NETZE, { portProfileId: 'prof', gastnetz: true }), /nur mit VLAN/);
});

test('eigenes Gast-Tagging bleibt erkannt, wenn spaeter ein Eintrag ohne VLAN (VPN) dazukommt', () => {
  // gesetzt, als es n-vpn noch nicht gab: n-vpn steht nicht in der Ausschlussliste
  const e = { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt', 'n-user'] };
  const aus = neu(e, NETZE, { vlan: 113, gastnetz: false });
  assert.equal(aus.e.tagged_vlan_mgmt, 'block_all', 'vorher galt das als Handarbeit und blieb offen');
  assert.equal(aus.hinweis, null);
  // ein neues Netz MIT VLAN, das nicht ausgeschlossen ist, macht es weiterhin zu «nicht von uns»
  const mehr = neu(e, [...NETZE, { _id: 'n-neu', vlan: 902 }], { vlan: 113, gastnetz: false });
  assert.equal(mehr.e.tagged_vlan_mgmt, 'custom');
  assert.match(mehr.hinweis, /von Hand/);
});

test('Port-Profil und Freigeben: wie bisher (kein block_all erzwungen, eigenes Gast-Tagging weg)', () => {
  const prof = neu(eigenesGast(), NETZE, { portProfileId: 'prof-1', gastnetz: false });
  assert.equal(prof.e.portconf_id, 'prof-1');
  assert.equal('native_networkconf_id' in prof.e, false);
  assert.equal(prof.e.tagged_vlan_mgmt, 'block_all');
  const hand = neu(handarbeit(), NETZE, { portProfileId: 'prof-1' });
  assert.equal(hand.e.tagged_vlan_mgmt, 'custom');
  const frei = neu({ port_idx: 2, native_networkconf_id: 'n-haus', portconf_id: 'x' }, NETZE, {});
  assert.equal('native_networkconf_id' in frei.e, false);
  assert.equal('portconf_id' in frei.e, false);
  assert.equal(frei.e.tagged_vlan_mgmt, undefined);
  assert.equal(frei.e.port_security_enabled, false);
  // ohne Netzliste beim Freigeben: jedes custom schliessen (fail-closed)
  const ohne = neu(handarbeit(), null, {});
  assert.equal(ohne.e.tagged_vlan_mgmt, 'block_all');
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
  assert.match(nachziehen, /switchPortSetzen\(s\.switch_name, s\.switch_port, portSoll\.portOptionen\(s, /);
  assert.match(sync, /switchPortSetzen\(newSw, newPort, portSoll\.portOptionen\(newRow, zusatzMacs\)\)/);
  // ausser dem Freigeben des alten Ports ({}) baut niemand mehr eigene Optionen
  const aufrufe = [...src.matchAll(/switchPortSetzen\(([^\n]*)/g)].map(m => m[1]).filter(a => !a.startsWith('switchName, port, opts'));
  assert.equal(aufrufe.length, 3, aufrufe.join('\n'));
  assert.ok(aufrufe.some(a => a.startsWith('oldSw, oldPort, {})')));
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
