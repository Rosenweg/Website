'use strict';
// ═══════════════════════════════════════════════════════════════════
// Zertifikate für die Rosenweg-Access-Points (Entscheid Stefan 17.12.2026)
// ═══════════════════════════════════════════════════════════════════
// Jeder Access Point bekommt für seinen Namen <label>.ap.rosenweg4303.ch ein eigenes
// Let's-Encrypt-Zertifikat mit eigenem Schlüssel (kein Wildcard). Der Name zeigt öffentlich auf eine
// interne Adresse, darum DNS-01 über Cloudflare. Auf dem Gerät gibt es kein Werkzeug für Schlüssel
// und CSR (kein openssl/px5g, 8 MB Flash): die Kern-API erzeugt den Schlüssel und liefert ihn mit dem
// Abgleich aus, über denselben Weg wie die WLAN-Passwörter (Geräte-Token).
//
// Beim Sperren oder Entfernen eines Access Points wird das Zertifikat widerrufen und gelöscht.
// Erneuert wird 30 Tage vor Ablauf. Das Gerät bekommt Zertifikat und Schlüssel NEBEN der Vorgabe
// (Feld «https»), nicht in ihr: sonst löste jede Erneuerung einen WLAN-Umbau aus.

const ERNEUERN_VOR_MS = 30 * 86400000;
const NACH_FEHLER_MS = 6 * 3600000;	// nach einem Fehler frühestens wieder
const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?\.ap\.rosenweg4303\.ch$/;

const SQL = `
  CREATE TABLE IF NOT EXISTS accesspoint_zertifikate (
    ap_id INTEGER PRIMARY KEY REFERENCES accesspoints(id) ON DELETE CASCADE,
    dns_name TEXT NOT NULL,
    cert_pem TEXT,
    key_pem TEXT,
    gueltig_bis TIMESTAMPTZ,
    erneuert_am TIMESTAMPTZ,
    fehler TEXT,
    fehler_am TIMESTAMPTZ
  );
  CREATE TABLE IF NOT EXISTS acme_konto (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    key_pem TEXT NOT NULL,
    url TEXT
  );`;

/** Braucht es ein neues Zertifikat? (rein, für Tests) */
function erneuernNoetig(z, dnsName, jetzt) {
  if (!dnsName || !NAME_RE.test(dnsName)) return false;
  if (z?.fehler_am && jetzt - new Date(z.fehler_am).getTime() < NACH_FEHLER_MS && z.dns_name === dnsName) return false;
  if (!z || !z.cert_pem || !z.key_pem || z.dns_name !== dnsName) return true;
  return !z.gueltig_bis || new Date(z.gueltig_bis).getTime() - jetzt < ERNEUERN_VOR_MS;
}

/** Was das Gerät bekommt: nur ein gültiges Zertifikat für seinen aktuellen Namen. */
function fuerGeraet(z, dnsName, jetzt) {
  if (!z || !z.cert_pem || !z.key_pem || z.dns_name !== dnsName) return null;
  if (z.gueltig_bis && new Date(z.gueltig_bis).getTime() <= jetzt) return null;
  return { name: z.dns_name, cert: z.cert_pem, key: z.key_pem };
}

/**
 * opts: pool, txtSetzen(name, wert) -> id, txtLoeschen(name, id), acme (Modul, für Tests ersetzbar),
 *       verzeichnis (ACME-URL), jetzt()
 */
function erstelleApZertifikate(opts) {
  const { pool } = opts;
  const acme = opts.acme || require('acme-client');
  const verzeichnis = opts.verzeichnis || acme.directory.letsencrypt.production;
  const jetzt = opts.jetzt || (() => Date.now());
  let bereit = null;
  const sicher = () => (bereit ||= pool.query(SQL).catch((e) => { bereit = null; throw e; }));
  let laeuft = null;

  async function holen(apId) {
    await sicher();
    return (await pool.query('SELECT * FROM accesspoint_zertifikate WHERE ap_id = $1', [apId])).rows[0] || null;
  }

  async function client() {
    await sicher();
    let k = (await pool.query('SELECT key_pem, url FROM acme_konto WHERE id = 1')).rows[0];
    if (!k) {
      const key = (await acme.crypto.createPrivateEcdsaKey()).toString();
      await pool.query('INSERT INTO acme_konto (id, key_pem) VALUES (1, $1) ON CONFLICT (id) DO NOTHING', [key]);
      k = (await pool.query('SELECT key_pem, url FROM acme_konto WHERE id = 1')).rows[0];
    }
    const c = new acme.Client({ directoryUrl: verzeichnis, accountKey: k.key_pem, ...(k.url ? { accountUrl: k.url } : {}) });
    return c;
  }

  async function ausstellen(ap) {
    const name = ap.dns_name;
    const c = await client();
    const key = (await acme.crypto.createPrivateEcdsaKey()).toString();
    const [, csr] = await acme.crypto.createCsr({ altNames: [name] }, key);
    const offen = new Map();
    const cert = await c.auto({
      csr,
      termsOfServiceAgreed: true,
      challengePriority: ['dns-01'],
      challengeCreateFn: async (authz, challenge, keyAuthorization) => {
        if (challenge.type !== 'dns-01') throw new Error('nur dns-01');
        const txt = `_acme-challenge.${authz.identifier.value}`;
        offen.set(txt, await opts.txtSetzen(txt, keyAuthorization));
      },
      challengeRemoveFn: async (authz) => {
        const txt = `_acme-challenge.${authz.identifier.value}`;
        if (offen.has(txt)) await opts.txtLoeschen(txt, offen.get(txt)).catch(() => {});
        offen.delete(txt);
      },
    });
    try {
      const url = c.getAccountUrl();
      if (url) await pool.query('UPDATE acme_konto SET url = $1 WHERE id = 1 AND url IS DISTINCT FROM $1', [url]);
    } catch { /* noch kein Konto-URL */ }
    const info = await acme.crypto.readCertificateInfo(cert);
    await pool.query(
      `INSERT INTO accesspoint_zertifikate (ap_id, dns_name, cert_pem, key_pem, gueltig_bis, erneuert_am, fehler, fehler_am)
       VALUES ($1, $2, $3, $4, $5, NOW(), NULL, NULL)
       ON CONFLICT (ap_id) DO UPDATE SET dns_name = EXCLUDED.dns_name, cert_pem = EXCLUDED.cert_pem,
         key_pem = EXCLUDED.key_pem, gueltig_bis = EXCLUDED.gueltig_bis, erneuert_am = NOW(), fehler = NULL, fehler_am = NULL`,
      [ap.id, name, cert.toString(), key, info.notAfter]);
    return info.notAfter;
  }

  /** Alle aktiven Access Points prüfen und fällige Zertifikate holen; nie zwei Läufe gleichzeitig. */
  async function pflegen(aps) {
    if (laeuft) return laeuft;
    laeuft = (async () => {
      const ergebnis = [];
      for (const ap of aps) {
        if (ap.status !== 'aktiv' || !ap.dns_name) continue;
        const z = await holen(ap.id);
        if (!erneuernNoetig(z, ap.dns_name, jetzt())) continue;
        try {
          const bis = await ausstellen(ap);
          ergebnis.push({ name: ap.dns_name, ok: true, bis });
        } catch (e) {
          const grund = String(e.message || e).slice(0, 500);
          await pool.query(
            `INSERT INTO accesspoint_zertifikate (ap_id, dns_name, fehler, fehler_am) VALUES ($1, $2, $3, NOW())
             ON CONFLICT (ap_id) DO UPDATE SET fehler = EXCLUDED.fehler, fehler_am = NOW()`,
            [ap.id, ap.dns_name, grund]);
          ergebnis.push({ name: ap.dns_name, ok: false, grund });
        }
      }
      return ergebnis;
    })().finally(() => { laeuft = null; });
    return laeuft;
  }

  /**
   * Gesperrt oder entfernt: Zertifikat bei Let's Encrypt widerrufen (Grund keyCompromise, der Schlüssel
   * lag auf dem Gerät) und den Eintrag löschen. Eine neue Anmeldung bekommt so einen neuen Schlüssel.
   * Gelöscht wird auch, wenn der Widerruf scheitert; der Fehler geht an den Aufrufer.
   */
  async function widerrufen(apId) {
    const z = await holen(apId);
    if (!z) return false;
    let fehler = null;
    if (z.cert_pem && (!z.gueltig_bis || new Date(z.gueltig_bis).getTime() > jetzt())) {
      try { await (await client()).revokeCertificate(z.cert_pem, { reason: 1 }); } catch (e) { fehler = e; }
    }
    await pool.query('DELETE FROM accesspoint_zertifikate WHERE ap_id = $1', [apId]);
    if (fehler) throw fehler;
    return true;
  }

  async function fuerAp(ap) {
    try { return fuerGeraet(await holen(ap.id), ap.dns_name, jetzt()); } catch { return null; }
  }

  return { holen, pflegen, fuerAp, ausstellen, widerrufen };
}

module.exports = { erstelleApZertifikate, erneuernNoetig, fuerGeraet, NAME_RE, ERNEUERN_VOR_MS };
