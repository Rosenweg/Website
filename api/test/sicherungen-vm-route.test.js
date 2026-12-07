// node --test api/test/sicherungen-vm-route.test.js
// routes/sicherungen.js: Abbild-Stand, Vorbereitung, Wiederherstellen und Umstellen.
// Ohne Datenbank, Proxmox und Backup-Server: Pool, pveAPI, GitHub und ssh sind Attrappen,
// der PBS ist ein kleiner HTTPS-Server mit selbst erzeugtem Zertifikat (Fingerabdruck wird geprüft).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sicherungen-vm-test-'));
const f = (n) => path.join(dir, n);
for (const n of ['key', 'pxe_key', 'known', 'umstell_key', 'umstell_known']) fs.writeFileSync(f(n), 'x');
fs.writeFileSync(f('log'), '');
fs.writeFileSync(f('version'), 'commit=aaaaaaa1\nsicherung_commit=aaaaaaa1\nsicherung_datum=2026-11-26T13:49:00Z\nbau=2026-11-26T13:50:00Z\nungespeichert=0\n');
fs.writeFileSync(f('status'), JSON.stringify({ zustand: 'wartet', id: '' }));
fs.writeFileSync(f('umstell_status'), 'keiner\n');
fs.mkdirSync(f('bin'));
// ssh-Attrappe: CT 135 (version), Sicherungs-System (Status, sichern), PVE-Knoten (pruefen/umstellen/status)
fs.writeFileSync(f('bin/ssh'), `#!/bin/sh
for a; do ziel=$befehl; befehl=$a; done
echo "$ziel|$befehl|SB=$ROSENWEG_SECURE_BOOT" >> '${f('log')}'
case "$ziel" in
  pxe@*) case "$befehl" in
    version) [ -e '${f('keine_version')}' ] && { echo 'fehlt' >&2; exit 3; }; cat '${f('version')}' ;;
    liste) ;;
  esac ;;
  pveumstellen@*) case "$befehl" in
    pruefen*) [ -e '${f('pruefen_fehler')}' ] && { echo 'FEHLER: VM 9002 hat noch nicht angewandte Änderungen' >&2; exit 1; }; echo geprueft ;;
    umstellen*) echo gestartet ;;
    status*) cat '${f('umstell_status')}' ;;
  esac ;;
  root@*) case "$befehl" in
    *rosenweg-status*) cat '${f('status')}' ;;
    *) cat > /dev/null ;;
  esac ;;
esac
exit 0
`, { mode: 0o755 });

// PBS-Attrappe mit eigenem Zertifikat
const KEY = f('pbs.key'); const CRT = f('pbs.crt');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', KEY, '-out', CRT, '-subj', '/CN=pbs-test', '-days', '2'], { stdio: 'ignore' });
const fp = execFileSync('openssl', ['x509', '-in', CRT, '-noout', '-fingerprint', '-sha256']).toString().trim().split('=')[1].toLowerCase();
const snapshots = [
  { 'backup-type': 'vm', 'backup-id': '9001', 'backup-time': 1764590400, size: 5e11, comment: 'r9-pc1 – PC-Abbild', verification: { state: 'ok' } },
  { 'backup-type': 'vm', 'backup-id': '9001', 'backup-time': 1764504000, size: 5e11 },
];
const pbs = https.createServer({ key: fs.readFileSync(KEY), cert: fs.readFileSync(CRT) }, (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url.includes('/namespace')) return res.end(JSON.stringify({ data: [{ ns: 'Rosenweg9/pc' }] }));
  if (req.url.includes('/snapshots')) return res.end(JSON.stringify({ data: snapshots }));
  res.end(JSON.stringify({ data: {} }));
});

const PBS_PORT = 45000 + Math.floor(Math.random() * 10000);
Object.assign(process.env, {
  PBS_URL: `https://127.0.0.1:${PBS_PORT}`,
  PATH: `${f('bin')}:${process.env.PATH}`,
  SICHERUNG_SSH_KEY: f('key'), PXE_VORMERK_SSH_KEY: f('pxe_key'), PXE_KNOWN_HOSTS: f('known'),
  PXE_VORMERK_ZIEL: 'pxe@ct135', PBS_PC_TOKEN: 'geheim', UNIFI_API_KEY: '',
  PBS_FINGERPRINT: fp, PBS_AUDIT_TOKEN: 'a@pbs!b:c',
  PVE_UMSTELLEN_SSH_KEY: f('umstell_key'), PVE_UMSTELLEN_KNOWN_HOSTS: f('umstell_known'),
  PVE_UMSTELLEN_BENUTZER: 'pveumstellen', PVE_KNOTEN_ADRESSEN: 'pve1=10.0.0.11,pve2=10.0.0.12',
  SICHERUNG_GITHUB_TOKEN: 'ghp_test',
});

// ─── Attrappen: Datenbank ───────────────────────────────────────────
const db = { jobs: [], ereignisse: [], vorbereitung: null, nextJob: 1 };
const stationen = [
  { id: 'win-1', role: 'windows', hostname: 'R9-PC1', haus: '9', standort: null, hardware: { macs: { eth0: 'a8:bb:cc:dd:ee:01' } }, last_seen_ip: null, status: 'aktiv', eigen: false, p_mac: null, p_adresse: '10.9.9.1', p_vmid: 9001 },
];
const leer = { l_id: null, l_vmid: null, l_sid: null, l_adresse: null, l_von: null, l_am: null, l_zustand: null, l_status: null, l_grund: null, l_snapshot: null, l_erreicht: null, l_ende: null, l_aktion: null };
async function query(sql, p = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (/^\s*(CREATE|ALTER)/i.test(s)) return { rows: [] };
  if (s.includes('FROM stations s LEFT JOIN pc_sicherung p')) return { rows: stationen.map((z) => ({ ...z, ...leer })) };
  if (s.includes('FROM pc_sicherung p LEFT JOIN LATERAL')) return { rows: [] };
  if (s.includes('FROM stations s LEFT JOIN LATERAL')) {
    return { rows: [{ id: 'win-1', agent_protokoll: 2, agent_plattform: 'windows', agent_modus: 'voll', agent_gesehen_am: new Date(), ...(db.vorbereitung || {}) }] };
  }
  if (s.includes("art = 'sicherung_vorbereiten' AND ergebnis = 'ok'")) {
    return { rows: db.vorbereitung && db.vorbereitung.v_ergebnis === 'ok' ? [{ ergebnis_text: db.vorbereitung.v_text }] : [] };
  }
  if (s.startsWith('SELECT vmid FROM pc_sicherung WHERE vmid IS NOT NULL')) return { rows: [] };
  if (s.includes('INSERT INTO pc_sicherung (station_id, vmid')) return { rows: [] };
  if (s.startsWith('SELECT DISTINCT ON (station_id) * FROM pc_sicherung_job')) {
    const m = new Map(); for (const j of db.jobs) m.set(j.station_id, j); return { rows: [...m.values()] };
  }
  if (s.startsWith('SELECT id, art FROM pc_sicherung_job')) return { rows: db.jobs.filter((j) => j.station_id === p[0] && j.zustand === 'laeuft') };
  if (s.startsWith("SELECT vmid FROM pc_sicherung_job WHERE station_id = $1 AND art = 'wiederherstellen'")) {
    return { rows: db.jobs.filter((j) => j.station_id === p[0] && j.art === 'wiederherstellen' && j.zustand === 'erfolg').slice(-1) };
  }
  if (s.startsWith('INSERT INTO pc_sicherung_job')) {
    const j = s.includes("'wiederherstellen'")
      ? { id: db.nextJob++, station_id: p[0], art: 'wiederherstellen', vmid: p[1], backup_vmid: p[2], knoten: p[3], snapshot: p[4], upid: p[5], umstellen_danach: p[6], secure_boot: p[7], schritt: 'restore', text: p[8], gestartet_von: p[9] }
      : { id: db.nextJob++, station_id: p[0], art: 'umstellen', vmid: p[1], knoten: p[2], schritt: 'umstellung', text: p[3], gestartet_von: p[4], umstellen_danach: false };
    Object.assign(j, { zustand: 'laeuft', gestartet_am: new Date(), schritt_seit: new Date(), hinweise: null }); db.jobs.push(j);
    return { rows: [{ id: j.id }] };
  }
  if (s.startsWith("SELECT * FROM pc_sicherung_job WHERE zustand = 'laeuft'")) return { rows: db.jobs.filter((j) => j.zustand === 'laeuft') };
  if (s.startsWith('UPDATE pc_sicherung_job SET zustand=')) { const j = db.jobs.find((x) => x.id === p[0]); Object.assign(j, { zustand: p[1], text: p[2], hinweise: p[3] ? JSON.parse(p[3]) : j.hinweise, beendet_am: new Date() }); return { rows: [] }; }
  if (s.startsWith('UPDATE pc_sicherung_job SET schritt=')) { const j = db.jobs.find((x) => x.id === p[0]); if (j.schritt !== p[1]) j.schritt_seit = new Date(); Object.assign(j, { schritt: p[1], text: p[2] }); return { rows: [] }; }
  if (s.startsWith('UPDATE pc_sicherung_job SET hinweise')) { db.jobs.find((x) => x.id === p[0]).hinweise = JSON.parse(p[1]); return { rows: [] }; }
  if (s.includes('pc_sicherung_ablauf')) return { rows: [] };
  if (s.startsWith('UPDATE pc_sicherung_lauf SET vormerkung_weg')) return { rows: [] };
  if (s.startsWith('SELECT * FROM pc_sicherung_lauf WHERE beendet_am IS NULL')) return { rows: [] };
  if (s.includes('INSERT INTO pc_sicherung_lauf')) return { rows: [{ id: 1 }] };
  if (s.includes('INSERT INTO station_events')) { db.ereignisse.push({ art: p[1], text: p[3] }); return { rows: [] }; }
  throw new Error('unbekannte Abfrage: ' + s.slice(0, 100));
}
const reg = (modul, exports) => { const pfad = require.resolve(modul); require.cache[pfad] = { id: pfad, filename: pfad, loaded: true, exports }; };
reg('../lib/db', { pool: { query, connect: async () => ({ query, release() {} }) }, auditCtx: () => ({}) });
reg('../middleware/auth', { authMiddleware: (req, res, next) => { req.user = { email: 'technik@example.org', groups: ['technik'] }; next(); } });
const { sicherungenRouter, alleNachfuehren } = require('../routes/sicherungen');

// ─── Attrappen: Proxmox und GitHub ──────────────────────────────────
const pve = {
  vms: [{ vmid: 9001, name: 'r9-pc1-alt', type: 'qemu', status: 'stopped', node: 'pve2' }, { vmid: 100, name: 'web', type: 'qemu', status: 'running', node: 'pve1' }],
  aufrufe: [], taskStatus: { status: 'running' },
  ceph: { bytes_used: 1e12, bytes_total: 3e12 },
  konfig: { machine: 'pc-i440fx-11.1', bios: 'ovmf', memory: 8192, cores: 4, cpu: 'host', sata0: 'vms:vm-9002-disk-1,discard=on', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0', ostype: 'win10' },
};
async function pveAPI(method, pfad, body) {
  pve.aufrufe.push({ method, pfad, body });
  if (pfad.startsWith('/cluster/resources')) return pve.vms;
  if (pfad === '/nodes') return [{ node: 'pve1', status: 'online' }, { node: 'pve2', status: 'offline' }];
  if (method === 'POST' && /^\/nodes\/[^/]+\/qemu$/.test(pfad)) return 'UPID:pve1:00001234:00ABCDEF:6560F000:qmrestore:9002:root@pam:';
  if (pfad.includes('/tasks/')) return pve.taskStatus;
  if (pfad === '/storage/vms') return { type: 'rbd', pool: 'vms' };
  if (pfad === '/cluster/ceph/status') return { pgmap: pve.ceph };
  if (/^\/nodes\/[^/]+\/ceph\/pool\/vms\/status$/.test(pfad)) return { size: 3 };
  if (method === 'GET' && pfad.endsWith('/config')) return { ...pve.konfig };
  if (method === 'PUT' && pfad.endsWith('/config')) { for (const [k, v] of Object.entries(body)) pve.konfig[k] = v; return null; }
  throw new Error('PVE: unbekannt ' + method + ' ' + pfad);
}
const echteFetch = global.fetch;
let githubAntwort = [{ sha: 'b'.repeat(40), commit: { committer: { date: '2026-12-01T12:00:00Z' }, message: 'Sicherung: SATA zuerst\n\nDetails' } }];
global.fetch = async (url, opt) => {
  if (String(url).startsWith('https://api.github.com/')) {
    assert.match(opt.headers.Authorization, /^Bearer /);
    assert.match(String(url), /path=sicherung/);
    return { ok: true, status: 200, json: async () => githubAntwort };
  }
  return echteFetch(url, opt);
};

const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/sicherungen', sicherungenRouter({ pveAPI }));
let server; let basis;
test.before(async () => {
  await new Promise((r) => pbs.listen(PBS_PORT, '127.0.0.1', r));
  server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  basis = `http://127.0.0.1:${server.address().port}/api/sicherungen`;
});
test.after(() => { server.close(); pbs.close(); fs.rmSync(dir, { recursive: true, force: true }); global.fetch = echteFetch; });
const rufen = async (methode, pfad, body) => {
  const r = await fetch(basis + pfad, { method: methode, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { code: r.status, d: await r.json() };
};
const sshLog = () => fs.readFileSync(f('log'), 'utf8').split('\n').filter(Boolean);
const win = (d) => d.pcs.find((p) => p.id === 'win-1');

const vorb = (o, ergebnis = 'ok') => ({
  v_id: 7, v_von: 'technik', v_angelegt: new Date(), v_gueltig: new Date(Date.now() + 600000), v_abgeholt: new Date(), v_erledigt: new Date(), v_ergebnis: ergebnis,
  v_text: 'ROSENWEG-VORBEREITUNG ' + JSON.stringify({ treiber: 'ok', treiber_fehler: '', gastagent: 'ok', secure_boot: 'aus', bitlocker: 'aus', bitlocker_laufwerke: [], windows_build: 28000, ...o }),
});

test('Abbild-Stand: älter als main -> Warnung; gleicher Stand -> in Ordnung; Hinweise zur Einrichtung', async () => {
  let r = await rufen('GET', '/pcs?frisch=1');
  assert.equal(r.code, 200);
  assert.equal(r.d.abbild.version.sicherung_commit, 'aaaaaaa1');
  assert.equal(r.d.abbild.soll.titel, 'Sicherung: SATA zuerst');
  assert.equal(r.d.abbild.bewertung.stufe, 'warnung');
  assert.equal(r.d.abbild.bewertung.veraltet, true);
  assert.match(r.d.abbild.bewertung.text, /älter als der letzte Commit unter sicherung\//);
  assert.ok(sshLog().some((z) => z.startsWith('pxe@ct135|version|')));

  // neu gebaut und ausgerollt: gleicher Commit
  fs.writeFileSync(f('version'), `commit=${'b'.repeat(40)}\nsicherung_commit=${'b'.repeat(40)}\nsicherung_datum=2026-12-01T12:00:00Z\nbau=2026-12-01T13:00:00Z\nungespeichert=0\n`);
  r = await rufen('GET', '/pcs?frisch=1');
  assert.equal(r.d.abbild.bewertung.stufe, 'ok');
  assert.equal(r.d.abbild.bewertung.veraltet, false);

  // Abbild ohne Versionsdatei: Warnung „kein Stand“
  fs.writeFileSync(f('keine_version'), '');
  r = await rufen('GET', '/pcs?frisch=1');
  assert.equal(r.d.abbild.version, null);
  assert.equal(r.d.abbild.bewertung.stufe, 'warnung');
  fs.rmSync(f('keine_version'));
});

test('Live-Status zeigt den Stand des Abbilds, in dem der PC läuft', async () => {
  fs.writeFileSync(f('status'), JSON.stringify({ zustand: 'wartet', id: '', abbild: { commit: 'aaaaaaa1', sicherung_commit: 'aaaaaaa1', sicherung_datum: '2026-11-26T13:49:00Z', bau: '2026-11-26T13:50:00Z', ungespeichert: false } }));
  const r = await rufen('GET', '/pcs?pruefen=win-1&frisch=1');
  assert.equal(win(r.d).live.status.abbild.sicherung_commit, 'aaaaaaa1');
  assert.equal(win(r.d).live_abbild.veraltet, true, 'der PC läuft im alten Abbild');
});

test('Vorbereitung: Ergebnis des Agenten und Secure Boot geht an sichern', async () => {
  db.vorbereitung = null;
  let r = await rufen('GET', '/pcs');
  assert.equal(win(r.d).agent.kann_vorbereiten, true);
  assert.equal(win(r.d).agent.vorbereitung.zustand, 'offen');
  db.vorbereitung = vorb({ secure_boot: 'an', bitlocker: 'an', bitlocker_laufwerke: ['C:'] });
  r = await rufen('GET', '/pcs');
  assert.equal(win(r.d).agent.vorbereitung.zustand, 'warnung');
  assert.match(win(r.d).agent.vorbereitung.hinweise.join(' '), /Secure Boot ist an/);
  db.vorbereitung = vorb({ secure_boot: 'aus' });
  r = await rufen('GET', '/pcs');
  assert.equal(win(r.d).agent.vorbereitung.zustand, 'ok');

  // Sicherung starten: ROSENWEG_SECURE_BOOT=aus kommt als Umgebung an (nicht als Option)
  fs.writeFileSync(f('status'), JSON.stringify({ zustand: 'wartet', id: '' }));
  r = await rufen('POST', '/pcs/win-1/start');
  assert.equal(r.code, 200, JSON.stringify(r.d));
  const z = sshLog().filter((l) => l.startsWith('root@10.9.9.1|sichern')).pop();
  assert.match(z, /\|SB=aus$/);
  assert.doesNotMatch(z, /secure/i);
  // ohne gemeldeten Wert wird nichts mitgeschickt
  db.vorbereitung = null; db.ereignisse.length = 0;
  await rufen('POST', '/pcs/win-1/start').catch(() => {});
});

test('Wiederherstellen: Restore, Nachbearbeitung, Umstellung, mit Karte nur nach Bestätigung vorgesehen', async () => {
  db.vorbereitung = vorb({ secure_boot: 'aus' });
  db.jobs.length = 0; pve.aufrufe.length = 0;
  const r = await rufen('POST', '/pcs/win-1/wiederherstellen', {});
  assert.equal(r.code, 200, JSON.stringify(r.d));
  // 9001 gibt es im Cluster (r9-pc1-alt): nächste freie Nummer, Knoten pve1 (pve2 ist offline), Umstellen danach (Standard an)
  assert.equal(r.d.vmid, 9002);
  assert.equal(r.d.knoten, 'pve1');
  assert.equal(r.d.umstellen, true);
  const post = pve.aufrufe.find((x) => x.method === 'POST');
  assert.ok(pve.aufrufe.some((x) => x.pfad === '/cluster/ceph/status'), 'Platz vor dem Restore geprueft');
  assert.equal(post.pfad, '/nodes/pve1/qemu');
  assert.deepEqual(post.body, { vmid: 9002, archive: 'PBS-PC-Sicherungen:backup/vm/9001/2025-12-01T12:00:00Z', storage: 'vms', unique: 1 });

  // zweiter Aufruf, solange der erste läuft
  assert.equal((await rufen('POST', '/pcs/win-1/wiederherstellen', {})).code, 409);
  assert.equal((await rufen('POST', '/pcs/win-1/umstellen', {})).code, 409);

  // Restore läuft noch
  await alleNachfuehren();
  assert.equal(db.jobs[0].schritt, 'restore');
  // Restore fertig -> Konfiguration richten, Umstellung anstossen
  pve.taskStatus = { status: 'stopped', exitstatus: 'OK' };
  await alleNachfuehren();
  const k = pve.konfig;
  assert.equal(k.machine, 'pc-q35-11.1', 'machine fest');
  assert.equal(k.efidisk0, 'vms:1,efitype=4m,pre-enrolled-keys=0', 'Secure Boot aus -> pre-enrolled-keys=0');
  assert.equal(k.net0, 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0', 'Netz verbunden, eigene MAC, kein link_down');
  assert.match(k.description, /Netz: net0 an vmbr0, verbunden, eigene MAC BC:24:11:AA:BB:CC \(von Proxmox erzeugt, nicht die des PCs\)/);
  assert.match(k.description, /EFI-Disk: vms:1, pre-enrolled-keys=0 \(Secure Boot am PC: aus\)/);
  assert.match(k.description, /machine pc-q35-11\.1/);
  assert.doesNotMatch(k.description, /Netz bewusst aus|Keine EFI-Disk/);
  assert.equal(db.jobs[0].schritt, 'umstellung');
  assert.ok(sshLog().includes('pveumstellen@10.0.0.11|umstellen 9002|SB='));
  assert.ok(db.jobs[0].hinweise.some((h) => /machine war pc-i440fx-11\.1/.test(h)));

  // Umstellung läuft, dann fertig
  fs.writeFileSync(f('umstell_status'), 'laeuft\n[10:00:00] Hilfsplatte eingesteckt\n');
  await alleNachfuehren();
  assert.equal(db.jobs[0].zustand, 'laeuft');
  assert.match(db.jobs[0].text, /Hilfsplatte/);
  fs.writeFileSync(f('umstell_status'), 'fertig\n=== FERTIG ===\n');
  await alleNachfuehren();
  assert.equal(db.jobs[0].zustand, 'erfolg');
  assert.match(db.jobs[0].text, /auf virtio umgestellt/);
  assert.ok(db.ereignisse.some((e) => e.art === 'sicherung-wiederherstellen-erfolg'));

  // GET /pcs zeigt Auftrag und VM
  pve.vms.push({ vmid: 9002, name: 'r9-pc1-vm', type: 'qemu', status: 'running', node: 'pve1' });
  const l = await rufen('GET', '/pcs');
  assert.equal(win(l.d).job.zustand, 'erfolg');
  assert.equal(win(l.d).vm.vmid, 9002);
  assert.equal(win(l.d).vm.bus, 'sata', 'die Attrappe hat sata0 in der Konfiguration');
});

test('Wiederherstellen: zu wenig Platz auf Ceph -> abgelehnt, kein Restore (07.12.2026)', async () => {
  db.jobs.length = 0; pve.aufrufe.length = 0;
  pve.ceph = { bytes_used: 2.3e12, bytes_total: 3e12 }; // 77 % + 3 x 500 GB -> weit ueber 90 %
  const r = await rufen('POST', '/pcs/win-1/wiederherstellen', {});
  assert.equal(r.code, 409, JSON.stringify(r.d));
  assert.match(r.d.error, /Zu wenig Platz.*Ceph wäre danach bei 127 %/);
  assert.ok(!pve.aufrufe.some((x) => x.method === 'POST'), 'kein Restore angestossen');
  assert.equal(db.jobs.length, 0);
  pve.ceph = { bytes_used: 1e12, bytes_total: 3e12 };
});

test('Wiederherstellen ohne Häkchen, falsche Eingaben und Restore-Fehler', async () => {
  db.jobs.length = 0;
  pve.taskStatus = { status: 'running' };
  assert.equal((await rufen('POST', '/pcs/win-1/wiederherstellen', { vmid: 100 })).code, 400);
  assert.equal((await rufen('POST', '/pcs/win-1/wiederherstellen', { vmid: 9001 })).code, 409); // gibt es im Cluster
  assert.equal((await rufen('POST', '/pcs/win-1/wiederherstellen', { knoten: 'pve2' })).code, 400); // offline
  let r = await rufen('POST', '/pcs/win-1/wiederherstellen', { umstellen: false, vmid: 9005 });
  assert.equal(r.code, 200);
  assert.equal(r.d.umstellen, false);
  pve.taskStatus = { status: 'stopped', exitstatus: 'got timeout' };
  await alleNachfuehren();
  assert.equal(db.jobs[0].zustand, 'fehler');
  assert.match(db.jobs[0].text, /Restore ist fehlgeschlagen: got timeout/);
  // ohne Umstellung endet ein gelungener Restore nach der Nachbearbeitung
  pve.konfig = { machine: 'pc-q35-11.1', bios: 'ovmf', sata0: 'vms:x', efidisk0: 'vms:e,efitype=4m,pre-enrolled-keys=0,size=4M', net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0' };
  r = await rufen('POST', '/pcs/win-1/wiederherstellen', { umstellen: false, vmid: 9005 });
  pve.taskStatus = { status: 'stopped', exitstatus: 'OK' };
  await alleNachfuehren();
  assert.equal(db.jobs[1].zustand, 'erfolg');
  assert.match(db.jobs[1].text, /startet an SATA/);
});

test('Auf virtio umstellen: erst prüfen, dann starten; Prüfung gescheitert -> nichts gestartet', async () => {
  db.jobs.length = 0;
  pve.vms = [{ vmid: 9002, name: 'r9-pc1-vm', type: 'qemu', status: 'running', node: 'pve1' }];
  fs.writeFileSync(f('pruefen_fehler'), '');
  let r = await rufen('POST', '/pcs/win-1/umstellen', { vmid: 9002 });
  assert.equal(r.code, 409);
  assert.match(r.d.error, /Prüfung vor dem Umstellen/);
  assert.equal(db.jobs.length, 0);
  fs.rmSync(f('pruefen_fehler'));

  fs.writeFileSync(f('log'), '');
  r = await rufen('POST', '/pcs/win-1/umstellen', { vmid: 9002 });
  assert.equal(r.code, 200, JSON.stringify(r.d));
  const log = sshLog().map((z) => z.split('|').slice(0, 2).join('|'));
  assert.deepEqual(log.filter((z) => z.startsWith('pveumstellen@')), ['pveumstellen@10.0.0.11|pruefen 9002', 'pveumstellen@10.0.0.11|umstellen 9002']);
  fs.writeFileSync(f('umstell_status'), 'fehler\nFEHLER: Treiber nicht bereit\n');
  await alleNachfuehren();
  assert.equal(db.jobs[0].zustand, 'fehler');
  assert.match(db.jobs[0].text, /Treiber nicht bereit/);

  // VM gibt es nicht / falscher Bereich / Knoten ohne Zugang
  assert.equal((await rufen('POST', '/pcs/win-1/umstellen', { vmid: 9050 })).code, 404);
  assert.equal((await rufen('POST', '/pcs/win-1/umstellen', { vmid: 100 })).code, 400);
  pve.vms = [{ vmid: 9003, name: 'x', type: 'qemu', status: 'running', node: 'pve9' }];
  assert.equal((await rufen('POST', '/pcs/win-1/umstellen', { vmid: 9003 })).code, 400);
});

test('Wiederherstellen: die MAC des echten PCs und link_down kommen nie in die VM', async () => {
  db.jobs.length = 0;
  pve.vms = [];
  pve.konfig = { machine: 'pc-q35-11.1', bios: 'seabios', sata0: 'vms:x', net0: 'virtio=A8:BB:CC:DD:EE:01,bridge=vmbr0,tag=9,link_down=1' };
  const r = await rufen('POST', '/pcs/win-1/wiederherstellen', { umstellen: false });
  assert.equal(r.code, 200, JSON.stringify(r.d));
  pve.taskStatus = { status: 'stopped', exitstatus: 'OK' };
  await alleNachfuehren();
  assert.equal(db.jobs[0].zustand, 'erfolg');
  // ohne feste MAC und ohne link_down: Proxmox vergibt beim Setzen eine neue (BC:24:11:…)
  assert.equal(pve.konfig.net0, 'virtio,bridge=vmbr0');
  assert.ok(db.jobs[0].hinweise.some((h) => /MAC des echten PCs/.test(h)));
  assert.ok(db.jobs[0].hinweise.some((h) => /link_down/.test(h)));
});
