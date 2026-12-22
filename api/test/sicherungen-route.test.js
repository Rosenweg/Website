// node --test api/test/sicherungen-route.test.js
// routes/sicherungen.js im Ganzen, ohne Datenbank und ohne Netz: der Pool ist
// eine Attrappe im Speicher, und `ssh` ist ein kleines Skript, das CT 135
// (Vormerkungen) und das Sicherungs-System (Status, Befehle) nachspielt.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ─── Umgebung: fester Ablageort, ssh-Attrappe vorne im PATH ─────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sicherungen-test-'));
const f = (n) => path.join(dir, n);
for (const n of ['key', 'pxe_key', 'known']) fs.writeFileSync(f(n), 'x');
fs.writeFileSync(f('pxe'), '');
fs.writeFileSync(f('status'), JSON.stringify({ zustand: 'wartet', id: '' }));
fs.writeFileSync(f('log'), '');
fs.mkdirSync(f('bin'));
fs.writeFileSync(f('bin/ssh'), `#!/bin/sh
for a; do ziel=$befehl; befehl=$a; done
echo "$ziel|$befehl" >> '${f('log')}'
case "$ziel" in
  pxe@*) case "$befehl" in
    liste) cat '${f('pxe')}' ;;
    setzen*) echo "\${befehl#setzen }" >> '${f('pxe')}' ;;
    entfernen*) grep -vx "\${befehl#entfernen }" '${f('pxe')}' > '${f('pxe')}.n'; mv '${f('pxe')}.n' '${f('pxe')}' ;;
  esac ;;
  root@*) case "$befehl" in
    *rosenweg-status*) cat '${f('status')}' ;;
    sichern*) cat > /dev/null; if [ -e '${f('fail')}' ]; then echo 'Token abgelehnt' >&2; exit 5; fi ;;
    *) cat > /dev/null ;;
  esac ;;
esac
exit 0
`, { mode: 0o755 });
Object.assign(process.env, {
  PATH: `${f('bin')}:${process.env.PATH}`,
  SICHERUNG_SSH_KEY: f('key'), PXE_VORMERK_SSH_KEY: f('pxe_key'), PXE_KNOWN_HOSTS: f('known'),
  PXE_VORMERK_ZIEL: 'pxe@ct135', PBS_PC_TOKEN: 'geheim', UNIFI_API_KEY: '',
  PBS_FINGERPRINT: Array.from({ length: 32 }, () => 'ab').join(':'),
});

// ─── Pool-Attrappe ──────────────────────────────────────────────────
const db = { eigene: [], laeufe: [], ereignisse: [], nextLauf: 1 };
const stationen = [
  { id: 'win-1', role: 'windows', hostname: 'R9-PC1', haus: '9', standort: null, hardware: { macs: { eth0: 'a8:bb:cc:dd:ee:01' } }, last_seen_ip: null, status: 'aktiv', eigen: false, p_mac: null, p_adresse: '10.9.9.1', p_vmid: null },
];
const leer = { l_id: null, l_vmid: null, l_sid: null, l_adresse: null, l_von: null, l_am: null, l_zustand: null, l_status: null, l_grund: null, l_snapshot: null, l_erreicht: null, l_ende: null, l_aktion: null };
const laufZeile = (l) => (l ? {
  l_id: l.id, l_vmid: l.vmid, l_sid: l.sicherungs_id, l_adresse: l.adresse, l_von: l.von, l_am: l.am, l_zustand: l.zustand,
  l_status: l.status || null, l_grund: null, l_snapshot: null, l_erreicht: null, l_ende: l.beendet_am || null, l_aktion: l.pc_aktion || null,
} : leer);
const letzterLauf = (id) => db.laeufe.filter((l) => l.station_id === id).slice(-1)[0];

async function query(sql, p = []) {
  const s = sql.replace(/\s+/g, ' ');
  if (/^\s*(CREATE|ALTER)/i.test(s)) return { rows: [] };
  if (s.includes('FROM stations s LEFT JOIN pc_sicherung p')) {
    return { rows: stationen.filter((z) => !p.length || z.id === p[0]).map((z) => ({ ...z, ...laufZeile(letzterLauf(z.id)) })) };
  }
  if (s.includes('FROM pc_sicherung p LEFT JOIN LATERAL')) {
    return { rows: db.eigene.filter((e) => !p.length || e.station_id === p[0]).map((e) => ({
      id: e.station_id, role: 'eigen', hostname: e.name, haus: null, standort: null, hardware: null, last_seen_ip: null, status: null, eigen: true,
      p_mac: e.mac, p_adresse: e.adresse, p_vmid: e.vmid, p_auto: Boolean(e.auto), p_auto_am: e.auto_am || null, p_auto_fehler: e.auto_fehler || null,
      ...laufZeile(letzterLauf(e.station_id)) })) };
  }
  if (s.includes('FROM stations s LEFT JOIN LATERAL')) return { rows: [] }; // agentInfos
  if (s.startsWith('SELECT station_id FROM pc_sicherung WHERE vmid')) {
    return { rows: db.eigene.filter((e) => e.vmid === p[0] && e.station_id !== p[1]).map((e) => ({ station_id: e.station_id })) };
  }
  if (s.startsWith('SELECT vmid FROM pc_sicherung WHERE vmid IS NOT NULL')) return { rows: db.eigene.filter((e) => e.vmid).map((e) => ({ vmid: e.vmid })) };
  if (s.includes('INSERT INTO pc_sicherung (station_id, eigen')) {
    if (db.eigene.some((e) => e.station_id === p[0])) { const e = new Error('dup'); e.code = '23505'; throw e; }
    db.eigene.push({ station_id: p[0], name: p[1], mac: p[2], adresse: p[3], vmid: p[4] });
    return { rows: [] };
  }
  if (s.includes('INSERT INTO pc_sicherung (station_id, auto_sichern')) {
    const e = db.eigene.find((x) => x.station_id === p[0]);
    if (e) Object.assign(e, { auto: p[1], auto_am: null, auto_fehler: null });
    return { rows: [] };
  }
  if (s.startsWith('UPDATE pc_sicherung SET auto_versuch_am')) {
    const e = db.eigene.find((x) => x.station_id === p[0]);
    if (!e || !e.auto || e.auto_am) return { rows: [] };
    e.auto_am = new Date(); e.auto_fehler = null;
    return { rows: [{ station_id: e.station_id }] };
  }
  if (s.startsWith('UPDATE pc_sicherung SET auto_fehler')) { db.eigene.find((x) => x.station_id === p[0]).auto_fehler = p[1]; return { rows: [] }; }
  if (s.includes('INSERT INTO pc_sicherung (station_id, vmid')) { // vergebene VM-Nummer einer Station
    return { rows: [] };
  }
  if (s.startsWith('UPDATE pc_sicherung SET name=')) {
    const e = db.eigene.find((x) => x.station_id === p[0]);
    Object.assign(e, { name: p[1], mac: p[2], adresse: p[3], vmid: p[4] });
    return { rows: [] };
  }
  if (s.includes('INSERT INTO pc_sicherung_lauf')) {
    const l = { id: db.nextLauf++, station_id: p[0], sicherungs_id: p[1], vmid: p[2], mac: p[3], adresse: p[4], zustand: 'gestartet', vormerkung_weg: false, von: p[6], am: new Date() };
    db.laeufe.push(l);
    return { rows: [{ id: l.id }] };
  }
  if (s.startsWith('UPDATE pc_sicherung_lauf SET vormerkung_weg')) { db.laeufe.find((l) => l.id === p[0]).vormerkung_weg = true; return { rows: [] }; }
  if (s.startsWith('UPDATE pc_sicherung_lauf SET pc_aktion')) { db.laeufe.find((l) => l.id === p[0]).pc_aktion = p[1]; return { rows: [] }; }
  if (s.startsWith('SELECT * FROM pc_sicherung_lauf WHERE beendet_am IS NULL')) return { rows: db.laeufe.filter((l) => !l.beendet_am) };
  if (s.startsWith('UPDATE pc_sicherung_lauf SET zustand=$2, status=$3')) {
    const l = db.laeufe.find((x) => x.id === p[0]);
    Object.assign(l, { zustand: p[1], beendet_am: p[5] ? new Date() : null });
    return { rows: [] };
  }
  if (s.includes('INSERT INTO station_events')) { db.ereignisse.push({ id: p[0], art: p[1], text: p[3] }); return { rows: [] }; }
  if (s.includes('FROM station_events e')) {
    return { rows: db.ereignisse.filter((e) => p[0].includes(e.art)).map((e, i) => ({ id: String(i + 1), station_id: e.id, art: e.art, text: e.text, erstellt: new Date(0), name: e.id })).reverse() };
  }
  throw new Error('unbekannte Abfrage: ' + s.slice(0, 100));
}
const pool = {
  query,
  connect: async () => ({
    query: async (sql, p) => {
      if (/^DELETE FROM pc_sicherung_lauf/.test(sql)) db.laeufe = db.laeufe.filter((l) => l.station_id !== p[0]);
      else if (/^DELETE FROM pc_sicherung /.test(sql)) db.eigene = db.eigene.filter((e) => e.station_id !== p[0]);
      return { rows: [] };
    },
    release() {},
  }),
};
const reg = (modul, exports) => { const pfad = require.resolve(modul); require.cache[pfad] = { id: pfad, filename: pfad, loaded: true, exports }; };
reg('../lib/db', { pool, auditCtx: () => ({}) });
reg('../middleware/auth', {
  authMiddleware: (req, res, next) => { req.user = { email: 'technik@example.org', groups: ['technik'] }; next(); },
});
const gemeldet = [];
reg('../lib/push-melden', { APPS: { sicherungen: 'ch.rosenweg4303.sicherungen' }, melden: (x) => { gemeldet.push(x); return Promise.resolve({}); } });
const { sicherungenRouter, alleNachfuehren } = require('../routes/sicherungen');

// ─── Server ─────────────────────────────────────────────────────────
const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/sicherungen', sicherungenRouter({ pveAPI: async () => [{ vmid: 100, name: 'web', type: 'qemu', status: 'running' }] }));
let server; let basis;
test.before(async () => { server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r)); basis = `http://127.0.0.1:${server.address().port}/api/sicherungen`; });
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const rufen = async (methode, pfad, body) => {
  const r = await fetch(basis + pfad, { method: methode, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { code: r.status, d: await r.json() };
};
const setzeStatus = (o) => fs.writeFileSync(f('status'), JSON.stringify(o));
const vorgemerkt = () => fs.readFileSync(f('pxe'), 'utf8').split('\n').filter(Boolean);
const sshLog = () => fs.readFileSync(f('log'), 'utf8').split('\n').filter(Boolean);

test('PC eintragen, ändern und löschen', async () => {
  let r = await rufen('POST', '/pcs', { name: '', mac: '' });
  assert.equal(r.code, 400);
  r = await rufen('POST', '/pcs', { name: 'Büro-PC 3', mac: 'a8:bb:cc:dd:ee:03', adresse: '10.1.2.3' });
  assert.equal(r.code, 201);
  assert.equal(r.d.id, 'manuell-buero-pc-3');

  // doppelt: gleiche Kennung, gleiche MAC (auch gegenüber Stationen: gleicher Name)
  assert.equal((await rufen('POST', '/pcs', { name: 'büro-pc 3' })).code, 409);
  assert.equal((await rufen('POST', '/pcs', { name: 'Anderer', mac: 'a8-bb-cc-dd-ee-03' })).code, 409);
  assert.equal((await rufen('POST', '/pcs', { name: 'r9-pc1' })).code, 409);
  // VM-Nummer: eine echte VM, falscher Bereich
  assert.equal((await rufen('POST', '/pcs', { name: 'Test A', vmid: 100 })).code, 400);
  assert.equal((await rufen('POST', '/pcs', { name: 'Test B', vmid: 9005 })).code, 201);
  assert.equal((await rufen('POST', '/pcs', { name: 'Test C', vmid: 9005 })).code, 409);

  // Liste: Stationen und eigene PCs, mit Marke „eigen“
  const l = await rufen('GET', '/pcs');
  assert.equal(l.code, 200);
  const byId = Object.fromEntries(l.d.pcs.map((p) => [p.id, p]));
  assert.equal(byId['manuell-buero-pc-3'].eigen, true);
  assert.equal(byId['manuell-buero-pc-3'].mac, 'a8-bb-cc-dd-ee-03');
  assert.equal(byId['manuell-buero-pc-3'].ip, '10.1.2.3');
  assert.equal(byId['win-1'].eigen, false);
  assert.equal(byId['manuell-test-b'].vmid, 9005);

  // ändern: Name, VM-Nummer, MAC
  r = await rufen('PUT', '/pcs/manuell-test-b', { name: 'Test B2', mac: '', adresse: '', vmid: '9006' });
  assert.equal(r.code, 200);
  assert.equal(db.eigene.find((e) => e.station_id === 'manuell-test-b').name, 'Test B2');
  assert.equal(db.eigene.find((e) => e.station_id === 'manuell-test-b').vmid, 9006);
  // Stationen: Name und VM-Nummer werden nicht angenommen, MAC schon geprüft
  assert.equal((await rufen('PUT', '/pcs/win-1', { mac: 'quatsch' })).code, 400);

  // löschen: Stationen nie; eigene nur ohne Vormerkung
  assert.equal((await rufen('DELETE', '/pcs/win-1')).code, 400);
  assert.equal((await rufen('POST', '/pcs/manuell-buero-pc-3/vormerkung')).code, 200);
  assert.deepEqual(vorgemerkt(), ['a8-bb-cc-dd-ee-03']);
  r = await rufen('DELETE', '/pcs/manuell-buero-pc-3');
  assert.equal(r.code, 409);
  assert.match(r.d.error, /vorgemerkt/);
  assert.equal((await rufen('PUT', '/pcs/manuell-buero-pc-3', { name: 'Buero-PC 3', mac: 'a8:bb:cc:dd:ee:04' })).code, 409); // MAC ändern bei Vormerkung
  assert.equal((await rufen('DELETE', '/pcs/manuell-buero-pc-3/vormerkung')).code, 200);
  assert.deepEqual(vorgemerkt(), []);
  // laufende Sicherung verhindert Löschen
  db.laeufe.push({ id: 99, station_id: 'manuell-buero-pc-3', sicherungs_id: 'buero-pc-3', vmid: 9001, adresse: '10.1.2.3', zustand: 'laeuft', beendet_am: null, am: new Date() });
  assert.equal((await rufen('DELETE', '/pcs/manuell-buero-pc-3')).code, 409);
  assert.equal((await rufen('PUT', '/pcs/manuell-buero-pc-3', { name: 'Buero-PC 3' })).code, 409);
  db.laeufe = [];
  assert.equal((await rufen('DELETE', '/pcs/manuell-buero-pc-3')).code, 200);
  assert.equal(db.eigene.some((e) => e.station_id === 'manuell-buero-pc-3'), false);
  assert.equal((await rufen('DELETE', '/pcs/manuell-buero-pc-3')).code, 404);
  assert.ok(db.ereignisse.some((e) => e.art === 'sicherung-pc-geloescht'));
});

test('Sicherung starten trägt die Vormerkung aus; danach ERFOLG, Neustart nur dann', async () => {
  db.laeufe = []; db.ereignisse = [];
  const id = 'manuell-test-b';
  await rufen('PUT', `/pcs/${id}`, { name: 'Test B2', mac: 'a8:bb:cc:dd:ee:07', adresse: '10.7.7.7', vmid: '9006' });
  assert.equal((await rufen('POST', `/pcs/${id}/vormerkung`)).code, 200);
  assert.deepEqual(vorgemerkt(), ['a8-bb-cc-dd-ee-07']);

  // Der PC steht im Sicherungs-System und wartet
  setzeStatus({ zustand: 'wartet', id: '' });
  let r = await rufen('POST', `/pcs/${id}/neustart`);
  assert.equal(r.code, 409, 'vor dem Start kein Neustart');
  assert.match(r.d.error, /erfolgreich/);

  r = await rufen('POST', `/pcs/${id}/start`);
  assert.equal(r.code, 200, JSON.stringify(r.d));
  assert.equal(r.d.vormerkung, 'ausgetragen');
  assert.deepEqual(vorgemerkt(), [], 'Vormerkung ist weg');
  assert.equal(db.laeufe.at(-1).vormerkung_weg, true);
  assert.ok(db.ereignisse.some((e) => e.art === 'sicherung-vormerkung-weg' && /automatisch/.test(e.text)));
  assert.ok(sshLog().some((z) => z.startsWith('root@10.7.7.7|sichern ') && z.includes('--token-stdin')));

  // läuft: kein Neustart, kein Ausschalten
  setzeStatus({ zustand: 'laeuft', id: 'test-b2 (VM 9006)' });
  assert.equal((await rufen('POST', `/pcs/${id}/ausschalten`)).code, 409);

  // Lauf endet mit Erfolg; die Seite sieht den PC trotz ausgetragener Vormerkung weiter
  setzeStatus({ zustand: 'erfolg', id: 'test-b2 (VM 9006)', snapshot: 'vm/9006/2026-12-01T10:00:00Z' });
  Object.assign(db.laeufe.at(-1), { zustand: 'erfolg', beendet_am: new Date() });
  await new Promise((ok) => setTimeout(ok, 4200)); // der Stand des PCs wird 4 s zwischengespeichert
  let l = await rufen('GET', '/pcs');
  let p = l.d.pcs.find((x) => x.id === id);
  assert.equal(p.vorgemerkt, false);
  assert.equal(p.live.status.zustand, 'erfolg');

  // anderer PC auf derselben Adresse: nicht erlaubt
  setzeStatus({ zustand: 'erfolg', id: 'fremder-pc (VM 9100)' });
  assert.match((await rufen('POST', `/pcs/${id}/neustart`)).d.error, /anderen PC/);

  setzeStatus({ zustand: 'erfolg', id: 'test-b2 (VM 9006)' });
  const vorher = sshLog().length;
  r = await rufen('POST', `/pcs/${id}/neustart`);
  assert.equal(r.code, 200, JSON.stringify(r.d));
  const neu = sshLog().slice(vorher).filter((z) => z.startsWith('root@10.7.7.7|') && z.includes('rosenweg-neustart'));
  assert.equal(neu.length, 1);
  assert.match(neu[0], /nohup sh -c 'sleep 2; exec \/usr\/local\/sbin\/rosenweg-neustart'/);
  assert.equal(db.laeufe.at(-1).pc_aktion, 'neustart');
  assert.ok(db.ereignisse.some((e) => e.art === 'sicherung-pc-neustart'));

  // nach „neu starten“ fragt die Seite nicht mehr nach dem PC
  const log2 = sshLog().length;
  l = await rufen('GET', '/pcs');
  p = l.d.pcs.find((x) => x.id === id);
  assert.equal(p.live, undefined);
  assert.equal(sshLog().slice(log2).some((z) => z.startsWith('root@10.7.7.7|')), false);

  // Ausschalten geht gleich
  db.laeufe.at(-1).pc_aktion = null;
  assert.equal((await rufen('POST', `/pcs/${id}/ausschalten`)).code, 200);
  assert.ok(sshLog().some((z) => z.includes('rosenweg-ausschalten')));
});

test('Neustart trägt eine noch liegende Vormerkung aus, sonst Abbruch', async () => {
  const id = 'manuell-test-b';
  db.laeufe.at(-1).pc_aktion = null;
  setzeStatus({ zustand: 'erfolg', id: 'test-b2 (VM 9006)' });
  fs.writeFileSync(f('pxe'), 'a8-bb-cc-dd-ee-07\n');
  const r = await rufen('POST', `/pcs/${id}/neustart`);
  assert.equal(r.code, 200);
  assert.deepEqual(vorgemerkt(), []);
});

test('Einrichtung: was fehlt, steht in Klartext in der Antwort', async () => {
  const r = await rufen('GET', '/pcs');
  assert.ok(Array.isArray(r.d.hilfe));
  const ids = r.d.hilfe.map((h) => h.id);
  assert.ok(ids.includes('adressen'));
  // Geheimnisse gehören nicht in die Antwort
  assert.equal(JSON.stringify(r.d).includes('geheim'), false);
});

test('Rückfall: der Hintergrundlauf trägt eine liegen gebliebene Vormerkung aus', async () => {
  db.laeufe = [{ id: 50, station_id: 'manuell-test-b', sicherungs_id: 'test-b2', vmid: 9006, mac: 'a8-bb-cc-dd-ee-07', adresse: '10.7.7.7',
    zustand: 'laeuft', vormerkung_weg: false, beendet_am: null, am: new Date() }];
  setzeStatus({ zustand: 'laeuft', id: 'test-b2 (VM 9006)' });
  fs.writeFileSync(f('pxe'), 'a8-bb-cc-dd-ee-07\n');
  await alleNachfuehren();
  assert.deepEqual(vorgemerkt(), []);
  assert.equal(db.laeufe[0].vormerkung_weg, true);
  // zweiter Durchgang fasst CT 135 nicht mehr an
  const vorher = sshLog().filter((z) => z.startsWith('pxe@')).length;
  await alleNachfuehren();
  assert.equal(sshLog().filter((z) => z.startsWith('pxe@')).length, vorher);
});

// ─── „danach automatisch sichern“ ───────────────────────────────────
let autoNr = 0;
async function autoPc(auto, ip) {
  autoNr++;
  const mac = `a8-bb-cc-dd-ee-${(0x40 + autoNr).toString(16)}`;
  const id = `manuell-auto-${autoNr}`;
  assert.equal((await rufen('POST', '/pcs', { name: `Auto ${autoNr}`, mac, adresse: ip, vmid: String(9100 + autoNr) })).code, 201);
  assert.equal((await rufen('POST', `/pcs/${id}/vormerkung`, auto === undefined ? {} : { auto })).code, 200);
  return { id, mac, ip, e: () => db.eigene.find((x) => x.station_id === id) };
}
const sichernAufrufe = (ip) => sshLog().filter((z) => z.startsWith(`root@${ip}|sichern `)).length;
const setzeBereit = () => setzeStatus({ zustand: 'wartet', id: '' });

test('Auto-Start: nur mit Häkchen (Standard an), nur bei „wartet“, nur einmal', async () => {
  db.laeufe = [];
  // ohne Häkchen: kein Start
  const ohne = await autoPc(false, '10.8.1.1');
  assert.equal(ohne.e().auto, false);
  setzeBereit();
  await alleNachfuehren();
  assert.equal(sichernAufrufe(ohne.ip), 0);
  assert.deepEqual(vorgemerkt(), [ohne.mac], 'ohne Häkchen bleibt die Vormerkung liegen');
  assert.equal((await rufen('DELETE', `/pcs/${ohne.id}/vormerkung`)).code, 200);

  // mit Häkchen (Standard): erst wenn „wartet“ gemeldet wird
  const mit = await autoPc(undefined, '10.8.1.2');
  assert.equal(mit.e().auto, true, 'Standard ist an');
  setzeStatus({ zustand: 'laeuft', id: 'auto (VM 1)' }); // z. B. noch eine andere Sicherung dort
  await alleNachfuehren();
  setzeStatus({ zustand: 'erfolg', id: 'auto (VM 1)' });
  await alleNachfuehren();
  assert.equal(sichernAufrufe(mit.ip), 0, 'nur bei wartet');
  assert.equal(mit.e().auto_am, null, 'der eine Versuch ist noch nicht verbraucht');

  // PC ist im Sicherungs-System und wartet: die API startet selbst
  // (neue Adresse, damit der 4-Sekunden-Zwischenspeicher des Stands nicht dazwischenfunkt)
  mit.ip = '10.8.1.3';
  assert.equal((await rufen('PUT', `/pcs/${mit.id}`, { mac: mit.mac, adresse: mit.ip })).code, 200);
  const ereignisse = db.ereignisse.length;
  setzeBereit();
  await alleNachfuehren();
  assert.equal(sichernAufrufe(mit.ip), 1);
  const l = db.laeufe.find((x) => x.station_id === mit.id);
  assert.equal(l.von, 'automatisch');
  assert.ok(l.vormerkung_weg);
  assert.deepEqual(vorgemerkt(), [], 'danach ausgetragen wie beim Klick');
  assert.ok(db.ereignisse.slice(ereignisse).some((e) => e.art === 'sicherung-gestartet' && /automatisch/.test(e.text)));
  // Token nur über stdin: nie auf der Befehlszeile
  assert.equal(sshLog().filter((z) => z.includes('geheim')).length, 0);

  // nicht doppelt: weiterer Durchgang, auch nach Ende des Laufs und erneutem „wartet“
  await alleNachfuehren();
  Object.assign(l, { zustand: 'erfolg', beendet_am: new Date() });
  await alleNachfuehren();
  assert.equal(sichernAufrufe(mit.ip), 1);
  // neu vormerken setzt den Versuch zurück (neuer Anlauf, aber nur dort)
  assert.equal((await rufen('POST', `/pcs/${mit.id}/vormerkung`, { auto: true })).code, 200);
  assert.equal(mit.e().auto_am, null);
});

test('Auto-Start: Fehlschlag steht auf der Seite, kein zweiter Versuch, Knopf geht weiter', async () => {
  const pc = await autoPc(true, '10.8.2.1');
  setzeBereit();
  fs.writeFileSync(f('fail'), '');
  await alleNachfuehren();
  assert.equal(sichernAufrufe(pc.ip), 1, 'ein Versuch');
  assert.match(pc.e().auto_fehler, /nicht gestartet.*Token abgelehnt/);
  assert.equal(db.laeufe.some((x) => x.station_id === pc.id), false, 'kein Lauf angelegt');
  assert.ok(db.ereignisse.some((e) => e.art === 'sicherung-auto-fehlgeschlagen' && e.id === pc.id));
  await alleNachfuehren();
  assert.equal(sichernAufrufe(pc.ip), 1, 'kein zweiter Versuch');
  assert.ok(vorgemerkt().includes(pc.mac), 'Vormerkung bleibt, wenn nichts gestartet ist');

  // Die Seite bekommt den Grund
  const r = await rufen('GET', '/pcs');
  const p = r.d.pcs.find((x) => x.id === pc.id);
  assert.equal(p.auto_sichern, true);
  assert.match(p.auto_fehler, /Token abgelehnt/);
  assert.ok(p.auto_versuch_am);

  // Der Knopf geht weiter (ohne die Störung)
  fs.rmSync(f('fail'));
  const k = await rufen('POST', `/pcs/${pc.id}/start`);
  assert.equal(k.code, 200, JSON.stringify(k.d));
  assert.equal(db.laeufe.find((x) => x.station_id === pc.id).von, 'technik@example.org');
});

test('Chromecasts und eigene VMs: nicht in der Liste, kein Start, der Name bleibt für den echten PC frei', async () => {
  const basisZ = stationen[0];
  stationen.push(
    { ...basisZ, id: 'cast', role: 'chromecast', hostname: 'Cast', hardware: { mac: 'a4:77:33:a5:78:e6' } },
    { ...basisZ, id: 'vm-1', hostname: 'VM-PC', hardware: { macs: { eth0: 'bc:24:11:be:c0:9b' } } },
  );
  try {
    const { d } = await rufen('GET', '/pcs');
    assert.ok(d.pcs.some((p) => p.id === basisZ.id));
    assert.ok(!d.pcs.some((p) => ['cast', 'vm-1'].includes(p.id)));
    for (const pfad of ['ablauf', 'vormerkung', 'start']) {
      const r = await rufen('POST', `/pcs/vm-1/${pfad}`, {});
      assert.equal(r.status ?? r.s ?? r.code, 409, pfad);
      assert.match(r.d.error, /eigene VM/);
    }
    const neu = await rufen('POST', '/pcs', { name: 'VM-PC', mac: 'a8:bb:cc:dd:ee:77' });
    assert.ok(neu.d.ok, JSON.stringify(neu.d));
  } finally { stationen.splice(-2); db.eigene = db.eigene.filter((e) => e.name !== 'VM-PC'); }
});

test('Meldungen: Ende der Sicherung und gescheiterter Auto-Start, mit Push an Technik/Präsident', async () => {
  const r = await rufen('GET', '/meldungen');
  assert.equal(r.code, 200);
  const arten = new Set(r.d.meldungen.map((m) => m.art));
  assert.ok(arten.has('auto-fehlgeschlagen'), [...arten].join());
  for (const a of arten) assert.ok(['erfolg', 'nicht_in_ordnung', 'fehler', 'verloren', 'auto-fehlgeschlagen', 'ablauf-fertig'].includes(a), a);
  const m = r.d.meldungen[0];
  assert.deepEqual(Object.keys(m).sort(), ['art', 'id', 'name', 'pc', 'text', 'zeit']);
  // Push je Meldung (auch die Sicherung mit ERFOLG weiter oben), nie fuer "gestartet"/"vorgemerkt":
  // die Datei hat viel mehr Ereignisse geschrieben als gemeldet
  assert.ok(gemeldet.length >= 2, String(gemeldet.length));
  assert.ok(gemeldet.length <= 8, String(gemeldet.length));
  const g = gemeldet[0];
  assert.equal(g.app, 'ch.rosenweg4303.sicherungen');
  assert.equal(g.art, 'sicherung');
  assert.equal(g.wer({ groups: ['technik'] }), true);
  assert.equal(g.wer({ groups: ['bewohner'] }), false);
});
