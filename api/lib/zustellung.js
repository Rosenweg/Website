// ═══════════════════════════════════════════════════════════════════
// Zustellung ohne FCM: eigene MQTT-Verbindung der Rosenweg-Apps (Entscheid 09.12.2026)
// ═══════════════════════════════════════════════════════════════════
// Kann FCM nicht zustellen (keine Google-Play-Dienste, kein Token, Netz ohne
// geprüftes Internet aber Rosenweg-Broker erreichbar, Krise), schaltet die App
// selbst auf eine eigene MQTT-Verbindung um (commons-rosenweg Modul zustellung,
// Flutter: rosenweg-basis Zustellung). Damit sie dort dasselbe "geändert, jetzt
// holen" bekommt wie über FCM, schickt die API nach jedem PUT der App-Daten
// zusätzlich eine Nachricht an den Broker:
//
//   Thema    zustellung/<user_id>/<paket>      (z.B. zustellung/42/ch.rosenweg4303.clock)
//   Inhalt   {"art":"app-daten","app":"<paket>","version":<n>}   (wie die FCM-Datennachricht)
//   QoS 1, retained: wer sich später verbindet, sieht den letzten Stand sofort und
//   gleicht ab, wenn die Version neuer ist als seine eigene. Keine persönlichen
//   Inhalte; das auslösende Gerät erkennt die eigene Version und tut nichts.
//
// Zugang (POST /api/me/zustellung {app}): ein kurzlebiges Broker-Token wie
// /api/mqtt/token, aber mit Benutzername rwzu-<zufällig> und nur LESEN auf
//   - zustellung/<eigene user_id>/<diese App>
//   - sys/crisis   (Krise, retained; setzt der Messenger)
// (dazu die für alle Angemeldeten offenen heartbeat und display/#). Alles andere
// verweigert der aclcheck (zugriff() unten), auch Energie-Themen der Person.
// Schreiben darf nur die API (Broker-Benutzer collector, braucht zustellung/#).

const crypto = require('crypto');
const ad = require('./app-daten');

const PRAEFIX = 'zustellung';
const KRISE = 'sys/crisis';
const BENUTZER = 'rwzu-';
const LAUFZEIT_S = 12 * 3600;
const LAUFZEIT_KARTE_S = 30 * 60;
const BROKER = process.env.ZUSTELLUNG_MQTT_URL || 'wss://mqtt.rosenweg4303.ch/mqtt';

function thema(userId, app) {
  return `${PRAEFIX}/${Number(userId)}/${String(app).toLowerCase()}`;
}

function istZustellung(username) {
  return String(username || '').startsWith(BENUTZER);
}

/**
 * aclcheck für rwzu-Benutzer: nur lesen (acc 1 read, 4 subscribe), nur das eigene
 * Thema und die Krise. zeile = mqtt_tokens-Zeile ({ zustellung }) oder null.
 */
function zugriff(zeile, topic, acc) {
  const a = Number(acc);
  if (!zeile || !zeile.zustellung) return false;
  if (a !== 1 && a !== 4) return false;
  const t = String(topic || '');
  return t === zeile.zustellung || t === KRISE;
}

function erstelle({ pool, publish = null, log = console }) {
  let schema = null;
  function ensureSchema() {
    if (!schema) {
      schema = pool.query(`ALTER TABLE mqtt_tokens ADD COLUMN IF NOT EXISTS zustellung TEXT`)
        .catch((e) => { schema = null; throw e; });
    }
    return schema;
  }

  /**
   * Nach einem PUT, der etwas geändert hat (art app-daten), oder aus lib/push-melden.js
   * (andere art, version = Zeitstempel): an den Broker (Fehler nur ins Log).
   */
  function melden({ userId, app, version, art = 'app-daten', daten = null }) {
    if (!publish) return false;
    try {
      // daten: ganze Meldung mit Eintraegen (lib/app-daten-push.js), sonst nur der Anstoss
      publish(thema(userId, app), JSON.stringify(daten || { art: String(art), app, version: Number(version) }),
        { qos: 1, retain: true });
      return true;
    } catch (e) {
      log.warn(`[zustellung] senden: ${e.message}`);
      return false;
    }
  }

  /** Token für die App: -> { url, username, password, themen, expires_in } */
  async function zugang({ userId, email, app, karte }) {
    await ensureSchema();
    const username = BENUTZER + crypto.randomBytes(12).toString('hex');
    const password = 'rwmqtt_' + crypto.randomBytes(24).toString('hex');
    const hash = crypto.createHash('sha256').update(password).digest('hex');
    const laufzeitS = karte ? LAUFZEIT_KARTE_S : LAUFZEIT_S;
    const eigenes = thema(userId, app);
    await pool.query(
      `/* zustellung:zugang */ INSERT INTO mqtt_tokens (token_hash, username, email, groups_json, is_technik, expires_at, zustellung)
         VALUES ($1, $2, $3, '[]', false, NOW() + make_interval(secs => $4), $5)`,
      [hash, username, String(email || '').toLowerCase(), laufzeitS, eigenes]);
    pool.query(`DELETE FROM mqtt_tokens WHERE expires_at < NOW() AND token_hash NOT LIKE 'pwlogin:%'`).catch(() => {});
    return { url: BROKER, username, password, themen: [eigenes, KRISE], expires_in: laufzeitS };
  }

  /**
   * mqtt_tokens-Zeile eines rwzu-Benutzers oder null: Token gültig UND die Person gibt es
   * noch und sie ist aktiv (wie mqttUserByUsername; die user_id steht im Thema). Gilt für
   * getuser (Anmeldung am Broker) und aclcheck.
   */
  async function zeile(username) {
    if (!istZustellung(username)) return null;
    await ensureSchema();
    const r = await pool.query(
      `/* zustellung:zeile */ SELECT t.zustellung FROM mqtt_tokens t
         JOIN users u ON u.id = CAST(NULLIF(split_part(t.zustellung, '/', 2), '') AS INTEGER)
        WHERE t.username = $1 AND t.expires_at > NOW() AND t.zustellung LIKE '${PRAEFIX}/%'
          AND u.active IS NOT FALSE
        ORDER BY t.expires_at DESC LIMIT 1`, [String(username)]);
    return r.rows[0] || null;
  }

  /** Person deaktiviert: ihre rwzu-Tokens sofort löschen (go-auth puffert bis 60 s). */
  async function widerrufen(userId) {
    await ensureSchema();
    const r = await pool.query(
      `/* zustellung:widerrufen */ DELETE FROM mqtt_tokens WHERE username LIKE '${BENUTZER}%' AND zustellung LIKE $1`,
      [`${PRAEFIX}/${Number(userId)}/%`]);
    return r.rowCount || 0;
  }

  return { melden, zugang, zeile, widerrufen, ensureSchema };
}

/**
 * POST /api/me/zustellung { app } -> Zugang zum Broker für den Rückfall ohne FCM.
 * Ausweise wie bei den App-Daten (nur die eigene App); Karten-/Anlage-Sitzung 30 min.
 */
function zustellungRoutes(app, { authMiddleware, zustellung }) {
  app.post('/api/me/zustellung', authMiddleware, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const name = String(req.body?.app || '').toLowerCase();
    if (!ad.appGueltig(name)) return res.status(400).json({ error: 'App unbekannt (erwartet ch.rosenweg4303.<name>)' });
    const nein = ad.zugriffVerweigert(req, name);
    if (nein) return res.status(403).json({ error: nein });
    try {
      const karte = req.auth?.stufe === 'karte' || !!req.anlage || !!req.appKarte;
      res.json(await zustellung.zugang({ userId: ad.benutzerId(req), email: req.user.email, app: name, karte }));
    } catch (e) {
      console.error('[zustellung] zugang:', e.message);
      res.status(500).json({ error: 'Interner Fehler' });
    }
  });
}

module.exports = { erstelle, zustellungRoutes, zugriff, thema, istZustellung, PRAEFIX, KRISE, BENUTZER };
