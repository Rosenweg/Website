// node --test api/test/sicherungen-ablauf.test.js
// Der eine Knopf „Sicherung starten“ (routes/sicherungen.js, lib/sicherungen-ablauf.js):
// Zustandsautomat vorbereiten -> pruefen -> vormerken -> netzstart -> warten -> starten.
// Ohne Datenbank, Netz und Proxmox: Pool (im Speicher), ssh (Shell-Attrappe für CT 135 und das
// Sicherungs-System) und pveAPI sind Attrappen. Den Takt (alleNachfuehren) rufen die Tests selbst.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sicherungen-ablauf-test-'));
const f = (n) => path.join(dir, n);
for (const n of ['key', 'pxe_key', 'known']) fs.writeFileSync(f(n), 'x');
fs.writeFileSync(f('log'), '');
fs.writeFileSync(f('vormerk'), '');
fs.mkdirSync(f('bin'));
fs.mkdirSync(f('live'));
// ssh-Attrappe: CT 135 (liste/setzen/entfernen) und das Sicherungs-System je Adresse (Datei live/<ip> = Status)
fs.writeFileSync(f('bin/ssh'), `#!/bin/sh
for a; do ziel=$befehl; befehl=$a; done
echo "$ziel|$befehl" >> '${f('log')}'
case "$ziel" in
  pxe@*) case "$befehl" in
    version) echo fehlt >&2; exit 3 ;;
    liste) cat '${f('vormerk')}' ;;
    setzen*) [ -e '${f('pxe_kaputt')}' ] && { echo 'CT 135 antwortet nicht' >&2; exit 1; }; echo "\${befehl#setzen }" >> '${f('vormerk')}' ;;
    entfernen*) grep -v "\${befehl#entfernen }" '${f('vormerk')}' > '${f('vormerk')}.n'; mv '${f('vormerk')}.n' '${f('vormerk')}' ;;
  esac ;;
  root@*) ip="\${ziel#root@}"
    [ -e "${f('live')}/$ip" ] || { echo 'Connection refused' >&2; exit 255; }
    case "$befehl" in
      *rosenweg-status*) cat "${f('live')}/$ip" ;;
      sichern*) [ -e '${f('sichern_kaputt')}' ] && { echo 'Token abgelehnt' >&2; exit 1; }; cat > /dev/null ;;
      *) cat > /dev/null ;;
    esac ;;
esac
exit 0
`, { mode: 0o755 });

Object.assign(process.env, {
  PATH: `${f('bin')}:${process.env.PATH}`,
  SICHERUNG_SSH_KEY: f('key'), PXE_VORMERK_SSH_KEY: f('pxe_key'), PXE_KNOWN_HOSTS: f('known'),
  PXE_VORMERK_ZIEL: 'pxe@ct135', PBS_PC_TOKEN: 'geheim', UNIFI_API_KEY: '', PBS_AUDIT_TOKEN: '',
  PBS_FINGERPRINT: Array(32).fill('aa').join(':'),
});

// ─── Attrappen: Datenbank im Speicher ───────────────────────────────
const leer = { l_id: null, l_vmid: null, l_sid: null, l_adresse: null, l_von: null, l_am: null, l_zustand: null, l_status: null, l_grund: null, l_snapshot: null, l_erreicht: null, l_ende: null, l_aktion: null };
const db = {};
function zuruecksetzen() {
  Object.assign(db, {
    gruppen: ['technik'], rows: [], befehle: [], ereignisse: [], nextAblauf: 1, nextBefehl: 100, lauf: null, inventar: null, laeufe: 0,
    stationen: [
      { id: 'win-1', role: 'windows', hostname: 'R9-PC1', haus: '9', standort: null, hardware: { macs: { eth0: 'a8:bb:cc:dd:ee:01' } }, last_seen_ip: null, status: 'aktiv', eigen: false, p_mac: null, p_adresse: '10.9.9.1', p_vmid: 9001 },
      { id: 'eigen-1', role: 'eigen', hostname: 'Büro-PC', haus: null, standort: null, hardware: null, last_seen_ip: null, status: null, eigen: true, p_mac: 'a8:bb:cc:dd:ee:02', p_adresse: '10.9.9.2', p_vmid: 9002 },
    ],
    agent: { agent_protokoll: 2, agent_plattform: 'windows', agent_modus: 'voll', agent_gesehen_am: new Date() },
  });
  fs.writeFileSync(f('log'), ''); fs.writeFileSync(f('vormerk'), '');
  for (const n of ['pxe_kaputt', 'sichern_kaputt']) fs.rmSync(f(n), { force: true });
  for (const n of fs.readdirSync(f('live'))) fs.rmSync(path.join(f('live'), n));
}
zuruecksetzen();
const laeuft = (id) => db.rows.find((r) => r.station_id === id && r.zustand === 'laeuft');
async function query(sql, p = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (/^\s*(CREATE|ALTER)/i.test(s)) return { rows: [] };
  if (s.includes('FROM stations s LEFT JOIN pc_sicherung p')) {
    return { rows: db.stationen.filter((z) => !z.eigen && (!s.includes('AND s.id = $1') || z.id === p[0])).map((z) => ({ ...z, ...leer, ...(z.id === 'win-1' && db.lauf ? db.lauf : {}) })) };
  }
  if (s.includes('FROM pc_sicherung p LEFT JOIN LATERAL')) {
    return { rows: db.stationen.filter((z) => z.eigen && (!s.includes('AND p.station_id = $1') || z.id === p[0])).map((z) => ({ ...z, ...leer })) };
  }
  if (s.includes('FROM stations s LEFT JOIN LATERAL')) return { rows: [{ id: 'win-1', ...db.agent }] };
  if (s.startsWith('SELECT agent_inventar')) return { rows: [{ v: db.inventar }] };
  if (s.startsWith('SELECT id, agent_protokoll, agent_plattform, agent_modus FROM stations WHERE id = $1')) return { rows: [{ id: p[0], ...db.agent }] };
  if (s.startsWith('SELECT COUNT(*)::int AS n FROM station_befehle')) return { rows: [{ n: db.befehle.filter((b) => b.station_id === p[0] && !b.abgeholt_am && !b.erledigt_am).length }] };
  if (s === 'UPDATE pc_sicherung_ablauf SET hinweise = $2 WHERE id = $1') { db.rows.find((r) => r.id === Number(p[0])).hinweise = JSON.parse(p[1]); return { rows: [] }; }
  if (s.startsWith('INSERT INTO station_befehle')) {
    const b = { id: db.nextBefehl++, station_id: p[0], art: p[1], parameter: JSON.parse(p[2]), angelegt_von: p[3], gueltig_bis: new Date(Date.now() + p[4] * 60000), abgeholt_am: null, erledigt_am: null, ergebnis: null, ergebnis_text: null };
    db.befehle.push(b); return { rows: [{ id: b.id }] };
  }
  if (s.startsWith('SELECT id, art, abgeholt_am, erledigt_am, gueltig_bis, ergebnis, ergebnis_text FROM station_befehle WHERE id = $1')) return { rows: db.befehle.filter((b) => b.id === Number(p[0])).map((b) => ({ ...b })) };
  if (s.startsWith("UPDATE station_befehle SET erledigt_am = NOW(), ergebnis = 'zurueckgezogen'")) {
    const b = db.befehle.find((x) => x.id === Number(p[0]));
    if (b && !b.abgeholt_am && !b.erledigt_am) Object.assign(b, { erledigt_am: new Date(), ergebnis: 'zurueckgezogen' });
    return { rows: [] };
  }
  if (s.includes("art = 'sicherung_vorbereiten' AND ergebnis = 'ok'")) {
    const b = db.befehle.filter((x) => x.art === 'sicherung_vorbereiten' && x.ergebnis === 'ok').pop();
    return { rows: b ? [{ ergebnis_text: b.ergebnis_text }] : [] };
  }
  if (s.startsWith('INSERT INTO station_events')) { db.ereignisse.push({ art: p[1], text: p[3] }); return { rows: [] }; }
  if (s.startsWith('INSERT INTO pc_sicherung (station_id, mac,')) { db.stationen.find((z) => z.id === p[0]).p_mac = p[1]; return { rows: [] }; }
  if (s.startsWith('INSERT INTO pc_sicherung (station_id, auto_sichern')) { db.vormerk = { id: p[0], auto: p[1] }; return { rows: [] }; }
  if (s.startsWith('INSERT INTO pc_sicherung_ablauf')) {
    if (laeuft(p[0])) throw Object.assign(new Error('doppelt'), { code: '23505' });
    const jetzt = new Date();
    const r = { id: db.nextAblauf++, station_id: p[0], zustand: 'laeuft', schritt: p[1], meldung: p[4], hinweise: null, mit_agent: p[2], manuell: p[3], mac: null, vorb_befehl_id: null, netz_befehl_id: null, vorgemerkt: false, lauf_id: null, gestartet_von: p[5], gestartet_am: jetzt, aktualisiert_am: jetzt, schritt_seit: jetzt, beendet_am: null };
    db.rows.push(r); return { rows: [{ ...r }] };
  }
  if (s === "SELECT * FROM pc_sicherung_ablauf WHERE zustand = 'laeuft' ORDER BY id") return { rows: db.rows.filter((r) => r.zustand === 'laeuft').map((r) => ({ ...r })) };
  if (s === "SELECT * FROM pc_sicherung_ablauf WHERE station_id = $1 AND zustand = 'laeuft' LIMIT 1") return { rows: db.rows.filter((r) => r.station_id === p[0] && r.zustand === 'laeuft').map((r) => ({ ...r })) };
  if (s.startsWith('SELECT DISTINCT ON (station_id) * FROM pc_sicherung_ablauf')) {
    const m = new Map(); for (const r of db.rows) m.set(r.station_id, r); return { rows: [...m.values()].map((r) => ({ ...r })) };
  }
  const u = s.match(/^UPDATE pc_sicherung_ablauf SET (.*) WHERE id = \$1 AND zustand = 'laeuft' RETURNING \*$/);
  if (u) {
    const row = db.rows.find((r) => r.id === Number(p[0]) && r.zustand === 'laeuft');
    if (!row) return { rows: [] };
    for (const t of u[1].split(', ')) {
      const [k, v] = t.split(' = ');
      if (v === 'NOW()') row[k] = new Date();
      else { let val = p[Number(v.slice(1)) - 1]; if (k === 'hinweise') val = JSON.parse(val); row[k] = val; }
    }
    return { rows: [{ ...row }] };
  }
  if (s.startsWith('SELECT DISTINCT ON (station_id) * FROM pc_sicherung_job') || s.startsWith('SELECT id, art FROM pc_sicherung_job') || s.startsWith('SELECT * FROM pc_sicherung_job')) return { rows: [] };
  if (s.startsWith('SELECT * FROM pc_sicherung_lauf WHERE beendet_am IS NULL')) return { rows: [] };
  if (s.startsWith('UPDATE pc_sicherung_lauf SET vormerkung_weg')) return { rows: [] };
  if (s.includes('INSERT INTO pc_sicherung_lauf')) { db.laeufe++; return { rows: [{ id: 41 }] }; }
  throw new Error('unbekannte Abfrage: ' + s.slice(0, 120));
}
const reg = (modul, exports) => { const pfad = require.resolve(modul); require.cache[pfad] = { id: pfad, filename: pfad, loaded: true, exports }; };
reg('../lib/db', { pool: { query, connect: async () => ({ query, release() {} }) }, auditCtx: () => ({}) });
reg('../middleware/auth', { authMiddleware: (req, res, next) => { req.user = { email: 'technik@example.org', groups: db.gruppen }; next(); } });
const { sicherungenRouter, alleNachfuehren } = require('../routes/sicherungen');
const A = require('../lib/sicherungen-ablauf');

async function pveAPI(method, pfad) {
  if (pfad.startsWith('/cluster/resources')) return [];
  throw new Error('PVE: unbekannt ' + method + ' ' + pfad);
}
const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/sicherungen', sicherungenRouter({ pveAPI }));
let server; let basis;
test.before(async () => {
  server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  basis = `http://127.0.0.1:${server.address().port}/api/sicherungen`;
});
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
test.beforeEach(() => zuruecksetzen());

const rufen = async (methode, pfad, body) => {
  const r = await fetch(basis + pfad, { method: methode, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { code: r.status, d: await r.json() };
};
const sshLog = () => fs.readFileSync(f('log'), 'utf8').split('\n').filter(Boolean);
const takt = () => alleNachfuehren();
const imSicherungsSystem = (ip, status = { zustand: 'wartet', id: '' }) => fs.writeFileSync(path.join(f('live'), ip), JSON.stringify(status));
const befehl = (art) => db.befehle.filter((b) => b.art === art).pop();
const vorbText = (o = {}) => 'ROSENWEG-VORBEREITUNG ' + JSON.stringify({ treiber: 'ok', treiber_fehler: '', gastagent: 'ok', secure_boot: 'aus', bitlocker: 'aus', bitlocker_laufwerke: [], windows_build: 28000, ...o });
const antwort = (b, ergebnis, text) => Object.assign(b, { abgeholt_am: b.abgeholt_am || new Date(), erledigt_am: new Date(), ergebnis, ergebnis_text: text });
const alt = (row, feld, minuten) => { row[feld] = new Date(Date.now() - minuten * 60000); };
const pcMit = async (id) => (await rufen('GET', '/pcs')).d.pcs.find((p) => p.id === id);
const zustaende = (a) => Object.fromEntries(a.schritte.map((s) => [s.name, s.zustand]));

// ─── reine Funktionen ───────────────────────────────────────────────

test('Schrittliste: fertig / läuft / offen, übersprungen ohne Agent und bei Netzstart von Hand', () => {
  const mit = A.schrittListe({ schritt: 'netzstart', zustand: 'laeuft', mit_agent: true, manuell: false });
  assert.deepEqual(mit.map((s) => s.zustand), ['fertig', 'fertig', 'fertig', 'laeuft', 'offen', 'offen']);
  const ohne = A.schrittListe({ schritt: 'warten', zustand: 'laeuft', mit_agent: false, manuell: true });
  assert.deepEqual(ohne.map((s) => s.zustand), ['uebersprungen', 'uebersprungen', 'fertig', 'uebersprungen', 'laeuft', 'offen']);
  assert.match(ohne[4].titel, /von Hand/);
  const fertig = A.schrittListe({ schritt: 'starten', zustand: 'fertig', mit_agent: true, manuell: false });
  assert.ok(fertig.every((s) => s.zustand === 'fertig'));
  const fehler = A.schrittListe({ schritt: 'pruefen', zustand: 'fehler', mit_agent: true, manuell: false });
  assert.deepEqual(fehler.map((s) => s.zustand), ['fertig', 'fehler', 'offen', 'offen', 'offen', 'offen']);
});

test('Prüfen: Secure Boot an und BitLocker an brechen ab, BIOS-Modus geht von Hand weiter', () => {
  const v = (o) => ({ treiber: 'ok', gastagent: 'ok', secure_boot: 'aus', bitlocker: 'aus', bitlocker_laufwerke: [], ...o });
  assert.deepEqual(A.pruefenBewerten(v(), null), { manuell: false, hinweise: [] });
  assert.equal(A.pruefenBewerten(v({ secure_boot: 'an' }), null).fehler, 'Secure Boot ist an – im BIOS ausschalten, dann nochmal.');
  assert.match(A.pruefenBewerten(v({ bitlocker: 'an', bitlocker_laufwerke: ['C:'] }), null).fehler, /BitLocker ist an \(C:\)/);
  // Vorbereitung weiss es nicht: das Inventar des Agenten entscheidet
  assert.match(A.pruefenBewerten(v({ bitlocker: 'unbekannt' }), [{ laufwerk: 'C:', schutz: 'an' }]).fehler, /BitLocker ist an \(C:\)/);
  assert.equal(A.pruefenBewerten(v({ bitlocker: 'unbekannt' }), [{ laufwerk: 'C:', schutz: 'aus' }]).fehler, undefined);
  // beides an: beide Meldungen
  assert.match(A.pruefenBewerten(v({ secure_boot: 'an', bitlocker: 'an' }), null).fehler, /Secure Boot ist an.*BitLocker ist an/);
  assert.equal(A.pruefenBewerten(v({ secure_boot: 'bios' }), null).manuell, true);
  assert.match(A.pruefenBewerten(v({ treiber: 'fehler', treiber_fehler: 'Treiber fehlt' }), null).fehler, /Treiber fehlt/);
  assert.match(A.pruefenBewerten(null, null).fehler, /kein lesbares Ergebnis/);
  assert.deepEqual(A.pruefenBewerten(v({ gastagent: 'fehlt' }), null).hinweise.length, 1);
});

test('Agent offline: ohne Lebenszeichen oder älter als zehn Minuten', () => {
  assert.equal(A.agentOffline(null).offline, true);
  assert.equal(A.agentOffline(new Date(Date.now() - 2 * 60000)).offline, false);
  assert.equal(A.agentOffline(new Date(Date.now() - 11 * 60000)).offline, true);
});

// ─── Der ganze Ablauf mit Agent ─────────────────────────────────────

test('Ablauf mit Agent: vorbereiten, prüfen, vormerken, Netzstart, warten, Sicherung starten — Zustand nur in der Datenbank', async () => {
  let r = await rufen('POST', '/pcs/win-1/ablauf');
  assert.equal(r.code, 201, JSON.stringify(r.d));
  assert.equal(r.d.ablauf.schritt, 'vorbereiten');
  assert.equal(r.d.ablauf.zustand, 'laeuft');
  assert.equal(db.befehle.length, 1, 'ein Befehl an den Agenten');
  assert.equal(db.befehle[0].art, 'sicherung_vorbereiten');
  assert.deepEqual(db.befehle[0].parameter, {});
  assert.equal(db.befehle[0].angelegt_von, 'technik@example.org');

  // Der PC hat den Befehl noch nicht: der Takt wartet
  await takt();
  assert.equal(laeuft('win-1').schritt, 'vorbereiten');
  assert.match(laeuft('win-1').meldung, /holt den Vorbereitungs-Befehl/);
  assert.equal(db.befehle.length, 1, 'kein zweiter Befehl');

  // abgeholt: Meldung ändert sich
  db.befehle[0].abgeholt_am = new Date();
  await takt();
  assert.match(laeuft('win-1').meldung, /spielt Treiber/);

  // Ergebnis ok: in EINEM Takt durch prüfen und vormerken bis zum Netzstart-Befehl
  antwort(db.befehle[0], 'ok', vorbText());
  await takt();
  assert.equal(laeuft('win-1').schritt, 'netzstart');
  assert.equal(laeuft('win-1').vorgemerkt, true);
  assert.match(laeuft('win-1').mac, /^a8[:-]bb[:-]cc[:-]dd[:-]ee[:-]01$/);
  assert.ok(sshLog().some((z) => /^pxe@ct135\|setzen /.test(z)), 'vorgemerkt auf CT 135');
  assert.equal(db.vormerk.auto, false, 'der Ablauf startet selbst, das Häkchen „automatisch“ bleibt aus');
  const netz = befehl('netzstart_einmal');
  assert.ok(netz, 'Netzstart-Befehl angelegt');
  assert.equal(netz.parameter.verzoegerung_sekunden, 120);

  // GET /pcs zeigt den Stand
  let pc = await pcMit('win-1');
  assert.equal(pc.ablauf.schritt, 'netzstart');
  assert.equal(pc.ablauf.zustand, 'laeuft');
  assert.deepEqual(zustaende(pc.ablauf), { vorbereiten: 'fertig', pruefen: 'fertig', vormerken: 'fertig', netzstart: 'laeuft', warten: 'offen', starten: 'offen' });
  assert.ok(pc.ablauf.gestartet_am && pc.ablauf.aktualisiert_am);

  // Agent hat den Befehl, PC startet neu: Warten (das System antwortet noch nicht)
  netz.abgeholt_am = new Date();
  await takt();
  assert.equal(laeuft('win-1').schritt, 'warten');
  await takt();
  assert.equal(laeuft('win-1').schritt, 'warten');
  assert.equal(sshLog().filter((z) => z.startsWith('root@10.9.9.1|sichern')).length, 0);

  // Das Sicherungs-System antwortet (neue Adresse, damit der Zwischenspeicher der „keine Antwort“ nicht stört)
  db.stationen[0].p_adresse = '10.9.9.11';
  imSicherungsSystem('10.9.9.11');
  await takt();
  const z = sshLog().filter((l) => l.startsWith('root@10.9.9.11|sichern'));
  assert.equal(z.length, 1, 'sichern genau einmal gestartet');
  assert.match(z[0], /--hintergrund/);
  assert.equal(db.laeufe, 1);
  assert.ok(db.ereignisse.some((e) => e.art === 'sicherung-gestartet'));
  assert.ok(sshLog().some((l) => /^pxe@ct135\|entfernen /.test(l)), 'Vormerkung danach ausgetragen (bestehender Abschluss)');
  const a = db.rows[0];
  assert.equal(a.zustand, 'fertig');
  assert.equal(a.lauf_id, 41);
  assert.match(a.meldung, /Die Sicherung läuft \(VM 9001\)/);
  pc = await pcMit('win-1');
  assert.equal(pc.ablauf.zustand, 'fertig');
  assert.ok(pc.ablauf.schritte.every((s) => s.zustand === 'fertig'));

  // Danach kann ein neuer Ablauf gestartet werden
  r = await rufen('POST', '/pcs/win-1/ablauf');
  assert.equal(r.code, 201);
});

test('Ein zweiter Ablauf je PC: 409', async () => {
  assert.equal((await rufen('POST', '/pcs/win-1/ablauf')).code, 201);
  const r = await rufen('POST', '/pcs/win-1/ablauf');
  assert.equal(r.code, 409);
  assert.match(r.d.error, /läuft schon ein Ablauf/);
  assert.equal(db.befehle.length, 1);
});

test('Unbekannter PC: 404; ohne MAC: 400 mit Hinweis', async () => {
  assert.equal((await rufen('POST', '/pcs/gibts-nicht/ablauf')).code, 404);
  db.stationen[0].hardware = { macs: { eth0: 'a8:bb:cc:dd:ee:01', eth1: 'a8:bb:cc:dd:ee:09' } };
  const r = await rufen('POST', '/pcs/win-1/ablauf');
  assert.equal(r.code, 400);
  assert.match(r.d.error, /Keine MAC-Adresse bekannt/);
  assert.equal(db.rows.length, 0);
});

// ─── Abbrüche beim Prüfen ───────────────────────────────────────────

test('Secure Boot an: Abbruch mit der Meldung, nichts vorgemerkt, kein Netzstart', async () => {
  await rufen('POST', '/pcs/win-1/ablauf');
  antwort(db.befehle[0], 'ok', vorbText({ secure_boot: 'an' }));
  await takt();
  const a = db.rows[0];
  assert.equal(a.zustand, 'fehler');
  assert.equal(a.schritt, 'pruefen');
  assert.equal(a.meldung, 'Secure Boot ist an – im BIOS ausschalten, dann nochmal.');
  assert.ok(!sshLog().some((z) => z.includes('setzen')), 'nichts vorgemerkt');
  assert.equal(befehl('netzstart_einmal'), undefined);
  const pc = await pcMit('win-1');
  assert.equal(pc.ablauf.zustand, 'fehler');
  assert.equal(pc.ablauf.schritte.find((s) => s.name === 'pruefen').zustand, 'fehler');
  // nach dem Fehler geht ein neuer Ablauf wieder
  assert.equal((await rufen('POST', '/pcs/win-1/ablauf')).code, 201);
});

test('BitLocker an (Vorbereitung): Abbruch mit Laufwerk; auch wenn nur das Inventar es weiss', async () => {
  await rufen('POST', '/pcs/win-1/ablauf');
  antwort(db.befehle[0], 'ok', vorbText({ bitlocker: 'an', bitlocker_laufwerke: ['C:'] }));
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.match(db.rows[0].meldung, /^BitLocker ist an \(C:\)/);

  db.inventar = [{ laufwerk: 'D:', schutz: 'an', zustand: 'verschluesselt' }];
  await rufen('POST', '/pcs/win-1/ablauf');
  antwort(db.befehle[1], 'ok', vorbText({ bitlocker: 'unbekannt' }));
  await takt();
  assert.equal(db.rows[1].zustand, 'fehler');
  assert.match(db.rows[1].meldung, /BitLocker ist an \(D:\)/);
  assert.ok(!sshLog().some((z) => z.includes('setzen')));
});

test('Vorbereitung vom PC abgelehnt oder fehlgeschlagen: Abbruch mit dem Grund', async () => {
  await rufen('POST', '/pcs/win-1/ablauf');
  antwort(db.befehle[0], 'fehler', 'Download vom Netzstart-Server gescheitert');
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.equal(db.rows[0].schritt, 'vorbereiten');
  assert.match(db.rows[0].meldung, /Die Vorbereitung ist fehlgeschlagen: Download vom Netzstart-Server gescheitert/);
});

test('Agent offline: Abbruch mit Meldung, kein Befehl', async () => {
  db.agent.agent_gesehen_am = new Date(Date.now() - 45 * 60000);
  const r = await rufen('POST', '/pcs/win-1/ablauf');
  assert.equal(r.code, 201);
  assert.equal(r.d.ablauf.zustand, 'fehler');
  assert.match(r.d.ablauf.meldung, /meldet sich nicht beim Rosenweg-Server/);
  assert.equal(db.befehle.length, 0);
});

test('Agent wird während des Wartens offline: Abbruch, der Befehl wird zurückgezogen', async () => {
  await rufen('POST', '/pcs/win-1/ablauf');
  db.agent.agent_gesehen_am = new Date(Date.now() - 30 * 60000);
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.equal(db.befehle[0].ergebnis, 'zurueckgezogen');
});

test('Zeitlimit beim Vorbereiten (15 Minuten): Abbruch', async () => {
  await rufen('POST', '/pcs/win-1/ablauf');
  db.befehle[0].abgeholt_am = new Date(); // abgeholt, aber keine Antwort
  alt(db.rows[0], 'schritt_seit', 16);
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.match(db.rows[0].meldung, /nicht innert 15 Minuten/);
});

// ─── Netzstart und Warten ───────────────────────────────────────────

async function bisNetzstart() {
  await rufen('POST', '/pcs/win-1/ablauf');
  antwort(db.befehle[0], 'ok', vorbText());
  await takt();
  assert.equal(laeuft('win-1').schritt, 'netzstart');
}

test('Netzstart-Befehl vom PC abgelehnt: Abbruch, Vormerkung zurückgenommen', async () => {
  await bisNetzstart();
  antwort(befehl('netzstart_einmal'), 'abgelehnt', 'Secure Boot ist an');
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.match(db.rows[0].meldung, /wurde vom PC abgelehnt: Secure Boot ist an/);
  assert.ok(sshLog().some((z) => /^pxe@ct135\|entfernen /.test(z)), 'Vormerkung zurück');
});

test('Netzstart-Befehl nie abgeholt (verfallen): Abbruch, Vormerkung zurück', async () => {
  await bisNetzstart();
  befehl('netzstart_einmal').gueltig_bis = new Date(Date.now() - 1000);
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.match(db.rows[0].meldung, /nicht abgeholt/);
  assert.ok(sshLog().some((z) => /^pxe@ct135\|entfernen /.test(z)));
});

test('Warten: Zeitlimit (30 Minuten mit Agent) beendet den Ablauf und nimmt die Vormerkung zurück', async () => {
  await bisNetzstart();
  befehl('netzstart_einmal').abgeholt_am = new Date();
  await takt();
  assert.equal(laeuft('win-1').schritt, 'warten');
  alt(laeuft('win-1'), 'schritt_seit', 31);
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.match(db.rows[0].meldung, /nicht im Sicherungs-System gemeldet \(30 Minuten/);
  assert.ok(sshLog().some((z) => /^pxe@ct135\|entfernen /.test(z)));
});

test('Warten: meldet der Agent nachträglich einen Fehler beim Netzstart, endet der Ablauf', async () => {
  await bisNetzstart();
  befehl('netzstart_einmal').abgeholt_am = new Date();
  await takt();
  assert.equal(laeuft('win-1').schritt, 'warten');
  antwort(befehl('netzstart_einmal'), 'fehler', 'bcdedit gescheitert');
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.match(db.rows[0].meldung, /Der Netzstart ist fehlgeschlagen: bcdedit gescheitert/);
});

test('Sicherung startet nicht (ein Versuch): Fehlermeldung, kein zweiter Versuch, Vormerkung bleibt', async () => {
  await bisNetzstart();
  befehl('netzstart_einmal').abgeholt_am = new Date();
  await takt();
  fs.writeFileSync(f('sichern_kaputt'), '');
  db.stationen[0].p_adresse = '10.9.9.12';
  imSicherungsSystem('10.9.9.12');
  await takt();
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.equal(db.rows[0].schritt, 'starten');
  assert.match(db.rows[0].meldung, /Die Sicherung ging nicht los: sichern hat nicht gestartet: Token abgelehnt/);
  assert.equal(sshLog().filter((z) => z.startsWith('root@10.9.9.12|sichern')).length, 1, 'genau ein Versuch');
  assert.ok(!sshLog().some((z) => /entfernen/.test(z)), 'Vormerkung bleibt, der PC ist ja im Sicherungs-System');
});

test('Nach einem Neustart der API mitten im Start: läuft die Sicherung schon, wird der Ablauf fertig, sichern nicht doppelt', async () => {
  await bisNetzstart();
  const row = laeuft('win-1');
  Object.assign(row, { schritt: 'starten', vorgemerkt: true });
  db.lauf = { l_id: 41, l_vmid: 9001, l_sid: 'r9-pc1', l_adresse: '10.9.9.1', l_von: 'x', l_am: new Date(Date.now() + 1000), l_zustand: 'laeuft', l_ende: null };
  await takt();
  assert.equal(db.rows[0].zustand, 'fertig');
  assert.equal(db.rows[0].lauf_id, 41);
  assert.equal(sshLog().filter((z) => z.includes('|sichern')).length, 0);
});

// ─── PCs ohne Agent: Netzstart von Hand ─────────────────────────────

test('Eigener PC ohne Agent: Start bei „vormerken“ (schon im POST), Hinweis zum Netzstart von Hand, dann Sicherung', async () => {
  const r = await rufen('POST', '/pcs/eigen-1/ablauf');
  assert.equal(r.code, 201, JSON.stringify(r.d));
  // der erste Schritt (vormerken) läuft schon im POST; der Ablauf steht danach beim Warten
  assert.equal(r.d.ablauf.schritt, 'warten');
  assert.equal(r.d.ablauf.manuell, true);
  assert.equal(r.d.ablauf.mit_agent, false);
  assert.equal(db.befehle.length, 0, 'keine Befehle an einen Agenten');
  await takt();
  const a = db.rows[0];
  assert.equal(a.schritt, 'warten');
  assert.equal(a.zustand, 'laeuft');
  assert.match(a.meldung, /von Hand vom Netz starten/);
  assert.ok(sshLog().some((z) => z.startsWith('pxe@ct135|setzen a8')));
  const pc = await pcMit('eigen-1');
  assert.deepEqual(zustaende(pc.ablauf), { vorbereiten: 'uebersprungen', pruefen: 'uebersprungen', vormerken: 'fertig', netzstart: 'uebersprungen', warten: 'laeuft', starten: 'offen' });

  db.stationen[1].p_adresse = '10.9.9.22'; // neue Adresse: die „keine Antwort“ von eben ist zwischengespeichert
  imSicherungsSystem('10.9.9.22');
  await takt();
  assert.equal(db.rows[0].zustand, 'fertig');
  assert.equal(sshLog().filter((z) => z.startsWith('root@10.9.9.22|sichern')).length, 1);
  assert.equal(db.befehle.length, 0);
});

test('Station ohne Agent (nie angemeldet): ebenfalls von Hand', async () => {
  db.agent = { agent_protokoll: null, agent_plattform: null, agent_modus: null, agent_gesehen_am: null };
  const r = await rufen('POST', '/pcs/win-1/ablauf');
  assert.equal(r.d.ablauf.schritt, 'warten');
  assert.equal(r.d.ablauf.manuell, true);
  assert.equal(r.d.ablauf.mit_agent, false);
  assert.equal(db.befehle.length, 0);
});

test('Windows im BIOS-Modus: nach dem Prüfen Netzstart von Hand mit Hinweis', async () => {
  await rufen('POST', '/pcs/win-1/ablauf');
  antwort(db.befehle[0], 'ok', vorbText({ secure_boot: 'bios' }));
  await takt();
  const a = db.rows[0];
  assert.equal(a.schritt, 'warten');
  assert.equal(a.manuell, true);
  assert.match(a.hinweise.join(' '), /BIOS-Modus/);
  assert.equal(befehl('netzstart_einmal'), undefined);
});

test('Vormerken scheitert (CT 135 antwortet nicht): Abbruch mit Meldung', async () => {
  fs.writeFileSync(f('pxe_kaputt'), '');
  await rufen('POST', '/pcs/eigen-1/ablauf');
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.equal(db.rows[0].schritt, 'vormerken');
  assert.match(db.rows[0].meldung, /Vormerken beim Netzstart-Server ging nicht/);
});

test('Warten bei Netzstart von Hand: Zeitlimit zwei Stunden', async () => {
  await rufen('POST', '/pcs/eigen-1/ablauf');
  await takt();
  alt(db.rows[0], 'schritt_seit', 90);
  await takt();
  assert.equal(db.rows[0].zustand, 'laeuft', 'nach 90 Minuten wartet er noch');
  alt(db.rows[0], 'schritt_seit', 121);
  await takt();
  assert.equal(db.rows[0].zustand, 'fehler');
  assert.match(db.rows[0].meldung, /120 Minuten/);
});

// ─── Abbrechen ──────────────────────────────────────────────────────

test('Abbrechen beim Vorbereiten: Befehl zurückgezogen, nichts vorgemerkt', async () => {
  await rufen('POST', '/pcs/win-1/ablauf');
  const r = await rufen('DELETE', '/pcs/win-1/ablauf');
  assert.equal(r.code, 200, JSON.stringify(r.d));
  assert.equal(r.d.ablauf.zustand, 'abgebrochen');
  assert.match(r.d.ablauf.meldung, /Abgebrochen von technik@example.org/);
  assert.equal(db.befehle[0].ergebnis, 'zurueckgezogen');
  assert.ok(!sshLog().some((z) => z.includes('entfernen')), 'es war nichts vorgemerkt');
  // der Takt fasst ihn nicht mehr an
  await takt();
  assert.equal(db.rows[0].zustand, 'abgebrochen');
  assert.equal((await rufen('DELETE', '/pcs/win-1/ablauf')).code, 404);
});

test('Abbrechen, solange der Netzstart-Befehl nicht abgeholt ist: Vormerkung zurück, Befehl zurückgezogen', async () => {
  await bisNetzstart();
  const r = await rufen('DELETE', '/pcs/win-1/ablauf');
  assert.equal(r.code, 200);
  assert.equal(r.d.ablauf.zustand, 'abgebrochen');
  assert.equal(befehl('netzstart_einmal').ergebnis, 'zurueckgezogen');
  assert.ok(sshLog().some((z) => /^pxe@ct135\|entfernen /.test(z)), 'Vormerkung zurückgenommen');
});

test('Abbrechen nach dem Netzstart-Befehl (vom Agenten abgeholt): 409', async () => {
  await bisNetzstart();
  befehl('netzstart_einmal').abgeholt_am = new Date();
  let r = await rufen('DELETE', '/pcs/win-1/ablauf');
  assert.equal(r.code, 409);
  assert.match(r.d.error, /abbrechen geht jetzt nicht mehr/);
  assert.equal(db.rows[0].zustand, 'laeuft');
  await takt(); // jetzt im Schritt „warten“
  r = await rufen('DELETE', '/pcs/win-1/ablauf');
  assert.equal(r.code, 409);
});

test('Abbrechen beim Warten auf den Netzstart von Hand: erlaubt, Vormerkung zurück', async () => {
  await rufen('POST', '/pcs/eigen-1/ablauf');
  await takt();
  assert.equal(db.rows[0].schritt, 'warten');
  const r = await rufen('DELETE', '/pcs/eigen-1/ablauf');
  assert.equal(r.code, 200);
  assert.equal(db.rows[0].zustand, 'abgebrochen');
  assert.ok(sshLog().some((z) => /^pxe@ct135\|entfernen /.test(z)));
});

// ─── Rechte: Agent-Befehle nur für die Gruppe technik ───────────────

test('Präsident (nicht technik): Ablauf läuft mit Netzstart von Hand, es entsteht kein Agent-Befehl', async () => {
  db.gruppen = ['präsident'];
  const r = await rufen('POST', '/pcs/win-1/ablauf');
  assert.equal(r.code, 201, JSON.stringify(r.d));
  assert.equal(r.d.ablauf.mit_agent, false);
  assert.equal(r.d.ablauf.manuell, true);
  assert.equal(r.d.ablauf.schritt, 'warten');
  assert.match(r.d.ablauf.hinweise.join(' '), /nur die Gruppe technik/);
  await takt();
  await takt();
  assert.equal(db.befehle.length, 0, 'kein Befehl an den Agenten');
  assert.ok(sshLog().some((z) => z.startsWith('pxe@ct135|setzen')), 'vormerken geht weiterhin');
});

test('Der Helfer selbst: zu viele offene Befehle (429), Probebetrieb (409), Ereignis im Protokoll', async () => {
  const B = require('../lib/stationbefehle');
  const deps = { pool: { query }, ereignis: async (id, art, wer, text) => { db.ereignisse.push({ art, text }); } };
  assert.equal(B.darfBefehle({ groups: ['präsident'] }), false);
  assert.equal(B.darfBefehle({ groups: ['technik'] }), true);
  let r = await B.befehlAnlegen(deps, 'win-1', 'inventar', {}, 'x');
  assert.equal(r.code, 201);
  assert.ok(db.ereignisse.some((e) => e.art === 'befehl-angelegt'));
  for (let i = 0; i < B.OFFEN_MAX; i++) await B.befehlAnlegen(deps, 'win-1', 'inventar', {}, 'x');
  r = await B.befehlAnlegen(deps, 'win-1', 'inventar', {}, 'x');
  assert.equal(r.code, 429);
  db.befehle.length = 0; db.agent.agent_modus = 'parallel';
  assert.equal((await B.befehlAnlegen(deps, 'win-1', 'inventar', {}, 'x')).code, 409);
});

test('Ablauf mit Agent: zu viele offene Befehle -> Abbruch mit Meldung', async () => {
  const B = require('../lib/stationbefehle');
  for (let i = 0; i < B.OFFEN_MAX; i++) db.befehle.push({ id: 900 + i, station_id: 'win-1', art: 'inventar', abgeholt_am: null, erledigt_am: null });
  const r = await rufen('POST', '/pcs/win-1/ablauf');
  assert.equal(r.d.ablauf.zustand, 'fehler');
  assert.match(r.d.ablauf.meldung, /zu viele offene Befehle/);
});

test('Abbrechen: lässt sich CT 135 nicht erreichen, steht es in der Meldung', async () => {
  await rufen('POST', '/pcs/eigen-1/ablauf');
  await takt();
  fs.writeFileSync(f('vormerk'), ''); // Liste leer: „liste“ geht, aber …
  // … CT 135 ganz weg: ssh schlägt für alles fehl
  fs.writeFileSync(f('bin/ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o755 });
  const r = await rufen('DELETE', '/pcs/eigen-1/ablauf');
  assert.equal(r.code, 200);
  assert.equal(r.d.ablauf.zustand, 'abgebrochen');
  assert.match(r.d.ablauf.meldung, /Vormerkung liess sich nicht entfernen/);
});


// ─── Fortschritt und was sich sichern lässt ─────────────────────────

test('Fortschritt des Ablaufs: Schritt, Dauer, Warnung bei langem Stillstand und schweigendem PC', () => {
  const jetzt = new Date('2026-12-05T01:00:00Z');
  const vor = (m) => new Date(jetzt - m * 60000);
  const r = { schritt: 'vorbereiten', zustand: 'laeuft', mit_agent: true, manuell: false, meldung: A.MELDUNG.vorbereitenLaeuft, schritt_seit: vor(4) };
  // Beim Ausführen schweigt der Agent: kein Lebenszeichen in der Anzeige, keine Warnung.
  assert.deepEqual(A.ablaufFortschritt(r, vor(4), jetzt), { anteil: 0, text: 'Schritt 1 von 6 · seit 4 Min.', warnung: null });
  assert.match(A.ablaufFortschritt({ ...r, schritt_seit: vor(9) }, null, jetzt).warnung, /steckt vielleicht fest.*15 Min/);
  const w = { ...r, meldung: A.MELDUNG.vorbereitenWarten };
  assert.match(A.ablaufFortschritt(w, vor(1), jetzt).text, /PC zuletzt gemeldet vor 1 Min/);
  assert.match(A.ablaufFortschritt(w, vor(6), jetzt).warnung, /meldet sich seit 6 Min/);
  // Netzstart von Hand darf dauern
  const hand = { schritt: 'warten', zustand: 'laeuft', mit_agent: false, manuell: true, schritt_seit: vor(60) };
  assert.deepEqual(A.ablaufFortschritt(hand, null, jetzt), { anteil: 1 / 3, text: 'Schritt 2 von 3 · seit 1 h 0 Min.', warnung: null });
  assert.equal(A.ablaufFortschritt({ ...r, zustand: 'fertig' }, null, jetzt), null);
});

test('Fortschritt der Sicherung: Stillstand, Funkstille, altes Abbild', () => {
  const jetzt = new Date('2026-12-05T01:00:00Z');
  const vor = (m) => new Date(jetzt - m * 60000);
  const l = { am: vor(90), beendet_am: null, zuletzt_erreicht: vor(0), fortschritt_am: vor(2), status: { rechner: 'pc' } };
  assert.deepEqual(A.laufFortschritt(l, jetzt), { text: 'läuft seit 1 h 30 Min. · letzter Fortschritt vor 2 Min.', warnung: null });
  assert.match(A.laufFortschritt({ ...l, fortschritt_am: vor(25) }, jetzt).warnung, /25 Min. kein Fortschritt/);
  assert.match(A.laufFortschritt({ ...l, zuletzt_erreicht: vor(7) }, jetzt).warnung, /keine Verbindung/);
  assert.equal(A.laufFortschritt({ ...l, fortschritt_am: vor(80), status: { rechner: '' } }, jetzt).warnung, null);
  assert.equal(A.laufFortschritt({ ...l, beendet_am: vor(1) }, jetzt), null);
});
