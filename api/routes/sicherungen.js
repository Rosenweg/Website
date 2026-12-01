// ═══════════════════════════════════════════════════════════════════
// SICHERUNGEN — Übersicht des PBS und PC-Sicherungen per Netzstart
// (Seite sicherungen.html, nur Technik/Präsident wie /stationen)
//
//   GET    /api/sicherungen/pbs                  Gruppen je Namespace, Warnungen (nur lesend)
//   GET    /api/sicherungen/pcs                  Stationen/PCs mit Vormerkung, Stand im
//                                                Sicherungs-System und letztem Lauf
//   POST   /api/sicherungen/pcs                  PC eintragen, der keine Station ist  {name, mac, adresse, vmid?}
//   PUT    /api/sicherungen/pcs/:id              MAC und Adresse von Hand  {mac, adresse}; bei eigenen PCs auch {name, vmid}
//   DELETE /api/sicherungen/pcs/:id              eigenen PC löschen (nicht bei Lauf oder Vormerkung; mit Bestätigung bei der Karte)
//   POST   /api/sicherungen/pcs/:id/vormerkung   beim nächsten Netzstart ins Sicherungs-System
//   DELETE /api/sicherungen/pcs/:id/vormerkung   Vormerkung entfernen
//   POST   /api/sicherungen/pcs/:id/start        `sichern … --hintergrund` im Sicherungs-System;
//                                                trägt die Vormerkung danach selbst aus
//   POST   /api/sicherungen/pcs/:id/neustart     PC nach ERFOLG neu starten (rosenweg-neustart im Live-System)
//   POST   /api/sicherungen/pcs/:id/ausschalten  PC nach ERFOLG ausschalten (rosenweg-ausschalten)
//
// „Einmal vom Netz starten“ für Windows-PCs mit Rosenweg-Agent läuft nicht
// hier, sondern über denselben Befehlsweg wie auf /stationen
// (POST /api/stations/v2/admin/:id/befehle, art netzstart_einmal); diese
// Route liefert nur, ob der PC das kann und wie der letzte Befehl steht.
//
// Wie es mit der Infrastruktur spricht — alles vom Server aus, nie vom
// Browser, und kein Geheimnis verlässt die API:
//
//   PBS (lesend)    https://100.64.2.23:8007, Token mit DatastoreAudit
//                   (PBS_AUDIT_TOKEN), Zertifikat gegen PBS_FINGERPRINT
//                   geprüft — NODE_TLS_REJECT_UNAUTHORIZED=0 gilt hier nicht.
//   Proxmox VE      pveAPI aus server.js (/cluster/resources): Namen der VMs
//                   und freie VM-Nummern ab 9001.
//   UniFi           stat/sta: welche Adresse hat die MAC gerade. Das
//                   Sicherungs-System holt per DHCP mit ClientIdentifier=mac
//                   dieselbe Adresse wie Windows.
//   CT 135 (PXE)    SSH mit eigenem Schlüssel und erzwungenem Befehl
//                   (pxe-vormerkung liste|setzen|entfernen <mac>). Der setzt
//                   genau den Verweis aus sicherung/README.md,
//                   /srv/pxe/sicherung/vorgemerkt/<mac>.ipxe -> ../sicherung.ipxe.
//   Sicherungs-     SSH als root mit dem Wartungsschlüssel. Lesen:
//   System (PC)     `rosenweg-status --json` (sonst /run/sichern/status).
//                   Starten: `sichern … --token-stdin --hintergrund`, das
//                   Token des Benutzers sicherung@pbs!pc kommt über stdin,
//                   nie auf eine Befehlszeile.
//
// Ablauf und Hintergrund: Rosenweg/os-stationen, sicherung/README.md.
// ═══════════════════════════════════════════════════════════════════
const express = require('express');
const http = require('http');
const tls = require('tls');
const net = require('net');
const fs = require('fs');
const { spawn } = require('child_process');
const { pool } = require('../lib/db');
const { authMiddleware } = require('../middleware/auth');
const kartenAdmin = require('../lib/kartenadmin'); // Admin-Aktionen mit der Karte
const { isTechnik, isPraesident } = require('../lib/groups');
const { createSemaphore } = require('../lib/utils');
const S = require('../lib/sicherungen');
const P = require('../lib/stationprotokoll');

const a = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ─── Einstellungen (Geheimnisse nur aus der Umgebung) ──────────────
const PBS_URL = process.env.PBS_URL || 'https://100.64.2.23:8007';
const PBS_DATASTORE = process.env.PBS_DATASTORE || 'storage';
const PBS_AUDIT_TOKEN = process.env.PBS_AUDIT_TOKEN || '';          // user@realm!name:geheimnis
const PBS_FINGERPRINT = (process.env.PBS_FINGERPRINT || '').trim();  // sha256, aa:bb:…
const PBS_ERWARTUNG = S.erwartungenParsen(process.env.PBS_ERWARTUNG || 'Rosenweg9/pc=0,*=36');

const PC_REPO = process.env.PBS_PC_REPO || 'sicherung@pbs!pc@100.64.2.23:storage';
const PC_NS = process.env.PBS_PC_NS || 'Rosenweg9/pc';
const PC_TOKEN = process.env.PBS_PC_TOKEN || '';                      // nur das Geheimnis von sicherung@pbs!pc

const SSH_SCHLUESSEL = process.env.SICHERUNG_SSH_KEY || '/sicherung/id_ed25519';
const PXE_ZIEL = process.env.PXE_VORMERK_ZIEL || '';                  // z. B. pxe-vormerkung@<CT 135>
const PXE_SCHLUESSEL = process.env.PXE_VORMERK_SSH_KEY || '/sicherung/pxe_vormerkung';
const PXE_KNOWN_HOSTS = process.env.PXE_KNOWN_HOSTS || '/sicherung/known_hosts_pxe';

const UNIFI_HOST = process.env.UNIFI_HOST || 'https://100.64.2.1';
const UNIFI_API_KEY = process.env.UNIFI_API_KEY || '';

const REPO_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+![A-Za-z0-9._-]+@[A-Za-z0-9.:[\]-]+:[A-Za-z0-9._-]+$/;
const NS_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]*(\/[A-Za-z0-9_][A-Za-z0-9_-]*){0,7}$/;
const FP_RE = /^([0-9a-f]{2}:){31}[0-9a-f]{2}$/;

const dateiDa = (p) => { try { fs.accessSync(p, fs.constants.R_OK); return true; } catch { return false; } };

/** Was fehlt, damit ein Teil geht — nur Namen, nie Werte. */
function einrichtung() {
  const pbs = [];
  if (!PBS_AUDIT_TOKEN) pbs.push('PBS_AUDIT_TOKEN');
  if (!FP_RE.test(PBS_FINGERPRINT.toLowerCase())) pbs.push('PBS_FINGERPRINT');
  const vormerken = [];
  if (!PXE_ZIEL) vormerken.push('PXE_VORMERK_ZIEL');
  if (!dateiDa(PXE_SCHLUESSEL)) vormerken.push(`Schlüssel ${PXE_SCHLUESSEL}`);
  if (!dateiDa(PXE_KNOWN_HOSTS)) vormerken.push(`known_hosts ${PXE_KNOWN_HOSTS}`);
  const sichern = [];
  if (!PC_TOKEN) sichern.push('PBS_PC_TOKEN');
  if (!REPO_RE.test(PC_REPO)) sichern.push('PBS_PC_REPO (Form user@realm!token@host:datastore)');
  if (!NS_RE.test(PC_NS)) sichern.push('PBS_PC_NS');
  if (!FP_RE.test(PBS_FINGERPRINT.toLowerCase())) sichern.push('PBS_FINGERPRINT');
  if (!dateiDa(SSH_SCHLUESSEL)) sichern.push(`Schlüssel ${SSH_SCHLUESSEL}`);
  const adressen = UNIFI_API_KEY ? [] : ['UNIFI_API_KEY (sonst Adresse von Hand eintragen)'];
  return { pbs, vormerken, sichern, adressen };
}

// ─── PBS (nur lesend, Zertifikat gepinnt) ──────────────────────────

const fpNorm = (s) => String(s || '').toLowerCase().replace(/[^0-9a-f]/g, '');

/**
 * GET auf die PBS-API. Die TLS-Verbindung steht zuerst und wird gegen den
 * Fingerabdruck geprüft; erst danach geht die Anfrage mit dem Token hinaus.
 * Ein falscher Server sieht das Token also nie.
 */
function pbsHolen(pfad, timeoutMs = 10000) {
  const u = new URL(PBS_URL);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port) || 8007;
  return new Promise((resolve, reject) => {
    let fertig = false;
    const ende = (fn, v) => { if (!fertig) { fertig = true; fn(v); } };
    const sock = tls.connect({
      host, port, rejectUnauthorized: false,
      servername: net.isIP(host) ? undefined : host,
    });
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error('PBS antwortet nicht')));
    sock.once('error', (e) => ende(reject, e));
    sock.once('secureConnect', () => {
      const fp = sock.getPeerCertificate()?.fingerprint256;
      if (!fp || fpNorm(fp) !== fpNorm(PBS_FINGERPRINT)) {
        sock.destroy();
        return ende(reject, new Error('PBS-Zertifikat passt nicht zu PBS_FINGERPRINT'));
      }
      const req = http.request({
        // Ohne `agent`: nur dann nimmt http.request createConnection, also
        // genau diesen schon geprüften Socket (agent:false baute eine neue,
        // ungeprüfte Verbindung auf).
        host, port, method: 'GET', path: `/api2/json${pfad}`,
        createConnection: () => sock,
        headers: { Authorization: `PBSAPIToken=${PBS_AUDIT_TOKEN}`, Accept: 'application/json', Host: u.host },
      }, (res) => {
        const teile = [];
        let laenge = 0;
        res.on('data', (c) => {
          laenge += c.length;
          if (laenge > 32 * 1024 * 1024) { res.destroy(); return ende(reject, new Error('PBS-Antwort zu gross')); }
          teile.push(c);
        });
        res.on('end', () => {
          const roh = Buffer.concat(teile).toString('utf8');
          if (res.statusCode !== 200) {
            // Die Fehlermeldung des PBS enthält kein Token; gekürzt weiterreichen.
            return ende(reject, new Error(`PBS ${res.statusCode}: ${roh.slice(0, 200).replace(/\s+/g, ' ')}`));
          }
          try { ende(resolve, JSON.parse(roh).data); } catch { ende(reject, new Error('PBS-Antwort ist kein JSON')); }
        });
        res.on('error', (e) => ende(reject, e));
      });
      req.on('error', (e) => ende(reject, e));
      req.end();
    });
  });
}

const ds = encodeURIComponent(PBS_DATASTORE);

async function pbsNamespaces() {
  const liste = await pbsHolen(`/admin/datastore/${ds}/namespace?max-depth=7`);
  return (liste || []).map((n) => n.ns || '').filter((ns) => ns === '' || NS_RE.test(ns)).sort();
}

async function pbsSnapshots(ns) {
  const q = ns ? `?ns=${encodeURIComponent(ns)}` : '';
  return (await pbsHolen(`/admin/datastore/${ds}/snapshots${q}`)) || [];
}

// ─── Proxmox VE ────────────────────────────────────────────────────

let pveAPI = null; // aus server.js (sicherungenRouter({ pveAPI }))

/** Map vmid -> {name, type, status, template} aller VMs und CTs. */
async function clusterVms() {
  if (!pveAPI) throw new Error('Proxmox-Anbindung fehlt');
  const r = await pveAPI('GET', '/cluster/resources?type=vm');
  return new Map((r || []).map((x) => [Number(x.vmid), {
    name: x.name || null, type: x.type, status: x.status, template: Boolean(x.template),
  }]));
}

// ─── Übersicht (eine Minute zwischengespeichert) ───────────────────

let pbsCache = { zeit: 0, daten: null, laeuft: null };

async function pbsUebersicht() {
  const fehlt = einrichtung().pbs;
  if (fehlt.length) return { eingerichtet: false, fehlt };
  const jetzt = new Date();
  let cluster = null;
  let clusterFehler = null;
  try { cluster = await clusterVms(); } catch (e) { clusterFehler = e.message; }

  const [namespaces, status] = await Promise.all([
    pbsNamespaces(),
    pbsHolen(`/admin/datastore/${ds}/status`).catch(() => null),
  ]);
  const bereiche = [];
  const alle = [];
  for (const ns of namespaces) {
    const snaps = await pbsSnapshots(ns);
    const stunden = S.erwartungFuer(ns, PBS_ERWARTUNG);
    // PC-Abbilder tragen VM-Nummern, die es im Cluster absichtlich nicht gibt.
    const gruppen = S.gruppenAusSnapshots(snaps, { ns, stunden, cluster: ns === PC_NS ? null : cluster, jetzt });
    alle.push(...gruppen);
    // Leere Zwischenebenen (nur Eltern weiterer Namespaces) weglassen.
    if (!gruppen.length && ns === '') continue;
    bereiche.push({
      ns, erwartung_stunden: stunden, gruppen,
      warnungen: gruppen.filter((g) => g.warnung).length,
      groesse: gruppen.reduce((s, g) => s + (g.groesse || 0), 0),
    });
  }
  return {
    eingerichtet: true,
    stand: jetzt.toISOString(),
    datastore: PBS_DATASTORE,
    belegung: status ? { gesamt: status.total ?? null, belegt: status.used ?? null, frei: status.avail ?? null } : null,
    bereiche,
    warnungen: alle.filter((g) => g.warnung).length,
    ohne_sicherung: cluster ? S.ohneSicherung(cluster, alle) : null,
    cluster_fehler: clusterFehler,
  };
}

async function pbsUebersichtGecacht(frisch) {
  if (!frisch && pbsCache.daten && Date.now() - pbsCache.zeit < 60 * 1000) return pbsCache.daten;
  if (!pbsCache.laeuft) {
    pbsCache.laeuft = pbsUebersicht()
      .then((d) => { pbsCache = { zeit: Date.now(), daten: d, laeuft: null }; return d; })
      .catch((e) => { pbsCache.laeuft = null; throw e; });
  }
  return pbsCache.laeuft;
}

// ─── SSH ───────────────────────────────────────────────────────────

const sshPlatz = createSemaphore(4);

/**
 * Ein Befehl über SSH. Die Umgebung des Kindprozesses ist absichtlich leer
 * bis auf PATH und das, was ausdrücklich mitgehen soll (SendEnv) — die
 * Geheimnisse der API gehören nicht in den Prozess.
 */
async function ssh({ ziel, schluessel, knownHosts, befehl, eingabe = null, sendEnv = {}, timeoutMs = 15000 }) {
  const frei = await sshPlatz();
  try {
    const args = [
      '-i', schluessel, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=6', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
      '-o', 'LogLevel=ERROR', '-F', '/dev/null',
    ];
    if (knownHosts) {
      args.push('-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${knownHosts}`);
    } else {
      // Das Sicherungs-System erzeugt seine Host-Schlüssel bei jedem Start
      // neu (sicherung/README.md) — es gibt nichts, gegen das man prüfen könnte.
      args.push('-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'GlobalKnownHostsFile=/dev/null');
    }
    for (const k of Object.keys(sendEnv)) args.push('-o', `SendEnv=${k}`);
    args.push('--', ziel, befehl);
    return await new Promise((resolve) => {
      const kind = spawn('ssh', args, {
        env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: '/tmp', ...sendEnv },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      const t = setTimeout(() => kind.kill('SIGKILL'), timeoutMs);
      kind.stdout.on('data', (c) => { if (out.length < 256 * 1024) out += c; });
      kind.stderr.on('data', (c) => { if (err.length < 16 * 1024) err += c; });
      kind.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: e.message }); });
      kind.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
      if (eingabe != null) kind.stdin.end(eingabe); else kind.stdin.end();
    });
  } finally { frei(); }
}

const letzteZeile = (s) => String(s || '').trim().split('\n').filter(Boolean).slice(-3).join(' · ').slice(0, 400);

// ─── CT 135: Vormerkungen ──────────────────────────────────────────

let vormerkCache = { zeit: 0, macs: null, fehler: null };

async function pxe(befehl) {
  if (einrichtung().vormerken.length) throw new Error('Vormerken ist noch nicht eingerichtet');
  const r = await ssh({ ziel: PXE_ZIEL, schluessel: PXE_SCHLUESSEL, knownHosts: PXE_KNOWN_HOSTS, befehl });
  if (r.code !== 0) throw new Error(`CT 135: ${letzteZeile(r.err || r.out) || 'Exit ' + r.code}`);
  return r.out;
}

async function vormerkungen(frisch = false) {
  if (einrichtung().vormerken.length) return { macs: null, fehler: null };
  if (!frisch && Date.now() - vormerkCache.zeit < 10 * 1000) return vormerkCache;
  try {
    const out = await pxe('liste');
    const macs = new Set(out.split('\n').map(S.macNorm).filter(Boolean));
    vormerkCache = { zeit: Date.now(), macs, fehler: null };
  } catch (e) {
    vormerkCache = { zeit: Date.now(), macs: null, fehler: e.message };
  }
  return vormerkCache;
}

/**
 * Die Vormerkung dieses PCs austragen, falls sie liegt. Sobald das
 * Sicherungs-System läuft, wird sie nicht mehr gebraucht — und bliebe sie
 * liegen, startete der PC nach jedem Neustart wieder dort statt in Windows.
 * Rückgabe: true, wenn der PC danach sicher nicht mehr vorgemerkt ist
 * (auch wenn er es nie war oder Vormerken nicht eingerichtet ist), false,
 * wenn CT 135 nicht antwortet; ein Fehler beim Entfernen wirft.
 */
async function vormerkungAustragen(stationId, mac, wen, grund) {
  if (!mac) return true;
  if (einrichtung().vormerken.length) return true; // nichts da, was man austragen könnte
  const vm = await vormerkungen(true);
  if (!vm.macs) return false;
  if (vm.macs.has(mac)) {
    await pxe(`entfernen ${mac}`);
    vormerkCache.zeit = 0;
    await ereignis(stationId, 'sicherung-vormerkung-weg', wen, `MAC ${mac}: ${grund}`);
  }
  return true;
}

// ─── UniFi: Adresse zur MAC ────────────────────────────────────────

let unifiCache = { zeit: 0, clients: [] };

async function unifiClients() {
  if (!UNIFI_API_KEY) return [];
  if (Date.now() - unifiCache.zeit < 20 * 1000) return unifiCache.clients;
  try {
    const r = await fetch(`${UNIFI_HOST}/proxy/network/api/s/default/stat/sta`, {
      headers: { 'X-API-Key': UNIFI_API_KEY }, signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`unifi stat/sta -> ${r.status}`);
    unifiCache = { zeit: Date.now(), clients: (await r.json()).data || [] };
  } catch (e) {
    console.warn('[sicherungen] UniFi:', e.message);
    unifiCache.zeit = Date.now();
  }
  return unifiCache.clients;
}

// ─── Sicherungs-System: Stand lesen ────────────────────────────────

const STATUS_BEFEHL = 'if command -v rosenweg-status >/dev/null 2>&1; then rosenweg-status --json; '
  + 'else echo "#kv"; cat /run/sichern/status 2>/dev/null; fi';

const liveCache = new Map(); // ip -> {zeit, wert}

/** {erreichbar, status?, fehler?} — kurz zwischengespeichert, damit Abfragen sich nicht stapeln. */
async function liveLesen(ip) {
  // Antwortet nichts (PC noch in Windows, aus, unterwegs), seltener fragen.
  const c = liveCache.get(ip);
  if (c && Date.now() - c.zeit < (c.wert.erreichbar ? 4000 : 15000)) return c.wert;
  let wert;
  if (!dateiDa(SSH_SCHLUESSEL)) {
    wert = { erreichbar: false, fehler: 'Wartungsschlüssel fehlt auf dem Server' };
  } else {
    const r = await ssh({ ziel: `root@${ip}`, schluessel: SSH_SCHLUESSEL, befehl: STATUS_BEFEHL, timeoutMs: 12000 });
    wert = r.code === 0
      ? { erreichbar: true, status: S.liveStatus(r.out) }
      : { erreichbar: false, fehler: letzteZeile(r.err) || `Exit ${r.code}` };
  }
  liveCache.set(ip, { zeit: Date.now(), wert });
  if (liveCache.size > 200) liveCache.delete(liveCache.keys().next().value);
  return wert;
}

// ─── Datenbank ─────────────────────────────────────────────────────

let schemaReady = null;
function ensureSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = pool.query(`
    CREATE TABLE IF NOT EXISTS pc_sicherung (
      station_id   TEXT PRIMARY KEY,
      mac          TEXT,
      adresse      TEXT,
      vmid         INT UNIQUE,
      geaendert_von TEXT,
      geaendert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS pc_sicherung_lauf (
      id             BIGSERIAL PRIMARY KEY,
      station_id     TEXT NOT NULL,
      sicherungs_id  TEXT NOT NULL,
      vmid           INT NOT NULL,
      mac            TEXT,
      adresse        TEXT NOT NULL,
      ns             TEXT,
      gestartet_von  TEXT,
      gestartet_am   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      zustand        TEXT NOT NULL DEFAULT 'gestartet',
      status         JSONB,
      grund          TEXT,
      snapshot       TEXT,
      zuletzt_erreicht TIMESTAMPTZ,
      beendet_am     TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS pc_sicherung_lauf_station_idx ON pc_sicherung_lauf (station_id, gestartet_am DESC);
    -- PCs, die keine Station sind (Formular auf /sicherungen). Bestehende Zeilen
    -- bleiben, wie sie sind: eigen = FALSE heisst „gehört zu einer Station“.
    ALTER TABLE pc_sicherung ADD COLUMN IF NOT EXISTS eigen BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE pc_sicherung ADD COLUMN IF NOT EXISTS name TEXT;
    -- TRUE, sobald die Vormerkung dieses Laufs ausgetragen ist (nach dem Start der Sicherung).
    ALTER TABLE pc_sicherung_lauf ADD COLUMN IF NOT EXISTS vormerkung_weg BOOLEAN NOT NULL DEFAULT FALSE;
    -- 'neustart' oder 'ausschalten': was nach dem Ende mit dem PC geschah (vom Knopf auf der Seite).
    ALTER TABLE pc_sicherung_lauf ADD COLUMN IF NOT EXISTS pc_aktion TEXT;
    -- „danach automatisch sichern“ (beim Vormerken gesetzt). Vorgabe FALSE, damit schon
    -- vorgemerkte PCs nach dem Ausrollen nicht von selbst losgehen. auto_versuch_am: der
    -- eine Versuch dieser Vormerkung; auto_fehler: warum er scheiterte.
    ALTER TABLE pc_sicherung ADD COLUMN IF NOT EXISTS auto_sichern BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE pc_sicherung ADD COLUMN IF NOT EXISTS auto_versuch_am TIMESTAMPTZ;
    ALTER TABLE pc_sicherung ADD COLUMN IF NOT EXISTS auto_fehler TEXT;
  `).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

/** Ins Ereignisprotokoll der Station — erscheint auch auf /stationen. */
function ereignis(stationId, art, wer, text) {
  return pool.query('INSERT INTO station_events (station_id, art, wer, text) VALUES ($1,$2,$3,$4)',
    [stationId, art, wer || null, text || null])
    .catch((e) => console.warn('[sicherungen] Ereignis nicht geschrieben:', e.message));
}

const wer = (req) => req.user?.email || req.user?.username || req.user?.name || null;

// ─── Die PCs zusammenstellen ───────────────────────────────────────

const LAUF_SPALTEN = `l.id AS l_id, l.vmid AS l_vmid, l.sicherungs_id AS l_sid, l.adresse AS l_adresse,
           l.gestartet_von AS l_von, l.gestartet_am AS l_am, l.zustand AS l_zustand,
           l.status AS l_status, l.grund AS l_grund, l.snapshot AS l_snapshot,
           l.zuletzt_erreicht AS l_erreicht, l.beendet_am AS l_ende, l.pc_aktion AS l_aktion,
           p.auto_sichern AS p_auto, p.auto_versuch_am AS p_auto_am, p.auto_fehler AS p_auto_fehler`;

/** Stationen und selbst eingetragene PCs, mit dem letzten Lauf. */
async function stationenLesen(id = null) {
  const r = await pool.query(`
    SELECT s.id, s.role, s.hostname, s.haus, s.standort, s.hardware, s.last_seen_ip, s.status,
           FALSE AS eigen,
           p.mac AS p_mac, p.adresse AS p_adresse, p.vmid AS p_vmid,
           ${LAUF_SPALTEN}
      FROM stations s
      LEFT JOIN pc_sicherung p ON p.station_id = s.id
      LEFT JOIN LATERAL (
        SELECT * FROM pc_sicherung_lauf WHERE station_id = s.id ORDER BY gestartet_am DESC LIMIT 1) l ON true
     WHERE s.revoked_at IS NULL ${id ? 'AND s.id = $1' : ''}
     ORDER BY lower(COALESCE(s.hostname, s.id))`, id ? [id] : []);
  const e = await pool.query(`
    SELECT p.station_id AS id, 'eigen' AS role, p.name AS hostname, NULL::text AS haus, NULL::text AS standort,
           NULL::jsonb AS hardware, NULL::text AS last_seen_ip, NULL::text AS status, TRUE AS eigen,
           p.mac AS p_mac, p.adresse AS p_adresse, p.vmid AS p_vmid,
           ${LAUF_SPALTEN}
      FROM pc_sicherung p
      LEFT JOIN LATERAL (
        SELECT * FROM pc_sicherung_lauf WHERE station_id = p.station_id ORDER BY gestartet_am DESC LIMIT 1) l ON true
     WHERE p.eigen ${id ? 'AND p.station_id = $1' : ''}
     ORDER BY lower(p.name)`, id ? [id] : []);
  return [...r.rows, ...e.rows];
}

/**
 * Kann der PC „einmal vom Netz starten“ über den Rosenweg-Agenten, und wie
 * steht der letzte Befehl? Die Tabellen gehören routes/stations.js und
 * stationen-v2.js; fehlen sie noch, gibt es eben keinen Agenten.
 */
async function agentInfos() {
  const m = new Map();
  try {
    const r = await pool.query(`
      SELECT s.id, s.agent_protokoll, s.agent_plattform, s.agent_modus, s.agent_gesehen_am,
             b.id AS b_id, b.angelegt_von AS b_von, b.angelegt_am AS b_angelegt, b.gueltig_bis AS b_gueltig,
             b.abgeholt_am AS b_abgeholt, b.erledigt_am AS b_erledigt, b.ergebnis AS b_ergebnis, b.ergebnis_text AS b_text
        FROM stations s
        LEFT JOIN LATERAL (
          SELECT * FROM station_befehle WHERE station_id = s.id AND art = 'netzstart_einmal'
           ORDER BY angelegt_am DESC LIMIT 1) b ON true
       WHERE s.revoked_at IS NULL`);
    for (const z of r.rows) {
      const kann = Number(z.agent_protokoll) === P.PROTOKOLL && z.agent_plattform === 'windows' && z.agent_modus !== 'parallel';
      m.set(z.id, {
        kann_netzstart: kann,
        plattform: z.agent_protokoll ? z.agent_plattform : null,
        gesehen_am: z.agent_gesehen_am,
        netzstart: z.b_id ? {
          id: Number(z.b_id), von: z.b_von, angelegt_am: z.b_angelegt, gueltig_bis: z.b_gueltig,
          abgeholt_am: z.b_abgeholt, erledigt_am: z.b_erledigt, ergebnis: z.b_ergebnis, text: z.b_text,
        } : null,
      });
    }
  } catch (e) {
    console.warn('[sicherungen] Agenten-Stand nicht lesbar:', e.message);
  }
  return m;
}

function macsDerStation(z) {
  return [...new Set(Object.values(z.hardware?.macs || {}).map(S.macNorm).filter(Boolean))];
}

/** Eine Zeile für die Seite, ohne Live-Abfrage. */
function pcGrund(z, clients, vorgemerkt) {
  const eigene = macsDerStation(z);
  const name = (z.hostname || '').toLowerCase();
  const ausUnifi = name
    ? [...new Set(clients.filter((c) => [c.hostname, c.name].some((n) => n && String(n).toLowerCase() === name))
      .map((c) => S.macNorm(c.mac)).filter(Boolean))]
    : [];
  let mac = S.macNorm(z.p_mac);
  let macQuelle = mac ? 'eingetragen' : null;
  if (!mac && eigene.length === 1) { mac = eigene[0]; macQuelle = 'station'; }
  if (!mac && !eigene.length && ausUnifi.length === 1) { mac = ausUnifi[0]; macQuelle = 'unifi'; }

  const client = mac ? clients.find((c) => S.macNorm(c.mac) === mac) : null;
  let ip = null;
  let ipQuelle = null;
  if (z.p_adresse) { ip = z.p_adresse; ipQuelle = 'eingetragen'; }
  else if (client?.ip) { ip = client.ip; ipQuelle = 'unifi'; }

  const lauf = z.l_id ? {
    id: Number(z.l_id), vmid: z.l_vmid, sicherungs_id: z.l_sid, adresse: z.l_adresse,
    von: z.l_von, am: z.l_am, zustand: z.l_zustand, status: z.l_status, grund: z.l_grund,
    snapshot: z.l_snapshot, zuletzt_erreicht: z.l_erreicht, beendet_am: z.l_ende, aktion: z.l_aktion || null,
  } : null;

  return {
    id: z.id,
    eigen: Boolean(z.eigen),
    hostname: z.hostname || z.id,
    role: z.role,
    haus: z.haus ?? null,
    standort: z.standort || null,
    gesperrt: z.status === 'gesperrt',
    mac,
    mac_quelle: macQuelle,
    mac_vorschlaege: [...new Set([...eigene, ...ausUnifi])],
    adresse_eingetragen: z.p_adresse || null,
    ip,
    ip_quelle: ipQuelle,
    unifi_name: client ? (client.hostname || client.name || null) : null,
    vmid: z.p_vmid || null,
    auto_sichern: Boolean(z.p_auto),
    auto_versuch_am: z.p_auto_am || null,
    auto_fehler: z.p_auto_fehler || null,
    sicherungs_id: S.sicherungsId(z.hostname || z.id),
    vorgemerkt: vorgemerkt ? (mac ? vorgemerkt.has(mac) : false) : null,
    lauf,
  };
}

const aktiverLauf = (l) => l && !l.beendet_am;
/**
 * Lauf zu Ende, der PC aber vielleicht noch im Sicherungs-System: dort wartet er
 * auf „neu starten“ oder „ausschalten“. Solange das nicht geschah (und nicht
 * länger als einen halben Tag), schaut die Seite weiter nach ihm.
 */
const wartetAufNeustart = (l) => Boolean(l && l.beendet_am && !l.aktion && S.ENDZUSTAENDE.includes(l.zustand)
  && Date.now() - new Date(l.beendet_am) < 12 * 60 * 60 * 1000);

// ─── Hintergrund: laufende Sicherungen nachführen ──────────────────

async function laufNachfuehren(l) {
  // Rückfall für das Austragen nach dem Start (POST …/start versucht es
  // sofort): war CT 135 da nicht erreichbar, geht es hier im Takt weiter,
  // bis die Vormerkung weg ist. Sonst startete der PC nach einem Neustart
  // wieder im Sicherungs-System.
  if (!l.vormerkung_weg && l.mac) {
    try {
      if (await vormerkungAustragen(l.station_id, l.mac, null, 'Sicherung läuft, Vormerkung automatisch entfernt')) {
        await pool.query('UPDATE pc_sicherung_lauf SET vormerkung_weg = TRUE WHERE id = $1', [l.id]);
        l.vormerkung_weg = true;
      }
    } catch (e) { console.warn('[sicherungen] Vormerkung austragen (Lauf', l.id + '):', e.message); }
  }
  const live = await liveLesen(l.adresse);
  if (!live.erreichbar) {
    // Lange nichts gehört (PC aus, Netz weg): nach zwei Tagen abschliessen,
    // sonst stünde „läuft“ für immer da.
    const seit = new Date(l.zuletzt_erreicht || l.gestartet_am);
    if (Date.now() - seit > 48 * 60 * 60 * 1000) {
      await pool.query(`UPDATE pc_sicherung_lauf SET zustand='verloren', grund=$2, beendet_am=NOW() WHERE id=$1`,
        [l.id, `Seit ${seit.toISOString()} keine Verbindung zum Sicherungs-System`]);
      await ereignis(l.station_id, 'sicherung-verloren', null, `VM ${l.vmid}: keine Verbindung mehr`);
    }
    return;
  }
  const st = live.status;
  // Eine Sicherung eines anderen PCs auf derselben Adresse übernimmt diesen Lauf nicht.
  if (st.id && !st.id.startsWith(l.sicherungs_id)) return;
  // Direkt nach dem Start kann noch der Endzustand eines früheren Durchgangs
  // in /run/sichern/status stehen, bis der neue „läuft“ schreibt. Ein
  // Endzustand zählt deshalb erst, wenn dieser Lauf schon „läuft“ gesehen hat
  // oder seit zwei Minuten besteht (dann ist die Datei sicher neu).
  const altGenug = Date.now() - new Date(l.gestartet_am) > 2 * 60 * 1000;
  let zustand = l.zustand;
  if (st.zustand === 'laeuft') zustand = 'laeuft';
  else if (S.ENDZUSTAENDE.includes(st.zustand) && (l.zustand === 'laeuft' || altGenug)) zustand = st.zustand;
  const ende = S.ENDZUSTAENDE.includes(zustand);
  await pool.query(`
    UPDATE pc_sicherung_lauf SET zustand=$2, status=$3, grund=NULLIF($4,''), snapshot=NULLIF($5,''),
           zuletzt_erreicht=NOW(), beendet_am=CASE WHEN $6 THEN NOW() ELSE NULL END
     WHERE id=$1`, [l.id, zustand, JSON.stringify(st), st.grund, st.snapshot, ende]);
  if (ende && l.zustand !== zustand) {
    const text = zustand === 'erfolg' ? `VM ${l.vmid}: Sicherung vollständig und geprüft${st.snapshot ? ' (' + st.snapshot + ')' : ''}`
      : `VM ${l.vmid}: ${zustand === 'fehler' ? 'Fehler' : 'nicht in Ordnung'}${st.grund ? ' – ' + st.grund : ''}`;
    await ereignis(l.station_id, `sicherung-${zustand}`, null, text);
    pbsCache.zeit = 0;
  }
}

/**
 * „Danach automatisch sichern“: ein vorgemerkter PC, der im Sicherungs-System
 * erreichbar ist und „wartet“ meldet, wird von der API selbst gestartet — über
 * denselben Code wie der Knopf (sicherungStarten). Höchstens ein Versuch je
 * Vormerkung (auto_versuch_am wird vor dem Start gesetzt); scheitert er, steht
 * der Grund in auto_fehler auf der Seite, und der Knopf bleibt.
 */
async function autoStarten() {
  const einr = einrichtung();
  if (einr.vormerken.length || einr.sichern.length) return;
  const vm = await vormerkungen();
  if (!vm.macs || !vm.macs.size) return;
  const clients = await unifiClients();
  for (const z of await stationenLesen()) {
    if (!z.p_auto || z.p_auto_am) continue;
    const p = pcGrund(z, clients, vm.macs);
    if (!p.vorgemerkt || aktiverLauf(p.lauf) || !p.ip) continue;
    const live = await liveLesen(p.ip);
    if (!live.erreichbar || live.status.zustand !== 'wartet') continue;
    // Den einen Versuch beanspruchen, bevor irgendetwas gestartet wird.
    const k = await pool.query(`UPDATE pc_sicherung SET auto_versuch_am = NOW(), auto_fehler = NULL
                                 WHERE station_id = $1 AND auto_sichern AND auto_versuch_am IS NULL RETURNING station_id`, [p.id]);
    if (!k.rows.length) continue;
    let r;
    try { r = await sicherungStarten(p, AUTO); } catch (e) { r = { code: 500, body: { error: e.message } }; }
    if (r.code !== 200) {
      const grund = String(r.body?.error || `Fehler ${r.code}`).slice(0, 400);
      await pool.query('UPDATE pc_sicherung SET auto_fehler = $2 WHERE station_id = $1', [p.id, grund]);
      await ereignis(p.id, 'sicherung-auto-fehlgeschlagen', AUTO, `Automatischer Start ging nicht: ${grund}`);
      console.warn('[sicherungen] Auto-Start', p.id + ':', grund);
    }
  }
}

let nachfuehrenLaeuft = false;
async function alleNachfuehren() {
  if (nachfuehrenLaeuft) return;
  nachfuehrenLaeuft = true;
  try {
    await ensureSchema();
    const r = await pool.query('SELECT * FROM pc_sicherung_lauf WHERE beendet_am IS NULL');
    for (const l of r.rows) {
      try { await laufNachfuehren(l); } catch (e) { console.warn('[sicherungen] Lauf', l.id, e.message); }
    }
    try { await autoStarten(); } catch (e) { console.warn('[sicherungen] Auto-Start:', e.message); }
  } catch (e) {
    console.warn('[sicherungen] Nachführen:', e.message);
  } finally { nachfuehrenLaeuft = false; }
}

function starteNachfuehren(intervalle) {
  const t = setInterval(alleNachfuehren, 20 * 1000);
  if (Array.isArray(intervalle)) intervalle.push(t);
  return t;
}

const AUTO = 'automatisch';

/**
 * Die Sicherung eines PCs im Sicherungs-System starten — derselbe Code für den
 * Knopf (POST …/start) und den automatischen Start (Hintergrundlauf).
 * wen: Name der Person, oder 'automatisch'. Rückgabe { code, body }.
 */
async function sicherungStarten(p, wen) { // wen: Person oder AUTO
  const fehlt = einrichtung().sichern;
  if (fehlt.length) return { code: 503, body: { error: `Sichern ist noch nicht eingerichtet: ${fehlt.join(', ')}` } };
  if (!p) return { code: 404, body: { error: 'Station nicht gefunden' } };
  if (!p.sicherungs_id) return { code: 400, body: { error: 'Aus dem Rechnernamen lässt sich keine Kennung bilden' } };
  if (!p.ip) return { code: 400, body: { error: 'Adresse des PCs unbekannt – in UniFi nicht gefunden, bitte von Hand eintragen' } };
  if (aktiverLauf(p.lauf)) return { code: 409, body: { error: 'Für diesen PC läuft schon eine Sicherung' } };

  // Ist da wirklich das Sicherungs-System, und wartet es?
  liveCache.delete(p.ip);
  const live = await liveLesen(p.ip);
  if (!live.erreichbar) return { code: 409, body: { error: `Das Sicherungs-System antwortet nicht (${live.fehler})` } };
  if (live.status.zustand === 'laeuft') return { code: 409, body: { error: 'Dort läuft schon eine Sicherung' } };

  // VM-Nummer: die zugeordnete, sonst eine bestehende PC-Sicherung dieses
  // PCs (Notiz „<id> – PC-Abbild …“), sonst die nächste freie ab 9001.
  let vmid = p.vmid;
  if (!vmid) {
    let cluster;
    try { cluster = await clusterVms(); } catch (e) {
      return { code: 502, body: { error: `Proxmox nicht lesbar – ohne Liste der VMs keine sichere Nummer (${e.message})` } };
    }
    const belegt = new Set(cluster.keys());
    for (const r of (await pool.query('SELECT vmid FROM pc_sicherung WHERE vmid IS NOT NULL')).rows) belegt.add(r.vmid);
    try {
      const snaps = einrichtung().pbs.length ? [] : await pbsSnapshots(PC_NS);
      for (const g of S.gruppenAusSnapshots(snaps, { ns: PC_NS })) {
        if (g.typ !== 'vm') continue;
        if (!vmid && g.notiz && g.notiz.toLowerCase().startsWith(p.sicherungs_id + ' ') && !belegt.has(Number(g.id))) vmid = Number(g.id);
        belegt.add(Number(g.id));
      }
    } catch (e) {
      console.warn('[sicherungen] PBS beim Vergeben der VM-Nummer:', e.message);
    }
    if (!vmid) vmid = S.naechsteVmid(belegt);
    if (!vmid) return { code: 409, body: { error: 'Keine freie VM-Nummer zwischen 9001 und 9999' } };
    await pool.query(`
      INSERT INTO pc_sicherung (station_id, vmid, geaendert_von) VALUES ($1, $2, $3)
      ON CONFLICT (station_id) DO UPDATE SET vmid=$2, geaendert_von=$3, geaendert_am=NOW()`,
    [p.id, vmid, wen]);
  }

  const befehl = ['sichern', '--repo', S.shQuote(PC_REPO), '--ns', S.shQuote(PC_NS),
    '--id', S.shQuote(p.sicherungs_id), '--vmid', String(Number(vmid)), '--token-stdin', '--hintergrund'].join(' ');
  const r = await ssh({
    ziel: `root@${p.ip}`, schluessel: SSH_SCHLUESSEL, befehl,
    eingabe: PC_TOKEN + '\n', sendEnv: { PBS_FINGERPRINT }, timeoutMs: 60000,
  });
  if (r.code !== 0) {
    return { code: 502, body: { error: `sichern hat nicht gestartet: ${letzteZeile(r.err || r.out) || 'Exit ' + r.code}` } };
  }
  const l = await pool.query(`
    INSERT INTO pc_sicherung_lauf (station_id, sicherungs_id, vmid, mac, adresse, ns, gestartet_von, zuletzt_erreicht)
    VALUES ($1,$2,$3,$4,$5,$6,$7,NOW()) RETURNING id`,
  [p.id, p.sicherungs_id, vmid, p.mac, p.ip, PC_NS, wen]);
  liveCache.delete(p.ip);
  await ereignis(p.id, 'sicherung-gestartet', wen, `VM ${vmid}, ${p.ip}, Namespace ${PC_NS}${wen === AUTO ? ', automatisch gestartet (Häkchen „danach automatisch sichern“)' : ''}`);
  // Das System läuft jetzt im Arbeitsspeicher; die Vormerkung wird nicht mehr
  // gebraucht. Ein späterer Neustart soll wieder Windows bzw. das Menü starten.
  let vormerkung = 'offen';
  try {
    if (await vormerkungAustragen(p.id, p.mac, wen, 'Sicherung gestartet, Vormerkung automatisch entfernt')) {
      await pool.query('UPDATE pc_sicherung_lauf SET vormerkung_weg = TRUE WHERE id = $1', [l.rows[0].id]);
      vormerkung = 'ausgetragen';
    }
  } catch (e) { console.warn('[sicherungen] Vormerkung nach dem Start austragen:', e.message); }
  return { code: 200, body: { ok: true, lauf: Number(l.rows[0].id), vmid, vormerkung } };
}

// ─── Router ────────────────────────────────────────────────────────

function nurTechnik(req, res, next) {
  const g = req.user?.groups || [];
  if (!(req.user?.isAdmin || isTechnik(g) || isPraesident(g))) return res.status(403).json({ error: 'Nur Technik darf Sicherungen sehen und starten' });
  kartenAdmin.vermerken(req, res); // mit der Karte: Protokoll + Quittung
  next();
}

function sicherungenRouter(deps = {}) {
  pveAPI = deps.pveAPI || null;
  const router = express.Router();
  router.use(authMiddleware, nurTechnik);
  router.use(a(async (req, res, next) => { await ensureSchema(); next(); }));

  router.get('/pbs', a(async (req, res) => {
    try {
      res.json(await pbsUebersichtGecacht(req.query.frisch === '1'));
    } catch (e) {
      console.warn('[sicherungen] PBS:', e.message);
      res.status(502).json({ error: `PBS nicht lesbar: ${e.message}` });
    }
  }));

  router.get('/pcs', a(async (req, res) => {
    const [zeilen, clients, vm, agenten] = await Promise.all([stationenLesen(), unifiClients(), vormerkungen(), agentInfos()]);
    const pcs = zeilen.map((z) => ({ ...pcGrund(z, clients, vm.macs), agent: agenten.get(z.id) || null }));

    // Live nur, wo es etwas zu sehen gibt: vorgemerkt, Lauf offen oder
    // ausdrücklich angefragt. Sonst ginge bei jedem Laden ein SSH-Versuch an
    // jeden PC im Haus.
    const pruefen = new Set(String(req.query.pruefen || '').split(',').filter(Boolean));
    await Promise.all(pcs.map(async (p) => {
      const ip = aktiverLauf(p.lauf) || wartetAufNeustart(p.lauf) ? p.lauf.adresse : p.ip;
      if (!ip || !(p.vorgemerkt || aktiverLauf(p.lauf) || wartetAufNeustart(p.lauf) || pruefen.has(p.id))) return;
      p.live = await liveLesen(ip);
      p.live_adresse = ip;
    }));

    // Letzte PC-Sicherung je VM-Nummer aus dem PBS, wenn die Übersicht schon da ist.
    const pbs = pbsCache.daten;
    if (pbs?.bereiche) {
      const imPc = new Map((pbs.bereiche.find((b) => b.ns === PC_NS)?.gruppen || [])
        .filter((g) => g.typ === 'vm').map((g) => [Number(g.id), g]));
      for (const p of pcs) {
        const g = p.vmid ? imPc.get(Number(p.vmid)) : null;
        if (g) p.letzte_pbs = { zeit: g.letzte, groesse: g.groesse, pruefung: g.pruefung, anzahl: g.anzahl };
      }
    }
    const einr = einrichtung();
    res.json({
      pcs, einrichtung: einr, vormerk_fehler: vm.fehler, ns: PC_NS,
      // Für Menschen: was fehlt, was geht deshalb nicht, wer richtet es ein (nie Werte).
      hilfe: S.einrichtungErklaeren(einr, { vormerkFehler: vm.fehler }),
    });
  }));

  /** Ob unter dieser VM-Nummer schon etwas liegt, das nicht diesem PC gehört. null = frei. */
  async function vmidProblem(vmid, sicherungsId, stationId) {
    const d = await pool.query('SELECT station_id FROM pc_sicherung WHERE vmid = $1 AND station_id <> $2', [vmid, stationId || '']);
    if (d.rows.length) return 'Diese VM-Nummer gehört schon einem anderen PC';
    let cluster;
    try { cluster = await clusterVms(); } catch (e) { return `Proxmox nicht lesbar – ohne Liste der VMs keine sichere Nummer (${e.message})`; }
    if (cluster.has(Number(vmid))) return 'Diese Nummer gehört einer echten VM im Cluster – bitte eine andere wählen';
    if (!einrichtung().pbs.length) {
      try {
        for (const g of S.gruppenAusSnapshots(await pbsSnapshots(PC_NS), { ns: PC_NS })) {
          if (g.typ === 'vm' && Number(g.id) === Number(vmid) && !(g.notiz || '').toLowerCase().startsWith(sicherungsId + ' ')) {
            return 'Unter dieser Nummer liegt schon die Sicherung eines anderen PCs im Backup-Server';
          }
        }
      } catch (e) { console.warn('[sicherungen] PBS bei der VM-Nummer:', e.message); }
    }
    return null;
  }

  /** Name, MAC oder Kennung schon bei einem anderen PC? Gibt den Text des Konflikts zurück. */
  async function doppelt(werte, ausserId) {
    for (const z of await stationenLesen()) {
      if (z.id === ausserId) continue;
      if (S.sicherungsId(z.hostname || z.id) === werte.sicherungs_id) return `Es gibt schon einen PC „${z.hostname || z.id}“ mit dieser Kennung – bitte einen anderen Namen wählen`;
      if (werte.mac && S.macNorm(z.p_mac) === werte.mac) return `Diese MAC-Adresse gehört schon zu „${z.hostname || z.id}“`;
    }
    return null;
  }

  router.post('/pcs', a(async (req, res) => {
    const e = S.eigenerPcPruefen(req.body);
    if (e.fehler) return res.status(400).json({ error: e.fehler });
    const w = e.wert;
    const d = await doppelt(w, null);
    if (d) return res.status(409).json({ error: d });
    const id = S.eigeneStationId(w.sicherungs_id);
    if (w.vmid) {
      const v = await vmidProblem(w.vmid, w.sicherungs_id, id);
      if (v) return res.status(409).json({ error: v });
    }
    try {
      await pool.query(`
        INSERT INTO pc_sicherung (station_id, eigen, name, mac, adresse, vmid, geaendert_von, geaendert_am)
        VALUES ($1, TRUE, $2, $3, $4, $5, $6, NOW())`, [id, w.name, w.mac, w.adresse, w.vmid, wer(req)]);
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'Diesen PC oder diese VM-Nummer gibt es schon' });
      throw err;
    }
    await ereignis(id, 'sicherung-pc-angelegt', wer(req), `PC „${w.name}“ eingetragen${w.mac ? ', MAC ' + w.mac : ''}`);
    res.status(201).json({ ok: true, id });
  }));

  router.put('/pcs/:id', a(async (req, res) => {
    const [z] = await stationenLesen(req.params.id);
    if (!z) return res.status(404).json({ error: 'Station nicht gefunden' });
    // Eigene PCs: alles ändern (Name, MAC, Adresse, VM-Nummer); Stationen: nur MAC und Adresse.
    const eigen = Boolean(z.eigen);
    let mac; let rohIp; let name = null; let vmid = null; let sid = null;
    if (eigen) {
      const e = S.eigenerPcPruefen({
        name: req.body?.name ?? z.hostname, mac: req.body?.mac, adresse: req.body?.adresse,
        vmid: req.body && 'vmid' in req.body ? req.body.vmid : z.p_vmid,
      });
      if (e.fehler) return res.status(400).json({ error: e.fehler });
      ({ mac, name, vmid } = e.wert); rohIp = e.wert.adresse || ''; sid = e.wert.sicherungs_id;
      if (z.l_id && !z.l_ende) return res.status(409).json({ error: 'Für diesen PC läuft gerade eine Sicherung – bitte erst danach ändern' });
      if (sid !== S.sicherungsId(z.hostname)) {
        // Die Kennung steckt in der Notiz der Sicherungen; ein Umbenennen mitten in der Reihe verwirrt.
        if (z.l_id) return res.status(409).json({ error: 'Dieser PC wurde schon gesichert – der Name lässt sich nicht mehr ändern (VM-Nummer und MAC schon)' });
      }
      const d = await doppelt({ sicherungs_id: sid, mac }, z.id);
      if (d) return res.status(409).json({ error: d });
      if (vmid && vmid !== z.p_vmid) {
        const v = await vmidProblem(vmid, sid, z.id);
        if (v) return res.status(409).json({ error: v });
      }
    } else {
      const rohMac = String(req.body?.mac ?? '').trim();
      mac = rohMac ? S.macNorm(rohMac) : null;
      if (rohMac && !mac) return res.status(400).json({ error: 'Das ist keine MAC-Adresse (z. B. aa:bb:cc:dd:ee:ff)' });
      rohIp = String(req.body?.adresse ?? '').trim();
      if (rohIp && net.isIP(rohIp) !== 4) return res.status(400).json({ error: 'Adresse: bitte eine IPv4-Adresse' });
    }
    // Eine geänderte MAC bei liegender Vormerkung liesse die alte stehen.
    const alt = S.macNorm(z.p_mac);
    if (alt && alt !== mac) {
      const vm = await vormerkungen(true);
      if (vm.macs?.has(alt)) return res.status(409).json({ error: 'Erst die Vormerkung entfernen, dann die MAC ändern' });
    }
    try {
      if (eigen) {
        await pool.query(`UPDATE pc_sicherung SET name=$2, mac=$3, adresse=$4, vmid=$5, geaendert_von=$6, geaendert_am=NOW()
                           WHERE station_id=$1 AND eigen`, [z.id, name, mac, rohIp || null, vmid, wer(req)]);
      } else {
        await pool.query(`
          INSERT INTO pc_sicherung (station_id, mac, adresse, geaendert_von, geaendert_am)
          VALUES ($1, $2, $3, $4, NOW())
          ON CONFLICT (station_id) DO UPDATE SET mac=$2, adresse=$3, geaendert_von=$4, geaendert_am=NOW()`,
        [z.id, mac, rohIp || null, wer(req)]);
      }
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'Diese VM-Nummer gehört schon einem anderen PC' });
      throw err;
    }
    res.json({ ok: true });
  }));

  router.delete('/pcs/:id', kartenAdmin.bestaetigungVerlangen, a(async (req, res) => {
    const [z] = await stationenLesen(req.params.id);
    if (!z) return res.status(404).json({ error: 'PC nicht gefunden' });
    if (!z.eigen) return res.status(400).json({ error: 'Stationen lassen sich hier nicht löschen – sie kommen aus der Stationen-Verwaltung' });
    if (z.l_id && !z.l_ende) return res.status(409).json({ error: 'Für diesen PC läuft gerade eine Sicherung – löschen geht erst danach' });
    const mac = S.macNorm(z.p_mac);
    if (mac && !einrichtung().vormerken.length) {
      const vm = await vormerkungen(true);
      if (!vm.macs) return res.status(502).json({ error: `Ob der PC vorgemerkt ist, lässt sich gerade nicht prüfen (${vm.fehler || 'CT 135 antwortet nicht'}) – bitte später noch einmal` });
      if (vm.macs.has(mac)) return res.status(409).json({ error: 'Der PC ist noch vorgemerkt – bitte zuerst die Vormerkung entfernen' });
    }
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('DELETE FROM pc_sicherung_lauf WHERE station_id = $1', [z.id]);
      await c.query('DELETE FROM pc_sicherung WHERE station_id = $1 AND eigen', [z.id]);
      await c.query('COMMIT');
    } catch (err) { await c.query('ROLLBACK').catch(() => {}); throw err; } finally { c.release(); }
    await ereignis(z.id, 'sicherung-pc-geloescht', wer(req), `PC „${z.hostname}“ gelöscht (die Sicherungen auf dem Backup-Server bleiben)`);
    res.json({ ok: true });
  }));

  async function pcFuer(req) {
    const [z] = await stationenLesen(req.params.id);
    if (!z) return null;
    return pcGrund(z, await unifiClients(), null);
  }

  router.post('/pcs/:id/vormerkung', a(async (req, res) => {
    const p = await pcFuer(req);
    if (!p) return res.status(404).json({ error: 'Station nicht gefunden' });
    if (!p.mac) return res.status(400).json({ error: 'Zuerst die MAC-Adresse eintragen' });
    try { await pxe(`setzen ${p.mac}`); } catch (e) { return res.status(502).json({ error: e.message }); }
    vormerkCache.zeit = 0;
    // Häkchen „danach automatisch sichern“ (Vorgabe: an), je Vormerkung ein einziger Versuch
    const auto = req.body?.auto !== false;
    await pool.query(`
      INSERT INTO pc_sicherung (station_id, auto_sichern, auto_versuch_am, auto_fehler, geaendert_von)
      VALUES ($1, $2, NULL, NULL, $3)
      ON CONFLICT (station_id) DO UPDATE SET auto_sichern=$2, auto_versuch_am=NULL, auto_fehler=NULL`, [p.id, auto, wer(req)]);
    await ereignis(p.id, 'sicherung-vorgemerkt', wer(req), `MAC ${p.mac}: nächster Netzstart ins Sicherungs-System${auto ? '; startet danach von selbst' : ''}`);
    res.json({ ok: true });
  }));

  router.delete('/pcs/:id/vormerkung', a(async (req, res) => {
    const p = await pcFuer(req);
    if (!p) return res.status(404).json({ error: 'Station nicht gefunden' });
    if (!p.mac) return res.status(400).json({ error: 'Keine MAC-Adresse bekannt' });
    try { await pxe(`entfernen ${p.mac}`); } catch (e) { return res.status(502).json({ error: e.message }); }
    vormerkCache.zeit = 0;
    await ereignis(p.id, 'sicherung-vormerkung-weg', wer(req), `MAC ${p.mac}`);
    res.json({ ok: true });
  }));

  router.post('/pcs/:id/start', a(async (req, res) => {
    const r = await sicherungStarten(await pcFuer(req), wer(req));
    res.status(r.code).json(r.body);
  }));

  // Neu starten / Ausschalten nach ERFOLG: die Skripte im Live-System prüfen selbst,
  // ob der Zustand erfolg ist (os-stationen, sicherung/dateien/usr/local/sbin).
  // Der Befehl läuft im Hintergrund, weil die Verbindung beim Herunterfahren abreisst.
  async function fernbedienen(req, res, art) {
    if (!dateiDa(SSH_SCHLUESSEL)) return res.status(503).json({ error: 'Der Wartungsschlüssel fehlt auf dem Server – das kann die Technik einrichten' });
    const p = await pcFuer(req);
    if (!p) return res.status(404).json({ error: 'PC nicht gefunden' });
    const ip = p.ip || p.lauf?.adresse;
    if (!ip) return res.status(400).json({ error: 'Adresse des PCs unbekannt' });
    liveCache.delete(ip);
    const live = await liveLesen(ip);
    const grund = S.fernbedienungVerweigert(live, p.sicherungs_id);
    if (grund) return res.status(409).json({ error: grund });
    if (art === 'neustart') {
      // Mit liegender Vormerkung käme der PC nach dem Neustart wieder hierher zurück.
      let weg = false;
      try { weg = await vormerkungAustragen(p.id, p.mac, wer(req), 'vor dem Neustart entfernt'); } catch (e) { console.warn('[sicherungen]', e.message); }
      if (!weg) return res.status(409).json({ error: 'Die Vormerkung liess sich nicht entfernen – ohne das käme der PC wieder ins Sicherungs-System zurück. Bitte später noch einmal versuchen.' });
    }
    const skript = `/usr/local/sbin/rosenweg-${art}`;
    const befehl = `[ -x ${skript} ] || { echo 'Dieses Sicherungs-System ist zu alt für diesen Knopf (neues Abbild nötig)' >&2; exit 3; }; `
      + `nohup sh -c 'sleep 2; exec ${skript}' >/dev/null 2>&1 </dev/null &`;
    const r = await ssh({ ziel: `root@${ip}`, schluessel: SSH_SCHLUESSEL, befehl, timeoutMs: 20000 });
    if (r.code !== 0) return res.status(502).json({ error: `Hat nicht geklappt: ${letzteZeile(r.err || r.out) || 'Exit ' + r.code}` });
    liveCache.delete(ip);
    if (p.lauf) await pool.query('UPDATE pc_sicherung_lauf SET pc_aktion = $2 WHERE id = $1', [p.lauf.id, art]);
    await ereignis(p.id, `sicherung-pc-${art}`, wer(req), art === 'neustart' ? 'PC nach der Sicherung neu gestartet' : 'PC nach der Sicherung ausgeschaltet');
    res.json({ ok: true });
  }
  router.post('/pcs/:id/neustart', kartenAdmin.bestaetigungVerlangen, a((req, res) => fernbedienen(req, res, 'neustart')));
  router.post('/pcs/:id/ausschalten', kartenAdmin.bestaetigungVerlangen, a((req, res) => fernbedienen(req, res, 'ausschalten')));

  router.use((err, req, res, _next) => {
    console.error('[sicherungen]', err.message);
    res.status(500).json({ error: 'Interner Fehler' });
  });
  return router;
}

// pbsHolen/pbsUebersichtGecacht/einrichtung: auch fürs NOC (routes/nocserver.js) —
// derselbe Zugang, derselbe Cache, kein zweiter PBS-Client.
module.exports = { sicherungenRouter, ensureSchema, starteNachfuehren, alleNachfuehren, pbsHolen, pbsUebersichtGecacht, einrichtung };
