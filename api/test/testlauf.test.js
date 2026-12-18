// node --test api/test/testlauf.test.js
// Der Testlauf endet ohne --test-force-exit: Module mit Aufräum-Timern (lib/auth.js,
// lib/otp.js) halten den Prozess nicht offen (unref). Mit --test-force-exit endete
// der Lauf früher, bevor alle Testdateien gemeldet hatten.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

for (const modul of ['lib/auth.js', 'lib/otp.js']) {
  test(`${modul} hält den Prozess nicht offen`, () => {
    const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', modul))})`], { timeout: 20000, env: { ...process.env, DB_HOST: '127.0.0.1' } });
    assert.equal(r.signal, null, `${modul}: Prozess hing (Timer ohne unref?)`);
    assert.equal(r.status, 0, String(r.stderr));
  });
}
