// node --test api/test/android-dauertest.test.js — Android-Dauertest (CT 149):
// Eingang prüfen, wann die Technik eine Meldung bekommt, NOC-Ampel.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ad = require('../lib/android-dauertest');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
const app = (x = {}) => ({ kennung: 'salz', name: 'Rosenweg Salz', paket: 'ch.rosenweg4303.salz', version: '1.0.4', ok: true, dauer_s: 20, ...x });

test('Eingang: gültig, mit Schirmbild', () => {
  const e = ad.eingabePruefen({ apps: [app({ schirmbild_png: PNG })] });
  assert.equal(e.fehler, undefined);
  assert.equal(e.apps[0].schirmbild.length, 11);
  assert.equal(e.apps[0].grund, null);
});

test('Eingang: abgewiesen', () => {
  assert.ok(ad.eingabePruefen({}).fehler);
  assert.ok(ad.eingabePruefen({ apps: [app({ kennung: '../x' })] }).fehler);
  assert.ok(ad.eingabePruefen({ apps: [app({ paket: 'kein paket' })] }).fehler);
  assert.ok(ad.eingabePruefen({ apps: [app({ ok: 'ja' })] }).fehler);
  assert.ok(ad.eingabePruefen({ apps: [app(), app()] }).fehler, 'doppelt');
  assert.ok(ad.eingabePruefen({ apps: [app({ schirmbild_png: Buffer.from('GIF89a').toString('base64') })] }).fehler, 'kein PNG');
});

test('Eingang: rot ohne Grund bekommt einen, Steuerzeichen raus', () => {
  const e = ad.eingabePruefen({ apps: [app({ ok: false, grund: 'a\u0007b' })] });
  assert.equal(e.apps[0].grund, 'a b');
  assert.equal(ad.eingabePruefen({ apps: [app({ ok: false })] }).apps[0].grund, 'ohne Grund');
});

test('Stand: rot in Folge zählt hoch, grün setzt zurück, keine Meldung mehr', () => {
  let b = ad.bewerten({ version: '1.0.4', rot_in_folge: 0 }, app({ ok: false }));
  assert.equal(b.rot_in_folge, 1);
  b = ad.bewerten({ version: b.version, rot_in_folge: b.rot_in_folge }, app({ ok: false }));
  assert.equal(b.rot_in_folge, 2);
  assert.equal(b.meldung, undefined);
  b = ad.bewerten({ version: b.version, rot_in_folge: b.rot_in_folge }, app({ ok: true }));
  assert.equal(b.rot_in_folge, 0);
  assert.equal(ad.bewerten(null, app({ ok: false })).rot_in_folge, 1);
});

test('Stand: Download kaputt (Version leer) behält die letzte Version', () => {
  const b = ad.bewerten({ version: '1.0.4', rot_in_folge: 0 }, app({ ok: false, version: '' }));
  assert.equal(b.version, '1.0.4');
});

test('NOC: Ampel grün/rot/grau, rot zuerst, öffentlich ohne Grund', () => {
  const jetzt = Date.parse('2026-11-27T21:00:00Z');
  const z = (x) => ({ kennung: 'a', name: 'A', paket: 'a.b', ok: true, zeit: '2026-11-27T20:30:00Z', hat_schirmbild: true, ...x });
  assert.equal(ad.zusammenfassung([], jetzt).ampel, 'grau');
  assert.equal(ad.zusammenfassung([z()], jetzt).ampel, 'gruen');
  const r = ad.zusammenfassung([z(), z({ kennung: 'b', name: 'B', ok: false, grund: 'kaputt' })], jetzt);
  assert.equal(r.ampel, 'rot');
  assert.equal(r.apps[0].kennung, 'b');
  assert.equal(ad.zusammenfassung([z({ zeit: '2026-11-27T02:00:00Z' })], jetzt).ampel, 'gruen', 'Lauf der letzten Nacht gilt den ganzen Tag');
  assert.equal(ad.zusammenfassung([z({ zeit: '2026-11-26T18:00:00Z' })], jetzt).ampel, 'grau', 'eine Nacht ohne Lauf');
  const o = ad.oeffentlich(r);
  assert.equal(o.apps[0].grund, 'rot');
  assert.equal(o.apps[0].schirmbild, false);
});

test('Schirmbild als JSON: base64, dieselbe Prüfung wie das Bild', () => {
  const bild = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const j = ad.schirmbildJson('salz', bild);
  assert.deepEqual(Object.keys(j), ['kennung', 'typ', 'daten']);
  assert.equal(j.kennung, 'salz');
  assert.equal(j.typ, 'image/png');
  assert.ok(Buffer.from(j.daten, 'base64').equals(bild));
  const r = fs.readFileSync(path.join(__dirname, '..', 'routes', 'android-dauertest.js'), 'utf8');
  // erst die Sperre fürs offene Wandbild und 404, dann die Wahl der Form
  assert.match(r, /if \(req\.nocOffen\) return res\.status\(403\)[\s\S]*kein Schirmbild[\s\S]*req\.query\?\.als === 'json'[\s\S]*no-store[\s\S]*schirmbildJson/);
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(s, /app\.get\('\/api\/isp\/noc\/android-dauertest\/:kennung\/schirmbild', authMiddleware, requireTechnikOrPraesident, androidDauertest\.schirmbild\)/);
});

test('server.js: POST mit eigenem Token, Lesen mit NOC-Token oder Technik', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(s, /app\.post\('\/api\/isp\/noc\/android-dauertest', androidDauertest\.annehmen\)/);
  assert.match(s, /app\.get\('\/api\/isp\/noc\/android-dauertest', authMiddleware, requireTechnikOrPraesident/);
  const r = fs.readFileSync(path.join(__dirname, '..', 'routes', 'android-dauertest.js'), 'utf8');
  assert.match(r, /geheimnisGleich\(req\.headers\['x-dauertest-token'\], TOKEN\)/);
  assert.doesNotMatch(r, /whatsapp|loggedSendMail/i, 'der Dauertest meldet nichts mehr');
});
