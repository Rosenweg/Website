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
//   POST   /api/sicherungen/pcs/:id/ablauf       DER EINE KNOPF „Sicherung starten“ (mit Karte nach Bestätigung):
//                                                macht alles der Reihe nach (vorbereiten, prüfen, vormerken, vom Netz
//                                                starten, warten, sichern starten) — siehe unten „Der eine Knopf“
//   DELETE /api/sicherungen/pcs/:id/ablauf       Ablauf abbrechen (Vormerkung zurück), solange der PC noch nicht
//                                                zum Netzstart aufgefordert ist
//   POST   /api/sicherungen/pcs/:id/vormerkung   beim nächsten Netzstart ins Sicherungs-System
//   DELETE /api/sicherungen/pcs/:id/vormerkung   Vormerkung entfernen
//   POST   /api/sicherungen/pcs/:id/start        `sichern … --hintergrund` im Sicherungs-System;
//                                                trägt die Vormerkung danach selbst aus
//   POST   /api/sicherungen/pcs/:id/neustart     PC nach ERFOLG neu starten (rosenweg-neustart im Live-System)
//   POST   /api/sicherungen/pcs/:id/ausschalten  PC nach ERFOLG ausschalten (rosenweg-ausschalten)
//   POST   /api/sicherungen/pcs/:id/wiederherstellen  neueste PC-Sicherung als VM wiederherstellen
//                                                {vmid?, knoten?, umstellen?=true}; danach machine, EFI-Disk, Netz
//                                                (eigene MAC) und Beschreibung aus der echten Konfiguration, auf
//                                                Wunsch gleich „Auf virtio umstellen“ (Proxmox-API, kein SSH)
//   POST   /api/sicherungen/pcs/:id/umstellen    „Auf virtio umstellen“ (vm-auf-virtio.sh auf dem Knoten,
//                                                über einen SSH-Schlüssel mit erzwungenem Befehl)
//
// DER EINE KNOPF (seit 02.12.2026): POST …/ablauf legt eine Zeile in pc_sicherung_ablauf an; der
// Hintergrund-Takt (alleNachfuehren, alle 20 s) führt sie Schritt für Schritt weiter und überlebt so einen
// Neustart der API. GET /pcs liefert je PC `ablauf` {id, schritt, zustand, meldung, hinweise, schritte[],
// gestartet_am, aktualisiert_am, …}. Schritte, Zeitlimits und Meldungen: lib/sicherungen-ablauf.js. Die
// Einzelknöpfe (Vorbereiten, Vormerken, Vom Netz starten, Sicherung starten) bleiben unverändert, auf der
// Seite nur noch eingeklappt unter „Technik“. Der Ablauf nutzt dieselben Bausteine: Agent-Befehle über
// station_befehle, vormerkungSetzen/vormerkungAustragen, liveLesen und sicherungStarten.
//
// „Für Sicherung vorbereiten“ (Treiber, Gast-Agent, Secure Boot, BitLocker) ist der Agent-Befehl
// sicherung_vorbereiten (POST /api/stations/v2/admin/:id/befehle); GET /pcs zeigt sein Ergebnis als
// `vorbereitung`. Der Stand des Abbilds auf CT 135 steht in GET /pcs als `abbild`.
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
const push = require('../lib/push-melden');
const { createSemaphore } = require('../lib/utils');
const S = require('../lib/sicherungen');
const V = require('../lib/sicherungen-vm');
const A = require('../lib/sicherungen-ablauf');
const B = require('../lib/stationbefehle');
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

// Wiederherstellen: Proxmox-Speicher mit dem PBS-Namespace der PC-Abbilder und Zielspeicher der Platten.
const PVE_PC_SPEICHER = process.env.PVE_PC_SPEICHER || 'PBS-PC-Sicherungen';
const PVE_VM_SPEICHER = process.env.PVE_VM_SPEICHER || 'vms';
const PVE_RESTORE_KNOTEN = process.env.PVE_RESTORE_KNOTEN || '';       // Vorgabe: erster erreichbarer Knoten
// Umstellen auf virtio: SSH zum Knoten der VM, Schlüssel mit erzwungenem Befehl
// (os-stationen sicherung/pve/rosenweg-vm-umstellen). Knotenname -> Adresse.
const UMSTELLEN_BENUTZER = process.env.PVE_UMSTELLEN_BENUTZER || 'root';
const UMSTELLEN_SCHLUESSEL = process.env.PVE_UMSTELLEN_SSH_KEY || '/sicherung/vm_umstellen';
const UMSTELLEN_KNOWN_HOSTS = process.env.PVE_UMSTELLEN_KNOWN_HOSTS || '/sicherung/known_hosts_pve';
const KNOTEN_ADRESSEN = new Map(String(process.env.PVE_KNOTEN_ADRESSEN || '').split(',').map((t) => t.trim().split('='))
  .filter(([k, v]) => /^[A-Za-z0-9-]+$/.test(k || '') && /^[A-Za-z0-9.:[\]-]+$/.test(v || '')));
// Soll-Stand des Abbilds: letzter Commit unter sicherung/ auf main
const GITHUB_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(process.env.SICHERUNG_GITHUB_REPO || '') ? process.env.SICHERUNG_GITHUB_REPO : 'Rosenweg/os-stationen';
const GITHUB_TOKEN = process.env.SICHERUNG_GITHUB_TOKEN || '';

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
  // Wiederherstellen: Proxmox-API und PBS-Lesezugang (für den Namen des neuesten Snapshots)
  const wiederherstellen = [];
  if (!pveAPI) wiederherstellen.push('Proxmox-Anbindung (PVE_API_TOKEN)');
  wiederherstellen.push(...pbs);
  // Umstellen: SSH-Schlüssel mit erzwungenem Befehl auf den Knoten
  const umstellen = [];
  if (!dateiDa(UMSTELLEN_SCHLUESSEL)) umstellen.push(`Schlüssel ${UMSTELLEN_SCHLUESSEL}`);
  if (!dateiDa(UMSTELLEN_KNOWN_HOSTS)) umstellen.push(`known_hosts ${UMSTELLEN_KNOWN_HOSTS}`);
  if (!KNOTEN_ADRESSEN.size) umstellen.push('PVE_KNOTEN_ADRESSEN (knoten=adresse,…)');
  // Abbild-Stand: lesen über CT 135 (wie Vormerken); der Vergleich mit main braucht ein GitHub-Token
  const abbild = [...vormerken];
  const abbildSoll = GITHUB_TOKEN ? [] : ['SICHERUNG_GITHUB_TOKEN (nur lesen)'];
  return { pbs, vormerken, sichern, adressen, wiederherstellen, umstellen, abbild, abbild_soll: abbildSoll };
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
    name: x.name || null, type: x.type, status: x.status, template: Boolean(x.template), node: x.node || null,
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
      // Beendet sich ssh, bevor es die Eingabe gelesen hat (Verbindung abgelehnt), meldet stdin EPIPE:
      // das ist kein Absturz, der Exit-Code von ssh sagt es schon.
      kind.stdin.on('error', () => {});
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
 * Den PC vormerken (CT 135) und das Häkchen „danach automatisch sichern“ speichern —
 * für POST …/vormerkung und den Ablauf. auto: Häkchen (Vorgabe der Einzelknöpfe: an;
 * der Ablauf startet selbst und setzt es auf false). Wirft bei Fehlern von CT 135.
 */
async function vormerkungSetzen(p, auto, wen) {
  await pxe(`setzen ${p.mac}`);
  vormerkCache.zeit = 0;
  // Je Vormerkung ein einziger Versuch (auto_versuch_am zurücksetzen)
  await pool.query(`
    INSERT INTO pc_sicherung (station_id, auto_sichern, auto_versuch_am, auto_fehler, geaendert_von)
    VALUES ($1, $2, NULL, NULL, $3)
    ON CONFLICT (station_id) DO UPDATE SET auto_sichern=$2, auto_versuch_am=NULL, auto_fehler=NULL`, [p.id, Boolean(auto), wen]);
  await ereignis(p.id, 'sicherung-vorgemerkt', wen, `MAC ${p.mac}: nächster Netzstart ins Sicherungs-System${auto ? '; startet danach von selbst' : ''}`);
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

// ─── Stand des Abbilds auf CT 135 (und main) ───────────────────────

let sollCache = { zeit: 0, wert: null, fehler: null };

/** Letzter Commit unter sicherung/ auf main (GitHub-API), 5 Minuten zwischengespeichert. */
async function sollHolen(frisch = false) {
  if (!GITHUB_TOKEN) return { wert: null, fehler: 'kein GitHub-Token (SICHERUNG_GITHUB_TOKEN)' };
  if (!frisch && Date.now() - sollCache.zeit < 5 * 60 * 1000) return sollCache;
  try {
    const r = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/commits?sha=main&path=sicherung&per_page=1`, {
      headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'rosenweg-api' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    const c = (await r.json())[0];
    if (!c || !/^[0-9a-f]{40}$/.test(c.sha || '')) throw new Error('keine Commits unter sicherung/');
    sollCache = { zeit: Date.now(), wert: { sha: c.sha, datum: c.commit?.committer?.date || null, titel: String(c.commit?.message || '').split('\n')[0].slice(0, 120) }, fehler: null };
  } catch (e) {
    sollCache = { zeit: Date.now(), wert: null, fehler: e.message };
  }
  return sollCache;
}

let abbildCache = { zeit: 0, daten: null };

/**
 * Stand des Abbilds, das CT 135 ausliefert, im Vergleich zu main.
 * { version, soll, bewertung, fehler } — nie ein Wurf: die Übersicht soll nicht
 * daran scheitern, dass CT 135 oder GitHub nicht antwortet.
 */
async function abbildStand(frisch = false) {
  if (!frisch && abbildCache.daten && Date.now() - abbildCache.zeit < 60 * 1000) return abbildCache.daten;
  let version = null;
  let fehler = null;
  if (einrichtung().vormerken.length) fehler = 'CT 135 ist nicht angebunden (Vormerken nicht eingerichtet)';
  else {
    try { version = V.abbildVersionParsen(await pxe('version')); } catch (e) {
      // Ein Abbild ohne version.txt (oder ein älteres pxe-vormerkung) heisst: kein Stand.
      fehler = /fehlt|erlaubt:/.test(e.message) ? null : e.message;
    }
  }
  const soll = await sollHolen();
  const bewertung = fehler ? { stufe: 'unbekannt', veraltet: null, text: `Stand des Abbilds nicht lesbar: ${fehler}` } : V.abbildBewerten(version, soll.wert);
  const daten = { version, soll: soll.wert, soll_fehler: soll.fehler, bewertung, fehler };
  abbildCache = { zeit: Date.now(), daten };
  return daten;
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
    -- Wann sich der Stand der Sicherung zuletzt bewegt hat (Anzeige „steckt vielleicht fest“).
    ALTER TABLE pc_sicherung_lauf ADD COLUMN IF NOT EXISTS fortschritt_am TIMESTAMPTZ;
    -- „danach automatisch sichern“ (beim Vormerken gesetzt). Vorgabe FALSE, damit schon
    -- vorgemerkte PCs nach dem Ausrollen nicht von selbst losgehen. auto_versuch_am: der
    -- eine Versuch dieser Vormerkung; auto_fehler: warum er scheiterte.
    ALTER TABLE pc_sicherung ADD COLUMN IF NOT EXISTS auto_sichern BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE pc_sicherung ADD COLUMN IF NOT EXISTS auto_versuch_am TIMESTAMPTZ;
    ALTER TABLE pc_sicherung ADD COLUMN IF NOT EXISTS auto_fehler TEXT;
    -- Wiederherstellen und Umstellen auf virtio: ein Auftrag je Knopfdruck, von alleNachfuehren
    -- schrittweise weitergeführt (überlebt einen Neustart der API).
    CREATE TABLE IF NOT EXISTS pc_sicherung_job (
      id            BIGSERIAL PRIMARY KEY,
      station_id    TEXT NOT NULL,
      art           TEXT NOT NULL,              -- 'wiederherstellen' | 'umstellen'
      vmid          INT NOT NULL,               -- VM-Nummer der wiederhergestellten VM
      backup_vmid   INT,                        -- VM-Nummer der Sicherung im PBS
      knoten        TEXT,
      snapshot      TEXT,
      upid          TEXT,
      umstellen_danach BOOLEAN NOT NULL DEFAULT FALSE,
      secure_boot   TEXT,
      zustand       TEXT NOT NULL DEFAULT 'laeuft',  -- laeuft | erfolg | fehler
      schritt       TEXT,                       -- restore | nachbearbeiten | umstellung
      schritt_seit  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      text          TEXT,
      hinweise      JSONB,
      gestartet_von TEXT,
      gestartet_am  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      beendet_am    TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS pc_sicherung_job_station_idx ON pc_sicherung_job (station_id, gestartet_am DESC);
    -- Der eine Knopf „Sicherung starten“: ein Ablauf je Knopfdruck, von ablaeufeNachfuehren Schritt für
    -- Schritt weitergeführt (überlebt einen Neustart der API). Höchstens einer je PC mit zustand 'laeuft'.
    CREATE TABLE IF NOT EXISTS pc_sicherung_ablauf (
      id              BIGSERIAL PRIMARY KEY,
      station_id      TEXT NOT NULL,
      zustand         TEXT NOT NULL DEFAULT 'laeuft',      -- laeuft | fertig | fehler | abgebrochen
      schritt         TEXT NOT NULL DEFAULT 'vorbereiten', -- vorbereiten | pruefen | vormerken | netzstart | warten | starten
      meldung         TEXT,
      hinweise        JSONB,
      mit_agent       BOOLEAN NOT NULL DEFAULT FALSE,      -- Vorbereiten und Netzstart über den Rosenweg-Agenten
      manuell         BOOLEAN NOT NULL DEFAULT FALSE,      -- Netzstart von Hand (kein Agent, eigener PC, BIOS-Modus)
      mac             TEXT,
      vorb_befehl_id  BIGINT,                              -- station_befehle.id von sicherung_vorbereiten
      netz_befehl_id  BIGINT,                              -- station_befehle.id von netzstart_einmal
      vorgemerkt      BOOLEAN NOT NULL DEFAULT FALSE,      -- dieser Ablauf hat die Vormerkung gesetzt
      lauf_id         BIGINT,                              -- pc_sicherung_lauf.id nach dem Start
      gestartet_von   TEXT,
      gestartet_am    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      schritt_seit    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      beendet_am      TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS pc_sicherung_ablauf_station_idx ON pc_sicherung_ablauf (station_id, gestartet_am DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS pc_sicherung_ablauf_einer_idx ON pc_sicherung_ablauf (station_id) WHERE zustand = 'laeuft';
  `).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

/** Ins Ereignisprotokoll der Station — erscheint auch auf /stationen. */
function ereignis(stationId, art, wer, text) {
  return pool.query('INSERT INTO station_events (station_id, art, wer, text) VALUES ($1,$2,$3,$4)',
    [stationId, art, wer || null, text || null])
    .then(() => { if (MELDE_ARTEN.includes(art)) sicherungMelden(); })
    .catch((e) => console.warn('[sicherungen] Ereignis nicht geschrieben:', e.message));
}

// Was die App Rosenweg Sicherungen als Benachrichtigung zeigt (GET /meldungen): das Ende
// einer Sicherung (gut oder nicht), eine verlorene Verbindung, ein gescheiterter
// automatischer Start und der fertige Ablauf "Sicherung starten" (Entscheid Stefan
// 22.12.2026). Nicht jedes "vorgemerkt"/"gestartet" – das hat jemand selbst getan.
const MELDE_ARTEN = ['sicherung-erfolg', 'sicherung-nicht_in_ordnung', 'sicherung-fehler',
  'sicherung-verloren', 'sicherung-auto-fehlgeschlagen', 'sicherung-ablauf-fertig'];

// Push an Rosenweg Sicherungen (lib/push-melden.js), ohne Inhalt, an alle, die die Seite
// sehen duerfen (nurTechnik: Technik, Praesident). Die App fragt danach /meldungen ab.
function sicherungMelden() {
  return push.melden({ app: push.APPS.sicherungen, art: 'sicherung', wer: (p) => isTechnik(p.groups) || isPraesident(p.groups) });
}

const wer = (req) => req.user?.email || req.user?.username || req.user?.name || null;

// ─── Die PCs zusammenstellen ───────────────────────────────────────

const LAUF_SPALTEN = `l.id AS l_id, l.vmid AS l_vmid, l.sicherungs_id AS l_sid, l.adresse AS l_adresse,
           l.gestartet_von AS l_von, l.gestartet_am AS l_am, l.zustand AS l_zustand,
           l.status AS l_status, l.grund AS l_grund, l.snapshot AS l_snapshot,
           l.zuletzt_erreicht AS l_erreicht, l.beendet_am AS l_ende, l.fortschritt_am AS l_fortschritt, l.pc_aktion AS l_aktion,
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
             b.abgeholt_am AS b_abgeholt, b.erledigt_am AS b_erledigt, b.ergebnis AS b_ergebnis, b.ergebnis_text AS b_text,
             v.id AS v_id, v.angelegt_von AS v_von, v.angelegt_am AS v_angelegt, v.gueltig_bis AS v_gueltig,
             v.abgeholt_am AS v_abgeholt, v.erledigt_am AS v_erledigt, v.ergebnis AS v_ergebnis, v.ergebnis_text AS v_text
        FROM stations s
        LEFT JOIN LATERAL (
          SELECT * FROM station_befehle WHERE station_id = s.id AND art = 'netzstart_einmal'
           ORDER BY angelegt_am DESC LIMIT 1) b ON true
        LEFT JOIN LATERAL (
          SELECT * FROM station_befehle WHERE station_id = s.id AND art = 'sicherung_vorbereiten'
           ORDER BY angelegt_am DESC LIMIT 1) v ON true
       WHERE s.revoked_at IS NULL`);
    for (const z of r.rows) {
      const kann = Number(z.agent_protokoll) === P.PROTOKOLL && z.agent_plattform === 'windows' && z.agent_modus !== 'parallel';
      const vb = z.v_id ? {
        id: Number(z.v_id), von: z.v_von, angelegt_am: z.v_angelegt, gueltig_bis: z.v_gueltig,
        abgeholt_am: z.v_abgeholt, erledigt_am: z.v_erledigt, ergebnis: z.v_ergebnis, text: z.v_text,
      } : null;
      m.set(z.id, {
        kann_netzstart: kann,
        kann_vorbereiten: kann || (Number(z.agent_protokoll) === P.PROTOKOLL && z.agent_plattform === 'windows'),
        vorbereitung: V.vorbereitungBewerten(vb),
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
    fortschritt_am: z.l_fortschritt || null,
  } : null;
  if (lauf) lauf.fortschritt = A.laufFortschritt(lauf);

  return {
    id: z.id,
    eigen: Boolean(z.eigen),
    hostname: z.hostname || z.id,
    role: z.role,
    haus: z.haus ?? null,
    standort: z.standort || null,
    gesperrt: z.status === 'gesperrt',
    nicht_sicherbar: S.nichtSicherbar(z),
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
  const marke = (x) => `${x?.zustand}|${x?.schritt?.nr}|${x?.promille}`;
  const bewegt = marke(st) !== marke(l.status);
  await pool.query(`
    UPDATE pc_sicherung_lauf SET zustand=$2, status=$3, grund=NULLIF($4,''), snapshot=NULLIF($5,''),
           zuletzt_erreicht=NOW(), beendet_am=CASE WHEN $6 THEN NOW() ELSE NULL END,
           fortschritt_am=CASE WHEN $7 THEN NOW() ELSE COALESCE(fortschritt_am, gestartet_am) END
     WHERE id=$1`, [l.id, zustand, JSON.stringify(st), st.grund, st.snapshot, ende, bewegt]);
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
    try { await jobsNachfuehren(); } catch (e) { console.warn('[sicherungen] Aufträge:', e.message); }
    try { await ablaeufeNachfuehren(); } catch (e) { console.warn('[sicherungen] Abläufe:', e.message); }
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

/** 'aus' | 'an' | null: Secure Boot laut der letzten erfolgreichen Vorbereitung dieses PCs. */
async function secureBootGemeldet(stationId) {
  try {
    const r = await pool.query(`SELECT ergebnis_text FROM station_befehle
                                 WHERE station_id = $1 AND art = 'sicherung_vorbereiten' AND ergebnis = 'ok'
                                 ORDER BY erledigt_am DESC LIMIT 1`, [stationId]);
    const v = V.vorbereitungParsen(r.rows[0]?.ergebnis_text);
    return v && (v.secure_boot === 'aus' || v.secure_boot === 'an') ? v.secure_boot : null;
  } catch (e) { return null; }
}

/**
 * Die Sicherung eines PCs im Sicherungs-System starten — derselbe Code für den
 * Knopf (POST …/start) und den automatischen Start (Hintergrundlauf).
 * wen: Name der Person, oder 'automatisch'. Rückgabe { code, body }.
 */
async function sicherungStarten(p, wen) { // wen: Person oder AUTO
  const fehlt = einrichtung().sichern;
  if (fehlt.length) return { code: 503, body: { error: `Sichern ist noch nicht eingerichtet: ${fehlt.join(', ')}` } };
  if (!p) return { code: 404, body: { error: 'Station nicht gefunden' } };
  if (p.nicht_sicherbar) return { code: 409, body: { error: p.nicht_sicherbar } };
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

  // Secure Boot am PC, wie Windows es bei „Für Sicherung vorbereiten“ meldete: bestimmt, ob die
  // wiederhergestellte VM eine EFI-Disk mit pre-enrolled-keys=0 oder =1 bekommt. Als Umgebung,
  // nicht als Option: ein älteres Abbild ohne diese Angabe nimmt sie einfach nicht an.
  const secureBoot = await secureBootGemeldet(p.id);
  const befehl = ['sichern', '--repo', S.shQuote(PC_REPO), '--ns', S.shQuote(PC_NS),
    '--id', S.shQuote(p.sicherungs_id), '--vmid', String(Number(vmid)), '--token-stdin', '--hintergrund'].join(' ');
  const r = await ssh({
    ziel: `root@${p.ip}`, schluessel: SSH_SCHLUESSEL, befehl,
    eingabe: PC_TOKEN + '\n', sendEnv: { PBS_FINGERPRINT, ...(secureBoot ? { ROSENWEG_SECURE_BOOT: secureBoot } : {}) }, timeoutMs: 60000,
  });
  if (r.code !== 0) {
    return { code: 502, body: { error: `sichern hat nicht gestartet: ${letzteZeile(r.err || r.out) || 'Exit ' + r.code}` } };
  }
  const l = await pool.query(`
    INSERT INTO pc_sicherung_lauf (station_id, sicherungs_id, vmid, mac, adresse, ns, gestartet_von, zuletzt_erreicht)
    VALUES ($1,$2,$3,$4,$5,$6,$7,NOW()) RETURNING id`,
  [p.id, p.sicherungs_id, vmid, p.mac, p.ip, PC_NS, wen]);
  liveCache.delete(p.ip);
  await ereignis(p.id, 'sicherung-gestartet', wen, `VM ${vmid}, ${p.ip}, Namespace ${PC_NS}${secureBoot ? ', Secure Boot am PC: ' + secureBoot : ''}${wen === AUTO ? ', automatisch gestartet (Häkchen „danach automatisch sichern“)' : ''}`);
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

// ─── Der eine Knopf: „Sicherung starten“ macht alles der Reihe nach ─
//
// POST …/ablauf legt eine Zeile in pc_sicherung_ablauf an; ablaeufeNachfuehren (im Takt
// von alleNachfuehren, alle 20 s) bringt jeden laufenden Ablauf so weit wie möglich voran
// und merkt sich den Stand in der Datenbank — ein Neustart der API verliert nichts.
// Schritte und Meldungen: lib/sicherungen-ablauf.js. Ein Schritt, der wartet (Befehl an den
// Agenten, PC startet neu), gibt `false` zurück; einer, der weiterschaltet, `true`.
// Fehler beenden den Ablauf mit einer Meldung, die ein Mensch ohne Prozesswissen versteht;
// es gibt keine stillen Wiederholungen (einen Versuch, dann Meldung).

const ablaufBusy = new Set(); // Abläufe, an denen dieser Prozess gerade arbeitet (Takt und POST nie doppelt)
const ABLAUF_FELDER = new Set(['zustand', 'schritt', 'meldung', 'hinweise', 'manuell', 'mac', 'vorb_befehl_id', 'netz_befehl_id', 'vorgemerkt', 'lauf_id']);

/** Felder eines laufenden Ablaufs ändern; false, wenn er inzwischen beendet (z. B. abgebrochen) wurde. */
async function ablaufAendern(row, felder) {
  const namen = Object.keys(felder);
  for (const n of namen) if (!ABLAUF_FELDER.has(n)) throw new Error('Ablauf: Feld ' + n);
  const sets = namen.map((n, i) => `${n} = $${i + 2}`);
  const werte = namen.map((n) => (n === 'hinweise' ? JSON.stringify(felder[n]) : felder[n]));
  sets.push('aktualisiert_am = NOW()');
  if ('schritt' in felder) sets.push('schritt_seit = NOW()');
  if (felder.zustand && felder.zustand !== 'laeuft') sets.push('beendet_am = NOW()');
  const r = await pool.query(`UPDATE pc_sicherung_ablauf SET ${sets.join(', ')} WHERE id = $1 AND zustand = 'laeuft' RETURNING *`, [row.id, ...werte]);
  if (r.rows[0]) Object.assign(row, r.rows[0]);
  return Boolean(r.rows[0]);
}

/** Nur die Meldung (und nur, wenn sie sich ändert). */
async function ablaufMeldung(row, text) {
  if (row.meldung !== text) await ablaufAendern(row, { meldung: text });
  return false; // ein wartender Schritt
}

async function befehlLesen(id) {
  const r = await pool.query('SELECT id, art, abgeholt_am, erledigt_am, gueltig_bis, ergebnis, ergebnis_text FROM station_befehle WHERE id = $1', [id]);
  return r.rows[0] || null;
}

/**
 * Einen Befehl an den Rosenweg-Agenten anlegen — über denselben Helfer wie POST
 * /api/stations/v2/admin/:id/befehle (lib/stationbefehle.js: Station, Probebetrieb, Plattform,
 * Begrenzung offener Befehle, Ereignisprotokoll). Wer Agent-Befehle schicken darf (nur Gruppe
 * technik), wurde beim Start des Ablaufs geprüft: nur dann ist mit_agent gesetzt.
 */
async function agentBefehl(row, art, parameter) {
  if (!row.mit_agent) throw new Error('Dieser Ablauf darf keine Agent-Befehle schicken');
  const r = await B.befehlAnlegen({ pool, ereignis }, row.station_id, art, parameter, row.gestartet_von || AUTO);
  if (r.code !== 201) throw new Error(r.body.error);
  return Number(r.body.id);
}

/** Noch nicht abgeholte Befehle dieses Ablaufs zurückziehen (der PC soll sie später nicht mehr ausführen). */
async function ablaufBefehleZurueckziehen(row, wen) {
  for (const id of [row.vorb_befehl_id, row.netz_befehl_id].filter(Boolean)) {
    await pool.query(`UPDATE station_befehle SET erledigt_am = NOW(), ergebnis = 'zurueckgezogen', zurueckgezogen_von = $2
                       WHERE id = $1 AND abgeholt_am IS NULL AND erledigt_am IS NULL`, [id, wen || AUTO])
      .catch((e) => console.warn('[sicherungen] Befehl zurückziehen:', e.message));
  }
}

/**
 * Den Ablauf beenden (fehler | abgebrochen | fertig). Vorher noch nicht abgeholte Befehle
 * zurückziehen; mit vormerkungZurueck die Vormerkung austragen, die dieser Ablauf gesetzt hat.
 * Rückgabe immer false (der Schritt wartet nicht mehr, nichts geht weiter).
 */
async function ablaufBeenden(row, zustand, text, { vormerkungZurueck = false } = {}) {
  let zusatz = '';
  if (zustand !== 'fertig') await ablaufBefehleZurueckziehen(row, row.gestartet_von);
  if (vormerkungZurueck && row.vorgemerkt) {
    let weg = false;
    try { weg = await vormerkungAustragen(row.station_id, row.mac, row.gestartet_von, 'Ablauf beendet, Vormerkung zurückgenommen'); } catch (e) { console.warn('[sicherungen] Ablauf, Vormerkung austragen:', e.message); }
    if (!weg) zusatz = A.MELDUNG.vormerkungOffen;
  }
  const schritt = row.schritt;
  if (await ablaufAendern(row, { zustand, meldung: text + zusatz })) {
    await ereignis(row.station_id, `sicherung-ablauf-${zustand}`, row.gestartet_von, `Schritt „${schritt}“: ${text}`);
  }
  return false;
}

/** MAC des PCs: die bekannte, sonst bei mehreren Vorschlägen die, die UniFi unter der letzten Adresse der Station sieht. */
function macWaehlen(z, p, clients) {
  if (p.mac) return p.mac;
  const v = p.mac_vorschlaege || [];
  if (v.length > 1 && z.last_seen_ip) {
    const treffer = v.filter((m) => clients.some((c) => S.macNorm(c.mac) === m && c.ip === z.last_seen_ip));
    if (treffer.length === 1) return treffer[0];
  }
  return null;
}

/** Ein Schritt des Ablaufs. true = weitergeschaltet (gleich den nächsten versuchen), false = wartet oder beendet. */
async function ablaufSchritt(row) {
  const M = A.MELDUNG;
  const aus = (zustand, text, zurueck = true) => ablaufBeenden(row, zustand, text, { vormerkungZurueck: zurueck });
  const naechster = (schritt, meldung, mehr = {}) => ablaufAendern(row, { schritt, meldung, ...mehr });

  const [z] = await stationenLesen(row.station_id);
  if (!z) return aus('fehler', M.stationWeg);
  if (A.minutenSeit(row.gestartet_am) > A.GESAMT_STUNDEN * 60) return aus('fehler', M.gesamtZeit, row.schritt !== 'starten');
  const clients = await unifiClients();
  const p = pcGrund(z, clients, null);
  const wen = row.gestartet_von;
  const agentStand = async () => (await agentInfos()).get(z.id) || null;

  // Läuft die Sicherung (nach diesem Start) schon — zum Beispiel weil die API mitten im Start neu gestartet wurde?
  if (['warten', 'starten'].includes(row.schritt) && aktiverLauf(p.lauf) && new Date(p.lauf.am) >= new Date(row.gestartet_am)) {
    await ablaufAendern(row, { zustand: 'fertig', lauf_id: p.lauf.id, meldung: `Die Sicherung läuft (VM ${p.lauf.vmid}). Das dauert Stunden; der PC muss so lange an bleiben.` });
    return false;
  }

  switch (row.schritt) {
    case 'vorbereiten': {
      if (!row.vorb_befehl_id) {
        const off = A.agentOffline((await agentStand())?.gesehen_am);
        if (off.offline) return aus('fehler', M.agentOffline(off.minuten), false);
        const id = await agentBefehl(row, 'sicherung_vorbereiten', {}).catch((e) => e);
        if (id instanceof Error) return aus('fehler', `Der Befehl an den PC ging nicht: ${id.message}`, false);
        await ablaufAendern(row, { vorb_befehl_id: id, meldung: M.vorbereitenWarten });
        return false;
      }
      const b = await befehlLesen(row.vorb_befehl_id);
      if (!b) return aus('fehler', M.befehlNichtAbgeholt, false);
      if (!b.erledigt_am) {
        if (A.minutenSeit(row.schritt_seit) > A.VORBEREITEN_MIN) return aus('fehler', M.vorbereitenZeit, false);
        if (!b.abgeholt_am) {
          const off = A.agentOffline((await agentStand())?.gesehen_am);
          if (off.offline) return aus('fehler', M.agentOffline(off.minuten), false);
          return ablaufMeldung(row, M.vorbereitenWarten);
        }
        return ablaufMeldung(row, M.vorbereitenLaeuft);
      }
      if (['verfallen', 'zurueckgezogen'].includes(b.ergebnis)) return aus('fehler', M.befehlNichtAbgeholt, false);
      if (b.ergebnis !== 'ok') {
        const v = V.vorbereitungParsen(b.ergebnis_text);
        const grund = (v && v.treiber_fehler) || String(b.ergebnis_text || '').trim().slice(0, 300) || `Ergebnis: ${b.ergebnis}`;
        return aus('fehler', `Die Vorbereitung ist fehlgeschlagen: ${grund} – bitte nochmal; wenn es wieder so ist, die Technik fragen.`, false);
      }
      return naechster('pruefen', M.pruefen);
    }

    case 'pruefen': {
      const off = A.agentOffline((await agentStand())?.gesehen_am);
      if (off.offline) return aus('fehler', M.agentOffline(off.minuten), false);
      const b = await befehlLesen(row.vorb_befehl_id);
      let inventar = null;
      try {
        inventar = (await pool.query(`SELECT agent_inventar->'verschluesselung' AS v FROM stations WHERE id = $1`, [z.id])).rows[0]?.v || null;
      } catch (e) { console.warn('[sicherungen] Inventar (BitLocker) nicht lesbar:', e.message); }
      const r = A.pruefenBewerten(V.vorbereitungParsen(b && b.ergebnis_text), inventar);
      if (r.fehler) return aus('fehler', r.fehler, false);
      return naechster('vormerken', M.vormerken, { manuell: row.manuell || r.manuell, hinweise: r.hinweise });
    }

    case 'vormerken': {
      const fehlt = einrichtung().vormerken;
      if (fehlt.length) return aus('fehler', M.vormerkenFehlt(fehlt.join(', ')), false);
      const mac = macWaehlen(z, p, clients);
      if (!mac) return aus('fehler', M.keineMac, false);
      if (mac !== p.mac) {
        await pool.query(`INSERT INTO pc_sicherung (station_id, mac, geaendert_von) VALUES ($1, $2, $3)
                          ON CONFLICT (station_id) DO UPDATE SET mac=$2, geaendert_von=$3, geaendert_am=NOW()`, [z.id, mac, wen]);
      }
      try { await vormerkungSetzen({ ...p, mac }, false, wen); } catch (e) {
        return aus('fehler', `Vormerken beim Netzstart-Server ging nicht (${e.message}) – bitte später nochmal.`, false);
      }
      return naechster(row.manuell ? 'warten' : 'netzstart', row.manuell ? M.wartenManuell : M.netzstartWarten, { vorgemerkt: true, mac });
    }

    case 'netzstart': {
      if (!row.netz_befehl_id) {
        const off = A.agentOffline((await agentStand())?.gesehen_am);
        if (off.offline) return aus('fehler', M.agentOffline(off.minuten));
        const id = await agentBefehl(row, 'netzstart_einmal', { verzoegerung_sekunden: 120, text: 'Sicherung des PCs' }).catch((e) => e);
        if (id instanceof Error) return aus('fehler', `Der Netzstart-Befehl an den PC ging nicht: ${id.message}`);
        await ablaufAendern(row, { netz_befehl_id: id, meldung: M.netzstartWarten });
        return false;
      }
      const b = await befehlLesen(row.netz_befehl_id);
      if (!b) return aus('fehler', M.befehlNichtAbgeholt);
      if (b.erledigt_am) {
        if (b.ergebnis === 'ok') return naechster('warten', M.wartenAgent);
        if (['verfallen', 'zurueckgezogen'].includes(b.ergebnis)) return aus('fehler', M.befehlNichtAbgeholt);
        return aus('fehler', `Der Netzstart ${b.ergebnis === 'abgelehnt' ? 'wurde vom PC abgelehnt' : 'ist fehlgeschlagen'}: ${String(b.ergebnis_text || 'ohne Angabe').slice(0, 300)}`);
      }
      // Abgeholt: der PC startet in etwa zwei Minuten neu und kann die Quittung vielleicht nicht mehr schicken.
      if (b.abgeholt_am) return naechster('warten', M.netzstartLaeuft);
      const off = A.agentOffline((await agentStand())?.gesehen_am);
      if (off.offline) return aus('fehler', M.agentOffline(off.minuten));
      if (new Date(b.gueltig_bis) < new Date()) return aus('fehler', M.befehlNichtAbgeholt);
      return ablaufMeldung(row, M.netzstartWarten);
    }

    case 'warten': {
      // Meldet der Agent nachträglich, dass der Netzstart nicht ging, hat das Warten keinen Sinn.
      if (row.netz_befehl_id) {
        const b = await befehlLesen(row.netz_befehl_id);
        if (b && b.erledigt_am && ['fehler', 'abgelehnt'].includes(b.ergebnis)) {
          return aus('fehler', `Der Netzstart ${b.ergebnis === 'abgelehnt' ? 'wurde vom PC abgelehnt' : 'ist fehlgeschlagen'}: ${String(b.ergebnis_text || 'ohne Angabe').slice(0, 300)}`);
        }
      }
      const limit = row.manuell ? A.WARTEN_MANUELL_MIN : A.WARTEN_AGENT_MIN;
      if (A.minutenSeit(row.schritt_seit) > limit) return aus('fehler', M.warteZeit(row.manuell));
      const stehend = row.manuell ? M.wartenManuell : M.wartenAgent;
      if (!p.ip) return ablaufMeldung(row, row.manuell ? M.wartenManuell : M.wartenOhneAdresse);
      const live = await liveLesen(p.ip);
      if (!live.erreichbar || (live.status.id && !live.status.id.startsWith(p.sicherungs_id))) return ablaufMeldung(row, stehend);
      if (live.status.zustand === 'wartet') return naechster('starten', M.starten);
      if (live.status.zustand === 'laeuft' && live.status.id && live.status.id.startsWith(p.sicherungs_id)) {
        await ablaufAendern(row, { zustand: 'fertig', meldung: 'Die Sicherung läuft schon (von Hand gestartet).' });
        return false;
      }
      return ablaufMeldung(row, stehend);
    }

    case 'starten': {
      // Ein Versuch, über denselben Code wie der Knopf und der automatische Start.
      let r;
      try { r = await sicherungStarten(p, wen); } catch (e) { r = { code: 500, body: { error: e.message } }; }
      if (r.code !== 200) {
        return aus('fehler', `Die Sicherung ging nicht los: ${String(r.body?.error || 'Fehler ' + r.code).slice(0, 400)} – die Vormerkung bleibt; „Sicherung starten“ unter „Technik“ versucht es von Hand.`, false);
      }
      await ablaufAendern(row, { zustand: 'fertig', lauf_id: r.body.lauf, meldung: `Die Sicherung läuft (VM ${r.body.vmid}). Das dauert Stunden; der PC muss so lange an bleiben.` });
      await ereignis(z.id, 'sicherung-ablauf-fertig', wen, `Ablauf „Sicherung starten“ bis zum Start der Sicherung durchgelaufen (VM ${r.body.vmid})`);
      return false;
    }

    default:
      return aus('fehler', `Unbekannter Schritt „${row.schritt}“`);
  }
}

/** Einen Ablauf so weit bringen, wie es sofort geht (höchstens `max` Schritte). */
async function ablaufVoran(row, max = 8) {
  if (ablaufBusy.has(String(row.id))) return;
  ablaufBusy.add(String(row.id));
  try {
    for (let i = 0; i < max; i++) {
      if (row.zustand !== 'laeuft') break;
      if (!(await ablaufSchritt(row))) break;
    }
  } catch (e) {
    console.warn('[sicherungen] Ablauf', row.id, e.message); // beim nächsten Takt noch einmal; das Gesamt-Zeitlimit beendet ihn notfalls
  } finally { ablaufBusy.delete(String(row.id)); }
}

async function ablaeufeNachfuehren() {
  const r = await pool.query(`SELECT * FROM pc_sicherung_ablauf WHERE zustand = 'laeuft' ORDER BY id`);
  for (const row of r.rows) await ablaufVoran(row);
}

// ─── Wiederherstellen und Umstellen auf virtio ─────────────────────

const JOB_MAX_STUNDEN = 12;

/** Ein Befehl auf einem PVE-Knoten (Schlüssel mit erzwungenem Befehl rosenweg-vm-umstellen). */
async function knotenBefehl(knoten, befehl, timeoutMs = 30000) {
  const adr = KNOTEN_ADRESSEN.get(knoten);
  if (!adr) throw new Error(`Für den Knoten „${knoten}“ gibt es keine Adresse (PVE_KNOTEN_ADRESSEN)`);
  const r = await ssh({
    ziel: `${UMSTELLEN_BENUTZER}@${adr}`, schluessel: UMSTELLEN_SCHLUESSEL, knownHosts: UMSTELLEN_KNOWN_HOSTS, befehl, timeoutMs,
  });
  return r;
}

/** Namen der erreichbaren Knoten (online), in der Reihenfolge von Proxmox. */
async function knotenOnline() {
  const l = await pveAPI('GET', '/nodes');
  return (l || []).filter((n) => n.status === 'online').map((n) => n.node).filter((n) => /^[A-Za-z0-9-]+$/.test(n || ''));
}

/** Neueste PC-Sicherung dieser VM-Nummer im PBS: { sek, iso, pruefung } oder null. */
async function neuesterSnapshot(backupVmid) {
  const snaps = (await pbsSnapshots(PC_NS)).filter((x) => x['backup-type'] === 'vm' && String(x['backup-id']) === String(backupVmid));
  if (!snaps.length) return null;
  const n = snaps.reduce((a, b) => (b['backup-time'] > a['backup-time'] ? b : a));
  return {
    sek: Number(n['backup-time']), iso: V.snapshotZeit(n['backup-time']),
    pruefung: n.verification?.state === 'failed' ? 'fehler' : n.verification?.state === 'ok' ? 'ok' : 'offen',
    groesse: Number(n.size) || null,
  };
}

/** Platz auf dem Ziel-Speicher: bei Ceph (rbd) Rohplatz und Kopienzahl des Pools, sonst frei. */
async function speicherLage(knoten) {
  const cfg = await pveAPI('GET', `/storage/${PVE_VM_SPEICHER}`);
  if (cfg?.type === 'rbd') {
    const st = await pveAPI('GET', '/cluster/ceph/status');
    const pool = await pveAPI('GET', `/nodes/${knoten}/ceph/pool/${cfg.pool || PVE_VM_SPEICHER}/status`);
    return { ceph: { used: Number(st.pgmap.bytes_used), total: Number(st.pgmap.bytes_total) }, kopien: Number(pool.size) || 3 };
  }
  const st = await pveAPI('GET', `/nodes/${knoten}/storage/${PVE_VM_SPEICHER}/status`);
  return { frei: Number(st.avail) };
}

async function jobLaeuft(stationId) {
  const r = await pool.query(`SELECT id, art FROM pc_sicherung_job WHERE station_id = $1 AND zustand = 'laeuft' LIMIT 1`, [stationId]);
  return r.rows[0] || null;
}

const jobZeile = (j) => (j ? {
  id: Number(j.id), art: j.art, vmid: j.vmid, knoten: j.knoten, snapshot: j.snapshot, zustand: j.zustand, schritt: j.schritt,
  text: j.text, hinweise: j.hinweise || [], umstellen_danach: Boolean(j.umstellen_danach), von: j.gestartet_von,
  gestartet_am: j.gestartet_am, beendet_am: j.beendet_am,
} : null);

/**
 * „Als VM wiederherstellen“: neueste Sicherung des PCs per Proxmox-Restore (unique=1: neue
 * MAC-Adressen und SMBIOS-UUID) in eine freie VM-Nummer 9001–9999. Den Rest (machine, EFI-Disk,
 * Netz, Beschreibung, auf Wunsch die Umstellung) erledigt jobNachfuehren, wenn der Restore fertig ist.
 */
async function wiederherstellenStarten(p, opt, wen) {
  const fehlt = einrichtung().wiederherstellen;
  if (fehlt.length) return { code: 503, body: { error: `Wiederherstellen ist noch nicht eingerichtet: ${fehlt.join(', ')}` } };
  if (!p) return { code: 404, body: { error: 'PC nicht gefunden' } };
  if (!p.vmid) return { code: 400, body: { error: 'Dieser PC hat noch keine Sicherung (keine VM-Nummer)' } };
  const umstellen = opt.umstellen !== false;
  if (umstellen && einrichtung().umstellen.length) {
    return { code: 503, body: { error: `Umstellen auf virtio ist noch nicht eingerichtet: ${einrichtung().umstellen.join(', ')} – ohne das Häkchen „danach auf virtio umstellen“ geht das Wiederherstellen trotzdem` } };
  }
  if (await jobLaeuft(p.id)) return { code: 409, body: { error: 'Für diesen PC läuft schon eine Wiederherstellung oder Umstellung' } };

  const snap = await neuesterSnapshot(p.vmid);
  if (!snap) return { code: 404, body: { error: `Im Backup-Server liegt keine Sicherung vm/${p.vmid} in ${PC_NS}` } };
  if (snap.pruefung === 'fehler') return { code: 409, body: { error: 'Die neueste Sicherung hat die Prüfung des Backup-Servers nicht bestanden – nicht wiederhergestellt' } };

  // VM-Nummer: gewünscht (im Bereich, frei) oder die der Sicherung, wenn frei, sonst die nächste freie.
  let cluster;
  try { cluster = await clusterVms(); } catch (e) { return { code: 502, body: { error: `Proxmox nicht lesbar (${e.message})` } }; }
  let vmid = opt.vmid != null && opt.vmid !== '' ? Number(opt.vmid) : null;
  if (vmid != null) {
    if (!V.vmidImBereich(vmid)) return { code: 400, body: { error: `VM-Nummer ${V.VMID_VON} bis ${V.VMID_BIS}` } };
    if (cluster.has(vmid)) return { code: 409, body: { error: `Die VM-Nummer ${vmid} gibt es im Cluster schon` } };
  } else if (!cluster.has(Number(p.vmid)) && V.vmidImBereich(p.vmid)) {
    vmid = Number(p.vmid);
  } else {
    const belegt = new Set(cluster.keys());
    for (const r of (await pool.query('SELECT vmid FROM pc_sicherung WHERE vmid IS NOT NULL')).rows) belegt.add(r.vmid);
    vmid = S.naechsteVmid(belegt);
    if (!vmid) return { code: 409, body: { error: 'Keine freie VM-Nummer zwischen 9001 und 9999' } };
  }

  // Knoten
  let knoten = String(opt.knoten || PVE_RESTORE_KNOTEN || '');
  try {
    const online = await knotenOnline();
    if (knoten && !online.includes(knoten)) return { code: 400, body: { error: `Knoten „${knoten}“ ist nicht erreichbar` } };
    if (!knoten) knoten = (umstellen ? online.find((n) => KNOTEN_ADRESSEN.has(n)) : online[0]) || '';
  } catch (e) { return { code: 502, body: { error: `Proxmox nicht lesbar (${e.message})` } }; }
  if (!knoten) return { code: 502, body: { error: 'Kein erreichbarer Proxmox-Knoten' } };
  if (umstellen && !KNOTEN_ADRESSEN.has(knoten)) return { code: 400, body: { error: `Für „${knoten}“ ist kein Umstell-Zugang eingerichtet (PVE_KNOTEN_ADRESSEN)` } };

  // Erst Platz pruefen: ein voller Ceph-Speicher legt den ganzen Cluster lahm (07.12.2026).
  try {
    const zuWenig = S.platzFuerRestore({ groesse: snap.groesse, ...(await speicherLage(knoten)) });
    if (zuWenig) return { code: 409, body: { error: zuWenig } };
  } catch (e) { return { code: 502, body: { error: `Freier Platz auf „${PVE_VM_SPEICHER}“ nicht lesbar (${e.message}) – nicht wiederhergestellt` } }; }

  const archiv = `${PVE_PC_SPEICHER}:backup/vm/${Number(p.vmid)}/${snap.iso}`;
  let upid;
  try {
    upid = await pveAPI('POST', `/nodes/${knoten}/qemu`, { vmid, archive: archiv, storage: PVE_VM_SPEICHER, unique: 1 });
  } catch (e) { return { code: 502, body: { error: `Proxmox hat den Restore nicht angenommen: ${String(e.message).slice(0, 300)}` } }; }
  if (typeof upid !== 'string' || !upid.startsWith('UPID:')) return { code: 502, body: { error: 'Proxmox hat keine Aufgabe gemeldet' } };

  const secureBoot = await secureBootGemeldet(p.id);
  const j = await pool.query(`
    INSERT INTO pc_sicherung_job (station_id, art, vmid, backup_vmid, knoten, snapshot, upid, umstellen_danach, secure_boot, schritt, text, gestartet_von)
    VALUES ($1,'wiederherstellen',$2,$3,$4,$5,$6,$7,$8,'restore',$9,$10) RETURNING id`,
  [p.id, vmid, Number(p.vmid), knoten, `vm/${p.vmid}/${snap.iso}`, upid, umstellen, secureBoot, 'Restore läuft …', wen]);
  await ereignis(p.id, 'sicherung-wiederherstellen', wen, `vm/${p.vmid}/${snap.iso} -> VM ${vmid} auf ${knoten}${umstellen ? ', danach auf virtio umstellen' : ''}`);
  return { code: 200, body: { ok: true, job: Number(j.rows[0].id), vmid, knoten, snapshot: snap.iso, umstellen } };
}

/** „Auf virtio umstellen“ einer VM, die es im Cluster gibt. */
async function umstellenStarten(p, opt, wen) {
  const fehlt = einrichtung().umstellen;
  if (fehlt.length) return { code: 503, body: { error: `Umstellen auf virtio ist noch nicht eingerichtet: ${fehlt.join(', ')}` } };
  if (!pveAPI) return { code: 503, body: { error: 'Proxmox-Anbindung fehlt' } };
  if (!p) return { code: 404, body: { error: 'PC nicht gefunden' } };
  if (await jobLaeuft(p.id)) return { code: 409, body: { error: 'Für diesen PC läuft schon eine Wiederherstellung oder Umstellung' } };
  // Welche VM? Die zuletzt wiederhergestellte dieses PCs, sonst die Nummer der Sicherung; oder ausdrücklich.
  let vmid = opt.vmid != null && opt.vmid !== '' ? Number(opt.vmid) : null;
  if (vmid == null) {
    const r = await pool.query(`SELECT vmid FROM pc_sicherung_job WHERE station_id = $1 AND art = 'wiederherstellen' AND zustand = 'erfolg' ORDER BY gestartet_am DESC LIMIT 1`, [p.id]);
    vmid = r.rows[0]?.vmid ?? p.vmid ?? null;
  }
  if (!vmid || !V.vmidImBereich(vmid)) return { code: 400, body: { error: `Welche VM? Nummer ${V.VMID_VON} bis ${V.VMID_BIS} angeben` } };
  let cluster;
  try { cluster = await clusterVms(); } catch (e) { return { code: 502, body: { error: `Proxmox nicht lesbar (${e.message})` } }; }
  const vm = cluster.get(Number(vmid));
  if (!vm || vm.type !== 'qemu') return { code: 404, body: { error: `Die VM ${vmid} gibt es im Cluster nicht – erst wiederherstellen` } };
  if (!vm.node || !KNOTEN_ADRESSEN.has(vm.node)) return { code: 400, body: { error: `Für den Knoten „${vm.node}“ ist kein Umstell-Zugang eingerichtet (PVE_KNOTEN_ADRESSEN)` } };

  // Erst prüfen (vm-auf-virtio.sh --trocken ändert nichts): so gibt es sofort eine Antwort, wenn etwas nicht passt.
  const t = await knotenBefehl(vm.node, `pruefen ${Number(vmid)}`, 90000);
  if (t.code !== 0) return { code: 409, body: { error: `Die Prüfung vor dem Umstellen ist nicht bestanden: ${letzteZeile(t.err || t.out) || 'Exit ' + t.code}` } };
  const r = await knotenBefehl(vm.node, `umstellen ${Number(vmid)}`, 30000);
  if (r.code !== 0) return { code: 502, body: { error: `Umstellen hat nicht gestartet: ${letzteZeile(r.err || r.out) || 'Exit ' + r.code}` } };
  const j = await pool.query(`
    INSERT INTO pc_sicherung_job (station_id, art, vmid, knoten, schritt, text, gestartet_von)
    VALUES ($1,'umstellen',$2,$3,'umstellung',$4,$5) RETURNING id`, [p.id, Number(vmid), vm.node, 'Umstellung gestartet …', wen]);
  await ereignis(p.id, 'sicherung-umstellen', wen, `VM ${vmid} auf ${vm.node}: auf virtio umstellen gestartet`);
  return { code: 200, body: { ok: true, job: Number(j.rows[0].id), vmid: Number(vmid), knoten: vm.node } };
}

async function jobAbschliessen(j, zustand, text, hinweise = null) {
  await pool.query(`UPDATE pc_sicherung_job SET zustand=$2, text=$3, hinweise=$4, beendet_am=NOW() WHERE id=$1`, [j.id, zustand, String(text).slice(0, 600), hinweise ? JSON.stringify(hinweise) : null]);
  await ereignis(j.station_id, `sicherung-${j.art === 'umstellen' ? 'umstellen' : 'wiederherstellen'}-${zustand}`, null, `VM ${j.vmid}: ${String(text).slice(0, 300)}`);
}
async function jobSchritt(j, schritt, text) {
  await pool.query(`UPDATE pc_sicherung_job SET schritt=$2, text=$3, schritt_seit = CASE WHEN schritt IS DISTINCT FROM $2 THEN NOW() ELSE schritt_seit END WHERE id=$1`, [j.id, schritt, String(text).slice(0, 600)]);
  j.schritt = schritt;
}

/** Nach dem Restore: machine, EFI-Disk, Netz richten, Beschreibung aus der echten Konfiguration schreiben. */
async function nachbearbeiten(j) {
  const pfad = `/nodes/${j.knoten}/qemu/${j.vmid}/config`;
  const [z] = await stationenLesen(j.station_id);
  const pcMacs = z ? [z.p_mac, ...macsDerStation(z)].filter(Boolean) : [];
  let konfig = await pveAPI('GET', pfad);
  const k = V.konfigKorrektur(konfig, { secureBoot: j.secure_boot, pcMacs, speicher: PVE_VM_SPEICHER });
  if (Object.keys(k.set).length) {
    await pveAPI('PUT', pfad, k.set);
    konfig = await pveAPI('GET', pfad);
  }
  // Danach nochmal prüfen: stimmt es jetzt wirklich?
  const rest = V.konfigKorrektur(konfig, { secureBoot: j.secure_boot, pcMacs, speicher: PVE_VM_SPEICHER });
  if (Object.keys(rest.set).length) throw new Error(`Die Konfiguration liess sich nicht richten (${Object.keys(rest.set).join(', ')})`);
  await pveAPI('PUT', pfad, {
    description: V.beschreibungAusKonfig(konfig, { snapshot: j.snapshot, ns: PC_NS, secureBoot: j.secure_boot, zeit: new Date() }),
  });
  return [...k.hinweise, ...rest.hinweise.filter((h) => !k.hinweise.includes(h))];
}

/** Einen laufenden Auftrag einen Schritt weiterbringen. Wirft nie nach aussen. */
async function jobNachfuehren(j) {
  try {
    if (Date.now() - new Date(j.gestartet_am) > JOB_MAX_STUNDEN * 3600 * 1000) {
      return await jobAbschliessen(j, 'fehler', `Nach ${JOB_MAX_STUNDEN} Stunden aufgegeben`);
    }
    if (j.schritt === 'restore') {
      const t = await pveAPI('GET', `/nodes/${j.knoten}/tasks/${encodeURIComponent(j.upid)}/status`);
      if (t.status !== 'stopped') return await jobSchritt(j, 'restore', 'Restore läuft …');
      if (!/^(OK|WARNINGS)/.test(t.exitstatus || '')) return await jobAbschliessen(j, 'fehler', `Der Restore ist fehlgeschlagen: ${t.exitstatus || 'ohne Angabe'}`);
      await jobSchritt(j, 'nachbearbeiten', 'Konfiguration wird geprüft und gerichtet …');
      j.schritt = 'nachbearbeiten';
    }
    if (j.schritt === 'nachbearbeiten') {
      const hinweise = await nachbearbeiten(j);
      await pool.query('UPDATE pc_sicherung_job SET hinweise = $2 WHERE id = $1', [j.id, JSON.stringify(hinweise)]);
      if (!j.umstellen_danach) return await jobAbschliessen(j, 'erfolg', 'Wiederhergestellt (startet an SATA). Konfiguration geprüft, Beschreibung neu geschrieben.', hinweise);
      const r = await knotenBefehl(j.knoten, `umstellen ${Number(j.vmid)}`, 30000);
      if (r.code !== 0) return await jobAbschliessen(j, 'fehler', `Wiederhergestellt, aber die Umstellung hat nicht gestartet: ${letzteZeile(r.err || r.out) || 'Exit ' + r.code}`, hinweise);
      await jobSchritt(j, 'umstellung', 'Umstellung auf virtio läuft (Windows startet, Treiber, Umhängen) …');
      return;
    }
    if (j.schritt === 'umstellung') {
      const r = await knotenBefehl(j.knoten, `status ${Number(j.vmid)}`, 20000);
      if (r.code !== 0) return; // Knoten kurz nicht erreichbar: nächster Takt
      const zeilen = r.out.split('\n');
      const zustand = (zeilen[0] || '').trim();
      const log = zeilen.slice(1).filter(Boolean).slice(-4).join(' · ').slice(0, 300);
      if (zustand === 'fertig') {
        return await jobAbschliessen(j, 'erfolg', j.art === 'wiederherstellen' ? 'Wiederhergestellt und auf virtio umgestellt (Windows läuft von scsi0).' : 'Auf virtio umgestellt (Windows läuft von scsi0).', j.hinweise);
      }
      if (zustand === 'fehler') return await jobAbschliessen(j, 'fehler', `Umstellung nicht gelungen (VM läuft, wenn möglich, wieder an SATA): ${log}`, j.hinweise);
      if (zustand === 'keiner' && Date.now() - new Date(j.schritt_seit) > 3 * 60 * 1000) {
        return await jobAbschliessen(j, 'fehler', 'Die Umstellung ist auf dem Knoten nicht zu finden (nie gestartet?)', j.hinweise);
      }
      await jobSchritt(j, 'umstellung', log || 'Umstellung läuft …');
    }
  } catch (e) {
    console.warn('[sicherungen] Auftrag', j.id + ':', e.message);
    // Ein Proxmox-Hänger darf den Auftrag nicht beenden; echte Fehler der Nachbearbeitung schon.
    if (j.schritt === 'nachbearbeiten') await jobAbschliessen(j, 'fehler', `Nach dem Restore: ${String(e.message).slice(0, 300)}`).catch(() => {});
  }
}

async function jobsNachfuehren() {
  if (!pveAPI) return;
  const r = await pool.query(`SELECT * FROM pc_sicherung_job WHERE zustand = 'laeuft' ORDER BY id`);
  for (const j of r.rows) await jobNachfuehren(j);
}

const vmBusCache = new Map(); // "knoten/vmid" -> {zeit, bus}
/** Wo steht die VM im Cluster, und an welchem Bus hängt die Systemplatte? */
async function vmInfo(cluster, vmid) {
  const vm = vmid && cluster ? cluster.get(Number(vmid)) : null;
  if (!vm || vm.type !== 'qemu') return null;
  const info = { vmid: Number(vmid), name: vm.name, knoten: vm.node, status: vm.status, bus: null, machine: null, netz: null };
  const key = `${vm.node}/${vmid}`;
  const c = vmBusCache.get(key);
  if (c && Date.now() - c.zeit < 30000) return { ...info, ...c.wert };
  try {
    const k = await pveAPI('GET', `/nodes/${vm.node}/qemu/${vmid}/config`);
    const wert = {
      bus: k.sata0 ? 'sata' : k.scsi0 ? 'scsi' : k.virtio0 ? 'virtio' : null,
      machine: k.machine || null, netz: k.net0 ? V.netParsen(k.net0).bruecke : null,
    };
    vmBusCache.set(key, { zeit: Date.now(), wert });
    if (vmBusCache.size > 100) vmBusCache.delete(vmBusCache.keys().next().value);
    return { ...info, ...wert };
  } catch { return info; }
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

  // Meldungen der letzten 7 Tage fuer die Benachrichtigungen der App (neueste zuerst).
  router.get('/meldungen', a(async (req, res) => {
    const r = await pool.query(`
      SELECT e.id, e.station_id, e.art, e.text, e.erstellt,
             COALESCE(s.hostname, p.name, e.station_id) AS name
        FROM station_events e
        LEFT JOIN stations s ON s.id = e.station_id
        LEFT JOIN pc_sicherung p ON p.station_id = e.station_id
       WHERE e.art = ANY($1::text[]) AND e.erstellt > NOW() - interval '7 days'
       ORDER BY e.id DESC LIMIT 50`, [MELDE_ARTEN]);
    res.json({ meldungen: r.rows.map((z) => ({
      id: Number(z.id), pc: z.station_id, name: z.name, art: z.art.replace(/^sicherung-/, ''), text: z.text || null, zeit: z.erstellt,
    })) });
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
    // Stand des Abbilds (CT 135 gegen main), VM im Cluster und letzter Auftrag je PC
    const abbild = await abbildStand(req.query.frisch === '1');
    let cluster = null;
    try { cluster = await clusterVms(); } catch { /* ohne Cluster keine VM-Angaben */ }
    let jobs = new Map();
    try {
      const r = await pool.query(`SELECT DISTINCT ON (station_id) * FROM pc_sicherung_job ORDER BY station_id, gestartet_am DESC`);
      jobs = new Map(r.rows.map((x) => [x.station_id, x]));
    } catch (e) { console.warn('[sicherungen] Aufträge nicht lesbar:', e.message); }
    // Der eine Knopf: der letzte Ablauf je PC (laufend, oder beendet innert 24 Stunden)
    let ablaeufe = new Map();
    try {
      const r = await pool.query(`SELECT DISTINCT ON (station_id) * FROM pc_sicherung_ablauf ORDER BY station_id, gestartet_am DESC`);
      ablaeufe = new Map(r.rows.filter((x) => A.ablaufSichtbar(x)).map((x) => [x.station_id, x]));
    } catch (e) { console.warn('[sicherungen] Abläufe nicht lesbar:', e.message); }
    await Promise.all(pcs.map(async (p) => {
      p.ablauf = A.ablaufZeile(ablaeufe.get(p.id), p.agent?.gesehen_am);
      const job = jobs.get(p.id);
      p.job = jobZeile(job);
      // Die VM: die zuletzt wiederhergestellte dieses PCs, sonst die Nummer der Sicherung
      const vmid = job && job.art === 'wiederherstellen' && job.zustand !== 'fehler' ? job.vmid : (job?.art === 'umstellen' ? job.vmid : p.vmid);
      p.vm = await vmInfo(cluster, vmid);
      // Das Abbild, in dem der PC gerade läuft, gegen main
      const ab = p.live?.erreichbar ? p.live.status?.abbild : null;
      if (p.live?.erreichbar) p.live_abbild = V.abbildBewerten(ab, abbild.soll);
    }));
    const einr = einrichtung();
    // Chromecasts und eigene VMs gehören nicht in die Liste – ausser es geschieht dort gerade noch
    // etwas, das man sehen und beenden können muss. Eigene Einträge bleiben (sonst nicht löschbar).
    const sichtbar = pcs.filter((p) => !p.nicht_sicherbar || p.eigen || p.vorgemerkt || aktiverLauf(p.lauf)
      || p.ablauf?.zustand === 'laeuft' || p.job?.zustand === 'laeuft');
    res.json({
      pcs: sichtbar, einrichtung: einr, vormerk_fehler: vm.fehler, ns: PC_NS, abbild,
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
      // Eine wiederhergestellte VM trägt den Namen des echten PCs; der soll sich trotzdem eintragen lassen.
      if (!z.eigen && S.nichtSicherbar(z)) continue;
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
    if (p.nicht_sicherbar) return res.status(409).json({ error: p.nicht_sicherbar });
    if (!p.mac) return res.status(400).json({ error: 'Zuerst die MAC-Adresse eintragen' });
    try { await vormerkungSetzen(p, req.body?.auto !== false, wer(req)); } catch (e) { return res.status(502).json({ error: e.message }); }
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

  // DER EINE KNOPF: alles der Reihe nach (vorbereiten, prüfen, vormerken, vom Netz starten,
  // warten, Sicherung starten). Heikel wie PC neu starten: mit der Karte erst nach Bestätigung.
  // Antwort 201 { ok, ablauf } mit dem Stand nach dem ersten Schritt; weiter geht es im Takt.
  router.post('/pcs/:id/ablauf', kartenAdmin.bestaetigungVerlangen, a(async (req, res) => {
    const [z] = await stationenLesen(req.params.id);
    if (!z) return res.status(404).json({ error: 'PC nicht gefunden' });
    const clients = await unifiClients();
    const p = pcGrund(z, clients, null);
    if (p.nicht_sicherbar) return res.status(409).json({ error: p.nicht_sicherbar });
    const einr = einrichtung();
    if (einr.vormerken.length) return res.status(503).json({ error: A.MELDUNG.vormerkenFehlt(einr.vormerken.join(', ')) });
    if (einr.sichern.length) return res.status(503).json({ error: A.MELDUNG.sichernFehlt(einr.sichern.join(', ')) });
    if (!p.sicherungs_id) return res.status(400).json({ error: 'Aus dem Rechnernamen lässt sich keine Kennung bilden' });
    if (!macWaehlen(z, p, clients)) return res.status(400).json({ error: A.MELDUNG.keineMac });
    if (aktiverLauf(p.lauf)) return res.status(409).json({ error: 'Für diesen PC läuft schon eine Sicherung' });
    if (await jobLaeuft(p.id)) return res.status(409).json({ error: 'Für diesen PC läuft gerade eine Wiederherstellung oder Umstellung – bitte erst danach' });
    const ag = z.eigen ? null : (await agentInfos()).get(z.id);
    // Agent-Befehle (vorbereiten, Netzstart) darf nur die Gruppe technik schicken — wie auf /stationen.
    // Präsident und Admin dürfen vormerken und sichern, also läuft der Ablauf für sie mit Netzstart von Hand.
    const agentMoeglich = Boolean(ag && ag.kann_netzstart);
    const mitAgent = agentMoeglich && B.darfBefehle(req.user);
    let row;
    try {
      const r = await pool.query(`
        INSERT INTO pc_sicherung_ablauf (station_id, schritt, mit_agent, manuell, meldung, gestartet_von)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [p.id, mitAgent ? 'vorbereiten' : 'vormerken', mitAgent, !mitAgent, A.MELDUNG.start, wer(req)]);
      row = r.rows[0];
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'Für diesen PC läuft schon ein Ablauf – bitte zuerst abbrechen oder warten, bis er fertig ist' });
      throw err;
    }
    await ereignis(p.id, 'sicherung-ablauf-gestartet', wer(req), `Ablauf „Sicherung starten“ (${mitAgent ? 'mit Rosenweg-Agent' : 'Netzstart von Hand'})`);
    if (agentMoeglich && !mitAgent) {
      await pool.query(`UPDATE pc_sicherung_ablauf SET hinweise = $2 WHERE id = $1`, [row.id, JSON.stringify([A.MELDUNG.nurTechnikAgent])]);
      row.hinweise = [A.MELDUNG.nurTechnikAgent];
    }
    await ablaufVoran(row, 1); // der erste Schritt gleich; der Rest im Takt
    res.status(201).json({ ok: true, ablauf: A.ablaufZeile(row) });
  }));

  // Ablauf abbrechen: solange der PC noch nicht zum Netzstart aufgefordert ist. Die Vormerkung
  // wird zurückgenommen, noch nicht abgeholte Befehle werden zurückgezogen.
  router.delete('/pcs/:id/ablauf', a(async (req, res) => {
    const r = await pool.query(`SELECT * FROM pc_sicherung_ablauf WHERE station_id = $1 AND zustand = 'laeuft' LIMIT 1`, [req.params.id]);
    const row = r.rows[0];
    if (!row) return res.status(404).json({ error: 'Für diesen PC läuft kein Ablauf' });
    let zuSpaet = row.schritt === 'starten' || (row.schritt === 'warten' && !row.manuell);
    if (!zuSpaet && row.schritt === 'netzstart' && row.netz_befehl_id) {
      const b = await befehlLesen(row.netz_befehl_id);
      zuSpaet = Boolean(b && (b.abgeholt_am || (b.erledigt_am && b.ergebnis === 'ok')));
    }
    if (zuSpaet) return res.status(409).json({ error: A.MELDUNG.keinNetzstartMehr });
    if (ablaufBusy.has(String(row.id))) return res.status(409).json({ error: 'Der Ablauf ist gerade in einem Schritt – bitte in ein paar Sekunden nochmal' });
    ablaufBusy.add(String(row.id));
    try { await ablaufBeenden(row, 'abgebrochen', `Abgebrochen von ${wer(req) || 'unbekannt'}.`, { vormerkungZurueck: true }); } finally { ablaufBusy.delete(String(row.id)); }
    res.json({ ok: true, ablauf: A.ablaufZeile(row) });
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

  // Wiederherstellen und Umstellen: heikel (legt eine VM an bzw. stellt eine um) — mit der Karte
  // erst nach Bestätigung per E-Mail, wie PC neu starten.
  router.post('/pcs/:id/wiederherstellen', kartenAdmin.bestaetigungVerlangen, a(async (req, res) => {
    const r = await wiederherstellenStarten(await pcFuer(req), req.body || {}, wer(req));
    res.status(r.code).json(r.body);
  }));
  router.post('/pcs/:id/umstellen', kartenAdmin.bestaetigungVerlangen, a(async (req, res) => {
    const r = await umstellenStarten(await pcFuer(req), req.body || {}, wer(req));
    res.status(r.code).json(r.body);
  }));

  router.use((err, req, res, _next) => {
    console.error('[sicherungen]', err.message);
    res.status(500).json({ error: 'Interner Fehler' });
  });
  return router;
}

// pbsHolen/pbsUebersichtGecacht/einrichtung: auch fürs NOC (routes/nocserver.js) —
// derselbe Zugang, derselbe Cache, kein zweiter PBS-Client.
module.exports = { sicherungenRouter, ensureSchema, starteNachfuehren, alleNachfuehren, pbsHolen, pbsUebersichtGecacht, einrichtung };
