// node --test api/test/nocrunner.test.js — Runner im NOC: Eingang, Ampel, Warnungen.
const test = require('node:test');
const assert = require('node:assert/strict');
const nr = require('../lib/nocrunner');

const r = (x = {}) => ({ name: 'rosenweg-runner-1', art: 'linux', knoten: 'pve2', online: true, busy: false, soll_an: true, dienst_aktiv: true, ...x });
const jetzt = Date.now();

test('Eingang: gueltig und abgewiesen', () => {
  assert.equal(nr.eingabePruefen({ runner: [r()], wartend: 3 }).bericht.wartend, 3);
  assert.ok(nr.eingabePruefen({}).fehler);
  assert.ok(nr.eingabePruefen({ runner: [r({ name: '../x' })] }).fehler);
});

test('alles ok: gruen, keine Warnung', () => {
  const z = nr.zusammenfassung(nr.eingabePruefen({ runner: [r(), r({ name: 'win-runner', art: 'windows' })] }).bericht, jetzt - 30000, jetzt);
  assert.equal(z.ampel, 'gruen');
  assert.deepEqual(z.warnungen, []);
});

test('Runner soll laufen, ist offline: Warnung, rot', () => {
  const z = nr.zusammenfassung(nr.eingabePruefen({ runner: [r({ online: false })] }).bericht, jetzt, jetzt);
  assert.equal(z.ampel, 'rot');
  assert.match(z.warnungen[0], /offline/);
});

test('ausgeschalteter Runner ist grau, keine Warnung', () => {
  const z = nr.zusammenfassung(nr.eingabePruefen({ runner: [r({ name: 'rosenweg-runner-4', online: false, soll_an: false, dienst_aktiv: false })] }).bericht, jetzt, jetzt);
  assert.equal(z.runner[0].zustand, 'aus');
  assert.equal(z.ampel, 'gruen');
});

test('win-runner offline: Warnung', () => {
  const z = nr.zusammenfassung(nr.eingabePruefen({ runner: [r({ name: 'win-runner', art: 'windows', online: false })] }).bericht, jetzt, jetzt);
  assert.equal(z.ampel, 'rot');
});

test('Waechter still und nie gemeldet', () => {
  const b = nr.eingabePruefen({ runner: [r()] }).bericht;
  assert.equal(nr.zusammenfassung(b, jetzt - 10 * 60000, jetzt).waechter.zustand, 'still');
  assert.equal(nr.zusammenfassung(null, 0, jetzt).ampel, 'grau');
});

test('Job-Angaben: bereinigt, fremde Links verworfen', () => {
  const e = nr.eingabePruefen({ runner: [r({ busy: true, job: { repo: 'x', workflow: 'CI', job: 'build', url: 'https://evil.example/x', prozent: 40, rest_s: 120, pr: 7 } })],
    warteschlange: [{ repo: 'y', job: 'z', url: 'https://github.com/Rosenweg/y/actions/runs/1/job/2', wartezeit_s: 30 }] });
  assert.equal(e.bericht.runner[0].job.url, null);
  assert.equal(e.bericht.runner[0].job.prozent, 40);
  assert.equal(e.bericht.warteschlange[0].wartezeit_s, 30);
});

test('oeffentliche Sicht: Namen ja, Links und IDs nein (Entscheid 09./10.12.)', () => {
  const link = 'https://github.com/Rosenweg/geheimlink/actions/runs/1/job/2';
  const b = nr.eingabePruefen({ runner: [r({ busy: true, job: { repo: 'Website', workflow: 'CI', job: 'build-api', branch: 'main', url: link, prozent: 5, seit: '2026-12-10T23:00:00Z' } })],
    warteschlange: [{ repo: 'Website', job: 'build-isp', url: link, wartezeit_s: 30 }],
    letzte_jobs: [{ repo: 'Website', job: 'build-web', runner: 'rosenweg-runner-1', url: link, ergebnis: 'success', ende: '2026-12-10T23:05:00Z' }] }).bericht;
  const o = nr.oeffentlich(nr.zusammenfassung(b, jetzt, jetzt));
  assert.equal(JSON.stringify(o).includes('geheimlink'), false);
  assert.equal(o.runner[0].job.job, 'build-api');
  assert.equal(o.runner[0].job.seit, '2026-12-10T23:00:00Z');
  assert.equal(o.warteschlange[0].job, 'build-isp');
  assert.equal(o.letzte_jobs[0].runner, 'rosenweg-runner-1');
});

test('letzte Jobs und Warteschlange: bereinigt und begrenzt', () => {
  const viele = Array.from({ length: 30 }, (_, i) => ({ repo: 'x' + i, job: 'j', runner: i === 0 ? '../boese' : 'rosenweg-runner-2',
    ergebnis: i === 1 ? 'erfunden' : 'failure', seit: 'gestern', dauer_s: 60, url: 'https://github.com/Rosenweg/x/actions/runs/1/job/' + i }));
  const e = nr.eingabePruefen({ runner: [r()], letzte_jobs: viele, warteschlange: viele }).bericht;
  assert.equal(e.letzte_jobs.length, 15);
  assert.equal(e.warteschlange.length, 15);
  assert.equal(e.letzte_jobs[0].runner, '');
  assert.equal(e.letzte_jobs[1].ergebnis, '');
  assert.equal(e.letzte_jobs[2].ergebnis, 'failure');
  assert.equal(e.letzte_jobs[2].seit, null);
  const z = nr.zusammenfassung(e, jetzt, jetzt);
  assert.equal(z.letzte_jobs.length, 15);
  assert.deepEqual(nr.zusammenfassung(null, 0, jetzt).letzte_jobs, []);
});

test('Stau: Alarm, hoechstens einer je Stunde, Entwarnung', () => {
  const z = { aktiv: false, gemeldet: false, zuletzt: 0 };
  const t0 = 1_000_000_000_000;
  assert.equal(nr.stauEntscheiden(z, { lange: 5, aeltester_s: 600 }, t0), null, 'unter der Grenze');
  assert.equal(nr.stauEntscheiden(z, { lange: 26 }, t0), 'alarm');
  assert.equal(nr.stauEntscheiden(z, { lange: 30 }, t0 + 10 * 60000), null, 'keine zweite Meldung in der Stunde');
  assert.equal(nr.stauEntscheiden(z, { lange: 30 }, t0 + 61 * 60000), 'alarm', 'nach einer Stunde nochmals');
  assert.equal(nr.stauEntscheiden(z, { lange: 2 }, t0 + 70 * 60000), 'entwarnung');
  assert.equal(nr.stauEntscheiden(z, { lange: 2 }, t0 + 80 * 60000), null, 'Entwarnung nur einmal');
});

test('Stau: ein einzelner Job ueber 45 Minuten genuegt', () => {
  const z = { aktiv: false, gemeldet: false, zuletzt: 0 };
  assert.equal(nr.stauEntscheiden(z, { lange: 1, aeltester_s: 44 * 60 }, 1e12), null);
  assert.equal(nr.stauEntscheiden(z, { lange: 1, aeltester_s: 46 * 60 }, 1e12), 'alarm');
});

test('Stau und uebersprungenes Release faerben die Kachel', () => {
  const b = nr.eingabePruefen({ runner: [r()], stau: { wartend: 20, lange: 12, aeltester_s: 3000 },
    release: { aktiv: true, uebersprungen: [{ repo: 'rosenweg-x', tag: 'v1.0.0' }], laeuft: [], wartend: [] } }).bericht;
  const z = nr.zusammenfassung(b, jetzt, jetzt);
  assert.equal(z.ampel, 'rot');
  assert.ok(z.warnungen.some((w) => /Stau/.test(w)));
  assert.ok(z.warnungen.some((w) => /uebersprungen/.test(w)));
});

// Unterseite noc-actions.html: alle offenen Laeufe + Release-Warteschlange
const lauf = (x = {}) => ({ repo: 'rosenweg-uhr', workflow: 'App', branch: 'main', status: 'in_progress', event: 'push',
  run_id: 42, versuch: 1, url: 'https://github.com/Rosenweg/rosenweg-uhr/actions/runs/42', erstellt: '2026-12-09T10:00:00Z',
  gestartet: '2026-12-09T10:01:00Z', alter_s: 600, eigen: 1, github: 0, mac: 1, wartend: 2, fertig: 3, gesamt: 7, arten: ['eigen', 'macos'], ...x });

test('Offene Laeufe: neue Felder geprueft, Unsinn verworfen', () => {
  const o = nr.eingabePruefen({ runner: [r()], offen: [lauf({ event: 'workflow_dispatch', arten: ['eigen', 'quatsch'], erstellt: 'gestern', run_id: -1, url: 'https://evil.example/' })] }).bericht.offen[0];
  assert.equal(o.event, 'workflow_dispatch');
  assert.deepEqual(o.arten, ['eigen']);
  assert.equal(o.erstellt, null);
  assert.equal(o.gestartet, '2026-12-09T10:01:00Z');
  assert.equal(o.run_id, null);
  assert.equal(o.url, null);
});

test('Offene Laeufe: hoechstens OFFEN_MAX', () => {
  const viele = Array.from({ length: nr.OFFEN_MAX + 30 }, (_, i) => lauf({ run_id: i + 1 }));
  assert.equal(nr.eingabePruefen({ runner: [r()], offen: viele }).bericht.offen.length, nr.OFFEN_MAX);
});

test('Actions-Sicht: laufend/wartend getrennt, aelteste zuerst, Summen', () => {
  const b = nr.eingabePruefen({ runner: [r()], offen: [
    lauf({ run_id: 1, alter_s: 100 }),
    lauf({ run_id: 2, alter_s: 900 }),
    lauf({ run_id: 3, status: 'queued', alter_s: 50, eigen: 0, mac: 0, wartend: 4 }),
    lauf({ run_id: 4, status: 'waiting', alter_s: 5000, eigen: 0, mac: 0, wartend: 1 }),
    lauf({ run_id: 5, status: 'pending', alter_s: 10, eigen: 0, mac: 0, wartend: 0, gesamt: 0, fertig: 0 }),
  ], release: { aktiv: true, laeuft: [{ repo: 'rosenweg-a', tag: 'v1.0.0', seit: '2026-12-09T09:00:00Z' }],
    wartend: [{ repo: 'rosenweg-c', tag: 'v3.0.0', seit: '2026-12-09T08:00:00Z' }, { repo: 'rosenweg-b', tag: 'v2.0.0', seit: '2026-12-09T07:00:00Z' }],
    uebersprungen: [{ repo: 'rosenweg-d', tag: 'v0.1.0', grund: 'Start HTTP 422' }] } }).bericht;
  const s = nr.actionsSicht(nr.zusammenfassung(b, jetzt, jetzt));
  assert.deepEqual(s.laufend.map((o) => o.run_id), [2, 1]);
  assert.deepEqual(s.wartend.map((o) => o.run_id), [4, 3, 5]);
  assert.equal(s.summen.laeufe, 5);
  assert.equal(s.summen.jobs_eigen, 2);
  assert.equal(s.summen.jobs_mac, 2);
  assert.equal(s.summen.jobs_wartend, 2 * 2 + 4 + 1);
  assert.deepEqual(s.summen.status, { in_progress: 2, queued: 1, waiting: 1, pending: 1 });
  assert.equal(s.abgeschnitten, false);
  assert.deepEqual(s.release.wartend.map((x) => x.repo), ['rosenweg-b', 'rosenweg-c'], 'Reihenfolge nach seit');
  assert.equal(s.release.uebersprungen[0].grund, 'Start HTTP 422');
});

test('Actions-Sicht ohne Bericht: leer, kein Fehler', () => {
  const s = nr.actionsSicht(nr.zusammenfassung(null, 0, jetzt));
  assert.deepEqual(s.laufend, []);
  assert.deepEqual(s.wartend, []);
  assert.equal(s.release, null);
  assert.equal(s.waechter.zustand, 'nie');
});

test('Actions-Sicht oeffentlich: mit Repo, Workflow, Branch, ohne Links', () => {
  const b = nr.eingabePruefen({ runner: [r()], offen: [lauf({ repo: 'app-x', workflow: 'Bauen', branch: 'main', url: 'https://github.com/o/app-x/actions/runs/5' })],
    release: { aktiv: true, laeuft: [{ repo: 'app-y', tag: 'v1.0.0', url: 'https://github.com/o/app-y' }], wartend: [], uebersprungen: [] } }).bericht;
  const s = nr.actionsSicht(nr.oeffentlich(nr.zusammenfassung(b, jetzt, jetzt)));
  assert.equal(/github\.com/.test(JSON.stringify(s)), false);
  assert.equal(s.laufend[0].repo, 'app-x');
  assert.equal(s.laufend[0].workflow, 'Bauen');
  assert.equal(s.laufend[0].branch, 'main');
  assert.equal(s.release.laeuft[0].repo, 'app-y');
});
