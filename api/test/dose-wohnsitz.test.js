// node --test api/test/dose-wohnsitz.test.js — Mieterwechsel bei den Netzen an der Wohnungsdose
// (lib/dose-wohnsitz.js): wann wird weggenommen, wann nur gemeldet, wann gar nichts.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const w = require('../lib/dose-wohnsitz');

const TAG = 86400000;
const T0 = new Date('2026-12-27T12:00:00Z');
const nach = tage => new Date(T0.getTime() + tage * TAG);
const NETZ = { id: 11, wohnung_id: 5, vlan_id: 901, name: 'Labor', wohnung: 'RW9 / 2.OG', antragsteller_email: 'Erika@Beispiel.example', mitnutzer_emails: ['max@beispiel.example'], an_dose: true, ungetaggt: true, nur_fest: false, gesehen: false, fehlt_seit: null, stand: null };
const k = (email, mehr = {}) => ({ wohnung_id: 5, emails: [email], wohnt: true, kuenftig: false, aktiv: true, ...mehr });
const ERIKA = k('erika@beispiel.example'), WEG = k('erika@beispiel.example', { wohnt: false, aktiv: false }), NEU = k('neu@beispiel.example');
const RUHIG = { bewohnt: 100, gewechselt: 1 };

function welt(mehr = {}) {
  const x = {
    antraege: [{ ...NETZ, ...mehr }], kontakte: [ERIKA], lage: RUHIG, tag: 0, an: true, texte: [], entfernt: [], merkt: 0, versandOk: true,
    antwort: () => ({ offen: [], war: ['ungetaggt'], fest: false, liegt_noch: false }), lesefehler: null,
  };
  x.lauf = () => w.lauf({
    lesen: async () => { if (x.lesefehler) throw x.lesefehler; return structuredClone({ antraege: x.antraege, kontakte: x.kontakte, lage: x.lage }); },
    merken: async (id, z) => { x.merkt++; Object.assign(x.antraege.find(a => a.id === id), { gesehen: z.gesehen, fehlt_seit: z.fehlt_seit, stand: z.stand }); },
    entfernen: async id => { const r = x.antwort(); if (!r.liegt_noch) { x.entfernt.push(id); x.antraege.find(a => a.id === id).an_dose = r.fest; } return r; },
    melden: async t => { if (x.versandOk) x.texte.push(t); return x.versandOk; }, jetzt: () => nach(x.tag), an: x.an, log: { log() {}, warn() {}, error() {} },
  });
  return x;
}

test('Auszug: Ankuendigung, nach 24 Stunden weg, je eine Meldung', async () => {
  const x = welt();
  await x.lauf(); assert.deepEqual([x.texte.length, x.antraege[0].gesehen, x.antraege[0].stand], [0, true, null]);
  await x.lauf(); assert.equal(x.merkt, 1, 'nichts Neues, nichts geschrieben');
  x.kontakte = [WEG, NEU];
  await x.lauf(); assert.equal(x.texte.length, 1); assert.match(x.texte[0], /Ab 28\.12\.2026,? 13:00 nehmen wir es von der Dose\. Dann liegt dort wieder das Hausnetz/);
  for (let h = 1; h < 24; h++) { x.tag = h / 24; await x.lauf(); }
  assert.deepEqual([x.entfernt, x.texte.length], [[], 1]);
  x.tag = 1; await x.lauf();
  assert.deepEqual([x.entfernt, x.texte.length, x.antraege[0].stand], [[11], 2, 'entfernt']); assert.match(x.texte[1], /Das Netz selbst besteht weiter/);
  // die Technik legt es wieder an die Dose: es bleibt
  x.antraege[0].an_dose = true;
  for (x.tag = 2; x.tag < 30; x.tag++) await x.lauf();
  assert.deepEqual([x.entfernt, x.texte.length], [[11], 2]);
  // zieht die Person wieder ein und spaeter aus, gilt alles von vorn
  x.kontakte = [ERIKA]; await x.lauf(); assert.equal(x.antraege[0].stand, null);
  x.kontakte = [WEG, NEU]; await x.lauf(); assert.equal(x.antraege[0].stand, 'karenz');
});

test('Korrektur in der Karenz: nichts passiert, die Frist beginnt spaeter neu', async () => {
  const x = welt({ gesehen: true }); x.kontakte = [WEG, NEU]; await x.lauf();
  x.tag = 0.9; x.kontakte = [ERIKA]; await x.lauf(); assert.deepEqual([x.antraege[0].stand, x.antraege[0].fehlt_seit], [null, null]);
  x.tag = 0.95; x.kontakte = [WEG, NEU]; await x.lauf(); x.tag = 1.9; await x.lauf();
  assert.deepEqual(x.entfernt, []);
});

test('Ankuendigung nicht abgeschickt: die Frist laeuft nicht, naechster Lauf meldet erneut', async () => {
  const x = welt({ gesehen: true }); x.kontakte = [WEG, NEU]; x.versandOk = false;
  for (x.tag = 0; x.tag < 5; x.tag++) await x.lauf();
  assert.deepEqual([x.entfernt, x.antraege[0].stand, x.merkt], [[], null, 0]);
  x.versandOk = true; await x.lauf(); assert.deepEqual([x.texte.length, x.antraege[0].stand, x.antraege[0].fehlt_seit], [1, 'karenz', nach(5)]);
  x.tag = 5.99; await x.lauf(); assert.deepEqual(x.entfernt, []);
  x.tag = 6; await x.lauf(); assert.deepEqual(x.entfernt, [11]);
});

test('Karenz endet auch, wenn die Meldung dazu nicht abgeschickt werden kann', async () => {
  const x = welt({ gesehen: true }); x.kontakte = [WEG, NEU]; await x.lauf();
  x.tag = 0.5; x.kontakte = []; x.versandOk = false; await x.lauf();
  assert.deepEqual([x.antraege[0].stand, x.antraege[0].fehlt_seit], [null, null]);
  x.tag = 2; x.kontakte = [WEG, NEU]; x.versandOk = true; await x.lauf();
  assert.deepEqual([x.entfernt, x.antraege[0].stand, x.antraege[0].fehlt_seit], [[], 'karenz', nach(2)], 'neue Ankuendigung, neue Frist');
});

test('Text: Hausnetz nur, wenn das Netz ungetaggt anlag', () => {
  const t = (angaben, v = NETZ) => w.meldung('entfernt', v, angaben);
  assert.match(t({ war: ['getaggt', 'ungetaggt'] }), /Das Hausnetz liegt dort wieder ungetaggt an/);
  assert.match(t({ war: ['ungetaggt'], offen: [1] }), /Danach liegt dort wieder das Hausnetz[^.]*\. Der Switch hat die Änderung noch nicht/);
  assert.match(t({ war: ['getaggt'] }), /nur das getaggte Netz/); assert.doesNotMatch(t({ war: ['getaggt'] }), /Hausnetz/);
  assert.match(t({ war: ['ruht'] }), /am Port ändert sich nichts/); assert.doesNotMatch(t({ war: ['ruht'] }), /Hausnetz/);
  assert.doesNotMatch(w.meldung('karenz', { ...NETZ, ungetaggt: false }, { am: T0 }), /Hausnetz/);
});

test('sicht: Stand fuer die Technik', () => {
  assert.equal(w.sicht(undefined), null); assert.equal(w.sicht({ stand: null }), null);
  assert.deepEqual([w.sicht({ stand: 'karenz', fehlt_seit: T0 }).weg_ab, w.sicht({ stand: 'nie', fehlt_seit: null }).weg_ab], [nach(1).toISOString(), null]);
  for (const stand of ['karenz', 'entfernt', 'nie', 'unsicher', 'fest', 'angehalten']) assert.ok(w.sicht({ stand }).text);
});

test('Mitnutzer wohnt noch dort oder Einzug ist eingetragen: das Netz bleibt', async () => {
  for (const da of [k('MAX@beispiel.example'), k('erika@beispiel.example', { wohnt: false, kuenftig: true })]) {
    const x = welt({ gesehen: true }); x.kontakte = [WEG, da]; await x.lauf(); x.tag = 30; await x.lauf();
    assert.deepEqual([x.entfernt, x.texte], [[], []]);
  }
  // in einer ANDEREN Wohnung zu wohnen zaehlt nicht
  const y = welt({ gesehen: true }); y.kontakte = [WEG, NEU, { ...ERIKA, wohnung_id: 6 }]; await y.lauf();
  assert.equal(y.antraege[0].stand, 'karenz');
});

test('Vermieter, der nie dort wohnte: bleibt liegen, einmal gemeldet – auch wenn sein Mieter auszieht', async () => {
  const x = welt(); x.kontakte = [k('erika@beispiel.example', { wohnt: false }), k('max@beispiel.example')];
  await x.lauf(); assert.deepEqual([x.texte.length, x.antraege[0].gesehen], [0, false]);
  x.kontakte = [k('erika@beispiel.example', { wohnt: false }), NEU];
  for (x.tag = 1; x.tag < 40; x.tag++) await x.lauf();
  assert.deepEqual([x.entfernt, x.texte.length, x.antraege[0].stand], [[], 1, 'nie']);
});

test('unsichere Daten: nur melden, danach beginnt die Karenz von vorn', async () => {
  for (const kontakte of [[], [WEG], [NEU]]) {   // keine Person | keine aktive Person | Adresse steht nirgends
    const x = welt({ gesehen: true, stand: 'karenz', fehlt_seit: T0 }); x.kontakte = kontakte; x.tag = 20;
    await x.lauf(); await x.lauf();
    assert.deepEqual([x.entfernt, x.texte.length, x.antraege[0].stand, x.antraege[0].fehlt_seit], [[], 1, 'unsicher', null]);
    x.kontakte = [WEG, NEU]; await x.lauf(); assert.deepEqual([x.entfernt, x.antraege[0].stand], [[], 'karenz']);
  }
});

test('viel auf einmal oder ausgeschaltet: anhalten, nichts wegnehmen', async () => {
  const faellig = { gesehen: true, stand: 'karenz', fehlt_seit: nach(-20) };
  const viele = welt(faellig); viele.kontakte = [];
  viele.antraege = [5, 6, 7, 8].map((wohnung_id, i) => ({ ...NETZ, ...faellig, id: 11 + i, wohnung_id }));
  for (const wohnung_id of [5, 6, 7, 8]) viele.kontakte.push({ ...WEG, wohnung_id }, { ...NEU, wohnung_id });
  await viele.lauf(); await viele.lauf(); assert.deepEqual([viele.entfernt, viele.texte.length], [[], 1]);
  assert.equal(viele.texte[0].split('\n\n').length, 4, 'eine Nachricht fuer alle');
  const daten = welt(faellig); daten.kontakte = [WEG, NEU]; daten.lage = { bewohnt: 100, gewechselt: 11 }; await daten.lauf();
  const aus = welt(faellig); aus.kontakte = [WEG, NEU]; aus.an = false; await aus.lauf();
  for (const x of [daten, aus]) assert.deepEqual([x.entfernt, x.antraege[0].stand, x.antraege[0].fehlt_seit], [[], 'angehalten', null]);
  assert.deepEqual([[100, 10], [100, 11], [20, 5], [20, 6]].map(([bewohnt, gewechselt]) => w.vielGeaendert({ bewohnt, gewechselt })), [false, true, false, true]);
});

test('Personendaten nicht lesbar: wirft, bevor etwas geaendert ist', async () => {
  const x = welt({ gesehen: true, stand: 'karenz', fehlt_seit: nach(-20) }); x.kontakte = [WEG, NEU]; x.lesefehler = new Error('weg');
  await assert.rejects(x.lauf()); assert.deepEqual([x.entfernt, x.merkt], [[], 0]);
});

test('Dose belegt: naechster Lauf; Switch nimmt nicht an: gemeldet; feste Dose: nur melden; nicht an der Dose: nichts', async () => {
  const faellig = { gesehen: true, stand: 'karenz', fehlt_seit: nach(-8) };
  const x = welt(faellig); x.kontakte = [WEG, NEU]; x.antwort = () => ({ offen: [1], war: [], fest: false, liegt_noch: true });
  await x.lauf(); assert.deepEqual([x.texte, x.antraege[0].stand, x.merkt], [[], 'karenz', 0]);
  x.antwort = () => ({ offen: [1], war: ['ungetaggt'], fest: false, liegt_noch: false }); await x.lauf();
  assert.match(x.texte[0], /Switch hat die Änderung noch nicht angenommen/);
  const f = welt({ ...faellig, nur_fest: true }); f.kontakte = [WEG, NEU]; await f.lauf(); await f.lauf();
  assert.deepEqual([f.entfernt, f.texte.length], [[], 1]); assert.match(f.texte[0], /fest eingestellt/);
  const n = welt({ gesehen: true, an_dose: false }); n.kontakte = [WEG, NEU]; await n.lauf(); assert.deepEqual([n.texte, n.antraege[0].stand], [[], null]);
});

test('Meldungen: ohne Adressen von Personen, Sie-Form', () => {
  for (const s of ['karenz', 'entfernt', 'nie', 'fest', 'unsicher', 'angehalten']) {
    const t = w.meldung(s, NETZ, { am: T0 });
    assert.doesNotMatch(t, /@|undefined|null|\b(du|dein|dir|dich)\b/i); assert.match(t, /«Labor» \(VLAN 901\)/);
  }
});

test('server.js: Anbindung', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /setInterval\(doseWohnsitzLauf, 60 \* 60 \* 1000\)/);
  const a = src.indexOf('const doseWohnsitzDb = {'), f = src.slice(a, src.indexOf('\n}\n', src.indexOf('async function doseWohnsitzLauf(')));
  assert.match(f, /netzEntfernen\(doseNetzeDienste, id, \{ auszug: true, war \}\)/);
  assert.match(f, /mitSperreInnen\(pool, 'isp-dose-wohnsitz'/);
});
