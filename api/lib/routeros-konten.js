// SSH-Konten und Schluessel auf den RouterOS-Geraeten aus der Zugriffsmatrix
// (Entscheid Stefan 15.12.2026, «Key-Abgleich wie in der API»).
//
// Linux-Hosts fragen ihre Schluessel live (AuthorizedKeysCommand, docs/ssh-zugang.md).
// RouterOS kann das nicht: Benutzer und Schluessel muessen auf dem Geraet stehen.
// Darum schreibt dieser Abgleich alle 5 min ueber die RouterOS-API (api-ssl):
//
//   - Geraete: ROUTEROS_SWITCHES (heute nur die CRS309 r9-wohnungen). Der Name ist der
//     Hostname in der Zugriffsmatrix (ssh_hosts), wie bei Linux.
//   - Wer: nur Personen, die laut Matrix auf diesem Host SSH MIT sudo haben (Stefan:
//     ohne sudo kein Konto). Sie bekommen die RouterOS-Gruppe «full».
//   - Schluessel: nur ssh-ed25519, ssh-rsa und sk-ssh-ed25519 (RouterOS kann kein
//     ECDSA); nie Sitzungsschluessel (geteilte Geraete, wie bei sudo auf Linux).
//   - Angefasst wird nur, was wir angelegt haben: Kommentar beginnt mit «rw-verwaltet».
//     admin, rosenweg-api, rosenweg-konten und Handangelegtes bleiben unberuehrt; ein
//     gleichnamiges Handkonto wird nur gemeldet.
//   - Entzug: Konto deaktivieren und seine Schluessel entfernen (sofort). Geloescht
//     wird nicht automatisch.
//   - Schutz: Wuerde der Abgleich alle verwalteten Konten deaktivieren, tut er nichts
//     und meldet (eine leere Matrix ist eher ein Datenfehler als Absicht).
//
// Zugang: eigener RouterOS-Benutzer (Vorgabe «rosenweg-konten», Gruppe mit policy,
// nur von CT 128), Passwort aus /run/secrets/routeros_konten_password oder
// ROUTEROS_KONTEN_PASSWORD. rosenweg-api bleibt ohne policy.
// ROUTEROS_KONTEN=0 schaltet ab, ROUTEROS_KONTEN_TROCKEN=1 plant nur (Log).
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const apissl = require('./routeros-apissl');

const KOMMENTAR = 'rw-verwaltet';
const ROUTEROS_TYPEN = new Set(['ssh-ed25519', 'ssh-rsa', 'sk-ssh-ed25519@openssh.com']);
const NIE_ANFASSEN = new Set(['admin', 'rosenweg-api', 'rosenweg-konten']);
// RouterOS-Benutzernamen: wie die Unix-Logins aus ssh-zugang.js (stefan.mueller).
const LOGIN_MUSTER = /^[a-z_][a-z0-9._-]{0,31}$/;

// Fingerabdruck wie RouterOS ihn zeigt: SHA256:<base64 MIT Padding>.
function fingerabdruck(blobB64) {
  return 'SHA256:' + crypto.createHash('sha256').update(Buffer.from(String(blobB64), 'base64')).digest('base64');
}
const fpNorm = (fp) => String(fp || '').replace(/=+$/, '');

// Soll aus der Matrix: [{ login, schluessel: [{ zeile, fp }] }] (nur sudo, nur passende Typen).
function sollAusKonten(konten) {
  const soll = [];
  for (const k of konten || []) {
    const login = String(k.login || '').toLowerCase();
    if (!k.sudo || !LOGIN_MUSTER.test(login) || NIE_ANFASSEN.has(login)) continue;
    const schluessel = [];
    for (const s of k.schluessel || []) {
      // Sitzungsschluessel nur mit Kerberos-Nachweis (Station, AD-Anmeldung).
      if ((s.quelle === 'sitzung' && s.nachweis !== 'kerberos') || !ROUTEROS_TYPEN.has(s.typ) || !s.blob_b64) continue;
      schluessel.push({ zeile: `${s.typ} ${s.blob_b64}`, fp: fpNorm(fingerabdruck(s.blob_b64)) });
    }
    if (schluessel.length) soll.push({ login, schluessel });
  }
  return soll;
}

const verwaltet = (u) => String(u.comment || '').startsWith(KOMMENTAR);
const aus = (u) => u.disabled === true || u.disabled === 'true';

// Reiner Plan: was auf dem Geraet zu tun ist. benutzer/keys wie /user/print bzw. /user/ssh-keys/print.
function planen(soll, benutzer, keys) {
  const aktionen = [];
  const hinweise = [];
  const nachName = new Map((benutzer || []).map(u => [String(u.name).toLowerCase(), u]));
  const sollNamen = new Set(soll.map(s => s.login));

  for (const s of soll) {
    const u = nachName.get(s.login);
    if (u && !verwaltet(u)) { hinweise.push(`${s.login}: Handkonto gleichen Namens, nicht angefasst`); continue; }
    if (!u) aktionen.push({ art: 'benutzer-anlegen', login: s.login });
    else if (aus(u) || u.group !== 'full') aktionen.push({ art: 'benutzer-aktivieren', login: s.login, id: u['.id'] });
    const vorhanden = (keys || []).filter(k => String(k.user).toLowerCase() === s.login);
    const vorhandenFp = new Set(vorhanden.map(k => fpNorm(k.fingerprint)));
    const sollFp = new Set(s.schluessel.map(x => x.fp));
    for (const x of s.schluessel) if (!vorhandenFp.has(x.fp)) aktionen.push({ art: 'schluessel-dazu', login: s.login, zeile: x.zeile, fp: x.fp });
    for (const k of vorhanden) if (!sollFp.has(fpNorm(k.fingerprint))) aktionen.push({ art: 'schluessel-weg', login: s.login, id: k['.id'], fp: k.fingerprint });
  }
  for (const u of benutzer || []) {
    const login = String(u.name).toLowerCase();
    if (!verwaltet(u) || sollNamen.has(login) || NIE_ANFASSEN.has(login)) continue;
    if (!aus(u)) aktionen.push({ art: 'benutzer-sperren', login, id: u['.id'] });
    for (const k of (keys || []).filter(k => String(k.user).toLowerCase() === login)) {
      aktionen.push({ art: 'schluessel-weg', login, id: k['.id'], fp: k.fingerprint });
    }
  }
  // Schutz: alle aktiven verwalteten Konten auf einmal sperren? Dann lieber nichts.
  const aktiveVerwaltete = (benutzer || []).filter(u => verwaltet(u) && !aus(u)).length;
  const sperren = aktionen.filter(a => a.art === 'benutzer-sperren').length;
  if (aktiveVerwaltete > 0 && sperren === aktiveVerwaltete && soll.length === 0) {
    return { aktionen: [], hinweise, gestoppt: `alle ${aktiveVerwaltete} verwalteten Konten würden gesperrt (Matrix leer?)` };
  }
  return { aktionen, hinweise };
}

function passwortLesen(env = process.env) {
  const datei = env.ROUTEROS_KONTEN_PASSWORT_DATEI || '/run/secrets/routeros_konten_password';
  try { const p = fs.readFileSync(datei, 'utf8').trim(); if (p) return p; } catch { /* Env-Fallback */ }
  return String(env.ROUTEROS_KONTEN_PASSWORD || '').trim();
}

// Kleiner Client mit eigenem Konto (nicht rosenweg-api). Schreibt REST-artig
// (GET/PUT/PATCH/DELETE auf /user, /user/ssh-keys), läuft aber seit 20.12.2026
// über die RouterOS-API auf api-ssl (lib/routeros-apissl.js, Fingerabdruck
// Pflicht). Ohne fingerabdruck wird das Gerät nicht angesprochen.
function restClient(sw, { user, passwort, timeoutMs = 8000, pool } = {}) {
  return async (methode, pfad, body) => {
    if (!apissl.fingerabdruckNorm(sw.fingerabdruck)) {
      throw new Error(`${sw.name}: kein gültiger Zertifikats-Fingerabdruck (fingerabdruck) in ROUTEROS_SWITCHES, Gerät wird nicht angesprochen`);
    }
    const ziel = { host: sw.host, port: sw.port, fingerabdruck: sw.fingerabdruck, user, passwort };
    try {
      return await apissl.restAnfrage(ziel, methode, pfad, body, { timeoutMs, ...(pool ? { pool } : {}) });
    } catch (e) {
      throw new Error(`${methode} ${pfad} -> ${e.message}`);
    }
  };
}

async function ausfuehren(rest, aktionen, { zufall = () => crypto.randomBytes(24).toString('base64url') } = {}) {
  const ergebnis = [];
  for (const a of aktionen) {
    try {
      if (a.art === 'benutzer-anlegen') {
        // Passwort zufaellig und nirgends gespeichert: Anmeldung nur mit Schluessel.
        await rest('PUT', '/user', { name: a.login, group: 'full', password: zufall(),
          comment: `${KOMMENTAR}: aus der Zugriffsmatrix (Kern-API)` });
      } else if (a.art === 'benutzer-aktivieren') {
        await rest('PATCH', `/user/${encodeURIComponent(a.id)}`, { disabled: 'false', group: 'full' });
      } else if (a.art === 'benutzer-sperren') {
        await rest('PATCH', `/user/${encodeURIComponent(a.id)}`, { disabled: 'true' });
      } else if (a.art === 'schluessel-dazu') {
        await rest('PUT', '/user/ssh-keys', { user: a.login, key: a.zeile });
      } else if (a.art === 'schluessel-weg') {
        await rest('DELETE', `/user/ssh-keys/${encodeURIComponent(a.id)}`);
      }
      ergebnis.push({ ...a, ok: true });
    } catch (e) {
      ergebnis.push({ ...a, ok: false, fehler: e.message });
    }
  }
  return ergebnis;
}

const kurz = (a) => `${a.art} ${a.login}${a.fp ? ' ' + String(a.fp).slice(0, 20) : ''}`;

// deps: { switches, konten(hostname) -> [{login,sudo,schluessel}], env, melden, log, restFuer }
async function abgleichen(deps) {
  const { switches = [], konten, env = process.env, melden = async () => {}, log = console } = deps;
  const trocken = env.ROUTEROS_KONTEN_TROCKEN === '1';
  const user = env.ROUTEROS_KONTEN_USER || 'rosenweg-konten';
  const passwort = passwortLesen(env);
  const berichte = [];
  if (!passwort && !deps.restFuer) { log.warn('[routeros-konten] kein Passwort für', user); return berichte; }

  for (const sw of switches) {
    const bericht = { geraet: sw.name };
    try {
      const rest = deps.restFuer ? deps.restFuer(sw) : restClient(sw, { user, passwort });
      const soll = sollAusKonten(await konten(sw.name, sw.host));
      const [benutzer, keys] = await Promise.all([rest('GET', '/user'), rest('GET', '/user/ssh-keys')]);
      const plan = planen(soll, benutzer, keys);
      Object.assign(bericht, { soll: soll.map(s => s.login), hinweise: plan.hinweise });
      if (plan.gestoppt) {
        bericht.gestoppt = plan.gestoppt;
        await melden(`⚠️ RouterOS-Konten ${sw.name}: nichts geändert, ${plan.gestoppt}.`);
      } else if (trocken) {
        bericht.geplant = plan.aktionen.map(kurz);
      } else if (plan.aktionen.length) {
        const r = await ausfuehren(rest, plan.aktionen);
        bericht.erledigt = r.filter(x => x.ok).map(kurz);
        bericht.fehler = r.filter(x => !x.ok).map(x => `${kurz(x)}: ${x.fehler}`);
        if (bericht.fehler.length) await melden(`⚠️ RouterOS-Konten ${sw.name}: ${bericht.fehler.join('; ')}`);
      }
    } catch (e) {
      bericht.fehler = [e.message];
    }
    if (bericht.geplant?.length || bericht.erledigt?.length || bericht.fehler?.length || bericht.hinweise?.length || bericht.gestoppt) {
      log.log('[routeros-konten]', JSON.stringify(bericht));
    }
    berichte.push(bericht);
  }
  return berichte;
}

module.exports = { KOMMENTAR, ROUTEROS_TYPEN, fingerabdruck, sollAusKonten, planen, ausfuehren, abgleichen, restClient, passwortLesen };
