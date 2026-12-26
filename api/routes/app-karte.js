// ─── Karten-Anmeldung der Rosenweg-Apps auf privaten Geräten ────────────────
//
// Entscheid Stefan 26.11.2026: Jede Rosenweg-App mit Anmeldung zeigt auf einem
// privaten Gerät (ohne Rosenweg Gerät) denselben Anmeldeschirm wie der
// Sperrbildschirm der geteilten Telefone — Rosenweg-Karte hinten ans Telefon
// halten oder mit dem Rosenweg-Konto im Browser anmelden. Die Karte ALLEIN
// meldet an, ohne PIN (die PIN gibt es nur auf geteilten Telefonen).
//
// Jede App hat ihre EIGENE Sitzung (keine geräteweite Anmeldung): wer drei
// Rosenweg-Apps hat, hält die Karte dreimal hin. Abmelden in einer App betrifft
// nur diese App; die Technik sieht und widerruft jede Sitzung einzeln.
//
// Warum nicht Authentik: Authentik stellt Tokens nur über den Browser aus. Die
// Karte prüft UniFi Access, also stellt die API hier selbst einen Ausweis aus,
// den authMiddleware wie ein App-Token behandelt (middleware/auth.js, Präfix
// rw_app_). Die pbx-api nimmt ihn über /api/auth/me an.
//
// Absicherung (die Karten-UID ist kopierbar, und wer ein privates Gerät nutzt,
// steht nicht im Haus) — siehe lib/appkarte.js für die Einzelheiten:
//  1. Bindung ans Gerät: Schlüsselpaar im Android-Keystore, Zugang 15 min,
//     Erneuern nur mit Unterschrift über eine Herausforderung des Servers.
//  2. Ratenbegrenzung je Absender-IP, Karte, Gerät und gesamt (Tabelle
//     app_karten_versuche, überlebt Neustarts und mehrere Instanzen).
//  3. Mail an die Person bei der ersten Karten-Anmeldung auf einem neuen Gerät.
//  4. Karte bei jedem Erneuern live in UniFi Access: entzogen = Sitzung weg.
//     Die Kartenpruefung ist dieselbe wie fuer die geteilten Telefone
//     (karteNachschlagen in server.js, auch hinter GET /api/pbx/karte/:nfcId).
//  5. Höchstens APP_KARTE_MAX_SITZUNGEN (20) aktive Sitzungen je Person; eine
//     neue löst die am längsten unbenutzte ab (statt die Person auszusperren,
//     die eine App neu installiert hat und deren alte Sitzung noch zählt).
//  6. Feste Laufzeit (APP_KARTE_TAGE, 30 Tage wie die Browser-Anmeldung der
//     Apps), danach Karte erneut hinhalten.
//  7. Eine Karten-Sitzung darf keine stärkeren Ausweise erzeugen (Token,
//     Passkeys, Passwort, MQTT-Zugänge) — gleiche Sperrliste wie die PATs.
//  8. Fehlermeldungen unterscheiden "unbekannt" und "gesperrt" nicht (kein
//     Orakel, welche UIDs es gibt); das Protokoll schon.
//
// Dritter Weg (Stefan 27.11.2026), wie "QR-Code scannen" am Sperrbildschirm:
// Die Person ist im Portal angemeldet (z. B. am Computer), /smartphones zeigt
// "App auf eigenem Handy" einen Anmelde-QR; die App scannt ihn und bekommt
// ihre eigene Sitzung (art 'qr', sonst wie oben: gerätegebunden, 15-min-Zugang,
// 30 Tage, höchstens 20 je Person, Mail bei neuem Gerät). Der QR:
//  - stellt eine Anmeldung der Person aus: Rosenweg-Konto, und seit 28.11.2026 auch
//    Karte, QR, Handy und geteiltes Telefon ("Karte wie Schlüssel", ak.qrAusstellenErlaubt;
//    nie ein PAT). Jede Ausgabe steht im admin_protokoll (Bereich 'apps'), mit der Karte
//    samt Karten- bzw. Geräte-Vermerk. Ein QR aus einer Karten-Anmeldung meldet beim
//    Einlösen IMMER per Mail (nicht nur bei neuem Gerät): so fällt auf, wenn jemand an
//    einem fremd angemeldeten Telefon einen QR für sein eigenes Handy holt. Die Sitzung
//    trägt die Herkunft (herkunft, z. B. "anlage") und erscheint in der Übersicht.
//  - Karte entzogen, gesperrt oder entfernt (Entscheid Stefan 28.11.2026): karteEntzogen()
//    meldet alle Sitzungen ab, die über diese Karte entstanden sind — die Karten-Sitzungen
//    und die QR-/App-Sitzungen aus einem QR, den eine Anmeldung mit dieser Karte ausgestellt
//    hat (herkunft_karte_token bzw. herkunft_karte). Protokoll (Kartenprotokoll und
//    admin_protokoll, Bereich 'apps') und Mail an die Person. Ausgelöst von der
//    Kartenverwaltung (entziehen, löschen), /api/access/…/nfc (entfernen), der
//    Konto-Löschung und beim Erneuern, wenn UniFi Access die Karte nicht mehr der Person
//    zuordnet (Entzug direkt in UniFi Access).
//  - gilt APP_QR_TTL_S (90 s) und genau einmal (atomar verbraucht), je Person
//    nur der neueste,
//  - trägt die Person (user_id, E-Mail, Gruppen) — die App schickt nur den Token,
//  - meldet der Portalseite, welche App auf welchem Gerät ihn eingelöst hat
//    (wer den Bildschirm abfotografiert, fällt sofort auf).
// Ohne Karte gibt es beim Erneuern keine Kartenprüfung; stattdessen Konto
// (aktiv) und Gruppen live aus Authentik.
//
// Vierter Weg (Stefan 27.11.2026), "Mit dem Handy anmelden" - der QR umgekehrt,
// für Computer (Rosenweg-Flutter-Apps auf macOS/Windows/Linux ohne Kartenleser):
// Die App holt einen Code (POST /api/apps/handy-code, ohne Anmeldung, mit App,
// Gerät und öffentlichem Schlüssel) und zeigt ihn als QR mit der Adresse
// /app-anmelden#<code>. Die Person scannt ihn mit dem Handy, ist dort im Portal
// angemeldet und bestätigt (requireUserLogin). Die App fragt alle paar Sekunden
// nach (POST /api/apps/handy-code/abholen mit dem geheimen Abhol-Code) und
// bekommt dann ihre Sitzung (art 'handy', sonst wie 'qr').
//  - Der Code gilt APP_HANDY_TTL_S (300 s) und genau einmal.
//  - Die Bestätigungsseite zeigt App, Gerät, Plattform und IP der App - wer
//    einen fremden Code zugeschickt bekommt, sieht, was er freigäbe
//    (Geräte-Code-Phishing); dazu die Mail "neues Gerät" wie bei Karte und QR.
//  - Ablehnen ist ein Knopf; der Computer zeigt dann "abgelehnt".
//  - Wer nur den Benutzer-Code kennt, kann ihn höchstens für sein EIGENES
//    Konto bestätigen; abholen kann nur, wer den Abhol-Code hat (die App).
const ak = require('../lib/appkarte');
const apppfade = require('../lib/apppfade');
const appregister = require('../lib/appregister');
const appkennung = require('../lib/appkennung');
const gg = require('../lib/geraet-gruppe');
const kartenAdmin = require('../lib/kartenadmin');
const { istKartenSitzung } = require('../lib/stufen');
const adminProtokoll = require('../lib/admin-protokoll');

const MAX_SITZUNGEN = Math.max(1, parseInt(process.env.APP_KARTE_MAX_SITZUNGEN || '20', 10) || 20);
const LAUFZEIT_TAGE = Math.max(1, parseInt(process.env.APP_KARTE_TAGE || '30', 10) || 30);
const ZUGANG_MIN = 15;
const HERAUSFORDERUNG_S = 120;
// UniFi Access nicht erreichbar: so lange darf eine Sitzung ohne Kartenprüfung weiterlaufen.
const OHNE_PRUEFUNG_STUNDEN = 24;
const PORTAL_URL = process.env.SITE_URL || 'https://www.rosenweg4303.ch';
const QR_TTL_S = Math.min(600, Math.max(30, parseInt(process.env.APP_QR_TTL_S || '90', 10) || 90));
const HANDY_TTL_S = Math.min(900, Math.max(60, parseInt(process.env.APP_HANDY_TTL_S || '300', 10) || 300));
const HANDY_INTERVALL_S = 3;
// Codes je IP in 15 min (ein Computer holt höchstens alle 5 min einen; Stationen teilen sich eine IP)
const HANDY_JE_IP = Math.max(5, parseInt(process.env.APP_HANDY_JE_IP || '60', 10) || 60);

function appKarteRoutes(app, deps) {
  const {
    pool, authMiddleware, requireUserLogin, absenderIp, loggedSendMail, MAIL_FROM,
    karteNachschlagen, accessKarteLive, accessKartenBesitzerId, kartenPerson, kartenProtokollieren,
    authentikUserByEmail, karteZurAnzeige,
  } = deps;

  let bereit = null;
  const tabellen = () => (bereit ??= pool.query(`
    CREATE TABLE IF NOT EXISTS app_karten_sitzungen (
      id TEXT PRIMARY KEY,
      user_id INTEGER, email TEXT NOT NULL, name TEXT,
      app TEXT NOT NULL, app_name TEXT,
      geraet_kennung TEXT NOT NULL, geraet_name TEXT, plattform TEXT,
      schluessel TEXT NOT NULL,
      zugang_hash TEXT UNIQUE, zugang_bis TIMESTAMPTZ,
      herausforderung_hash TEXT, herausforderung_bis TIMESTAMPTZ,
      groups_json TEXT,
      access_karten_token TEXT, access_user_id TEXT, karte_anzeige TEXT,
      karte_geprueft_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(), created_ip TEXT,
      expires_at TIMESTAMPTZ NOT NULL,
      last_used_at TIMESTAMPTZ, last_used_ip TEXT,
      revoked_at TIMESTAMPTZ, revoked_by TEXT, revoked_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_aks_email ON app_karten_sitzungen(LOWER(email)) WHERE revoked_at IS NULL;
    CREATE TABLE IF NOT EXISTS app_karten_versuche (
      id BIGSERIAL PRIMARY KEY, uid_hash TEXT, ip TEXT, geraet_kennung TEXT,
      erfolg BOOLEAN NOT NULL, grund TEXT, email TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_akv_zeit ON app_karten_versuche(created_at);
    ALTER TABLE app_karten_sitzungen ADD COLUMN IF NOT EXISTS art TEXT NOT NULL DEFAULT 'karte';
    CREATE TABLE IF NOT EXISTS app_qr_ausweise (
      id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL,
      user_id INTEGER NOT NULL, email TEXT NOT NULL, name TEXT, groups_json TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(), created_ip TEXT, expires_at TIMESTAMPTZ NOT NULL,
      eingeloest_at TIMESTAMPTZ, eingeloest_ip TEXT, sitzung_id TEXT, app_name TEXT, geraet_name TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_aqa_email ON app_qr_ausweise(LOWER(email));
    CREATE TABLE IF NOT EXISTS app_handy_codes (
      id TEXT PRIMARY KEY, abhol_hash TEXT UNIQUE NOT NULL, benutzer_code TEXT UNIQUE NOT NULL,
      app TEXT NOT NULL, app_name TEXT, geraet_kennung TEXT NOT NULL, geraet_name TEXT, plattform TEXT,
      schluessel TEXT NOT NULL, created_ip TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'wartet', user_id INTEGER, email TEXT, name TEXT, groups_json TEXT,
      bestaetigt_at TIMESTAMPTZ, bestaetigt_ip TEXT, sitzung_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ahc_ip ON app_handy_codes(created_ip, created_at);
    ALTER TABLE app_qr_ausweise ADD COLUMN IF NOT EXISTS ausgestellt_art TEXT;
    ALTER TABLE app_qr_ausweise ADD COLUMN IF NOT EXISTS ausgestellt_vermerk TEXT;
    ALTER TABLE app_karten_sitzungen ADD COLUMN IF NOT EXISTS herkunft TEXT;
    ALTER TABLE app_qr_ausweise ADD COLUMN IF NOT EXISTS herkunft_karte TEXT;
    ALTER TABLE app_qr_ausweise ADD COLUMN IF NOT EXISTS herkunft_karte_token TEXT;
    ALTER TABLE app_qr_ausweise ADD COLUMN IF NOT EXISTS herkunft_karte_besitzer TEXT;
    ALTER TABLE app_karten_sitzungen ADD COLUMN IF NOT EXISTS herkunft_karte TEXT;
    ALTER TABLE app_karten_sitzungen ADD COLUMN IF NOT EXISTS herkunft_karte_token TEXT;
    ALTER TABLE app_karten_sitzungen ADD COLUMN IF NOT EXISTS herkunft_karte_besitzer TEXT;
    CREATE INDEX IF NOT EXISTS idx_aks_karte ON app_karten_sitzungen(access_karten_token) WHERE revoked_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_aks_hkarte ON app_karten_sitzungen(herkunft_karte_token) WHERE revoked_at IS NULL;
    ALTER TABLE app_karten_sitzungen ADD COLUMN IF NOT EXISTS eltern_id TEXT;
    CREATE INDEX IF NOT EXISTS idx_aks_eltern ON app_karten_sitzungen(eltern_id) WHERE eltern_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS app_zugang_sperren (
      eltern_key TEXT NOT NULL, app TEXT NOT NULL, email TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), created_by TEXT,
      PRIMARY KEY (eltern_key, app)
    );
  `).catch(e => { bereit = null; throw e; }));
  // Gleich beim Start anlegen bzw. ergänzen (Spalte art): karteZugangPruefen liest sie schon,
  // bevor eine der Routen hier gelaufen ist.
  tabellen().catch(e => console.error('[app-karte] Tabellen:', e.message));

  async function versuch(uidHash, ip, kennung, erfolg, grund, email) {
    try {
      await pool.query(`INSERT INTO app_karten_versuche (uid_hash, ip, geraet_kennung, erfolg, grund, email)
                        VALUES ($1,$2,$3,$4,$5,$6)`, [uidHash, ip, kennung, erfolg, grund, email || null]);
      // alte Versuche wegräumen (selten, billig)
      if (Math.random() < 0.02) pool.query("DELETE FROM app_karten_versuche WHERE created_at < NOW() - INTERVAL '90 days'").catch(() => {});
    } catch (e) { console.error('[app-karte] Versuch nicht gespeichert:', e.message); }
  }

  async function zahlen(uidHash, ip, kennung) {
    const r = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE NOT erfolg AND ip = $2)            AS ip_fehl,
        COUNT(*) FILTER (WHERE ip = $2)                           AS ip_alle,
        COUNT(*) FILTER (WHERE NOT erfolg AND uid_hash = $1)      AS uid_fehl,
        COUNT(*) FILTER (WHERE NOT erfolg AND geraet_kennung = $3) AS geraet_fehl,
        COUNT(*) FILTER (WHERE NOT erfolg)                        AS global_fehl
      FROM app_karten_versuche WHERE created_at > NOW() - make_interval(mins => $4::int)`,
      [uidHash, ip, kennung, String(ak.GRENZEN.fensterMin)]);
    const z = r.rows[0] || {};
    return { ipFehl: +z.ip_fehl, ipAlle: +z.ip_alle, uidFehl: +z.uid_fehl, geraetFehl: +z.geraet_fehl, globalFehl: +z.global_fehl };
  }

  async function zugangAusstellen(id, ip) {
    const zugang = ak.neuesZugangsToken();
    const bis = new Date(Date.now() + ZUGANG_MIN * 60 * 1000);
    await pool.query(`UPDATE app_karten_sitzungen SET zugang_hash = $2, zugang_bis = $3,
                        herausforderung_hash = NULL, herausforderung_bis = NULL,
                        last_used_at = NOW(), last_used_ip = $4 WHERE id = $1`,
      [id, ak.hash(zugang), bis, ip]);
    return { zugang, zugang_bis: bis.toISOString(), expires_in: ZUGANG_MIN * 60 };
  }

  /** Kind-Token (art 'abgeleitet') der Haupt-Sitzungen mit diesen IDs mit abmelden. -> Anzahl */
  async function kinderWiderrufen(ids, durch, grund) {
    if (!ids.length) return 0;
    const r = await pool.query(
      `UPDATE app_karten_sitzungen SET revoked_at = NOW(), revoked_by = $2, revoked_reason = $3,
              zugang_hash = NULL, herausforderung_hash = NULL
        WHERE revoked_at IS NULL AND eltern_id = ANY($1) RETURNING id`,
      [ids, String(durch || '').slice(0, 200), `Haupt-Sitzung abgemeldet: ${String(grund || '')}`.slice(0, 200)]);
    return r.rows.length;
  }

  // Sperre je Haupt-Sitzung (bzw. je Person ohne Eltern-Zeile: 'konto:<email>') und App: "Zugang entziehen" ist
  // ein Grabstein, nicht nur revoked_at — sonst stellt das naechste /ableiten sofort ein neues Token aus.
  // Aufgehoben nur durch ausdrueckliches Wiederzulassen.
  const sperrKey = (eltern, email) => eltern || 'konto:' + String(email || '').toLowerCase();
  async function zugangSperren(key, paket, email, durch) {
    await pool.query(`INSERT INTO app_zugang_sperren (eltern_key, app, email, created_by) VALUES ($1,$2,$3,$4)
                      ON CONFLICT (eltern_key, app) DO NOTHING`, [key, paket, String(email || '').toLowerCase(), String(durch || '').slice(0, 200)]);
    if (Math.random() < 0.02) sperrenAufraeumen().catch(() => {});
  }
  // Nur Sperren wegraeumen, deren Haupt-Sitzung widerrufen oder abgelaufen ist (sie ist dann ohnehin tot).
  // Nie nach Alter und nie 'konto:'-Sperren (ohne Eltern-Zeile): die gehen nur ueber zugang-zulassen.
  async function sperrenAufraeumen() {
    return (await pool.query(`DELETE FROM app_zugang_sperren s WHERE s.eltern_key NOT LIKE 'konto:%'
        AND NOT EXISTS (SELECT 1 FROM app_karten_sitzungen e WHERE e.id = s.eltern_key AND e.revoked_at IS NULL AND e.expires_at > NOW())`)).rowCount || 0;
  }
  async function zugangZulassen(key, paket) {
    return (await pool.query('DELETE FROM app_zugang_sperren WHERE eltern_key = $1 AND app = $2', [key, paket])).rowCount || 0;
  }

  async function widerrufen(where, params, durch, grund) {
    const r = await pool.query(
      `UPDATE app_karten_sitzungen SET revoked_at = NOW(), revoked_by = $${params.length + 1},
              revoked_reason = $${params.length + 2}, zugang_hash = NULL, herausforderung_hash = NULL
        WHERE revoked_at IS NULL AND ${where} RETURNING id, email, app_name, geraet_name`,
      [...params, String(durch || '').slice(0, 200), String(grund || '').slice(0, 200)]);
    // Kaskade: wer die Haupt-Sitzung verliert, verliert auch die Kind-Token der Apps (karteZugangPruefen
    // prueft die Haupt-Sitzung ohnehin bei jeder Anfrage; das hier haelt Liste und Protokoll ehrlich)
    await kinderWiderrufen(r.rows.map(z => z.id), durch, grund);
    return r.rows;
  }

  // Wo ein QR aus einer Karten-Anmeldung ausgestellt wurde, in Worten (für die Mail)
  const qrOrt = (art) => art === 'anlage' ? 'an einem geteilten Telefon'
    : art === 'karte' ? 'in einer App, die mit Ihrer Rosenweg-Karte angemeldet ist'
    : 'in einer App, die mit einem Anmelde-QR bzw. vom Handy angemeldet ist';

  /** herkunft: { ort, vermerk } bei einem QR aus einer Karten-Anmeldung, sonst null. */
  async function neuesGeraetMelden(person, w, ip, art = 'karte', herkunft = null) {
    const wann = new Date().toLocaleString('de-CH', { timeZone: 'Europe/Zurich' });
    const qr = ak.ohneKarte(art);
    const text = [
      `Hallo ${person.name || ''}`.trim() + ',',
      '',
      art === 'handy' ? 'auf Ihrem Handy haben Sie gerade eine App auf einem neuen Gerät freigegeben („Mit dem Handy anmelden“):'
        : qr && herkunft ? `mit einem Anmelde-QR, ausgestellt ${herkunft.ort}, hat sich gerade eine App angemeldet:`
        : qr ? 'mit einem Anmelde-QR aus Ihrem Rosenweg-Konto hat sich gerade eine App auf einem neuen Gerät angemeldet:'
        : 'mit Ihrer Rosenweg-Karte hat sich gerade jemand auf einem neuen Gerät angemeldet:',
      '',
      `  App:     ${w.appName}`,
      `  Gerät:   ${w.geraetName}${w.plattform ? ' (' + w.plattform + ')' : ''}`,
      `  Zeit:    ${wann}`,
      `  Adresse: ${ip}`,
      ...(herkunft ? [`  QR von: ${herkunft.vermerk}`] : []),
      '',
      'Waren Sie das, ist alles in Ordnung.',
      '',
      'Waren Sie es NICHT: Melden Sie sich sofort bei der Technik (technik@rosenweg4303.ch).',
      qr ? 'Sie meldet die Sitzung ab. Ändern Sie auch das Passwort Ihres Rosenweg-Kontos. Im Portal sehen Sie unter'
        : 'Sie meldet die Sitzung ab und sperrt die Karte. Im Portal sehen Sie unter',
      `${PORTAL_URL}/profil.html#app-sitzungen alle App-Anmeldungen und können sie selbst abmelden.`,
      '',
      'Rosenweg 4303',
    ].join('\n');
    try {
      await loggedSendMail({ from: MAIL_FROM, to: person.email,
        subject: art === 'handy' ? 'Neue App-Anmeldung, auf Ihrem Handy bestätigt' : qr ? 'Neue App-Anmeldung mit Ihrem Anmelde-QR' : 'Neue Anmeldung mit Ihrer Rosenweg-Karte', text },
        qr ? `app-${art}-neues-geraet` : 'app-karte-neues-geraet');
    } catch (e) { console.error('[app-karte] Mail neues Gerät:', e.message); }
  }

  /**
   * Neue Sitzung für eine App auf einem Gerät (Karte oder QR): ersetzt die alte Sitzung derselben
   * App auf demselben Gerät, löst über der Obergrenze die am längsten unbenutzte ab, stellt den
   * ersten Zugang aus. -> { id, zugang..., bekannt, abgeloest }
   */
  async function sitzungAnlegen({ userId, email, name, groups, w, ip, art, karte, herkunft = null, herkunftKarte = null }) {
    // Neues Gerät für diese Person? (vor dem Anlegen fragen; auch widerrufene zählen als bekannt)
    const bekannt = (await pool.query(
      'SELECT 1 FROM app_karten_sitzungen WHERE LOWER(email) = $1 AND geraet_kennung = $2 LIMIT 1', [email, w.kennung])).rowCount > 0;
    // Dieselbe App auf demselben Gerät: alte Sitzung ersetzen (Neuinstallation, App-Daten gelöscht)
    await widerrufen('LOWER(email) = $1 AND app = $2 AND geraet_kennung = $3', [email, w.app, w.kennung], art, 'ersetzt');
    // Obergrenze je Person
    const aktiv = (await pool.query(
      `SELECT id, COALESCE(last_used_at, created_at) AS zuletzt FROM app_karten_sitzungen
        WHERE LOWER(email) = $1 AND revoked_at IS NULL AND expires_at > NOW() AND art <> 'abgeleitet'`, [email])).rows;
    const weg = ak.abzuloesen(aktiv, MAX_SITZUNGEN);
    if (weg.length) await widerrufen('id = ANY($1)', [weg], art, `abgeloest (hoechstens ${MAX_SITZUNGEN})`);
    const id = ak.neueSitzungsId();
    const k = karte || {};
    await pool.query(`INSERT INTO app_karten_sitzungen
        (id, user_id, email, name, app, app_name, geraet_kennung, geraet_name, plattform, schluessel, groups_json,
         access_karten_token, access_user_id, karte_anzeige, karte_geprueft_at, created_ip, expires_at, art, herkunft,
         herkunft_karte, herkunft_karte_token, herkunft_karte_besitzer)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, NOW() + make_interval(days => $17::int), $18, $19,
                $20, $21, $22)`,
      [id, userId, email, name, w.app, w.appName, w.kennung, w.geraetName, w.plattform,
       w.schluessel, JSON.stringify(groups || []), k.token || null, k.besitzer ? String(k.besitzer) : null,
       k.anzeige || null, karte ? new Date() : null, ip, String(LAUFZEIT_TAGE), art, herkunft ? String(herkunft).slice(0, 300) : null,
       herkunftKarte?.anzeige || null, herkunftKarte?.token || null, herkunftKarte?.besitzer || null]);
    const z = await zugangAusstellen(id, ip);
    return { id, ...z, bekannt, abgeloest: weg.length };
  }

  /**
   * Karte entzogen, gesperrt oder entfernt: alle Sitzungen abmelden, die über sie entstanden
   * sind, offene Anmelde-QR aus ihr verwerfen, laufende Signatur-Bestätigungen mit ihr
   * beenden; Protokoll und Mail an jede betroffene Person. Blockiert den Aufrufer nicht mit
   * Fehlern (wirft nur, wenn die Datenbank nicht geht). -> Anzahl abgemeldeter Sitzungen
   */
  async function karteEntzogen({ token, anzeige } = {}, { durch = 'system', grund = 'karte entzogen' } = {}) {
    const b = ak.entzugBedingung({ token, anzeige });
    if (!b) return 0;
    await tabellen();
    const r = await pool.query(
      `UPDATE app_karten_sitzungen SET revoked_at = NOW(), revoked_by = $${b.params.length + 1},
              revoked_reason = $${b.params.length + 2}, zugang_hash = NULL, herausforderung_hash = NULL
        WHERE revoked_at IS NULL AND ${b.where}
        RETURNING id, email, name, app, app_name, geraet_name, art, karte_anzeige, herkunft_karte`,
      [...b.params, String(durch || '').slice(0, 200), String(grund || '').slice(0, 200)]);
    await kinderWiderrufen(r.rows.map(z => z.id), durch, grund);
    // Noch nicht eingelöste QR aus dieser Karte gelten nicht mehr
    const q = ak.entzugBedingung({ token, anzeige }, { nurHerkunft: true });
    await pool.query(`DELETE FROM app_qr_ausweise WHERE eingeloest_at IS NULL AND ${q.where}`, q.params)
      .catch(e => console.error('[app-karte] QR verwerfen:', e.message));
    // Laufende Signatur-Bestätigungen mit dieser Karte (lib/signaturbestaetigung.js) beenden
    const anz = anzeige || r.rows.find(x => x.karte_anzeige)?.karte_anzeige || null;
    if (anz) {
      pool.query(`UPDATE vollmacht_sign_bestaetigungen SET expires_at = NOW()
                    WHERE karte = $1 AND used_at IS NULL AND expires_at > NOW()`, [anz]).catch(() => {});
    }
    const je = new Map();
    for (const z of r.rows) {
      const e = String(z.email || '').toLowerCase();
      if (!je.has(e)) je.set(e, { name: z.name, sitzungen: [] });
      je.get(e).sitzungen.push(z);
    }
    for (const [email, p] of je) {
      const liste = p.sitzungen.map(z => `${z.app_name || z.app} auf ${z.geraet_name || '?'} (${z.id}, ${z.art})`).join('; ');
      kartenProtokollieren('app-abmeldung', { displayId: anz, email, name: p.name, durch, erfolg: true,
        detail: `${grund}: ${p.sitzungen.length} Sitzung(en) abgemeldet · ${liste}`.slice(0, 1900) }).catch?.(() => {});
      adminProtokoll.eintragen(pool, null, { user: { email: durch, name: durch }, auth: { art: 'system' } }, {
        bereich: 'apps', aktion: 'karte-entzogen-abgemeldet', ziel: email,
        detail: `Karte ${anz || '?'} · ${grund} · ${p.sitzungen.length} Sitzung(en): ${liste}`,
      }).catch(e => console.error('[app-karte] Protokoll Entzug:', e.message));
      const m = ak.entzugMail({ name: p.name, anzeige: anz, sitzungen: p.sitzungen, portal: PORTAL_URL });
      loggedSendMail({ from: MAIL_FROM, to: email, subject: m.subject, text: m.text }, 'app-karte-entzogen')
        .catch?.(e => console.error('[app-karte] Mail Entzug:', e.message));
    }
    if (r.rows.length) console.log(`[app-karte] Karte ${anz || '?'} ${grund}: ${r.rows.length} Sitzung(en) abgemeldet (${durch})`);
    return r.rows.length;
  }

  /** Woher stammt die Karte der Anmeldung dieser Anfrage? Karten-Sitzung bzw. geteiltes Telefon. */
  async function kartenHerkunft(req) {
    const aus = ak.kartenHerkunftAusSitzung(req.appKarte);
    if (aus) return aus;
    const anz = req.anlage?.karte;
    if (!anz) return null;
    // Geteiltes Telefon: die Anlage nennt die Anzeige-ID der Karte vom Sperrbildschirm
    try {
      const k = karteZurAnzeige ? await karteZurAnzeige(anz, req.user?.email) : null;
      if (k?.token) return { token: String(k.token), besitzer: k.besitzer ? String(k.besitzer) : null, anzeige: anz };
    } catch (e) { console.warn('[app-karte] Karte zur Anzeige:', e.message); }
    return { token: null, besitzer: null, anzeige: anz };
  }

  // ── Anmelden mit der Karte (ohne Anmeldung: die Karte IST der Ausweis) ──
  // Register der Rosenweg-Apps (apps-register.json, lib/appregister.js) — oeffentlich,
  // die PBX baut daraus /apps und prueft Releases; Inhalt steht ohnehin auf /apps.
  app.get('/api/apps/register', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(appregister.oeffentlich());
  });

  // Welche App-Fassungen sind unterwegs (X-Rosenweg-App, lib/appkennung.js)? Technik.
  app.get('/api/apps/kennungen', authMiddleware, requireUserLogin, async (req, res) => {
    if (!ak.istTechnikOderPraesident(req.user.groups)) return res.status(403).json({ error: 'Nur Technik' });
    try {
      await appkennung.tabelleAnlegen(pool);
      const tage = Math.min(365, Math.max(1, parseInt(req.query.tage, 10) || 30));
      const r = await pool.query(
        `SELECT paket, version, COUNT(DISTINCT email)::int AS personen, MAX(zuletzt_gesehen) AS zuletzt,
                ARRAY_AGG(DISTINCT ausweis) FILTER (WHERE ausweis <> '') AS ausweise
           FROM app_kennungen WHERE zuletzt_gesehen > NOW() - make_interval(days => $1)
          GROUP BY paket, version ORDER BY paket, zuletzt DESC`, [tage]);
      res.json({ tage, kennungen: r.rows.map(z => ({ ...z, app: appregister.nachPaket(z.paket) })) });
    } catch (e) {
      console.error('[app-kennung] liste:', e.message);
      res.status(500).json({ error: 'Abfrage fehlgeschlagen' });
    }
  });

  app.post('/api/apps/karte-anmelden', async (req, res) => {
    const ip = absenderIp(req);
    const p = ak.anmeldungPruefen(req.body);
    if (!p.ok) return res.status(400).json({ error: p.fehler });
    const w = p.werte;
    const uidHash = ak.hash(w.uid);
    try {
      await tabellen();
      const bremse = ak.gebremst(await zahlen(uidHash, ip, w.kennung));
      if (bremse) {
        await versuch(uidHash, ip, w.kennung, false, `gebremst:${bremse}`);
        return res.status(429).json({ error: 'Zu viele Versuche – bitte in einer Viertelstunde nochmals.', grund: 'gebremst' });
      }
      // Dieselbe Pruefung wie fuer die geteilten Telefone (GET /api/pbx/karte/:nfcId)
      let n;
      try { n = await karteNachschlagen(w.uid); } catch (e) {
        return res.status(502).json({ error: 'Die Kartenprüfung ist gerade nicht erreichbar.', grund: 'verbindung' });
      }
      const k = n.karte || null;
      const besitzer = accessKartenBesitzerId(k);
      const person = n.assigned ? n.person : null;
      const anzeige = n.display_id || w.uid.slice(-6);
      let grund = !n.found ? 'unbekannt' : !n.assigned ? 'gesperrt' : !person?.email ? 'ohne-person' : null;
      let zeile = null;
      if (!grund) {
        zeile = (await pool.query('SELECT id, email, name, active FROM users WHERE LOWER(email) = $1 ORDER BY id LIMIT 1',
          [person.email.toLowerCase()])).rows[0];
        if (!zeile) grund = 'kein-konto';
        else if (zeile.active === false) grund = 'konto-inaktiv';
      }
      if (grund) {
        await versuch(uidHash, ip, w.kennung, false, grund, person?.email);
        await kartenProtokollieren('app-anmeldung', { nfcId: null, displayId: anzeige, email: person?.email, name: person?.name,
          durch: `${w.appName} auf ${w.geraetName} (${ip})`, erfolg: false, detail: grund });
        if (grund === 'kein-konto') {
          return res.status(403).json({ error: 'Zu dieser Karte gibt es noch kein Rosenweg-Konto. Bitte einmal mit dem Rosenweg-Konto anmelden.', grund });
        }
        return res.status(403).json({ error: 'Diese Karte ist nicht bekannt oder gesperrt.', grund: 'abgelehnt' });
      }
      const email = String(zeile.email).toLowerCase();
      const { id, bekannt, abgeloest, ...z } = await sitzungAnlegen({
        userId: zeile.id, email, name: person.name || zeile.name, groups: person.groups || [], w, ip, art: 'karte',
        karte: { token: k.token, besitzer, anzeige },
      });
      await versuch(uidHash, ip, w.kennung, true, bekannt ? 'ok' : 'ok-neues-geraet', email);
      await kartenProtokollieren('app-anmeldung', { displayId: anzeige, email, name: person.name,
        durch: `${w.appName} auf ${w.geraetName} (${ip})`, erfolg: true,
        detail: `sitzung ${id}${bekannt ? '' : '; neues Geraet'}${abgeloest ? `; ${abgeloest} abgeloest` : ''}` });
      if (!bekannt) neuesGeraetMelden({ email, name: person.name || zeile.name }, w, ip);
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, sitzung: id, ...z, name: person.name || zeile.name, email,
        gueltig_bis: new Date(Date.now() + LAUFZEIT_TAGE * 864e5).toISOString(), neues_geraet: !bekannt,
        abgeloest });
    } catch (e) {
      console.error('[app-karte] anmelden:', e.message);
      res.status(500).json({ error: 'Anmelden fehlgeschlagen' });
    }
  });

  // ── Anmelde-QR für eine App ausstellen (Portal, Mein Telefon; Konto oder Karte, nie PAT) ──
  const qrAusstellen = (req, res, next) => {
    const e = ak.qrAusstellenErlaubt(req);
    if (!e.ok) return res.status(e.status).json({ error: e.fehler });
    next();
  };
  app.post('/api/apps/qr-ausweis', authMiddleware, qrAusstellen, async (req, res) => {
    const email = String(req.user?.email || '').toLowerCase();
    const userId = parseInt(req.user?.id ?? req.user?.user_id, 10);
    const art = String(req.auth?.art || 'unbekannt').slice(0, 40);
    const vermerk = kartenAdmin.herkunftVermerk(req);
    try {
      await tabellen();
      // Je Person gilt nur der neueste QR; abgelaufene (auch fremde) nach einem Tag weg.
      await pool.query(`DELETE FROM app_qr_ausweise WHERE (LOWER(email) = $1 AND eingeloest_at IS NULL)
                          OR expires_at < NOW() - INTERVAL '1 day'`, [email]);
      const token = ak.neuesQrToken();
      const id = 'qa_' + ak.zufall(12);
      const bis = new Date(Date.now() + QR_TTL_S * 1000);
      const hk = await kartenHerkunft(req);
      await pool.query(`INSERT INTO app_qr_ausweise (id, token_hash, user_id, email, name, groups_json, created_ip, expires_at,
                          ausgestellt_art, ausgestellt_vermerk, herkunft_karte, herkunft_karte_token, herkunft_karte_besitzer)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [id, ak.hash(token), userId, email, ak.anzeigeText(req.user.name || email, 80),
         JSON.stringify((req.user.groups || []).map(String)), absenderIp(req), bis, art, vermerk ? vermerk.slice(0, 500) : null,
         hk?.anzeige || null, hk?.token || null, hk?.besitzer || null]);
      await adminProtokoll.eintragen(pool, null, req, {
        bereich: 'apps', aktion: 'app-qr-ausgestellt', ziel: email,
        detail: `${id} · gilt ${QR_TTL_S} s · ${vermerk || 'mit dem Rosenweg-Konto (' + art + ')'}`,
      }).catch(e => console.error('[app-karte] Protokoll QR:', e.message));
      const inhalt = ak.QR_PRAEFIX + token;
      const qr_svg = await require('qrcode').toString(inhalt, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
      res.set('Cache-Control', 'no-store');
      res.json({ id, inhalt, qr_svg, expires_at: bis.toISOString(), ttl_seconds: QR_TTL_S });
    } catch (e) {
      console.error('[app-karte] qr-ausweis:', e.message);
      res.status(500).json({ error: 'Kein Anmelde-QR' });
    }
  });

  // ── Stand eines ausgestellten QR (die Portalseite zeigt, wer ihn eingelöst hat) ──
  app.get('/api/apps/qr-ausweis/:id', authMiddleware, qrAusstellen, async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^qa_[A-Za-z0-9_-]{16}$/.test(id)) return res.status(400).json({ error: 'Ungültig' });
    try {
      await tabellen();
      const a = (await pool.query(`SELECT eingeloest_at, app_name, geraet_name, expires_at < NOW() AS abgelaufen
                                     FROM app_qr_ausweise WHERE id = $1 AND LOWER(email) = LOWER($2)`,
        [id, req.user.email || ''])).rows[0];
      res.set('Cache-Control', 'no-store');
      if (!a) return res.json({ eingeloest: false, abgelaufen: true });
      res.json({ eingeloest: !!a.eingeloest_at, eingeloest_at: a.eingeloest_at, app_name: a.app_name,
        geraet_name: a.geraet_name, abgelaufen: !!a.abgelaufen && !a.eingeloest_at });
    } catch (e) {
      console.error('[app-karte] qr-stand:', e.message);
      res.status(500).json({ error: 'Abfrage fehlgeschlagen' });
    }
  });

  // ── QR einlösen: die App hat ihn mit der Kamera gescannt (ohne Anmeldung: der QR IST der Ausweis) ──
  app.post('/api/apps/qr-anmelden', async (req, res) => {
    const ip = absenderIp(req);
    const p = ak.qrAnmeldungPruefen(req.body);
    if (!p.ok) return res.status(400).json({ error: p.fehler });
    const w = p.werte;
    const tokenHash = ak.hash(w.token);
    try {
      await tabellen();
      const bremse = ak.gebremst(await zahlen(tokenHash, ip, w.kennung));
      if (bremse) {
        await versuch(tokenHash, ip, w.kennung, false, `qr-gebremst:${bremse}`);
        return res.status(429).json({ error: 'Zu viele Versuche – bitte in einer Viertelstunde nochmals.', grund: 'gebremst' });
      }
      // Atomar verbrauchen: nur wer die Zeile umstellt, meldet sich an.
      const a = (await pool.query(`UPDATE app_qr_ausweise SET eingeloest_at = NOW(), eingeloest_ip = $2,
                                       app_name = $3, geraet_name = $4
                                     WHERE token_hash = $1 AND eingeloest_at IS NULL AND expires_at > NOW()
                                     RETURNING id, user_id, email, name, groups_json, ausgestellt_art, ausgestellt_vermerk,
                                               herkunft_karte, herkunft_karte_token, herkunft_karte_besitzer`,
        [tokenHash, ip, w.appName, w.geraetName])).rows[0];
      if (!a) {
        await versuch(tokenHash, ip, w.kennung, false, 'qr-unbekannt');
        return res.status(404).json({ error: 'Code abgelaufen oder schon benutzt – am anderen Gerät neu laden.', grund: 'qr-unbekannt' });
      }
      const zeile = (await pool.query('SELECT id, email, name, active FROM users WHERE id = $1', [a.user_id])).rows[0];
      if (!zeile || zeile.active === false || String(zeile.email).toLowerCase() !== String(a.email).toLowerCase()) {
        await versuch(tokenHash, ip, w.kennung, false, 'qr-konto-inaktiv', a.email);
        return res.status(403).json({ error: 'Das Rosenweg-Konto ist nicht aktiv.', grund: 'konto-inaktiv' });
      }
      let groups = [];
      try { groups = JSON.parse(a.groups_json || '[]'); } catch {}
      const email = String(zeile.email).toLowerCase();
      const name = a.name || zeile.name;
      // QR aus einer Karten-Anmeldung (Karte, QR, Handy, geteiltes Telefon): Herkunft an der Sitzung
      const ausKarte = !!a.ausgestellt_art && !ak.qrVomKonto(a.ausgestellt_art);
      const herkunft = ausKarte ? (a.ausgestellt_vermerk || a.ausgestellt_art) : null;
      const { id, bekannt, abgeloest, ...z } = await sitzungAnlegen({
        userId: zeile.id, email, name, groups, w, ip, art: 'qr', herkunft,
        herkunftKarte: ausKarte && (a.herkunft_karte_token || a.herkunft_karte)
          ? { token: a.herkunft_karte_token, besitzer: a.herkunft_karte_besitzer, anzeige: a.herkunft_karte } : null,
      });
      await pool.query('UPDATE app_qr_ausweise SET sitzung_id = $2 WHERE id = $1', [a.id, id]);
      await versuch(tokenHash, ip, w.kennung, true, bekannt ? 'qr-ok' : 'qr-ok-neues-geraet', email);
      console.log(`[app-karte] QR-Anmeldung ${email}: ${w.appName} auf ${w.geraetName} (${ip}), sitzung ${id}${bekannt ? '' : ', neues Geraet'}${ausKarte ? ', QR aus Karten-Anmeldung' : ''}`);
      if (ausKarte) {
        adminProtokoll.eintragen(pool, null, { user: { email, name }, auth: { art: 'qr' } }, {
          bereich: 'apps', aktion: 'app-qr-eingeloest', ziel: email,
          detail: `${a.id} -> Sitzung ${id} · ${w.appName} auf ${w.geraetName} (${ip}) · QR ausgestellt ${herkunft}`,
        }).catch(e => console.error('[app-karte] Protokoll QR:', e.message));
      }
      // Bei einem QR aus einer Karten-Anmeldung immer melden, sonst nur bei neuem Gerät
      if (!bekannt || ausKarte) {
        neuesGeraetMelden({ email, name }, w, ip, 'qr', ausKarte ? { ort: qrOrt(a.ausgestellt_art), vermerk: herkunft } : null);
      }
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, sitzung: id, ...z, name, email,
        gueltig_bis: new Date(Date.now() + LAUFZEIT_TAGE * 864e5).toISOString(), neues_geraet: !bekannt, abgeloest });
    } catch (e) {
      console.error('[app-karte] qr-anmelden:', e.message);
      res.status(500).json({ error: 'Anmelden fehlgeschlagen' });
    }
  });

  // ── "Mit dem Handy anmelden": Code holen (die App am Computer, ohne Anmeldung) ──
  app.post('/api/apps/handy-code', async (req, res) => {
    const ip = absenderIp(req);
    const p = ak.handyCodePruefen(req.body);
    if (!p.ok) return res.status(400).json({ error: p.fehler });
    const w = p.werte;
    try {
      await tabellen();
      const n = +(await pool.query(`SELECT COUNT(*) AS n FROM app_handy_codes
                                     WHERE created_ip = $1 AND created_at > NOW() - INTERVAL '15 minutes'`, [ip])).rows[0].n;
      if (n >= HANDY_JE_IP) {
        return res.status(429).json({ error: 'Zu viele Anmeldecodes – bitte in einer Viertelstunde nochmals.', grund: 'gebremst' });
      }
      // Abgelaufene nach einem Tag weg
      pool.query("DELETE FROM app_handy_codes WHERE expires_at < NOW() - INTERVAL '1 day'").catch(() => {});
      const abhol = ak.zufall(32);
      let code;
      for (let i = 0; i < 5; i++) {
        code = ak.neuerBenutzerCode();
        const r = await pool.query(`INSERT INTO app_handy_codes
            (id, abhol_hash, benutzer_code, app, app_name, geraet_kennung, geraet_name, plattform, schluessel, created_ip, expires_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, NOW() + make_interval(secs => $11::int))
            ON CONFLICT (benutzer_code) DO NOTHING RETURNING id`,
          ['hc_' + ak.zufall(12), ak.hash(abhol), code, w.app, w.appName, w.kennung, w.geraetName, w.plattform,
           w.schluessel, ip, String(HANDY_TTL_S)]);
        if (r.rowCount) break;
        code = null;
      }
      if (!code) return res.status(503).json({ error: 'Kein Anmeldecode – bitte nochmals.' });
      res.set('Cache-Control', 'no-store');
      res.json({ abhol_code: abhol, benutzer_code: code, adresse: `${PORTAL_URL}/app-anmelden#${code}`,
        intervall: HANDY_INTERVALL_S, expires_in: HANDY_TTL_S });
    } catch (e) {
      console.error('[app-karte] handy-code:', e.message);
      res.status(500).json({ error: 'Kein Anmeldecode' });
    }
  });

  // ── Bestätigungsseite: was würde freigegeben? (Portal, nur Browser-Anmeldung) ──
  app.get('/api/apps/handy-code/:code', authMiddleware, requireUserLogin, async (req, res) => {
    const code = ak.benutzerCode(req.params.code);
    if (!code) return res.status(400).json({ error: 'Das ist kein Anmeldecode.' });
    try {
      await tabellen();
      const c = (await pool.query(`SELECT app_name, geraet_name, plattform, created_ip, created_at, status,
                                          expires_at < NOW() AS abgelaufen, LOWER(email) = LOWER($2) AS meiner
                                     FROM app_handy_codes WHERE benutzer_code = $1`, [code, req.user.email || ''])).rows[0];
      res.set('Cache-Control', 'no-store');
      if (!c) return res.status(404).json({ error: 'Diesen Code gibt es nicht (mehr). Am Computer einen neuen holen.' });
      // Fremde Bestätigungen nicht verraten
      const status = c.status === 'wartet' || c.meiner ? c.status : 'vergeben';
      res.json({ code, app_name: c.app_name, geraet_name: c.geraet_name, plattform: c.plattform, ip: c.created_ip,
        erstellt: c.created_at, status, abgelaufen: !!c.abgelaufen && c.status === 'wartet' });
    } catch (e) {
      console.error('[app-karte] handy-code stand:', e.message);
      res.status(500).json({ error: 'Abfrage fehlgeschlagen' });
    }
  });

  // ── Bestätigen / ablehnen (Portal, nur Browser-Anmeldung) ──
  app.post('/api/apps/handy-code/:code/:wahl(bestaetigen|ablehnen)', authMiddleware, requireUserLogin, async (req, res) => {
    const code = ak.benutzerCode(req.params.code);
    if (!code) return res.status(400).json({ error: 'Das ist kein Anmeldecode.' });
    const email = String(req.user?.email || '').toLowerCase();
    const userId = parseInt(req.user?.id ?? req.user?.user_id, 10);
    if (!email || !Number.isInteger(userId)) return res.status(403).json({ error: 'Kein Rosenweg-Konto' });
    const ja = req.params.wahl === 'bestaetigen';
    try {
      await tabellen();
      const r = (await pool.query(`UPDATE app_handy_codes SET status = $2, user_id = $3, email = $4, name = $5, groups_json = $6,
                                          bestaetigt_at = NOW(), bestaetigt_ip = $7
                                    WHERE benutzer_code = $1 AND status = 'wartet' AND expires_at > NOW()
                                    RETURNING app_name, geraet_name`,
        [code, ja ? 'bestaetigt' : 'abgelehnt', userId, email, ak.anzeigeText(req.user.name || email, 80),
         JSON.stringify((req.user.groups || []).map(String)), absenderIp(req)])).rows[0];
      if (!r) return res.status(410).json({ error: 'Der Code ist abgelaufen oder schon benutzt. Am Computer einen neuen holen.' });
      console.log(`[app-karte] Handy-Code ${ja ? 'bestaetigt' : 'abgelehnt'} von ${email}: ${r.app_name} auf ${r.geraet_name}`);
      res.json({ ok: true, status: ja ? 'bestaetigt' : 'abgelehnt', app_name: r.app_name, geraet_name: r.geraet_name });
    } catch (e) {
      console.error('[app-karte] handy-code bestaetigen:', e.message);
      res.status(500).json({ error: 'Bestätigen fehlgeschlagen' });
    }
  });

  // ── Abholen: die App fragt nach, ob bestätigt (ohne Anmeldung: der Abhol-Code IST der Ausweis) ──
  app.post('/api/apps/handy-code/abholen', async (req, res) => {
    const ip = absenderIp(req);
    const abhol = String(req.body?.abhol_code || '');
    if (!/^[A-Za-z0-9_-]{30,64}$/.test(abhol)) return res.status(400).json({ error: 'Abhol-Code fehlt' });
    res.set('Cache-Control', 'no-store');
    try {
      await tabellen();
      const h = ak.hash(abhol);
      const c = (await pool.query(`SELECT status, expires_at < NOW() AS abgelaufen FROM app_handy_codes WHERE abhol_hash = $1`, [h])).rows[0];
      if (!c) return res.status(404).json({ error: 'Unbekannter Code', grund: 'unbekannt' });
      if (c.status === 'abgelehnt') return res.status(403).json({ error: 'Auf dem Handy abgelehnt.', grund: 'abgelehnt' });
      if (c.status === 'abgeholt') return res.status(410).json({ error: 'Schon benutzt.', grund: 'benutzt' });
      if (c.status === 'wartet') {
        if (c.abgelaufen) return res.status(410).json({ error: 'Code abgelaufen.', grund: 'abgelaufen' });
        return res.status(202).json({ status: 'wartet' });
      }
      // bestätigt: atomar abholen
      const a = (await pool.query(`UPDATE app_handy_codes SET status = 'abgeholt' WHERE abhol_hash = $1 AND status = 'bestaetigt'
                                    RETURNING id, user_id, email, name, groups_json, app, app_name, geraet_kennung, geraet_name, plattform, schluessel`,
        [h])).rows[0];
      if (!a) return res.status(410).json({ error: 'Schon benutzt.', grund: 'benutzt' });
      const zeile = (await pool.query('SELECT id, email, name, active FROM users WHERE id = $1', [a.user_id])).rows[0];
      if (!zeile || zeile.active === false || String(zeile.email).toLowerCase() !== String(a.email).toLowerCase()) {
        await versuch(null, ip, a.geraet_kennung, false, 'handy-konto-inaktiv', a.email);
        return res.status(403).json({ error: 'Das Rosenweg-Konto ist nicht aktiv.', grund: 'konto-inaktiv' });
      }
      let groups = [];
      try { groups = JSON.parse(a.groups_json || '[]'); } catch {}
      const email = String(zeile.email).toLowerCase();
      const name = a.name || zeile.name;
      const w = { app: a.app, appName: a.app_name, kennung: a.geraet_kennung, geraetName: a.geraet_name,
        plattform: a.plattform, schluessel: a.schluessel };
      const { id, bekannt, abgeloest, ...z } = await sitzungAnlegen({ userId: zeile.id, email, name, groups, w, ip, art: 'handy' });
      await pool.query('UPDATE app_handy_codes SET sitzung_id = $2 WHERE id = $1', [a.id, id]);
      await versuch(null, ip, a.geraet_kennung, true, bekannt ? 'handy-ok' : 'handy-ok-neues-geraet', email);
      console.log(`[app-karte] Handy-Anmeldung ${email}: ${w.appName} auf ${w.geraetName} (${ip}), sitzung ${id}${bekannt ? '' : ', neues Geraet'}`);
      if (!bekannt) neuesGeraetMelden({ email, name }, w, ip, 'handy');
      res.json({ ok: true, sitzung: id, ...z, name, email,
        gueltig_bis: new Date(Date.now() + LAUFZEIT_TAGE * 864e5).toISOString(), neues_geraet: !bekannt, abgeloest });
    } catch (e) {
      console.error('[app-karte] handy-code abholen:', e.message);
      res.status(500).json({ error: 'Anmelden fehlgeschlagen' });
    }
  });

  // ── Erneuern: Schritt 1 ohne Unterschrift -> Herausforderung; Schritt 2 mit ──
  app.post('/api/apps/sitzung/erneuern', async (req, res) => {
    const ip = absenderIp(req);
    const id = String(req.body?.sitzung || '');
    if (!ak.SITZUNG_RE.test(id)) return res.status(400).json({ error: 'Sitzung fehlt' });
    try {
      await tabellen();
      const s = (await pool.query(`SELECT s.*, u.active FROM app_karten_sitzungen s LEFT JOIN users u ON u.id = s.user_id
                                    WHERE s.id = $1`, [id])).rows[0];
      const weg = (grund) => res.status(401).json({ error: 'Anmeldung abgelaufen – bitte neu anmelden.', grund });
      if (!s || s.revoked_at) return weg(s?.revoked_reason || 'unbekannt');
      if (new Date(s.expires_at) <= new Date()) return weg('abgelaufen');
      if (s.active === false) {
        await widerrufen('id = $1', [id], 'system', 'konto inaktiv');
        return weg('konto-inaktiv');
      }
      const unterschrift = req.body?.unterschrift;
      if (!unterschrift) {
        const h = ak.zufall(24);
        await pool.query(`UPDATE app_karten_sitzungen SET herausforderung_hash = $2,
                            herausforderung_bis = NOW() + make_interval(secs => $3::int) WHERE id = $1`,
          [id, ak.hash(h), String(HERAUSFORDERUNG_S)]);
        return res.json({ herausforderung: h });
      }
      const h = String(req.body?.herausforderung || '');
      const passt = h && s.herausforderung_hash === ak.hash(h) && new Date(s.herausforderung_bis) > new Date()
        && ak.unterschriftGueltig(s.schluessel, ak.erneuernText(id, h), unterschrift);
      // Herausforderung ist verbraucht, ob es passt oder nicht
      await pool.query('UPDATE app_karten_sitzungen SET herausforderung_hash = NULL WHERE id = $1', [id]);
      if (!passt) {
        await versuch(null, ip, s.geraet_kennung, false, 'unterschrift', s.email);
        return res.status(401).json({ error: 'Gerät nicht erkannt – bitte neu anmelden.', grund: 'unterschrift' });
      }
      // QR- oder Handy-Sitzung (ohne Karte): Konto und Gruppen live aus Authentik
      if (ak.ohneKarte(s.art)) {
        // Aus einer Karten-Anmeldung entstanden: Karte noch der Person? Sonst alles dieser Karte ab.
        if (s.herkunft_karte_token) {
          let d, erreicht = true;
          try { d = await accessKarteLive(s.herkunft_karte_token); } catch (e) { erreicht = false; }
          if (erreicht && !(d && String(d.status || '').toLowerCase() === 'assigned'
              && (!s.herkunft_karte_besitzer || String(accessKartenBesitzerId(d)) === String(s.herkunft_karte_besitzer)))) {
            await karteEntzogen({ token: s.herkunft_karte_token, anzeige: s.herkunft_karte },
              { durch: 'system', grund: 'karte entzogen (beim Erneuern bemerkt)' });
            return weg('karte-entzogen');
          }
        }
        let au, erreicht = true;
        try { au = authentikUserByEmail ? await authentikUserByEmail(s.email) : undefined; } catch (e) { erreicht = false; }
        if (erreicht && au === null) {
          await widerrufen('id = $1', [id], 'system', 'konto unbekannt');
          return weg('konto-unbekannt');
        }
        if (au?.groups) await pool.query('UPDATE app_karten_sitzungen SET groups_json = $2 WHERE id = $1', [id, JSON.stringify(au.groups)]);
        const z = await zugangAusstellen(id, ip);
        res.set('Cache-Control', 'no-store');
        return res.json({ ok: true, sitzung: id, ...z, name: s.name, email: s.email });
      }
      // Karte live in UniFi Access: noch zugewiesen, derselben Person?
      let geprueft = false;
      if (s.access_karten_token) {
        let d, erreicht = true;
        try { d = await accessKarteLive(s.access_karten_token); } catch (e) { erreicht = false; }
        if (erreicht) {
          const ok = d && String(d.status || '').toLowerCase() === 'assigned' && String(accessKartenBesitzerId(d)) === String(s.access_user_id);
          if (!ok) {
            // Diese und alle anderen Sitzungen aus derselben Karte (auch QR-Sitzungen daraus)
            await karteEntzogen({ token: s.access_karten_token, anzeige: s.karte_anzeige },
              { durch: 'system', grund: 'karte entzogen (beim Erneuern bemerkt)' });
            return weg('karte-entzogen');
          }
          geprueft = true;
          try {   // Gruppen frisch (Technik entzogen = sofort weniger Rechte)
            const person = await kartenPerson(s.access_user_id);
            if (person?.email && person.email.toLowerCase() !== s.email.toLowerCase()) {
              await widerrufen('id = $1', [id], 'system', 'karte andere person');
              return weg('karte-entzogen');
            }
            if (person?.groups) await pool.query('UPDATE app_karten_sitzungen SET groups_json = $2 WHERE id = $1', [id, JSON.stringify(person.groups)]);
          } catch (e) { console.warn('[app-karte] Gruppen:', e.message); }
        }
      }
      if (geprueft) {
        await pool.query('UPDATE app_karten_sitzungen SET karte_geprueft_at = NOW() WHERE id = $1', [id]);
      } else if (!s.karte_geprueft_at || Date.now() - new Date(s.karte_geprueft_at) > OHNE_PRUEFUNG_STUNDEN * 3600e3) {
        return res.status(503).json({ error: 'Die Kartenprüfung ist gerade nicht erreichbar.', grund: 'verbindung' });
      }
      const z = await zugangAusstellen(id, ip);
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, sitzung: id, ...z, name: s.name, email: s.email });
    } catch (e) {
      console.error('[app-karte] erneuern:', e.message);
      res.status(500).json({ error: 'Erneuern fehlgeschlagen' });
    }
  });

  // ── Abmelden aus der App (nur die eigene Sitzung dieser App) ──
  app.post('/api/apps/sitzung/abmelden', authMiddleware, async (req, res) => {
    if (!req.appKarte) return res.status(400).json({ error: 'Keine Karten-Sitzung' });
    try {
      await widerrufen('id = $1', [req.appKarte.id], req.user.email, 'abgemeldet in der App');
      res.json({ ok: true });
    } catch (e) {
      console.error('[app-karte] abmelden:', e.message);
      res.status(500).json({ error: 'Abmelden fehlgeschlagen' });
    }
  });

  // ── Kind-Token je App (Rosenweg Anmeldung, Plan docs/plans/rosenweg-anmeldung-sso.md 2.3) ──
  // Bearer = Haupt-Zugang der Begleit-App (ch.rosenweg4303.anmeldung). Body { app: "<Paket>" }.
  // Antwort: ein eigenes rw_app_-Token nur fuer dieses Paket, ABGELEITET_MIN Minuten, mit dem
  // Geltungsbereich app_pfade (lib/apppfade.js, in authMiddleware). Katalog-Apps (Fossify-Forks,
  // Rosenweg Geraet) bekommen keines. Je Haupt-Sitzung und App gibt es eine Zeile, sie wird bei jedem
  // Ableiten neu ausgestellt (kein Zeilenwachstum); Widerruf je App: Zeile mit eltern_id und app.
  const ablBremse = ak.ratenBremse();
  const AUFRAEUMEN_ANTEIL = 0.02;

  app.post('/api/apps/sitzung/ableiten', authMiddleware, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const von = ak.ableitenErlaubtVon(req);
    if (!von.ok) return res.status(von.status).json({ error: von.fehler, grund: von.grund });
    const p = ak.ableitenPruefen(req.body, { hatApiZugang: (pk) => apppfade.hatApiZugang(pk) });
    if (!p.ok) return res.status(p.status).json({ error: p.fehler, grund: p.grund });
    const email = String(req.user?.email || '').toLowerCase();
    const userId = parseInt(req.user?.id ?? req.user?.user_id, 10);
    if (!email || !Number.isInteger(userId)) return res.status(403).json({ error: 'Kein Rosenweg-Konto', grund: 'ausweis' });
    if (!ablBremse.pruefen(email)) {
      return res.status(429).json({ error: 'Zu viele Anfragen – bitte in ein paar Minuten nochmals.', grund: 'gebremst' });
    }
    const ip = absenderIp(req);
    try {
      await tabellen();
      if ((await pool.query('SELECT 1 FROM app_zugang_sperren WHERE eltern_key = $1 AND app = $2',
        [sperrKey(von.eltern, email), p.paket])).rowCount) {
        return res.status(403).json({ error: 'Der Zugang dieser App wurde entzogen – in der Rosenweg Anmeldung wieder zulassen.', grund: 'zugang-entzogen' });
      }
      let eltern = null;
      if (von.eltern) {
        // Haupt-Sitzung noch gueltig (authMiddleware hat es eben geprueft; hier fuer Geraet und Ablauf)
        eltern = (await pool.query(`SELECT id, geraet_kennung, geraet_name, plattform, expires_at FROM app_karten_sitzungen
                                     WHERE id = $1 AND revoked_at IS NULL AND expires_at > NOW()`, [von.eltern])).rows[0];
        if (!eltern) return res.status(401).json({ error: 'Anmeldung abgelaufen – bitte neu anmelden.', grund: 'abgelaufen' });
      }
      const kennung = eltern?.geraet_kennung || p.kennung || '0'.repeat(64);
      const appName = ak.anzeigeText(appregister.nachPaket(p.paket)?.name || p.paket, 60);
      const zugang = ak.neuesZugangsToken();
      const bis = new Date(Date.now() + ak.ABGELEITET_MIN * 60 * 1000);
      const laeuftBis = eltern ? new Date(eltern.expires_at) : bis;
      const gruppen = JSON.stringify((req.user.groups || []).map(String));
      // Die Zeile dieser App unter dieser Haupt-Sitzung neu ausstellen (sonst anlegen).
      // Ohne Haupt-Sitzung (Anmeldung mit dem Rosenweg-Konto, eltern = null) je Geraet eine Zeile:
      // sonst teilten sich alle Geraete der Person eine, und jedes Ableiten auf einem Geraet machte
      // das Token des anderen ungueltig (401 mitten im Abgleich; gefunden 21.12.2026, Uhr A37/Xoro).
      const alt = (await pool.query(
        `UPDATE app_karten_sitzungen SET zugang_hash = $1, zugang_bis = $2, expires_at = $3, groups_json = $4,
                last_used_at = NOW(), last_used_ip = $5
          WHERE id = (SELECT id FROM app_karten_sitzungen
                       WHERE art = 'abgeleitet' AND revoked_at IS NULL AND app = $6 AND LOWER(email) = $7
                         AND eltern_id IS NOT DISTINCT FROM $8
                         AND ($8::text IS NOT NULL OR geraet_kennung = $9)
                       ORDER BY created_at DESC LIMIT 1)
          RETURNING id`,
        [ak.hash(zugang), bis, laeuftBis, gruppen, ip, p.paket, email, von.eltern, kennung])).rows[0];
      let id = alt?.id;
      if (!id) {
        id = ak.neueSitzungsId();
        await pool.query(`INSERT INTO app_karten_sitzungen
            (id, user_id, email, name, app, app_name, geraet_kennung, geraet_name, plattform, schluessel, groups_json,
             created_ip, expires_at, art, eltern_id, zugang_hash, zugang_bis, last_used_at, last_used_ip)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'',$10,$11,$12,'abgeleitet',$13,$14,$15,NOW(),$11)`,
          [id, userId, email, ak.anzeigeText(req.user.name || email, 80), p.paket, appName, kennung,
           eltern?.geraet_name || null, eltern?.plattform || null, gruppen, ip, laeuftBis, von.eltern, ak.hash(zugang), bis]);
        if (Math.random() < AUFRAEUMEN_ANTEIL) {
          pool.query("DELETE FROM app_karten_sitzungen WHERE art = 'abgeleitet' AND expires_at < NOW() - INTERVAL '1 day'").catch(() => {});
        }
      }
      res.json({ ok: true, sitzung: id, app: p.paket, zugang, zugang_bis: bis.toISOString(),
        expires_in: ak.ABGELEITET_MIN * 60, name: req.user.name, email });
    } catch (e) {
      console.error('[app-karte] ableiten:', e.message);
      res.status(500).json({ error: 'Ableiten fehlgeschlagen' });
    }
  });

  // Zugang einer App entziehen (die Begleit-App, Liste "Apps auf diesem Handy"): wirkt nach hoechstens
  // ABGELEITET_MIN Minuten (Ablauf des Kind-Tokens) und leitet nichts Neues mehr ab, bis die Person es erlaubt.
  app.post('/api/apps/sitzung/zugang-entziehen', authMiddleware, async (req, res) => {
    const von = ak.ableitenErlaubtVon(req);
    if (!von.ok) return res.status(von.status).json({ error: von.fehler, grund: von.grund });
    const paket = String(req.body?.app || '').toLowerCase();
    if (!/^ch\.rosenweg4303\.[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,4}$/.test(paket)) return res.status(400).json({ error: 'App fehlt oder ist ungültig' });
    try {
      await tabellen();
      await zugangSperren(sperrKey(von.eltern, req.user.email), paket, req.user.email, req.user.email);
      const r = von.eltern
        ? await widerrufen("art = 'abgeleitet' AND eltern_id = $1 AND app = $2", [von.eltern, paket], req.user.email, 'zugang entzogen (Begleit-App)')
        : await widerrufen("art = 'abgeleitet' AND eltern_id IS NULL AND LOWER(email) = $1 AND app = $2",
          [String(req.user.email || '').toLowerCase(), paket], req.user.email, 'zugang entzogen (Begleit-App)');
      res.json({ ok: true, entzogen: r.length });
    } catch (e) {
      console.error('[app-karte] zugang entziehen:', e.message);
      res.status(500).json({ error: 'Entziehen fehlgeschlagen' });
    }
  });

  // Zugang einer App wieder zulassen (Begleit-App, Liste "Apps auf diesem Handy"): hebt die Sperre auf.
  app.post('/api/apps/sitzung/zugang-zulassen', authMiddleware, async (req, res) => {
    const von = ak.ableitenErlaubtVon(req);
    if (!von.ok) return res.status(von.status).json({ error: von.fehler, grund: von.grund });
    const paket = String(req.body?.app || '').toLowerCase();
    if (!/^ch\.rosenweg4303\.[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,4}$/.test(paket)) return res.status(400).json({ error: 'App fehlt oder ist ungültig' });
    try {
      await tabellen();
      const n = await zugangZulassen(sperrKey(von.eltern, req.user.email), paket);
      res.json({ ok: true, zugelassen: n });
    } catch (e) {
      console.error('[app-karte] zugang zulassen:', e.message);
      res.status(500).json({ error: 'Zulassen fehlgeschlagen' });
    }
  });

  // ── Übersicht im Portal und in Rosenweg Zutritt: eigene; Technik/Präsident mit ?alle=1 alle ──
  // Entscheid Stefan 27.11.2026 ("Karte = volle Rechte"): auch mit einer Karten-, QR- oder
  // Handy-Sitzung und am geteilten Telefon ansehen und abmelden — protokolliert. Ansehen mit der
  // Karte steht im Kartenprotokoll (admin-mit-karte), Abmelden zusätzlich in der Quittung an die
  // Person (lib/kartenadmin.js). Zugangstoken (PAT) bleiben draussen: ein Token für Skripte soll
  // keine Anmeldungen abräumen.
  const kontoOderKarte = (req, res, next) => {
    if (req.pat) return res.status(403).json({ error: 'Mit einem Zugangstoken nicht möglich — bitte mit dem Rosenweg-Konto oder der Karte anmelden' });
    kartenAdmin.vermerken(req, res);   // nur mit der Karte und nur schreibend
    next();
  };
  const ansehenVermerken = (req, alle) => {
    if (!istKartenSitzung(req)) return;
    const k = req.appKarte || {};
    kartenProtokollieren('admin-mit-karte', {
      displayId: k.karte || null, email: req.user?.email, name: req.user?.name,
      durch: `${req.auth?.art || 'karte'}:${k.id || (req.anlage ? 'anlage:' + req.anlage.ext : '')}`, erfolg: true,
      detail: `Anmeldungen der Apps angesehen (${alle ? 'alle' : 'eigene'}) · GET /api/apps/sitzungen`,
    }).catch?.(() => {});
  };
  const spalten = `id, email, name, app, app_name, geraet_name, plattform, LEFT(geraet_kennung, 8) AS geraet, geraet_kennung,
                   karte_anzeige, art, herkunft, eltern_id, created_at, created_ip, last_used_at, last_used_ip, expires_at,
                   revoked_at, revoked_by, revoked_reason`;
  app.get('/api/apps/sitzungen', authMiddleware, kontoOderKarte, async (req, res) => {
    try {
      await tabellen();
      const alle = req.query.alle === '1' && ak.istTechnikOderPraesident(req.user.groups);
      const auchAlte = req.query.alte === '1';
      const r = await pool.query(
        `SELECT ${spalten} FROM app_karten_sitzungen
          WHERE ($1::boolean OR LOWER(email) = LOWER($2))
            AND ($3::boolean OR (revoked_at IS NULL AND expires_at > NOW()))
          ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 500`,
        [alle, req.user.email || '', auchAlte]);
      // Gruppenschluessel je Person statt Kennung (lib/geraet-gruppe.js): legt im Browser die Apps
      // desselben Handys zusammen (mit Telefon und Messenger); die volle Kennung geht nicht hinaus.
      const sitzungen = r.rows.map(({ geraet_kennung: k, ...s }) => ({ ...s, geraet_gruppe: gg.gruppe(s.email, k) }));
      ansehenVermerken(req, alle);
      res.json({ sitzungen, alle, max_je_person: MAX_SITZUNGEN, laufzeit_tage: LAUFZEIT_TAGE });
    } catch (e) {
      console.error('[app-karte] liste:', e.message);
      res.status(500).json({ error: 'Abfrage fehlgeschlagen' });
    }
  });

  app.delete('/api/apps/sitzungen/:id', authMiddleware, kontoOderKarte, async (req, res) => {
    const id = String(req.params.id || '');
    if (!ak.SITZUNG_RE.test(id)) return res.status(400).json({ error: 'Ungültige Sitzung' });
    try {
      await tabellen();
      const technik = ak.istTechnikOderPraesident(req.user.groups);
      const r = technik
        ? await widerrufen('id = $1', [id], req.user.email, 'widerrufen (Technik)')
        : await widerrufen('id = $1 AND LOWER(email) = LOWER($2)', [id, req.user.email || ''], req.user.email, 'abgemeldet im Portal');
      if (!r.length) return res.status(404).json({ error: 'Sitzung nicht gefunden' });
      await kartenProtokollieren('app-abmeldung', { email: r[0].email, durch: req.user.email, erfolg: true,
        detail: `${r[0].app_name} auf ${r[0].geraet_name} (${id})${technik ? ' durch Technik' : ''}` });
      res.json({ ok: true });
    } catch (e) {
      console.error('[app-karte] widerrufen:', e.message);
      res.status(500).json({ error: 'Widerrufen fehlgeschlagen' });
    }
  });

  // Zugang einer einzelnen App unter einer Haupt-Sitzung entziehen (Portal /smartphones, Technik):
  // alle Kind-Token dieser App unter der Haupt-Sitzung :id. Die Person darf es fuer die eigene, Technik fuer jede.
  async function elternPruefen(req, res) {
    const id = String(req.params.id || '');
    const paket = String(req.params.app || '').toLowerCase();
    if (!ak.SITZUNG_RE.test(id)) { res.status(400).json({ error: 'Ungültige Sitzung' }); return null; }
    if (!/^ch\.rosenweg4303\.[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,4}$/.test(paket)) { res.status(400).json({ error: 'Ungültige App' }); return null; }
    await tabellen();
    const technik = ak.istTechnikOderPraesident(req.user.groups);
    const e = (await pool.query("SELECT email FROM app_karten_sitzungen WHERE id = $1 AND art <> 'abgeleitet'", [id])).rows[0];
    if (!e || (!technik && String(e.email).toLowerCase() !== String(req.user.email || '').toLowerCase())) {
      res.status(404).json({ error: 'Sitzung nicht gefunden' }); return null;
    }
    return { id, paket, technik, email: e.email };
  }

  // Zugang einer einzelnen App unter einer Haupt-Sitzung entziehen (Portal /smartphones, Technik): Sperre setzen
  // und alle Kind-Token dieser App unter der Haupt-Sitzung :id abmelden. Die Person darf es fuer die eigene, Technik fuer jede.
  app.delete('/api/apps/sitzungen/:id/apps/:app', authMiddleware, kontoOderKarte, async (req, res) => {
    try {
      const z = await elternPruefen(req, res);
      if (!z) return;
      await zugangSperren(z.id, z.paket, z.email, req.user.email);
      const r = await widerrufen("art = 'abgeleitet' AND eltern_id = $1 AND app = $2", [z.id, z.paket], req.user.email,
        z.technik ? 'zugang entzogen (Technik)' : 'zugang entzogen im Portal');
      await kartenProtokollieren('app-abmeldung', { email: z.email, durch: req.user.email, erfolg: true,
        detail: `Zugang ${z.paket} unter ${z.id} entzogen und gesperrt${z.technik ? ' durch Technik' : ''}` });
      res.json({ ok: true, entzogen: r.length, gesperrt: true });
    } catch (e) {
      console.error('[app-karte] zugang entziehen (Portal):', e.message);
      res.status(500).json({ error: 'Entziehen fehlgeschlagen' });
    }
  });

  // Wieder zulassen (Portal): hebt die Sperre auf; die App bekommt beim naechsten Mal wieder ein Token.
  app.post('/api/apps/sitzungen/:id/apps/:app/zulassen', authMiddleware, kontoOderKarte, async (req, res) => {
    try {
      const z = await elternPruefen(req, res);
      if (!z) return;
      const n = await zugangZulassen(z.id, z.paket);
      await kartenProtokollieren('app-abmeldung', { email: z.email, durch: req.user.email, erfolg: true,
        detail: `Zugang ${z.paket} unter ${z.id} wieder zugelassen${z.technik ? ' durch Technik' : ''}` });
      res.json({ ok: true, zugelassen: n });
    } catch (e) {
      console.error('[app-karte] zugang zulassen (Portal):', e.message);
      res.status(500).json({ error: 'Zulassen fehlgeschlagen' });
    }
  });

  // Alle Karten-Sitzungen einer Person (Karte verloren, Konto gesperrt) — Technik.
  app.post('/api/apps/sitzungen/alle-abmelden', authMiddleware, kontoOderKarte, async (req, res) => {
    const technik = ak.istTechnikOderPraesident(req.user.groups);
    const email = String(req.body?.email || '').toLowerCase().trim();
    const ziel = technik && email ? email : String(req.user.email || '').toLowerCase();
    try {
      await tabellen();
      const r = await widerrufen('LOWER(email) = $1', [ziel], req.user.email,
        ziel === String(req.user.email || '').toLowerCase() ? 'alle abgemeldet (selbst)' : 'alle abgemeldet (Technik)');
      await kartenProtokollieren('app-abmeldung', { email: ziel, durch: req.user.email, erfolg: true, detail: `alle (${r.length})` });
      res.json({ ok: true, abgemeldet: r.length });
    } catch (e) {
      console.error('[app-karte] alle abmelden:', e.message);
      res.status(500).json({ error: 'Abmelden fehlgeschlagen' });
    }
  });

  return { tabellen, karteEntzogen, sperrenAufraeumen };
}

/**
 * Für authMiddleware: Zugangs-Token einer Karten-Sitzung -> req.user (wie ein
 * App-Token) oder null. Rolle aus den Gruppen der letzten Kartenprüfung.
 */
/**
 * anfrage { methode, pfad }: PFLICHT fuer ein Kind-Token (art 'abgeleitet'). Die Pruefung gegen app_pfade
 * (lib/apppfade.js) steht hier, an der einen Stelle, die jeder Nutzer von rw_app_-Tokens aufruft
 * (authMiddleware, app-tunnel). Ohne anfrage wird ein Kind-Token nicht angenommen (null); ausserhalb des
 * Geltungsbereichs kommt { gesperrt: 'app-pfade' } zurueck (Aufrufer antwortet 403).
 * Ein Kind-Token ist nie Admin (Rolle bewohner, Gruppen technik/praesident entfernt).
 */
async function karteZugangPruefen(pool, token, ip, anfrage = null) {
  if (!token.startsWith(ak.TOKEN_PRAEFIX) || token.length > 100) return null;
  let r;
  try {
    r = await pool.query(
      `SELECT s.id, s.app, s.art, s.groups_json, s.app_name, s.geraet_name, s.karte_anzeige, s.access_karten_token, s.access_user_id,
              s.herkunft_karte, s.herkunft_karte_token, s.herkunft_karte_besitzer, s.eltern_id, u.id AS user_id, u.email, u.name, u.wohnung, u.stweg
         FROM app_karten_sitzungen s JOIN users u ON u.id = s.user_id
         LEFT JOIN app_karten_sitzungen e ON e.id = s.eltern_id
        WHERE s.zugang_hash = $1 AND s.revoked_at IS NULL AND s.zugang_bis > NOW() AND s.expires_at > NOW()
          AND COALESCE(u.active, true)
          AND (s.eltern_id IS NULL OR (e.id IS NOT NULL AND e.revoked_at IS NULL AND e.expires_at > NOW()))`, [ak.hash(token)]);
  } catch (e) {
    if (/does not exist/.test(e.message)) return null;   // Tabelle noch nie angelegt
    throw e;
  }
  const z = r.rows[0];
  if (!z) return null;
  // (Der letzte Teil der Abfrage: ein Kind-Token, art 'abgeleitet', gilt nur, solange seine Haupt-Sitzung gilt —
  // Kaskade, auch wenn ein Widerruf sie nicht ausdruecklich mitgenommen hat.)
  let groups = [];
  try { groups = JSON.parse(z.groups_json || '[]').map(String); } catch {}
  const kind = z.art === 'abgeleitet';
  if (kind) {
    if (!anfrage || !apppfade.erlaubt(z.app, anfrage.methode, anfrage.pfad)) {
      return anfrage ? { gesperrt: 'app-pfade' } : null;
    }
    // Admin-Gruppen nur fuer Pakete aus APP_ADMIN (lib/apppfade.js, Entscheid 20.12.2026)
    if (!apppfade.adminErlaubt(z.app)) groups = groups.filter(g => !['technik', 'präsident', 'praesident'].includes(g.toLowerCase()));
  }
  const kindAdmin = kind && apppfade.adminErlaubt(z.app);
  const role = (!kind || kindAdmin) && ak.istTechnikOderPraesident(groups) ? 'admin' : 'bewohner';
  pool.query('UPDATE app_karten_sitzungen SET last_used_at = NOW(), last_used_ip = $2 WHERE id = $1', [z.id, ip]).catch(() => {});
  return {
    user: {
      id: z.user_id, user_id: z.user_id, email: z.email, name: z.name, wohnung: z.wohnung, stweg: z.stweg,
      role, isAdmin: role === 'admin', groups, auth_source: z.art === 'qr' ? 'app-qr' : z.art === 'handy' ? 'app-handy' : z.art === 'abgeleitet' ? 'app-abgeleitet' : 'karte', auth_client: 'rosenweg-apps',
    },
    sitzung: { id: z.id, app: z.app, art: z.art || 'karte', eltern_id: z.eltern_id || null, app_name: z.app_name || '', geraet: z.geraet_name || '', karte: z.karte_anzeige || '',
      // nur intern (Herkunft eines Anmelde-QR, karteEntzogen); geht nie in eine Antwort
      karte_token: z.access_karten_token || null, karte_besitzer: z.access_user_id || null,
      herkunft_karte: z.herkunft_karte || null, herkunft_karte_token: z.herkunft_karte_token || null,
      herkunft_karte_besitzer: z.herkunft_karte_besitzer || null },
  };
}

module.exports = { appKarteRoutes, karteZugangPruefen };
