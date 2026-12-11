// node --test api/test/actionslive.test.js — Actions live per Webhook: Stand, Abgleich, Freimeldung, NOC.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const live = require('../lib/actionslive');

const EIG = ['self-hosted', 'Linux', 'rosenweg'];
const WIN = ['self-hosted', 'Windows', 'rosenweg-windows'];
const vor = (m) => new Date(Date.now() - m * 60000).toISOString().replace(/\.\d+Z$/, 'Z');
let n = 100;
const ev = (action, x = {}) => ({ action, repository: { name: x.repo || 'rosenweg-energie', private: !!x.privat, owner: { login: 'Rosenweg' } },
  workflow_job: { id: x.id || ++n, run_id: x.run_id || 1, name: x.name || 'app / linux', workflow_name: 'App', head_branch: 'b',
    status: action === 'completed' ? 'completed' : action, conclusion: action === 'completed' ? 'success' : null,
    labels: x.labels || ['ubuntu-latest'], runner_name: x.runner || null, created_at: x.erstellt || vor(5),
    started_at: action === 'queued' ? null : vor(2), completed_at: action === 'completed' ? vor(0) : null,
    html_url: `https://github.com/Rosenweg/rosenweg-energie/actions/runs/1/job/${x.id || n}` } });
const gueltig = () => { const st = live.neuerStand(); live.abgleich(st, [], Date.now() - 1000); st.ereignisse = 1; return st; };

test('Seiten aus Labels', () => {
  assert.equal(live.seite(EIG), 'eigen-linux');
  assert.equal(live.seite(WIN), 'eigen-windows');
  assert.equal(live.seite(['ubuntu-latest']), 'gh');
  assert.equal(live.seite(['macos-latest']), 'gh');
  assert.equal(live.seite([]), null);
});

test('Stand zaehlt je Seite, Job geht nie zurueck', () => {
  const st = gueltig();
  live.ereignis(st, ev('queued', { id: 1 }));
  live.ereignis(st, ev('in_progress', { id: 2 }));
  live.ereignis(st, ev('queued', { id: 3, labels: EIG }));
  live.ereignis(st, ev('completed', { id: 2 }));
  live.ereignis(st, ev('in_progress', { id: 2 }));   // verspaetet: bleibt fertig
  const s = live.stand(st);
  assert.equal(s.gueltig, true);
  assert.deepEqual(s.gh, { laufend: 0, wartend: 1, mac_laufend: 0, belegt: 1 });
  assert.equal(s.eigen_linux.wartezeiten_s.length, 1);
  assert.equal(s.eigen_linux.wartend, 1);
});

test('ohne Abgleich veraltet, keine Freimeldung', () => {
  const st = live.neuerStand();
  live.ereignis(st, ev('queued', { id: 1 }));
  assert.equal(live.stand(st).gueltig, false);
  assert.equal(live.freimeldung(st, live.ereignis(st, ev('completed', { id: 2, labels: EIG, runner: 'rosenweg-runner-1' }))), null);
});

test('Abgleich: Waechter-Stand gilt, neuere Webhooks bleiben, Verschwundenes faellt weg', () => {
  const st = live.neuerStand();
  live.ereignis(st, ev('queued', { id: 1 }));                 // vor dem Lesen, Waechter sieht ihn nicht mehr -> weg
  const gelesen = Date.now();
  live.ereignis(st, ev('in_progress', { id: 2 }), gelesen + 10);   // nach dem Lesen -> bleibt
  live.abgleich(st, [{ id: 3, run_id: 9, repo: 'x', status: 'queued', labels: EIG, name: 'a' }], gelesen, gelesen + 20);
  assert.deepEqual([...st.jobs.keys()].sort(), [2, 3]);
  // nur Abgleich ohne je einen Webhook: nicht gueltig
  const ohne = live.neuerStand(); live.abgleich(ohne, [], Date.now());
  assert.equal(live.stand(ohne).gueltig, false);
});

test('Freimeldung: eigener frei -> aeltester wartender GitHub-Linux-Lauf, oeffentlich', () => {
  const st = gueltig();
  live.ereignis(st, ev('queued', { id: 1, run_id: 11, erstellt: vor(3) }));
  live.ereignis(st, ev('queued', { id: 2, run_id: 12, erstellt: vor(9) }));
  live.ereignis(st, ev('queued', { id: 3, run_id: 13, erstellt: vor(20), privat: true }));
  live.ereignis(st, ev('queued', { id: 4, run_id: 14, erstellt: vor(30), labels: ['windows-latest'] }));
  const fm = live.freimeldung(st, live.ereignis(st, ev('completed', { id: 5, labels: EIG, runner: 'rosenweg-runner-1' })));
  assert.equal(fm.seite, 'eigen-linux');
  assert.deepEqual(fm.kandidaten.map((k) => k.run_id), [12, 11]);
  assert.equal(fm.gh_platz, false);
});

test('Freimeldung: nichts, wenn auf der freien Seite selbst etwas wartet', () => {
  const st = gueltig();
  live.ereignis(st, ev('queued', { id: 1, run_id: 11 }));
  live.ereignis(st, ev('queued', { id: 2, run_id: 12, labels: EIG }));
  assert.equal(live.freimeldung(st, live.ereignis(st, ev('completed', { id: 3, labels: EIG, runner: 'r' }))), null);
});

test('Freimeldung: GitHub frei -> wartende eigene, nur unter der Grenze', () => {
  const st = gueltig();
  live.ereignis(st, ev('queued', { id: 1, run_id: 21, labels: EIG }));
  live.ereignis(st, ev('queued', { id: 2, run_id: 22, labels: WIN }));
  const fm = live.freimeldung(st, live.ereignis(st, ev('completed', { id: 3 })));
  assert.equal(fm.seite, 'gh'); assert.equal(fm.gh_platz, true);
  assert.equal(fm.kandidaten.length, 2);
  for (let i = 0; i < 20; i++) live.ereignis(st, ev('in_progress', { id: 50 + i }));
  assert.equal(live.freimeldung(st, live.ereignis(st, ev('completed', { id: 4 }))), null);
});

test('NOC: Runner-Karte, Warteschlange und letzte Jobs aus dem Live-Stand', () => {
  const st = gueltig();
  live.ereignis(st, ev('in_progress', { id: 1, labels: EIG, runner: 'rosenweg-runner-2', name: 'app / android' }));
  live.ereignis(st, ev('queued', { id: 2, labels: EIG }));
  live.ereignis(st, ev('completed', { id: 3, labels: EIG, runner: 'rosenweg-runner-1' }));
  const z = { runner: [
    { name: 'rosenweg-runner-1', online: true, busy: true, zustand: 'busy', job: { url: 'https://github.com/Rosenweg/rosenweg-energie/actions/runs/1/job/3' } },
    { name: 'rosenweg-runner-2', online: true, busy: false, zustand: 'idle', job: null }], letzte_jobs: [], warteschlange: [] };
  const o = live.nocUeberlagern(z, st);
  assert.equal(o.runner[0].busy, false);
  assert.equal(o.runner[1].busy, true);
  assert.equal(o.runner[1].job.job, 'app / android');
  assert.equal(o.warteschlange.length, 1);
  assert.equal(o.letzte_jobs[0].runner, 'rosenweg-runner-1');
  // veraltet: unveraendert
  assert.equal(live.nocUeberlagern(z, live.neuerStand()), z);
});

test('Webhook: Signatur', () => {
  process.env.GITHUB_ACTIONS_WEBHOOK_SECRET = 'geheim';
  delete require.cache[require.resolve('../routes/actionswebhook')];
  const aw = require('../routes/actionswebhook');
  const roh = Buffer.from('{"a":1}');
  const sig = 'sha256=' + crypto.createHmac('sha256', 'geheim').update(roh).digest('hex');
  assert.equal(aw.signaturOk(roh, sig), true);
  assert.equal(aw.signaturOk(roh, sig.replace(/.$/, '0')), false);
  assert.equal(aw.signaturOk(roh, undefined), false);
});

test('NOC: GitHub-Runner-Kacheln (laufende GitHub-Jobs, Grenze, wartend), öffentlich ohne Links', () => {
  const nr = require('../lib/nocrunner');
  const st = gueltig();
  live.ereignis(st, ev('in_progress', { id: 1, labels: ['ubuntu-latest'], runner: 'GitHub Actions 7', name: 'test' }));
  live.ereignis(st, ev('in_progress', { id: 2, labels: ['macos-14'], runner: 'GitHub Actions 8', name: 'ios' }));
  live.ereignis(st, ev('queued', { id: 3, labels: ['windows-latest'] }));
  live.ereignis(st, ev('in_progress', { id: 4, labels: EIG, runner: 'rosenweg-runner-1' }));
  const o = live.nocUeberlagern({ runner: [], letzte_jobs: [], warteschlange: [] }, st, Date.now(), 20);
  assert.equal(o.github.max, 20);
  assert.equal(o.github.laufend.length, 2);
  assert.deepEqual(o.github.laufend.map((j) => j.os).sort(), ['linux', 'macos']);
  assert.equal(o.github.wartend, 1);
  assert.ok(o.github.laufend[0].url);
  const z = nr.zusammenfassung(null, 0);
  const pub = nr.oeffentlich({ ...z, github: o.github });
  assert.equal(pub.github.laufend.length, 2);
  assert.ok(pub.github.laufend.every((j) => !('url' in j)));
  assert.equal(pub.github.laufend.find((j) => j.os === 'macos').runner, 'GitHub Actions 8');
});
