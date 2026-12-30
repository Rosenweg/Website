// POST /os/github gegen eine kleine Tabellen-Attrappe: main nimmt nie einen
// Tarball an, sondern nur, was die CI schon in test gelegt hat.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const express = require('express');

let tab = []; let uhr = 0; let lauf;
const pool = { query: async (sql, w = []) => {
  if (/CREATE TABLE/.test(sql)) return { rows: [] };
  if (/^INSERT/.test(sql.trim())) {
    const [version, kanal, groesse, sha256, daten, notiz, veroeffentlicht_von, commit_sha] = w;
    tab = tab.filter((z) => !(z.version === version && z.kanal === kanal));
    tab.push({ version, kanal, groesse, sha256, daten, notiz, veroeffentlicht_von, commit_sha, am: ++uhr });
    return { rows: [] };
  }
  if (/^DELETE/.test(sql.trim())) return { rows: [] };
  let z = tab.filter((x) => x.kanal === w[0]).sort((a, b) => b.am - a.am);
  if (/version = \$2/.test(sql)) z = z.filter((x) => x.version === w[1]);
  if (/commit_sha = \$3/.test(sql)) z = z.filter((x) => x.commit_sha === w[2]);
  return { rows: z.slice(0, 1) };
} };
const setze = (pfad, exports) => { const p = require.resolve(pfad); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
setze('../lib/db', { pool });
setze('../lib/githubausweis', { nurWorkflow: (req, res, next) => { req.lauf = lauf; next(); } });
const stationos = require('../lib/stationos');
const app = express();
app.use('/api/stations', require('../routes/stations'));

const A = 'a'.repeat(40); const B = 'b'.repeat(40);
const tar = (c) => Buffer.alloc(2048, c);
let url; let server;
test.after(() => server.close());
test.before(async () => { server = http.createServer(app).listen(0); await new Promise((r) => server.once('listening', r)); url = `http://127.0.0.1:${server.address().port}/api/stations/os/github`; });
const ruf = async (kanal, sha, version, body, extra = {}) => {
  lauf = { kanal, sha, run_id: '7' };
  const r = await fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/gzip', 'X-Commit': version, ...extra } });
  return { code: r.status, ...(await r.json()) };
};

test('test: Commit des Laufs, genau einmal, X-Kanal zählt nicht', async () => {
  assert.equal((await ruf('test', A, B, tar(1))).code, 400);
  assert.equal((await ruf('test', A, A.slice(0, 7), tar(1))).code, 400);
  assert.equal((await ruf('test', A, A, Buffer.alloc(10))).code, 400);
  const r = await ruf('test', A, A, tar(1), { 'X-Kanal': 'main' });
  assert.equal(r.code, 201); assert.equal(r.kanal, 'test');
  const n = await ruf('test', A, A, tar(2));
  assert.equal(n.code, 200); assert.equal(n.sha256, r.sha256);
  assert.equal(tab.filter((z) => z.kanal === 'main').length, 0);
});

test('main: gibt unverändert frei, was in test lag; mitgeschickter Tarball zählt nicht', async () => {
  assert.equal((await ruf('main', B, B, tar(9))).code, 409);
  const r = await ruf('main', B, A, tar(9));
  assert.equal(r.code, 201); assert.equal(r.kanal, 'main');
  assert.deepEqual(tab.find((z) => z.kanal === 'main').daten, tar(1));
  assert.equal((await ruf('main', B, A)).code, 200);
});

test('gleiche sieben Stellen, anderer Commit: weder ersetzen noch freigeben', async () => {
  const falsch = 'a'.repeat(7) + 'd'.repeat(33);
  assert.equal((await ruf('test', falsch, falsch, tar(8))).code, 409);
  assert.equal((await ruf('main', B, falsch)).code, 409);
});

test('main: ein von Hand in test gelegter Zweig wird nicht freigegeben', async () => {
  await stationos.veroeffentlichen({ version: 'ccccccc', kanal: 'test', daten: tar(3), wer: 'GitHub Actions' });
  assert.equal((await ruf('main', B, 'c'.repeat(40))).code, 409);
});
