// Firebase Cloud Messaging (HTTP v1) ohne Firebase-SDK.
//
// Entscheid Stefan 08.12.2026: Push nur ueber FCM, je Rosenweg-App ein eigenes
// Firebase-Projekt. Der Service-Account-Schluessel jedes Projekts liegt als
//   <FCM_DIR>/<paket>.json        (z.B. /run/secrets/fcm/ch.rosenweg4303.clock.json)
// auf dem Server (CT 128: /opt/rosenweg-core/secrets/fcm, nur lesend eingebunden),
// nie im Repo. Fehlt die Datei, ist Push fuer diese App aus (kein Fehler).
//
// Nachrichten sind reine Datennachrichten ("jetzt abgleichen", "Katalog neu") ohne
// persoenliche Inhalte; die App holt die Daten selbst bei der API.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PAKET = /^ch\.rosenweg4303\.[a-z0-9_]{1,40}$/;
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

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

function erstelle({ verzeichnis = process.env.FCM_DIR || '/run/secrets/fcm', holen = fetch, uhr = Date.now, log = console } = {}) {
  const konten = new Map();   // paket -> { konto, mtime } | null
  const zugang = new Map();   // paket -> { token, bis }

  function konto(paket) {
    if (!PAKET.test(String(paket))) return null;
    const datei = path.join(verzeichnis, `${paket}.json`);
    let st;
    try { st = fs.statSync(datei); } catch { konten.set(paket, null); return null; }
    const alt = konten.get(paket);
    if (alt && alt.mtime === st.mtimeMs) return alt.konto;
    try {
      const k = JSON.parse(fs.readFileSync(datei, 'utf8'));
      if (!k.project_id || !k.client_email || !k.private_key) throw new Error('Felder fehlen');
      konten.set(paket, { konto: k, mtime: st.mtimeMs });
      zugang.delete(paket);
      return k;
    } catch (e) {
      log.warn(`[fcm] ${paket}: Schluessel unlesbar: ${e.message}`);
      konten.set(paket, null);
      return null;
    }
  }

  function aktiv(paket) { return !!konto(paket); }

  /** Alle Pakete mit Schluessel (fuer Meldungen an alle Apps). */
  function pakete() {
    let namen = [];
    try { namen = fs.readdirSync(verzeichnis); } catch { return []; }
    return namen.filter(n => n.endsWith('.json')).map(n => n.slice(0, -5)).filter(p => PAKET.test(p) && aktiv(p));
  }

  async function zugangsToken(paket, k) {
    const z = zugang.get(paket);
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
    zugang.set(paket, { token: j.access_token, bis: uhr() + (Number(j.expires_in) || 3600) * 1000 });
    return j.access_token;
  }

  /**
   * Datennachricht senden. ziel: { token } oder { topic }. daten: flache Map (Werte
   * werden zu Text). -> { ok, tot } (tot: Token ungueltig, beim Aufrufer loeschen).
   */
  async function senden(paket, ziel, daten) {
    const k = konto(paket);
    if (!k) return { ok: false, tot: false, aus: true };
    const message = {
      ...(ziel.topic ? { topic: ziel.topic } : { token: ziel.token }),
      data: Object.fromEntries(Object.entries(daten).map(([a, b]) => [a, String(b)])),
      android: { priority: 'high', ttl: '3600s' },
    };
    const r = await holen(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(k.project_id)}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await zugangsToken(paket, k)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
      signal: AbortSignal.timeout(15000),
    });
    if (r.ok) return { ok: true, tot: false };
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) zugang.delete(paket);
    const tot = !ziel.topic && tokenTot(r.status, j);
    if (!tot) log.warn(`[fcm] ${paket}: HTTP ${r.status} ${j?.error?.message || ''}`.trim());
    return { ok: false, tot };
  }

  return { aktiv, pakete, senden };
}

module.exports = { erstelle, zusicherung, tokenTot, PAKET };
