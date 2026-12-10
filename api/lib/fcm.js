// Firebase Cloud Messaging (HTTP v1) ohne Firebase-SDK.
//
// Entscheid Stefan 08.12.2026: Push nur ueber FCM. Neu (09.12.2026): EIN gemeinsames
// Firebase-Projekt "rosenweg" fuer alle Rosenweg-Apps statt je App eines. Schluessel
// (Service-Account) auf dem Server (CT 128: /opt/rosenweg-core/secrets/fcm, nur lesend
// unter /run/secrets/fcm eingebunden), nie im Repo:
//   gemeinsam  FCM_SCHLUESSEL (Pfad) bzw. <FCM_DIR>/rosenweg-4303.json -> fuer alle Apps
//              (Projekt rosenweg-4303 "Rosenweg")
//   je App     <FCM_DIR>/<paket>.json  (bisher, z.B. ch.rosenweg4303.clock.json, rosenweg-uhr)
// Zuerst gilt der gemeinsame; lehnt FCM ein Token dort als fremd ab (SENDER_ID_MISMATCH:
// das Geraet hat noch eine App-Version mit dem alten Projekt), versucht senden() es mit
// dem eigenen der App. So laeuft der Umzug ohne Bruch: alte und neue App-Versionen
// bekommen Push, bis der Schluessel je App weg ist.
// Fehlt jeder Schluessel, ist Push fuer die App aus (kein Fehler).
//
// Nachrichten sind reine Datennachrichten ("jetzt abgleichen", "Katalog neu") ohne
// persoenliche Inhalte; die App holt die Daten selbst bei der API.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PAKET = /^ch\.rosenweg4303\.[a-z0-9_]{1,40}$/;
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
/** Platzhalter-Paket fuer "nur das gemeinsame Projekt" (Themen an alle Apps). */
const GEMEINSAM = 'ch.rosenweg4303.alle';

function b64url(x) {
  return Buffer.from(x).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** Signiertes JWT fuer den OAuth-Token-Austausch (RFC 7523). */
function zusicherung(konto, jetztS) {
  const kopf = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const inhalt = b64url(JSON.stringify({
    iss: konto.client_email, scope: SCOPE, aud: konto.token_uri || 'https://oauth2.googleapis.com/token',
    iat: jetztS, exp: jetztS + 3600,
  }));
  const sig = crypto.createSign('RSA-SHA256').update(`${kopf}.${inhalt}`).sign(konto.private_key);
  return `${kopf}.${inhalt}.${b64url(sig)}`;
}

/** Fehler, nach denen ein Geraete-Token nie mehr gilt (vergessen). */
function tokenTot(status, json) {
  const code = json?.error?.details?.find?.(d => d.errorCode)?.errorCode || json?.error?.status;
  return status === 404 || code === 'UNREGISTERED' || (status === 400 && code === 'INVALID_ARGUMENT');
}

/** Fehler, nach denen das Token zu einem anderen Firebase-Projekt gehoert. */
function fremdesProjekt(status, json) {
  const code = json?.error?.details?.find?.(d => d.errorCode)?.errorCode;
  return code === 'SENDER_ID_MISMATCH' || (status === 403 && code !== 'UNREGISTERED');
}

function erstelle({
  verzeichnis = process.env.FCM_DIR || '/run/secrets/fcm',
  gemeinsam = process.env.FCM_SCHLUESSEL || null,
  holen = fetch, uhr = Date.now, log = console,
} = {}) {
  const dateien = new Map();  // datei -> { konto, mtime } | null
  const zugang = new Map();   // datei -> { token, bis }
  const gemeinsamDatei = gemeinsam || path.join(verzeichnis, 'rosenweg-4303.json');

  function lesen(datei) {
    let st;
    try { st = fs.statSync(datei); } catch { dateien.set(datei, null); return null; }
    const alt = dateien.get(datei);
    if (alt && alt.mtime === st.mtimeMs) return alt.konto;
    try {
      const k = JSON.parse(fs.readFileSync(datei, 'utf8'));
      if (!k.project_id || !k.client_email || !k.private_key) throw new Error('Felder fehlen');
      dateien.set(datei, { konto: k, mtime: st.mtimeMs });
      zugang.delete(datei);
      return k;
    } catch (e) {
      log.warn(`[fcm] ${path.basename(datei)}: Schluessel unlesbar: ${e.message}`);
      dateien.set(datei, null);
      return null;
    }
  }

  /** Schluessel fuer eine App, in dieser Reihenfolge: gemeinsamer, eigener. -> [{ datei, konto }] */
  function konten(paket) {
    if (!PAKET.test(String(paket))) return [];
    const liste = [];
    for (const datei of [gemeinsamDatei, path.join(verzeichnis, `${paket}.json`)]) {
      const k = lesen(datei);
      if (k && !liste.some(x => x.datei === datei)) liste.push({ datei, konto: k });
    }
    return liste;
  }

  function aktiv(paket) { return konten(paket).length > 0; }

  /** Alle Pakete mit eigenem Schluessel. */
  function pakete() {
    let namen = [];
    try { namen = fs.readdirSync(verzeichnis); } catch { return []; }
    return namen.filter(n => n.endsWith('.json')).map(n => n.slice(0, -5))
      .filter(p => PAKET.test(p) && lesen(path.join(verzeichnis, `${p}.json`)));
  }

  /**
   * Je Firebase-Projekt ein Paket, ueber das man es erreicht (fuer Themen wie apps-katalog,
   * die in jedem Projekt nur einmal gesendet werden sollen). Gemeinsames Projekt zuerst.
   */
  function projekte() {
    const gesehen = new Set();
    const aus = [];
    const g = lesen(gemeinsamDatei);
    if (g) { gesehen.add(g.project_id); aus.push(GEMEINSAM); }
    for (const p of pakete()) {
      const k = lesen(path.join(verzeichnis, `${p}.json`));
      if (k && !gesehen.has(k.project_id)) { gesehen.add(k.project_id); aus.push(p); }
    }
    return aus;
  }

  async function zugangsToken(datei, k) {
    const z = zugang.get(datei);
    if (z && z.bis > uhr() + 60000) return z.token;
    const r = await holen(k.token_uri || 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: zusicherung(k, Math.floor(uhr() / 1000)),
      }).toString(),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(`OAuth ${r.status} ${j.error || ''}`.trim());
    zugang.set(datei, { token: j.access_token, bis: uhr() + (Number(j.expires_in) || 3600) * 1000 });
    return j.access_token;
  }

  /**
   * Datennachricht senden. ziel: { token } oder { topic }. daten: flache Map (Werte
   * werden zu Text). -> { ok, tot } (tot: Token ungueltig, beim Aufrufer loeschen).
   * paket GEMEINSAM: nur das gemeinsame Projekt (Themen).
   */
  async function senden(paket, ziel, daten) {
    const liste = paket === GEMEINSAM
      ? (lesen(gemeinsamDatei) ? [{ datei: gemeinsamDatei, konto: lesen(gemeinsamDatei) }] : [])
      : konten(paket);
    if (!liste.length) return { ok: false, tot: false, aus: true };
    const message = {
      ...(ziel.topic ? { topic: ziel.topic } : { token: ziel.token }),
      data: Object.fromEntries(Object.entries(daten).map(([a, b]) => [a, String(b)])),
      android: { priority: 'high', ttl: '3600s' },
    };
    for (let i = 0; i < liste.length; i++) {
      const { datei, konto: k } = liste[i];
      const r = await holen(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(k.project_id)}/messages:send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await zugangsToken(datei, k)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.ok) return { ok: true, tot: false };
      const j = await r.json().catch(() => ({}));
      if (r.status === 401) zugang.delete(datei);
      // Token aus dem anderen Projekt (Umzug): naechsten Schluessel versuchen
      if (!ziel.topic && i < liste.length - 1 && fremdesProjekt(r.status, j)) continue;
      const tot = !ziel.topic && tokenTot(r.status, j);
      if (!tot) log.warn(`[fcm] ${paket}: HTTP ${r.status} ${j?.error?.message || ''}`.trim());
      return { ok: false, tot };
    }
    return { ok: false, tot: false };
  }

  return { aktiv, pakete, projekte, senden };
}

module.exports = { erstelle, zusicherung, tokenTot, fremdesProjekt, PAKET, GEMEINSAM };
