// node --test api/test/dose-netze.test.js — Netze an der Wohnungsdose: Regeln (lib/dose-netze.js),
// Ablauf mit Probe und Rueckweg (lib/dose-netze-ablauf.js) und Umsetzung am UniFi-Port
// (lib/port-soll.js). Die Datenbank ist als Speicher nachgebildet, mit denselben Bedingungen wie
// das SQL in server.js; der Port ist ein echter port_overrides-Eintrag durch unifiPortEintrag.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const r = require('../lib/dose-netze');
const ablauf = require('../lib/dose-netze-ablauf');
const p = require('../lib/port-soll');
const { SperreBelegt } = require('../lib/dose-geraete');

const GAST = 8;
const NETZE = [
  { _id: 'n-mgmt', name: 'Default', purpose: 'corporate' },
  { _id: 'n-haus', name: 'RW13', vlan: 139 },
  { _id: 'n-gast', name: 'Gast', vlan: GAST },
  { _id: 'n-a', name: 'Labor', vlan: 901 },
  { _id: 'n-b', name: 'Kameras', vlan: 902 },
  { _id: 'n-fremd', name: 'Nachbar', vlan: 903 },
  { _id: 'n-wan', name: 'WAN', purpose: 'wan' },
];
const EIGEN = [
  { id: 11, wohnung_id: 5, status: 'deployed', vlan_id: 901, gewuenschter_name: 'Labor', kind: 'subnet', art: 'vlan', antragsteller_email: 'Erika@Beispiel.example', mitnutzer_emails: [] },
  { id: 12, wohnung_id: 5, status: 'deployed', vlan_id: 902, gewuenschter_name: 'Kameras', kind: 'vlan', art: 'vlan', antragsteller_email: 'vermieter@beispiel.example', mitnutzer_emails: ['erika@beispiel.example'] },
];
const ANSCHLUSS = { id: 1, wohnung_id: 5, vlan: 139, switch_name: 'sw', switch_port: '2', port_profile_id: null, dose_fest: false, gastnetz: false };
const BEWOHNER = { email: 'erika@beispiel.example', technik: false };
const TECHNIK = { email: 'technik@beispiel.example', technik: true };
const keinRouteros = () => false;
const kopie = x => JSON.parse(JSON.stringify(x));

// ── Regeln ──

test('waehlbareNetze: nur laufende Netze der Wohnung des Anschlusses', () => {
  const ids = (antraege, mehr = []) => r.waehlbareNetze(ANSCHLUSS, antraege, [GAST, 99, ...mehr]).map(n => n.id);
  assert.deepEqual(ids(EIGEN), ['haus', 11, 12]);
  assert.deepEqual(ids([{ ...EIGEN[0], status: 'approved' }, { ...EIGEN[1], status: 'pending' }]), ['haus']);
  assert.deepEqual(ids([{ ...EIGEN[0], wohnung_id: 6 }]), ['haus'], 'fremde Wohnung (auch als Mitnutzer)');
  assert.deepEqual(ids([{ ...EIGEN[0], wohnung_id: null }]), ['haus']);
  for (const vlan_id of [139, GAST, 99, 1, 0, null, 4095, 'x']) assert.deepEqual(ids([{ ...EIGEN[0], vlan_id }]), ['haus'], `VLAN ${vlan_id}`);
  assert.deepEqual(r.waehlbareNetze({ ...ANSCHLUSS, wohnung_id: null }, [{ ...EIGEN[0], wohnung_id: null }]).length, 1, 'ohne Wohnung nichts');
  const [haus, a, b] = r.waehlbareNetze(ANSCHLUSS, EIGEN);
  assert.deepEqual([haus.vlan, a.name, a.adressen, b.adressen], [139, 'Labor', true, false], 'nur geroutete Netze vergeben Adressen');
});

test('normal/wirksam: hoechstens ein ungetaggtes; weggefallene Netze fuehren zum Hausnetz', () => {
  assert.deepEqual(r.normal({ ungetaggt: 11, getaggt: [12, 'haus', 12, 11] }), { ungetaggt: 11, getaggt: ['haus', 12] });
  for (const x of [null, [], {}, { ungetaggt: 'x', getaggt: [] }, { ungetaggt: 'haus' }, { ungetaggt: 'haus', getaggt: ['11'] }, { ungetaggt: -1, getaggt: [] }, { ungetaggt: [11], getaggt: [] }]) assert.equal(r.normal(x), null);
  const netze = r.waehlbareNetze(ANSCHLUSS, [EIGEN[1]]);   // 11 gibt es nicht mehr
  assert.deepEqual(r.wirksam({ ungetaggt: 11, getaggt: ['haus', 12] }, netze), { ungetaggt: 'haus', getaggt: [12] });
  assert.deepEqual(r.wirksam({ ungetaggt: 'haus', getaggt: [11] }, netze), { ungetaggt: 'haus', getaggt: [] });
  assert.deepEqual(r.wirksam({ ungetaggt: null, getaggt: [11, 12] }, netze), { ungetaggt: null, getaggt: [12] }, '«keines» wird nicht still zum Hausnetz');
  assert.deepEqual(r.wirksam({ ungetaggt: null, getaggt: [11] }, netze), { ungetaggt: 'haus', getaggt: [] }, 'nie ganz ohne Netz');
  assert.deepEqual(r.wirksam(null, netze), r.standard());
  assert.deepEqual(r.wirksam('kaputt', netze), r.standard());
});

test('eingabePruefen: Regeln der Wahl, «keines» an UniFi noch gesperrt', () => {
  const netze = r.waehlbareNetze(ANSCHLUSS, EIGEN);
  const f = (e, o) => r.eingabePruefen(e, netze, o);
  assert.deepEqual(f({ ungetaggt: 'haus', getaggt: [11] }).wahl, { ungetaggt: 'haus', getaggt: [11] });
  assert.equal(f({ getaggt: [11] }).status, 400, 'ungetaggt fehlt: nicht als «keines» lesen');
  assert.equal(f(undefined).status, 400);
  assert.match(f({ ungetaggt: 11, getaggt: [11] }).fehler, /nicht beides/);
  assert.match(f({ ungetaggt: 'haus', getaggt: [99] }).fehler, /gehört nicht zu diesem Anschluss/);
  assert.match(f({ ungetaggt: null, getaggt: [] }).fehler, /Mindestens ein Netz/);
  assert.equal(r.OHNE_UNGETAGGT_UNIFI, false, 'erst nach dem Test an einem freien Port');
  assert.equal(f({ ungetaggt: null, getaggt: ['haus'] }).code, 'ohne_ungetaggt');
  assert.deepEqual(f({ ungetaggt: null, getaggt: ['haus'] }, { ohneUngetaggt: true }).wahl, { ungetaggt: null, getaggt: ['haus'] });
});

test('sperrGrund/ruhtGrund', () => {
  const ros = n => n === 'r9-wohnungen';
  assert.equal(r.sperrGrund(ANSCHLUSS, ros), null);
  assert.equal(r.sperrGrund({ ...ANSCHLUSS, switch_name: 'r9-wohnungen' }, ros).text, 'An dieser Dose noch nicht möglich.');
  assert.equal(r.sperrGrund({ ...ANSCHLUSS, port_profile_id: 'p' }, ros).code, 'fest');
  assert.equal(r.sperrGrund({ ...ANSCHLUSS, vlan: null }, ros).code, 'ohne_hausnetz');
  assert.equal(r.sperrGrund({ ...ANSCHLUSS, switch_port: null }, ros).code, 'ohne_port');
  assert.equal(r.sperrGrund({ ...ANSCHLUSS, dose_fest: true }, ros).text, 'Diese Dose hat die Technik fest eingestellt.');
  assert.equal(r.ruhtGrund({ ...ANSCHLUSS, dose_fest: true }, ros), null, 'fest eingestellt: die gespeicherte Wahl gilt weiter');
});

// ── Port ──

const eintrag = (entry, dose, mehr = {}, netze = NETZE) => {
  const e = kopie(entry);
  const { hinweis } = p.unifiPortEintrag(e, netze, { vlan: 139, gastnetz: false, dose, ...mehr }, GAST);
  return { e, hinweis };
};
const erlaubt = (e, netze = NETZE) => netze.filter(n => n.vlan && !e.excluded_networkconf_ids.includes(n._id) && n._id !== e.native_networkconf_id).map(n => n.vlan);

test('Port: ungetaggt Hausnetz, eigene Netze getaggt – alles andere ausgeschlossen, auch das Vorgabenetz', () => {
  const { e } = eintrag({ port_idx: 2, tagged_vlan_mgmt: 'block_all' }, { ungetaggt: 139, getaggt: [901, 902] });
  assert.equal(e.native_networkconf_id, 'n-haus');
  assert.deepEqual([e.tagged_vlan_mgmt, e.forward], ['custom', 'customize']);
  assert.deepEqual(erlaubt(e), [901, 902]);
  assert.deepEqual(e.excluded_networkconf_ids, ['n-mgmt', 'n-gast', 'n-fremd', 'n-wan']);
  // mit Gastnetz
  assert.deepEqual(erlaubt(eintrag({ port_idx: 2 }, { ungetaggt: 139, getaggt: [901] }, { gastnetz: true }).e), [GAST, 901]);
  // eigenes ungetaggt, Hausnetz getaggt
  const w = eintrag({ port_idx: 2 }, { ungetaggt: 901, getaggt: [139] }).e;
  assert.equal(w.native_networkconf_id, 'n-a');
  assert.deepEqual(erlaubt(w), [139]);
  // nur ein ungetaggtes: block_all
  const nur = eintrag({ port_idx: 2, tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt'] }, { ungetaggt: 139, getaggt: [] }).e;
  assert.deepEqual([nur.tagged_vlan_mgmt, nur.forward, nur.excluded_networkconf_ids], ['block_all', 'native', []]);
});

test('Port: fehlende Netze, Gastnetz ungetaggt und Handarbeit', () => {
  assert.throws(() => eintrag({ port_idx: 2 }, { ungetaggt: 999, getaggt: [] }), /VLAN 999 ist in UniFi nicht angelegt/);
  assert.throws(() => eintrag({ port_idx: 2 }, { ungetaggt: 139, getaggt: [999], streng: true }), /VLAN 999/);
  const weich = eintrag({ port_idx: 2 }, { ungetaggt: 139, getaggt: [901, 999] });
  assert.deepEqual(erlaubt(weich.e), [901]);
  assert.match(weich.hinweis, /VLAN 999 .* nicht getaggt zugelassen/);
  assert.throws(() => eintrag({ port_idx: 2 }, { ungetaggt: GAST, getaggt: [] }), /Gastnetz liegt nie ungetaggt/);
  const hand = { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt'] };
  assert.throws(() => eintrag(hand, { ungetaggt: 139, getaggt: [901], erstmals: true }), e => e.code === 'handarbeit');
  assert.deepEqual(erlaubt(eintrag(hand, { ungetaggt: 139, getaggt: [901] }).e), [901], 'danach ist die Datenbank der Soll-Zustand');
  const gast = { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt', 'n-a', 'n-b', 'n-fremd', 'n-wan'] };
  assert.deepEqual(erlaubt(eintrag(gast, { ungetaggt: 139, getaggt: [901], erstmals: true }, { gastnetz: true }).e), [GAST, 901], 'unser Gast-Tagging ist keine Handarbeit');
});

test('Port: NIE das Vorgabenetz von UniFi', () => {
  // «keines» ist an UniFi gesperrt …
  assert.throws(() => eintrag({ port_idx: 2 }, { ungetaggt: null, getaggt: [901] }), /noch gesperrt/);
  assert.throws(() => eintrag({ port_idx: 2 }, { getaggt: [901] }), /noch gesperrt/, 'fehlende Angabe zaehlt nicht als Hausnetz');
  // … und waere sonst leerer Text (nicht fehlend) mit ausgeschlossenem Vorgabenetz
  const { e } = eintrag({ port_idx: 2, native_networkconf_id: 'n-haus' }, { ungetaggt: null, getaggt: [901], ohneUngetaggtErlaubt: true });
  assert.equal(e.native_networkconf_id, '');
  assert.equal(e.tagged_vlan_mgmt, 'custom');
  assert.ok(e.excluded_networkconf_ids.includes('n-mgmt'));
  assert.throws(() => eintrag({ port_idx: 2 }, { ungetaggt: null, getaggt: [], ohneUngetaggtErlaubt: true }), /Kein Netz/);
  // die Schlusspruefung selbst
  const n = entry => () => p.nieVorgabenetz(entry, NETZE);
  assert.doesNotThrow(n({ native_networkconf_id: 'n-haus' }));
  for (const boese of [{}, { native_networkconf_id: null }, { native_networkconf_id: 'n-mgmt' }, { native_networkconf_id: 'n-weg' }]) assert.throws(n(boese), /Vorgabenetz/, JSON.stringify(boese));
  assert.doesNotThrow(n({ native_networkconf_id: '', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt'] }));
  assert.throws(n({ native_networkconf_id: '', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: [] }), /Vorgabenetz/);
  for (const tagged_vlan_mgmt of ['auto', 'block_all', undefined]) assert.throws(n({ native_networkconf_id: '', tagged_vlan_mgmt, excluded_networkconf_ids: ['n-mgmt'] }), /Vorgabenetz/);
  // leer und fehlend sind verschieden (Vergleich vor dem Schreiben)
  assert.equal(p.netzGleich({}, { native_networkconf_id: '' }), false);
  assert.equal(p.netzGleich({ native_networkconf_id: '' }, { native_networkconf_id: '' }), true);
});

test('Port: jede moegliche Wahl laesst genau die gewaehlten Netze zu, nie fremde und nie das Vorgabenetz', () => {
  const netze = r.waehlbareNetze(ANSCHLUSS, EIGEN);
  let faelle = 0;
  for (const u of ['haus', 11, 12, null]) for (let m = 0; m < 8; m++) for (const gastnetz of [true, false]) {
    const e = r.eingabePruefen({ ungetaggt: u, getaggt: ['haus', 11, 12].filter((_, i) => m & (1 << i)) }, netze);
    if (!e.wahl) continue;
    faelle++;
    const soll = r.vlans(e.wahl, netze);
    const x = eintrag({ port_idx: 2, native_networkconf_id: 'n-fremd', tagged_vlan_mgmt: 'auto' }, soll, { gastnetz }).e;
    assert.equal(NETZE.find(n => n._id === x.native_networkconf_id).vlan, soll.ungetaggt);
    const getaggt = [...soll.getaggt, ...(gastnetz ? [GAST] : [])].sort();
    if (getaggt.length) {
      assert.deepEqual(erlaubt(x).sort(), getaggt);
      assert.ok(x.excluded_networkconf_ids.includes('n-mgmt'));
    } else assert.equal(x.tagged_vlan_mgmt, 'block_all');
  }
  assert.equal(faelle, 24);   // 3 ungetaggte x 4 getaggte Mengen x Gastnetz an/aus
});

// ── Ablauf ──

function welt(mehr = {}) {
  const w = {
    jetzt: 0, zeile: null, anschluss: { ...ANSCHLUSS, ...mehr }, antraege: kopie(EIGEN), auszug: [],
    port: { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'block_all', excluded_networkconf_ids: [], forward: 'native' },
    portFehler: null,        // Funktion (Versuch) -> Fehler | null
    portAufrufe: [], gemeldet: [], spaeter: [], v6: false, betroffen: { reservierungen: 0, portfreigaben: 0 }, limitVoll: false, belegt: false,
  };
  const frist = () => w.jetzt + r.PROBE_MINUTEN * 60;
  const db = {
    laden: async () => (w.anschluss ? kopie({ anschluss: w.anschluss, antraege: w.antraege, auszug: w.auszug,
      zeile: w.zeile && { ...w.zeile, rest_sekunden: w.zeile.bis == null ? null : w.zeile.bis - w.jetzt, naechster_sekunden: w.zeile.naechster == null ? null : w.zeile.naechster - w.jetzt } }) : null),
    schreiben: async (id, { wahl, vorher }) => { w.zeile = { geprueft: w.zeile ? w.zeile.geprueft : null, wahl: kopie(wahl), vorher: vorher ? kopie(vorher) : null, bis: vorher ? frist() : null, rueckweg: false, versuche: 0, naechster: null, letzter_fehler: null, zurueckgestellt_am: null }; },
    wiederherstellen: async (id, wahl, wer) => { if (wahl === null) w.zeile = null; else await db.schreiben(id, { wahl, vorher: null }, wer); },
    fristNeu: async () => { if (w.zeile.vorher && !w.zeile.rueckweg) w.zeile.bis = frist(); },
    bestaetigen: async () => {
      const z = w.zeile;
      if (!z || !z.vorher || z.rueckweg || !(z.bis > w.jetzt)) return false;
      z.vorher = null; z.bis = null; return true;
    },
    rueckwegBeginnen: async (id, sofort) => {
      const z = w.zeile;
      if (!z || !z.vorher || !(sofort || z.rueckweg || z.bis <= w.jetzt)) return false;
      z.wahl = kopie(z.vorher); z.rueckweg = true; return true;
    },
    rueckwegFertig: async () => { Object.assign(w.zeile, { vorher: null, bis: null, rueckweg: false, versuche: 0, naechster: null, letzter_fehler: null, zurueckgestellt_am: w.jetzt }); },
    rueckwegGescheitert: async (id, text) => {
      w.zeile.versuche++; w.zeile.letzter_fehler = text; w.zeile.naechster = w.jetzt + 60 * r.naechsterVersuchMinuten(w.zeile.versuche);
      return w.zeile.versuche;
    },
    rueckwegAufgeben: async () => { if (!w.zeile.rueckweg) return false; await db.rueckwegFertig(); return true; },
    faellige: async () => (w.zeile && w.zeile.vorher && (w.zeile.rueckweg ? w.zeile.naechster == null || w.zeile.naechster <= w.jetzt : w.zeile.bis <= w.jetzt) ? [1] : []),
    dosenMit: async (id) => (w.zeile && (r.enthaelt(w.zeile.wahl, id) || r.enthaelt(w.zeile.vorher, id)) ? [{ id: 1, ...w.zeile }] : []),
    nachWegfall: async (id, { wahl, vorher }) => { w.zeile.wahl = kopie(wahl); w.zeile.vorher = vorher; if (!vorher) { w.zeile.bis = null; w.zeile.rueckweg = false; } },
    v6Aktiv: async () => w.v6,
    betroffen: async () => w.betroffen,
  };
  w.d = {
    db,
    // wie server.js portFreigabeNachziehen + doseSoll: liest den Stand der Datenbank
    port: async (id, wahl) => {
      w.portAufrufe.push(wahl);
      const f = w.portFehler && w.portFehler(w.portAufrufe.length);
      if (f && !f.schreibenUnklar) throw f;
      const netze = r.waehlbareNetze(w.anschluss, w.antraege, [GAST]);
      const dose = w.zeile ? { ...r.vlans(r.wirksam(w.zeile.wahl, netze), netze), ...wahl, erstmals: w.zeile.geprueft !== w.anschluss.switch_port } : undefined;
      const e = kopie(w.port);
      p.unifiPortEintrag(e, NETZE, p.portOptionen(w.anschluss, [], dose), GAST);
      if (w.zeile) w.zeile.geprueft = w.anschluss.switch_port;
      if (!(f && f.verloren)) w.port = e;
      if (f) throw f;
      return { ok: true };
    },
    sperre: async (id, fn) => { if (w.belegt) throw new SperreBelegt('x'); assert.ok(!w.drin, 'nicht verschachtelt'); w.drin = true; try { return await fn(); } finally { w.drin = false; } },
    spaeter: id => w.spaeter.push(id),
    istRouteros: n => n === 'r9-wohnungen', vergebeneVlans: [GAST],
    limit: () => !w.limitVoll, melden: async t => { w.gemeldet.push(t); },
    log: { log() {}, warn() {}, error() {} },
  };
  return w;
}
const setzen = (w, body, wer = BEWOHNER) => ablauf.setzen(w.d, wer, 1, body);
const unklar = (mehr = {}) => Object.assign(new Error('timeout'), { schreibenUnklar: true }, mehr);
const nativ = w => w.port.native_networkconf_id;
const wechseln = async w => {
  const [s, a] = await setzen(w, { ungetaggt: 11, getaggt: ['haus'], wechsel_ok: true });
  assert.equal(s, 200, JSON.stringify(a)); return a;
};

test('ansehen: Vorgabe ohne Zeile, Abschnitt erst mit eigenem Netz', async () => {
  const w = welt({ gastnetz: true });
  const [s, a] = await ablauf.ansehen(w.d, BEWOHNER, 1);
  assert.equal(s, 200);
  assert.deepEqual([a.anzeigen, a.aenderbar, a.gastnetz, a.probe, a.ohne_ungetaggt_moeglich], [true, true, true, null, false]);
  assert.deepEqual(a.netze.map(n => [n.id, n.lage]), [['haus', 'ungetaggt'], [11, 'aus'], [12, 'aus']]);
  w.antraege = [];
  assert.equal((await ablauf.ansehen(w.d, BEWOHNER, 1))[1].anzeigen, false, 'das Gastnetz zaehlt nicht');
  const ros = welt({ switch_name: 'r9-wohnungen' });
  const c = (await ablauf.ansehen(ros.d, BEWOHNER, 1))[1];
  assert.deepEqual([c.aenderbar, c.grund, c.netze[0].lage], [false, 'An dieser Dose noch nicht möglich.', null]);
  w.anschluss = null;
  assert.equal((await ablauf.ansehen(w.d, BEWOHNER, 1))[0], 404);
});

test('getaggt zuschalten gilt sofort, ohne Probe', async () => {
  const w = welt();
  const [s, a] = await setzen(w, { ungetaggt: 'haus', getaggt: [11] });
  assert.equal(s, 200);
  assert.equal(a.probe, null);
  assert.deepEqual(a.netze.map(n => n.lage), ['ungetaggt', 'getaggt', 'aus']);
  assert.deepEqual([nativ(w), erlaubt(w.port)], ['n-haus', [901]]);
  assert.deepEqual(w.portAufrufe[0], { streng: true });
  await setzen(w, { ungetaggt: 'haus', getaggt: [11] });
  assert.equal(w.portAufrufe.length, 1, 'unveraendert: Port nicht anfassen');
  await setzen(w, { ungetaggt: 'haus', getaggt: [] });
  assert.equal(w.port.tagged_vlan_mgmt, 'block_all');
});

test('Wechsel des ungetaggten Netzes: zuerst Warnung mit Betroffenen, dann Probe, dann bestaetigen', async () => {
  const w = welt(); w.betroffen = { reservierungen: 2, portfreigaben: 1 };
  const [s, a] = await setzen(w, { ungetaggt: 11, getaggt: ['haus'] });
  assert.equal(s, 409);
  assert.deepEqual([a.code, a.betroffen, a.frist_minuten], ['wechsel_bestaetigen', { reservierungen: 2, portfreigaben: 1 }, 5]);
  assert.match(a.error, /wechseln ins Netz «Labor».*Feste Adressen und Freigaben im Hausnetz.*innert 5 Minuten/s);
  assert.equal(w.zeile, null); assert.equal(w.portAufrufe.length, 0, 'noch nichts geaendert');
  const b = await wechseln(w);
  assert.deepEqual(b.probe, { rest_sekunden: 300, rueckweg: false });
  assert.equal(nativ(w), 'n-a');
  // waehrend der Probe keine weitere Aenderung
  assert.equal((await setzen(w, { ungetaggt: 'haus', getaggt: [] }))[1].code, 'probe_laeuft');
  w.jetzt = 299;
  const [s2, c] = await ablauf.bestaetigen(w.d, BEWOHNER, 1);
  assert.equal(s2, 200); assert.equal(c.probe, null);
  w.jetzt = 10000; await ablauf.faelligeZurueck(w.d);
  assert.equal(nativ(w), 'n-a', 'bestaetigt bleibt');
});

test('ohne Bestaetigung stellt der Server zurueck, auch nach einem Neustart', async () => {
  const w = welt();
  await setzen(w, { ungetaggt: 'haus', getaggt: [12] });
  await wechseln(w);
  w.jetzt = 299; await ablauf.faelligeZurueck(w.d);
  assert.equal(nativ(w), 'n-a');
  w.jetzt = 300;
  assert.equal((await ablauf.bestaetigen(w.d, BEWOHNER, 1))[0], 409, 'genau ab Ablauf nicht mehr bestaetigbar');
  await ablauf.faelligeZurueck(w.d);   // alles steht in der Datenbank, nichts im Speicher
  assert.deepEqual([nativ(w), erlaubt(w.port)], ['n-haus', [902]], 'ganz der Stand davor');
  const [, a] = await ablauf.ansehen(w.d, BEWOHNER, 1);
  assert.equal(a.probe, null); assert.equal(a.zurueckgestellt_am, 300);
  assert.deepEqual(w.gemeldet, []);
});

test('Rueckweg scheitert: Meldung an die Technik, zuerst jede Minute neuer Versuch, nicht mehr bestaetigbar', async () => {
  const w = welt(); await wechseln(w);
  w.jetzt = 300; w.portFehler = () => unklar({ verloren: true });
  for (const t of [300, 330, 360, 420]) { w.jetzt = t; await ablauf.faelligeZurueck(w.d); }
  await new Promise(x => setImmediate(x));
  assert.equal(w.gemeldet.length, 1);
  assert.equal(w.zeile.versuche, 3);
  assert.deepEqual((await ablauf.ansehen(w.d, BEWOHNER, 1))[1].probe, { rest_sekunden: 0, rueckweg: true });
  assert.equal((await ablauf.bestaetigen(w.d, BEWOHNER, 1))[0], 409);
  w.jetzt = 480; w.portFehler = null; await ablauf.faelligeZurueck(w.d);
  assert.equal(nativ(w), 'n-haus'); assert.equal(w.zeile.vorher, null);
});

test('Rueckweg haengt: seltener versuchen, zweite Meldung, die Technik sieht den Grund und kann beenden', async () => {
  assert.deepEqual([1, 4, 5, 9, 10, 99].map(r.naechsterVersuchMinuten), [1, 1, 5, 5, 30, 30]);
  const w = welt(); await wechseln(w); w.portFehler = () => unklar({ verloren: true });
  for (w.jetzt = 300; w.jetzt < 300 + 4 * 3600; w.jetzt += 60) await ablauf.faelligeZurueck(w.d);
  await new Promise(x => setImmediate(x));
  assert.ok(w.zeile.versuche >= 15 && w.zeile.versuche <= 18, `${w.zeile.versuche} statt 240 Versuche in 4 Stunden`);
  assert.equal(w.gemeldet.length, 2); assert.match(w.gemeldet[1], /alle 30 Minuten/);
  const t = (await ablauf.ansehen(w.d, TECHNIK, 1))[1].probe;
  assert.deepEqual([t.fehler, t.versuche, t.soll], ['timeout', w.zeile.versuche, 'ungetaggt «Hausnetz» (VLAN 139), getaggt keines']);
  assert.deepEqual((await ablauf.ansehen(w.d, BEWOHNER, 1))[1].probe, { rest_sekunden: 0, rueckweg: true }, 'Bewohner ohne Rohtext');
  // beenden: nur Technik, nur nach Bestaetigung, ohne den Port anzufassen
  const n = w.portAufrufe.length, auf = (wer, body) => ablauf.aufgeben(w.d, wer, 1, body);
  assert.equal((await auf(BEWOHNER, { port_geprueft: true }))[0], 403);
  const [s, a] = await auf(TECHNIK, {});
  assert.deepEqual([s, a.code], [409, 'port_pruefen']); assert.match(a.error, /ungetaggt «Hausnetz» \(VLAN 139\)/);
  assert.ok(w.zeile.rueckweg);
  assert.deepEqual([(await auf(TECHNIK, { port_geprueft: true }))[0], w.portAufrufe.length], [200, n]);
  assert.deepEqual([w.zeile.wahl, w.zeile.vorher, w.zeile.rueckweg], [r.standard(), null, false], 'der Abgleich kennt den Soll-Zustand weiter');
  assert.deepEqual(w.spaeter, [1], 'danach ein Abgleich mit dem Soll-Zustand');
  assert.equal((await auf(TECHNIK, { port_geprueft: true }))[1].code, 'kein_rueckweg');
  w.portFehler = null;
  assert.equal((await setzen(w, { ungetaggt: 'haus', getaggt: [11] }))[0], 200, 'danach wieder frei');
  // laufende Probe laesst sich so nicht beenden
  const x = welt(); await wechseln(x);
  assert.equal((await ablauf.aufgeben(x.d, TECHNIK, 1, { port_geprueft: true }))[1].code, 'kein_rueckweg');
});

test('Infrastruktur kommt nie als eigenes Netz an eine Dose: nach Nummer und nach Art in UniFi', async () => {
  for (const vlan_id of [2, 4, 5, 6, 7, 20, 90, 91, 92, 100]) assert.equal(r.waehlbareNetze(ANSCHLUSS, [{ ...EIGEN[0], vlan_id }]).length, 1, `VLAN ${vlan_id}`);
  assert.deepEqual([901, 1301, 101, 139, 8].map(v => r.istReserviert(v, [139, 8])), [false, false, false, true, true]);
  const netze = NETZE.map(n => (n.vlan === 901 ? { ...n, purpose: 'corporate' } : n));
  const eigene = [901, 902];
  for (const d of [{ ungetaggt: 901, getaggt: [] }, { ungetaggt: 139, getaggt: [901] }]) assert.throws(() => eintrag({ port_idx: 2 }, { ...d, eigene }, {}, netze), e => e.code === 'netz_gesperrt');
  const vlanOnly = NETZE.map(n => (n.vlan === 901 ? { ...n, purpose: 'vlan-only' } : n.vlan === 139 ? { ...n, purpose: 'corporate' } : n));
  assert.deepEqual(erlaubt(eintrag({ port_idx: 2 }, { ungetaggt: 139, getaggt: [901], eigene }, {}, vlanOnly).e), [901], 'das Hausnetz selbst ist Infrastruktur und bleibt erlaubt');
  assert.deepEqual(r.vlans({ ungetaggt: 11, getaggt: ['haus'] }, r.waehlbareNetze(ANSCHLUSS, EIGEN)).eigene, eigene);
  const w = welt(); w.portFehler = () => new p.NetzGesperrt('VLAN 901 ist Infrastruktur');
  const [s, a] = await setzen(w, { ungetaggt: 'haus', getaggt: [11] });
  assert.equal(s, 409); assert.doesNotMatch(a.error, /901|Infrastruktur/); assert.equal(w.zeile, null);
});

test('erste Wahl an einer Dose mit Gastnetz, wenn seither UniFi-Netze dazukamen', () => {
  const id = (zeit, n) => zeit.toString(16).padStart(8, '0') + String(n).padStart(16, '0');
  const alt = 0x65000000, neu = 0x66000000;
  const N = { mgmt: id(alt, 1), haus: id(alt, 2), gast: id(alt, 3), a: id(alt + 9, 4), dazu: id(neu, 5), wan: id(alt, 6) };
  const netze = [{ _id: N.mgmt, purpose: 'corporate' }, { _id: N.haus, vlan: 139 }, { _id: N.gast, vlan: GAST }, { _id: N.a, vlan: 901 }, { _id: N.dazu, vlan: 904 }, { _id: N.wan, purpose: 'wan' }];
  const port = aus => ({ port_idx: 2, native_networkconf_id: N.haus, tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: aus });
  const dose = { ungetaggt: 139, getaggt: [901], erstmals: true };
  const f = (aus, gastnetz = true, liste = netze) => () => eintrag(port(aus), dose, { gastnetz }, liste);
  assert.deepEqual(erlaubt(f([N.mgmt, N.a, N.wan])().e, netze), [GAST, 901]);
  const hand = e => e.code === 'handarbeit';
  assert.throws(f([N.mgmt, N.dazu, N.wan]), e => hand(e) && /einmal speichern/.test(e.message), 'aelteres Netz zugelassen: Handarbeit');
  assert.throws(f([N.mgmt, N.a, N.wan], false), hand, 'ohne Gastnetz');
  assert.throws(f([N.mgmt, N.a, N.gast, N.wan]), hand, 'Gastnetz nicht zugelassen');
  assert.throws(f([]), hand); assert.throws(f([N.mgmt, 'keine-hex-id', N.a]), hand, 'Alter nicht lesbar');
});

test('zurueck im haengenden Rueckweg: Klicks der Bewohner aendern weder Takt noch Meldungen', async () => {
  const w = welt(); await wechseln(w); w.portFehler = () => unklar({ verloren: true });
  assert.equal((await ablauf.zurueck(w.d, BEWOHNER, 1))[0], 502, 'der erste Klick stellt zurueck');
  await new Promise(x => setImmediate(x));
  const n = w.portAufrufe.length, stand = kopie(w.zeile);
  for (let i = 0; i < 20; i++) { const [s, a] = await ablauf.zurueck(w.d, BEWOHNER, 1); assert.deepEqual([s, a.code], [409, 'rueckweg_laeuft']); }
  await new Promise(x => setImmediate(x));
  assert.deepEqual([w.portAufrufe.length, w.zeile, w.gemeldet.length], [n, stand, 1]);
  w.portFehler = null;
  assert.equal((await ablauf.zurueck(w.d, TECHNIK, 1))[0], 200, 'die Technik darf sofort versuchen');
  assert.equal(nativ(w), 'n-haus');
});

test('Auszug: feste Dose bleibt, ruhende Wahl ohne Eingriff am Port', async () => {
  const w = welt(); await wechseln(w); await ablauf.bestaetigen(w.d, BEWOHNER, 1);
  const n = w.portAufrufe.length;
  w.anschluss.dose_fest = true;
  assert.deepEqual(await ablauf.netzEntfernen(w.d, 11, { auszug: true }), []);
  assert.deepEqual([w.zeile.wahl.ungetaggt, w.portAufrufe.length], [11, n]);
  w.anschluss.dose_fest = false; w.anschluss.switch_name = 'r9-wohnungen';
  await ablauf.netzEntfernen(w.d, 11, { auszug: true });
  assert.deepEqual([w.zeile.wahl, w.portAufrufe.length], [r.standard(), n]);
  const x = welt(); await wechseln(x); await ablauf.bestaetigen(x.d, BEWOHNER, 1);
  await ablauf.netzEntfernen(x.d, 11, { auszug: true });
  assert.equal(nativ(x), 'n-haus');
});

test('Mieterwechsel: die Technik sieht den Stand je Netz, Bewohner nie', async () => {
  const w = welt(); w.auszug = [{ antrag_id: 11, stand: 'nie', fehlt_seit: null }];
  const t = (await ablauf.ansehen(w.d, TECHNIK, 1))[1].netze;
  assert.deepEqual(t.map(n => n.auszug && n.auszug.stand), [undefined, 'nie', null]);
  assert.doesNotMatch(JSON.stringify((await ablauf.ansehen(w.d, BEWOHNER, 1))[1]), /auszug/);
});

test('Auszug: wie das Netz anlag', async () => {
  const weg = async (w, id) => { const war = []; await ablauf.netzEntfernen(w.d, id, { auszug: true, war }); return war; };
  const w = welt(); await wechseln(w); await ablauf.bestaetigen(w.d, BEWOHNER, 1); assert.deepEqual(await weg(w, 11), ['ungetaggt']);
  const x = welt(); await setzen(x, { ungetaggt: 'haus', getaggt: [11] }); assert.deepEqual(await weg(x, 11), ['getaggt']);
  const y = welt(); await setzen(y, { ungetaggt: 'haus', getaggt: [11] }); y.anschluss.switch_name = 'r9-wohnungen'; assert.deepEqual(await weg(y, 11), ['ruht']);
  // laufender Wechsel weg von 11: es liegt schon nicht mehr an
  const z = welt(); await wechseln(z); await ablauf.bestaetigen(z.d, BEWOHNER, 1); await setzen(z, { ungetaggt: 12, getaggt: [], wechsel_ok: true });
  assert.deepEqual(await weg(z, 11), ['ruht']);
});

test('IPv6-/60: Hausnetz muss an der Dose liegen, auch nach einem Zurueckstellen', async () => {
  const geht = w => ablauf.hausnetzLiegtAn(w.d, 1);
  const w = welt(); assert.equal(await geht(w), true, 'ohne Wahl');
  await setzen(w, { ungetaggt: 11, getaggt: ['haus'], wechsel_ok: true }); assert.equal(await geht(w), true, 'getaggt genuegt');
  const x = welt(); await setzen(x, { ungetaggt: 11, getaggt: [], wechsel_ok: true }); assert.equal(await geht(x), false);
  await ablauf.bestaetigen(x.d, BEWOHNER, 1); assert.equal(await geht(x), false);
  await setzen(x, { ungetaggt: 'haus', getaggt: [], wechsel_ok: true });
  assert.equal(await geht(x), false, 'ohne Bestaetigung fiele das Hausnetz wieder weg');
  await ablauf.bestaetigen(x.d, BEWOHNER, 1); assert.equal(await geht(x), true);
  const y = welt(); await setzen(y, { ungetaggt: 11, getaggt: [], wechsel_ok: true }); y.anschluss.switch_name = 'r9-wohnungen';
  assert.equal(await geht(y), true, 'ruhende Wahl');
});

test('zurueck: waehrend der Probe sofort; sonst Hausnetz ohne Probe', async () => {
  const w = welt(); await wechseln(w); w.jetzt = 10;
  assert.equal((await ablauf.zurueck(w.d, BEWOHNER, 1))[0], 200);
  assert.equal(nativ(w), 'n-haus'); assert.equal(w.zeile.vorher, null);
  await wechseln(w); await ablauf.bestaetigen(w.d, BEWOHNER, 1);
  const [s, a] = await ablauf.zurueck(w.d, BEWOHNER, 1);
  assert.equal(s, 200); assert.equal(a.probe, null);
  assert.deepEqual(a.netze.map(n => n.lage), ['ungetaggt', 'aus', 'aus']);
  assert.equal(nativ(w), 'n-haus');
  const n = w.portAufrufe.length;
  await ablauf.zurueck(w.d, BEWOHNER, 1);
  assert.equal(w.portAufrufe.length, n, 'schon im Hausnetz');
});

test('Port lehnt ab, bevor er schreibt: Datenbank wie vorher, klarer Text', async () => {
  for (const [code, text] of [['port_geschuetzt', /Gerät der Genossenschaft/], ['handarbeit', /von Hand eingestellt/]]) {
    const w = welt(); w.portFehler = () => Object.assign(new Error('Einzelheiten fuer die Technik'), { code });
    const [s, a] = await setzen(w, { ungetaggt: 11, getaggt: [], wechsel_ok: true });
    assert.equal(s, 409); assert.match(a.error, text); assert.doesNotMatch(a.error, /Einzelheiten/);
    assert.equal(w.zeile, null, 'keine Zeile, keine Probe');
    assert.match((await setzen(w, { ungetaggt: 'haus', getaggt: [11] }, TECHNIK))[1].error, /Einzelheiten/);
  }
  // echte Handarbeit am Port
  const h = welt(); h.port = { port_idx: 2, native_networkconf_id: 'n-haus', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n-mgmt'] };
  const vorher = kopie(h.port);
  assert.equal((await setzen(h, { ungetaggt: 'haus', getaggt: [11] }))[1].code, 'handarbeit');
  assert.deepEqual(h.port, vorher);
  // ein Abgleich (Reservierung), der zwischen Datenbank und Port der ersten Wahl laeuft, ueberschreibt sie auch nicht
  await h.d.db.schreiben(1, { wahl: { ungetaggt: 'haus', getaggt: [11] }, vorher: null });
  await assert.rejects(h.d.port(1, {}), e => e.code === 'handarbeit');
  assert.deepEqual(h.port, vorher);
  // ohne Handarbeit darf er zuerst schreiben, die erste Wahl gelingt trotzdem
  const g = welt(); await g.d.db.schreiben(1, { wahl: { ungetaggt: 'haus', getaggt: [11] }, vorher: null });
  await g.d.port(1, {}); await g.d.port(1, { streng: true });
  assert.deepEqual(erlaubt(g.port), [901]);
});

test('Switch antwortet nicht, hat aber vielleicht geschrieben: der alte Stand wird wieder geschrieben', async () => {
  const w = welt(); w.portFehler = n => (n === 1 ? unklar() : null);   // angenommen, Antwort verloren
  const [s, a] = await setzen(w, { ungetaggt: 11, getaggt: [], wechsel_ok: true });
  assert.equal(s, 502); assert.match(a.error, /eingestellt wie vorher/); assert.doesNotMatch(a.error, /timeout/);
  assert.equal(nativ(w), 'n-haus');
  assert.deepEqual([w.zeile.wahl, w.zeile.vorher], [r.standard(), null], 'Zeile bleibt, damit der Abgleich den Port kennt');
  // auch das Zurueckschreiben scheitert: spaeter nochmals, ehrliche Antwort
  const x = welt(); x.portFehler = () => unklar();
  const [, b] = await setzen(x, { ungetaggt: 11, getaggt: [], wechsel_ok: true });
  assert.match(b.error, /sobald er wieder antwortet/);
  assert.deepEqual(x.spaeter, [1]);
});

test('abgelehnt ohne Aenderung: Sperren, Begrenzung, IPv6-Praefix, fremde und fehlende Netze, «keines»', async () => {
  const nichts = async (w, body, status, was, wer) => {
    const [s, a] = await setzen(w, body, wer);
    assert.equal(s, status, JSON.stringify(a)); assert.match(a.error, was);
    assert.equal(w.zeile, null); assert.equal(w.portAufrufe.length, 0);
  };
  const g = { ungetaggt: 'haus', getaggt: [11] };
  await nichts(welt({ switch_name: 'r9-wohnungen' }), g, 409, /noch nicht möglich/);
  await nichts(welt({ switch_name: 'r9-wohnungen' }), g, 409, /noch nicht möglich/, TECHNIK);
  await nichts(welt({ port_profile_id: 'x' }), g, 409, /fest eingestellt/);
  await nichts(welt({ dose_fest: true }), g, 409, /fest eingestellt/, TECHNIK);
  const voll = welt(); voll.limitVoll = true;
  await nichts(voll, g, 429, /Zu viele/);
  const belegt = welt(); belegt.belegt = true;
  await nichts(belegt, g, 409, /gerade etwas geändert/);
  await nichts(welt(), { ungetaggt: 'haus', getaggt: [77] }, 409, /gehört nicht/);
  await nichts(welt(), { ungetaggt: null, getaggt: [11], wechsel_ok: true }, 409, /noch nicht möglich/);
  await nichts(welt(), { ungetaggt: null, getaggt: [] }, 409, /Mindestens ein Netz/);
  const leer = welt(); leer.antraege = [];
  await nichts(leer, { ungetaggt: 'haus', getaggt: [] }, 409, /kein eigenes Netz/);
  const v6 = welt(); v6.v6 = true;
  await nichts(v6, { ungetaggt: 11, getaggt: [], wechsel_ok: true }, 409, /IPv6-Präfix/);
  assert.equal((await setzen(v6, { ungetaggt: 11, getaggt: ['haus'], wechsel_ok: true }))[0], 200, 'Hausnetz getaggt genuegt');
  const ohne = welt(); ohne.anschluss = null;
  assert.equal((await setzen(ohne, g))[0], 404);
});

test('Netz wird abgebaut: zuerst die Dose, bei Fehler darf UniFi es nicht loeschen', async () => {
  const w = welt(); await wechseln(w); await ablauf.bestaetigen(w.d, BEWOHNER, 1);
  assert.deepEqual(await ablauf.netzEntfernen(w.d, 12), [], 'nicht an der Dose');
  assert.equal(w.portAufrufe.length, 1);
  assert.deepEqual(await ablauf.netzEntfernen(w.d, 11), []);
  assert.equal(nativ(w), 'n-haus'); assert.deepEqual(w.zeile.wahl, r.standard());
  // waehrend der Probe: die Probe ist damit erledigt
  const x = welt(); await wechseln(x);
  await ablauf.netzEntfernen(x.d, 11);
  assert.deepEqual([nativ(x), x.zeile.vorher], ['n-haus', null]);
  // Probe weg von 11 nach 12, 11 wird abgebaut: Rueckweg fuehrt jetzt ins Hausnetz
  const y = welt(); await wechseln(y); await ablauf.bestaetigen(y.d, BEWOHNER, 1);
  assert.equal((await setzen(y, { ungetaggt: 12, getaggt: [], wechsel_ok: true }))[0], 200);
  await ablauf.netzEntfernen(y.d, 11);
  assert.deepEqual(y.zeile.vorher, r.standard());
  y.jetzt = 1000; await ablauf.faelligeZurueck(y.d);
  assert.equal(nativ(y), 'n-haus');
  // Switch weg
  const z = welt(); await wechseln(z); z.portFehler = () => unklar({ verloren: true });
  assert.deepEqual(await ablauf.netzEntfernen(z.d, 11), [1]);
  assert.deepEqual(z.spaeter, [1]);
});

test('nur eigene Netze: fremde unsichtbar und nicht waehlbar, die Technik darf alle', async () => {
  const w = welt();
  w.antraege[1].mitnutzer_emails = null;   // «Kameras» gehoert jetzt nur noch der Vermieterschaft
  const text = async wer => JSON.stringify((await ablauf.ansehen(w.d, wer, 1))[1]);
  assert.doesNotMatch(await text(BEWOHNER), /Kameras|902|"id":12/);
  assert.match(await text(TECHNIK), /Kameras/);
  assert.doesNotMatch(await text(TECHNIK) + await text(BEWOHNER), /beispiel\.example/, 'keine Adressen in der Antwort');
  const fremd = await setzen(w, { ungetaggt: 'haus', getaggt: [12] });
  const unbekannt = await setzen(w, { ungetaggt: 'haus', getaggt: [77] });
  assert.deepEqual(fremd, unbekannt, 'nicht unterscheidbar von einem Netz, das es nicht gibt');
  assert.equal(fremd[0], 409); assert.equal(w.zeile, null);
  // nur fremde Netze: kein Abschnitt
  const n = welt(); for (const a of n.antraege) { a.antragsteller_email = 'x@y.example'; a.mitnutzer_emails = []; }
  assert.equal((await ablauf.ansehen(n.d, BEWOHNER, 1))[1].anzeigen, false);
  assert.match((await setzen(n, { ungetaggt: 'haus', getaggt: [11] }))[1].error, /kein eigenes Netz/);
  for (const email of ['', null, undefined]) assert.equal(r.istBeteiligt({ antragsteller_email: '', mitnutzer_emails: [null] }, email), false);
});

test('fremdes Netz, das schon an der Dose liegt: bleibt, ohne Namen, nur belassen oder wegnehmen', async () => {
  const w = welt(); w.antraege[1].mitnutzer_emails = [];
  assert.equal((await setzen(w, { ungetaggt: 'haus', getaggt: [12] }, TECHNIK))[0], 200);
  const [, a] = await ablauf.ansehen(w.d, BEWOHNER, 1);
  assert.deepEqual(a.netze[2], { id: 12, art: 'fremd', name: 'Ein weiteres Netz', vlan: null, lage: 'getaggt' });
  assert.doesNotMatch(JSON.stringify(a), /Kameras|902/);
  // eigenes dazu, fremdes belassen
  assert.equal((await setzen(w, { ungetaggt: 'haus', getaggt: [11, 12] }))[0], 200);
  assert.deepEqual(erlaubt(w.port), [901, 902]);
  // fremdes ungetaggt nehmen: nein, auch keine Warnung mit Namen
  const [s, b] = await setzen(w, { ungetaggt: 12, getaggt: ['haus', 11] });
  assert.equal(s, 409); assert.equal(b.code, undefined); assert.doesNotMatch(b.error, /Kameras/);
  // wegnehmen: ja, danach nicht mehr waehlbar
  assert.equal((await setzen(w, { ungetaggt: 'haus', getaggt: [11] }))[0], 200);
  assert.equal((await setzen(w, { ungetaggt: 'haus', getaggt: [11, 12] }))[0], 409);
  assert.deepEqual(erlaubt(w.port), [901]);
  // Mitnutzer entfernt: das gesetzte Netz bleibt beim Abgleich
  const m = welt(); await setzen(m, { ungetaggt: 'haus', getaggt: [12] });
  m.antraege[1].mitnutzer_emails = []; await m.d.port(1, {});
  assert.deepEqual(erlaubt(m.port), [902]);
});

test('Texte in der Sie-Form', () => {
  const alles = ['dose-netze.js', 'dose-netze-ablauf.js'].map(f => fs.readFileSync(path.join(__dirname, '..', 'lib', f), 'utf8')).join('\n');
  assert.doesNotMatch(alles, /\b(du|dein|deine|deinen|deiner|dir|dich)\b/i);
});

// ── server.js (Quelltext) ──
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const stueck = (von, bis = '\n}\n') => { const a = src.indexOf(von); assert.ok(a > 0, von); return src.slice(a, src.indexOf(bis, a)); };

test('server.js: Abbau nimmt das Netz zuerst von den Dosen und loescht es in UniFi nur, wenn das gelang', () => {
  const f = stueck('async function runDeprovisioningJetzt(');
  assert.ok(f.indexOf('doseNetzeAblauf.netzEntfernen(') < f.indexOf('unifiDeleteNetwork('));
  assert.match(f, /if \(v\.unifi_network_id && dosenOffen\) \{[\s\S]*\} else if \(v\.unifi_network_id\) \{[\s\S]*unifiDeleteNetwork\(/);
  assert.match(f, /unifiGet\('stat\/device'\), unifiGet\('rest\/portconf'\)\]\);[\s\S]*if \(ports\.length\) throw[^\n]*\n\s+await unifiDeleteNetwork\(/, 'am Switch nachgesehen');
  const geraete = [{ name: 'A ', port_overrides: [{ port_idx: 2, native_networkconf_id: 'n-a' }, { port_idx: 3, native_networkconf_id: 'n-haus' }] }, { name: 'B' }];
  assert.deepEqual(p.portsMitNativ(geraete, 'n-a'), ['A Port 2']);
  assert.deepEqual(p.portsMitNativ(geraete, 'n-b'), []);
  const profile = [{ _id: 'p1', name: 'Labor', native_networkconf_id: 'n-b' }, { _id: 'p2', name: 'leer' }];
  assert.deepEqual(p.portsMitNativ(geraete, 'n-b', profile), ['Port-Profil «Labor»']);
  assert.deepEqual(p.portsMitNativ(geraete, undefined, profile), []);
  assert.match(f, /catch \(err\) \{ dosenOffen = -1;/, 'nicht pruefbar zaehlt als offen');
  assert.match(stueck('async function runDeprovisioning('), /doseNetzImAbbau\.add\(v\.id\)[\s\S]*finally \{ doseNetzImAbbau\.delete/);
  assert.equal([...src.matchAll(/unifiDeleteNetwork\(/g)].length, 2, 'nur ein Weg loescht Netze in UniFi');
});

test('server.js: Bewohner sehen nie Rohtext, /60 nur mit Hausnetz an der Dose', () => {
  let wege = 0;
  for (const m of src.matchAll(/^app\.(get|put|post|delete)\('\/api\/isp\/subscribers\/me[^\n]*\n/gm)) {
    wege++;
    assert.doesNotMatch(src.slice(m.index, src.indexOf('\n});\n', m.index)), /error: (err|e)\.message/, m[0]);
  }
  assert.ok(wege >= 9, `${wege}`);
  assert.match(stueck('async function reservierungAnlegen('), /return \[500, \{ error: technik \? err\.message : fehlerFuerClient\(err,/);
  const v = stueck('async function v6cVergeben(');
  assert.match(v, /v6cExklusiv\(\(\) => doseGeraete\.mitSperreInnen\(pool, doseGeraete\.doseNetzeSchluessel\(sid\), async \(\) => \{\s+if \(!await doseNetzeAblauf\.hausnetzLiegtAn\(/);
  assert.ok(v.indexOf('hausnetzLiegtAn(') < v.indexOf('pool.connect()'));
});

test('server.js: Rechte, Takt, Nachziehen', () => {
  const weg = stueck('function doseNetzeWeg(');
  assert.match(weg, /if \(technik && !ispIsAdmin\(req\)\) return res\.status\(403\)/);
  assert.match(stueck('async function doseNetzGeaendert('), /if \(!laeuftNoch\) \{ await doseNetzeAblauf\.netzEntfernen\(/);
  assert.match(src, /doseNetzGeaendert\(id, updated\.status === 'deployed'\)/);
  assert.match(weg, /if \(!technik && !await wohnAnschluss\(req, id\)\) return res\.status\(403\)/);
  assert.doesNotMatch(weg, /err\.message \}/, 'kein Rohtext');
  assert.match(src, /setTimeout\(doseNetzeTakt, 15 \* 1000\);\s+activeIntervals\.push\(setInterval\(doseNetzeTakt, 60 \* 1000\)\)/);
  assert.match(stueck('async function gastnetzPortsNachziehen('), /gastnetz OR EXISTS \(SELECT 1 FROM isp_dose_netze/);
  assert.match(stueck('async function unifiSetPortConfigJetzt('), /catch \(e\) \{ e\.schreibenUnklar = true; throw e; \}/);
  const jetzt = stueck('async function unifiSetPortConfigJetzt(');
  assert.ok(jetzt.indexOf('unifiPortEintrag(') < jetzt.indexOf('await dose.geprueft()') && jetzt.indexOf('await dose.geprueft()') < jetzt.indexOf("unifiCall('PUT'"));
  assert.match(stueck('async function doseSoll('), /erstmals: zeile\.geprueft_port !== port/);
  assert.match(stueck('async function doseSoll('), /ruhtGrund\(anschluss, routerosLib\.istRouterosSwitch\)\) return undefined/, 'CRS309 und Port-Profil: Wahl ruht');
});

test('server.js: VLAN-Nummer vergeben – reserviert abgelehnt, UniFi nicht erreichbar wird gesagt', () => {
  const f = stueck("app.put('/api/isp/vlan-requests/:id'", '\n});\n');
  assert.ok(f.indexOf('doseNetze.istReserviert(b.vlan_id') > 0 && f.indexOf('doseNetze.istReserviert(b.vlan_id') < f.indexOf("unifiGet('rest/networkconf'"));
  assert.match(f, /vlanHinweis = `UniFi war nicht erreichbar/);
  assert.equal([...f.matchAll(/\.\.\.hinweis\(\) \}\)\)/g)].length, 3);
  assert.match(stueck('function antragNetz('), /!portSoll\.istInfrastruktur\(n\)/, 'nie ein Netz der Infrastruktur uebernehmen oder loeschen');
  assert.match(src, /doseNetzeSchluessel\(id\), fn, \{ plaetze: doseGeraete\.dosePlaetze \}\)/);
  assert.match(src, /dose-netze\/aufgeben', authMiddleware, doseNetzeWeg\([^\n]*, true\)\);/);
});

test('server.js: ein Antrag uebernimmt und loescht nie ein fremdes UniFi-Netz', async () => {
  const quelle = stueck('function antragNetz(') + '\n}\n' + stueck('async function antragNetzIdAktuell(') + '\n}\n' + /const userNetzName = [^\n]+/.exec(src)[0];
  const lauf = (v, data) => new Function('portSoll', 'unifiGet', 'pool', 'console', `${quelle}\nreturn antragNetzIdAktuell;`)(
    p, async () => ({ data }), { query: async () => ({}) }, { log() {} })(v);
  const infra = { _id: 'i', name: 'Kameras', vlan: 901, purpose: 'corporate' }, eigen = { _id: 'e', name: 'Labor', vlan: 901, purpose: 'vlan-only' };
  const v = mehr => ({ id: 1, vlan_id: 901, gewuenschter_name: 'Labor', unifi_network_id: null, ...mehr });
  const gesperrt = e => e.code === 'netz_gesperrt';
  await assert.rejects(lauf(v({ unifi_network_id: 'i' }), [infra]), gesperrt, 'gespeicherte ID zeigt auf Infrastruktur');
  await assert.rejects(lauf(v(), [infra]), gesperrt, 'Nummer gehoert der Infrastruktur: auch kein zweites Netz anlegen');
  assert.equal(await lauf(v(), []), null, 'Nummer wirklich frei');
  assert.equal(await lauf(v(), [eigen]), 'e', 'eigenes, halb angelegtes Netz');
  await assert.rejects(lauf(v({ gewuenschter_name: 'Anderes' }), [eigen]), gesperrt, 'fremdes Netz unter derselben Nummer');
  assert.equal(await lauf(v({ unifi_network_id: 'alt' }), [eigen]), 'e', 'veraltete ID wird nachgefuehrt');
  await assert.rejects(lauf(v({ gewuenschter_name: 'Umbenannt', unifi_network_id: 'alt' }), [eigen]), gesperrt, 'veraltete ID und anderer Name');
  assert.equal(await lauf(v({ gewuenschter_name: 'Umbenannt', unifi_network_id: 'e' }), [eigen]), 'e', 'richtige ID: der Name ist egal');
  await assert.rejects(lauf(v(), null), /nicht lesbar/);
  assert.match(stueck('async function runDeprovisioningJetzt('), /v\.unifi_network_id = null;\s*let schluesselRest = false;\s*if \(v\.wlan_password\)[\s\S]*SELECT wlan_password[\s\S]*schluesselRest = !weg\.removed[\s\S]*notifyTechnik\(/);
  assert.match(stueck('async function runProvisioning('), /netzGeprueft = false;\s*if \(err instanceof portSoll\.NetzGesperrt\) unifiNetId = null;[\s\S]*!wlanPw && unifiNetId && netzGeprueft\)/);
  const weg = stueck("app.delete('/api/isp/vlan-requests/:id'", '\n});\n');
  assert.ok(weg.indexOf('res.status(503)') > 0 && weg.indexOf('res.status(503)') < weg.indexOf('vxlanAbgleichen(') && weg.indexOf('res.status(503)') < weg.indexOf('DELETE FROM isp_vlan_requests'), 'UniFi nicht lesbar: nichts loeschen');
});
