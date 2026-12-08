// node --test api/test/apps-katalog-melden.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { erstelle, auszug } = require('../lib/apps-katalog-melden');

const katalog = (v) => ({ apps: [{ paket: 'ch.rosenweg4303.clock', version_code: v }, { paket: 'ch.rosenweg4303.home', version_code: 36 }] });
const still = { log() {}, warn() {} };

test('auszug: Stand haengt nur an Paketen und Versionen', () => {
  assert.equal(auszug(katalog(26)).stand, auszug({ apps: [...katalog(26).apps].reverse() }).stand);
  assert.notEqual(auszug(katalog(26)).stand, auszug(katalog(27)).stand);
  assert.deepEqual(auszug(katalog(26)).apps, { 'ch.rosenweg4303.clock': 26, 'ch.rosenweg4303.home': 36 });
});

test('pruefen: erster Lauf merkt nur, danach nur bei Aenderung', async () => {
  let v = 26;
  const gemeldet = [];
  const k = erstelle({ url: 'x', log: still, holen: async () => ({ ok: true, json: async () => katalog(v) }), melden: async a => gemeldet.push(a) });
  assert.equal(await k.pruefen(), false);
  assert.equal(await k.pruefen(), false);
  v = 27;
  assert.equal(await k.pruefen(), true);
  assert.equal(gemeldet.length, 1);
  assert.equal(gemeldet[0].apps['ch.rosenweg4303.clock'], 27);
});

test('pruefen: leerer oder kaputter Katalog meldet nichts', async () => {
  const gemeldet = [];
  const k = erstelle({ url: 'x', log: still, holen: async () => ({ ok: true, json: async () => ({ apps: [] }) }), melden: async () => gemeldet.push(1) });
  await assert.rejects(k.pruefen());
  const k2 = erstelle({ url: 'x', log: still, holen: async () => ({ ok: false, status: 502 }), melden: async () => gemeldet.push(1) });
  await assert.rejects(k2.pruefen());
  assert.equal(gemeldet.length, 0);
});
