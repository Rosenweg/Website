// node --test api/test/tuer-alarm.test.js — Tür-Alarm für Rosenweg Zutritt (lib/tuer-alarm.js)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ta = require('../lib/tuer-alarm');

const MIN = 60 * 1000;
const tuer = (id, position, extra = {}) => ({ unique_id: id, name: `Tür ${id}`, door_position_status: position, is_bind_hub: true, ...extra });
function neu() {
  let jetzt = 1_000_000;
  const a = ta.erstelle({ offenMs: 5 * MIN, hubMs: 10 * MIN, uhr: () => jetzt });
  return { a, nach: (min, doors) => { jetzt += min * MIN; return a.auswerten(doors); } };
}

test('offen: erst nach 5 Minuten ununterbrochen, einmal je Phase, Entwarnung beim Schliessen', () => {
  const { a, nach } = neu();
  assert.deepEqual(nach(0, [tuer('a', 'open')]), { neu: [], entwarnt: [] });
  assert.deepEqual(nach(4, [tuer('a', 'open')]).neu, []);
  const r = nach(1, [tuer('a', 'open')]);
  assert.equal(r.neu.length, 1);
  assert.deepEqual({ tuer: r.neu[0].tuer, name: r.neu[0].name, art: r.neu[0].art }, { tuer: 'a', name: 'Tür a', art: 'offen' });
  assert.deepEqual(nach(3, [tuer('a', 'open')]), { neu: [], entwarnt: [] });
  assert.equal(a.aktiv().length, 1);
  const e = nach(1, [tuer('a', 'close')]);
  assert.equal(e.entwarnt.length, 1);
  assert.equal(e.entwarnt[0].id, r.neu[0].id);
  assert.deepEqual(a.aktiv(), []);
  // neue Phase: neue Nummer
  nach(0, [tuer('a', 'open')]);
  const r2 = nach(5, [tuer('a', 'open')]);
  assert.notEqual(r2.neu[0].id, r.neu[0].id);
});

test('kurz offen und Tür ohne Türkontakt: kein Alarm', () => {
  const { nach } = neu();
  nach(0, [tuer('a', 'open'), tuer('b', null)]);
  nach(4, [tuer('a', 'close'), tuer('b', undefined)]);
  assert.deepEqual(nach(4, [tuer('a', 'open'), tuer('b', '')]), { neu: [], entwarnt: [] });
  assert.deepEqual(nach(60, [tuer('a', 'close'), tuer('b', null)]), { neu: [], entwarnt: [] });
});

test('Hub: nach 10 Minuten, auch wenn Access gar nicht antwortet; "offen seit" bleibt dabei stehen', () => {
  const { a, nach } = neu();
  nach(0, [tuer('a', 'open'), tuer('b', 'close', { is_bind_hub: false })]);
  assert.deepEqual(nach(9, [tuer('a', 'close'), tuer('b', 'close', { is_bind_hub: false })]).neu, []);
  assert.deepEqual(nach(1, [tuer('a', 'close'), tuer('b', 'close', { is_bind_hub: false })]).neu.map((x) => `${x.tuer}:${x.art}`), ['b:hub']);
  assert.deepEqual(nach(1, [tuer('a', 'close'), tuer('b', 'close')]).entwarnt.map((x) => `${x.tuer}:${x.art}`), ['b:hub']);
  // Access weg
  assert.deepEqual(nach(1, null).neu, []);
  assert.deepEqual(nach(10, null).neu.map((x) => `${x.tuer}:${x.art}`).sort(), ['a:hub', 'b:hub']);
  assert.equal(a.aktiv().length, 2);
  assert.equal(nach(1, [tuer('a', 'close'), tuer('b', 'close')]).entwarnt.length, 2);
});

test('gelöschte Tür: ihr Alarm endet', () => {
  const { a, nach } = neu();
  nach(0, [tuer('a', 'open')]);
  nach(5, [tuer('a', 'open')]);
  assert.equal(nach(1, []).entwarnt.length, 1);
  assert.deepEqual(a.aktiv(), []);
});

test('server.js: minütliche Abfrage, Push an Technik/Präsident, Liste nur für Admin', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /const tuerAlarm = require\('\.\/lib\/tuer-alarm'\)\.erstelle\(\)/);
  assert.match(src, /async function tuerAlarmLauf\(\)[\s\S]{0,300}unifiAccessRaw\('GET', '\/doors'\)/);
  assert.match(src, /setInterval\(tuerAlarmLauf, 60 \* 1000\)/);
  assert.match(src, /APPS\.zutritt, art: 'tuer-alarm'/);
  assert.match(src, /app\.get\('\/api\/access\/alarme', authMiddleware, adminOnly/);
});
