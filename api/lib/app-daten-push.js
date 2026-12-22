// ═══════════════════════════════════════════════════════════════════
// App-Daten: die Änderung steht in der Meldung (Entscheid Stefan 21.12.2026)
// ═══════════════════════════════════════════════════════════════════
// Vorher sagte die Meldung nur { art, app, version } und das Gerät holte selbst. Ein
// schlafendes Gerät (Doze) kann das nicht: der Push weckt nur die App, ihr Ausweis kommt
// aber von der Begleit-App (Kind-Token, 5 Minuten), die dann kein Netz hat. Folge: Wecker
// kamen nicht an, Schlummern/Ausschalten galt nur auf einem Gerät.
//
// Jetzt trägt die Meldung die Einträge selbst (ganze Wecker, Entscheid «Ganze Wecker»):
//
//   { art: "app-daten", app, version, vorher, person, eintraege: "<JSON-Liste>" }
//
//   eintraege  alles mit Version > vorher, Form wie GET /api/me/app-daten (als Text, weil
//              FCM nur Texte trägt; über den Broker gleich)
//   vorher     ab welcher Version die Liste vollständig ist. Hat das Gerät mindestens
//              diesen Stand, gilt danach [version]; sonst übernimmt es die Einträge und
//              holt den Rest, sobald es Netz hat.
//   person     users.id — ein geteiltes Telefon übernimmt nur, was der angemeldeten Person gehört
//
// FCM: je Gerät ab seinem bestätigten Stand (push_geraete.stand: die Version, die es beim
// letzten PUT bekommen hat). Passt die Liste nicht in eine Nachricht, geht die Meldung
// ohne Einträge (das Gerät holt wie bisher). Broker: nur die Einträge dieser Änderung.
//
// Nachfassen (Stefan: «regelmässig abgleichen vom Server aus»): alle 10 Minuten bekommt
// jedes Gerät, dessen bestätigter Stand hinter dem des Kontos liegt, die Meldung nochmals –
// dreimal im Abstand von 10 Minuten, danach stündlich, höchstens VERSUCHE mal. Ein Gerät
// bestätigt mit seinem nächsten Abgleich (PUT mit push_token); bis dahin ist die
// Wiederholung harmlos (gleiche Einträge, gleiche Prüfsummen).

const ad = require('./app-daten');

const FCM_BYTES = 3600;         // FCM trägt 4096 Bytes Daten; Rest für Schlüssel und Kopf
const BROKER_BYTES = 32 * 1024;
const VERSUCHE = 12;
const RASCH = 3;                // so oft im kurzen Abstand
const RASCH_MIN = 9;
const LANGSAM_MIN = 55;

/** Meldung mit Einträgen, oder ohne (zu gross / nichts zu melden). */
function nutzlast({ app, version, vorher, person, eintraege }, grenze) {
  const kopf = { art: 'app-daten', app, version };
  if (!Array.isArray(eintraege) || !eintraege.length) return kopf;
  const voll = { ...kopf, vorher, person, eintraege: JSON.stringify(eintraege) };
  return Buffer.byteLength(JSON.stringify(voll), 'utf8') <= grenze ? voll : kopf;
}

/**
 * pool; fcm (lib/fcm.js); zustellung (lib/zustellung.js, darf fehlen);
 * lesen(userId, app, seit) -> Zeilen von app_daten mit version > seit;
 * schema() -> beide Tabellen sind da.
 */
function erstelle({ pool, fcm = null, zustellung = null, lesen, schema = async () => {}, log = console }) {
  async function eintraegeSeit(merk, userId, app, seit) {
    const k = `${userId}|${app}|${seit}`;
    if (!merk.has(k)) merk.set(k, lesen(userId, app, seit).then(z => ad.antwortEintraege(z)));
    return merk.get(k);
  }

  /** An ein Gerät senden. -> true, wenn FCM angenommen hat. */
  async function anGeraet(merk, { token, userId, app, stand, version }) {
    const bekannt = stand === null || stand === undefined ? version - 1 : Number(stand);
    const seit = Math.max(0, Math.min(bekannt, version - 1));
    const eintraege = await eintraegeSeit(merk, userId, app, seit);
    const daten = nutzlast({ app, version, vorher: seit, person: userId, eintraege }, FCM_BYTES);
    const a = await fcm.senden(app, { token }, daten);
    if (a.tot) await pool.query(`/* push:tot */ DELETE FROM push_geraete WHERE token = $1`, [token]);
    return !!a.ok;
  }

  /** Nach einem PUT, der etwas geändert hat. -> Anzahl FCM-Nachrichten. Fehler nur ins Log. */
  async function melden({ userId, app, version, ausser = null }) {
    const merk = new Map();
    try {
      if (zustellung) {
        const eintraege = await eintraegeSeit(merk, userId, app, version - 1);
        zustellung.melden({
          userId, app, version,
          daten: nutzlast({ app, version, vorher: version - 1, person: userId, eintraege }, BROKER_BYTES),
        });
      }
    } catch (e) { log.warn(`[app-daten-push] broker: ${e.message}`); }
    if (!fcm || !fcm.aktiv(app)) return 0;
    await schema();
    const r = await pool.query(
      `/* push:ziele-stand */ SELECT token, stand FROM push_geraete
        WHERE user_id = $1 AND app = $2 AND token IS DISTINCT FROM $3`, [userId, app, ausser]);
    let gesendet = 0;
    await Promise.all(r.rows.map(async ({ token, stand }) => {
      try {
        if (await anGeraet(merk, { token, userId, app, stand, version })) gesendet += 1;
      } catch (e) { log.warn(`[app-daten-push] ${app}: ${e.message}`); }
    }));
    // Zaehlung fuers Nachfassen neu beginnen (auch wenn FCM gerade nicht annahm)
    await pool.query(
      `/* push:gemeldet */ UPDATE push_geraete SET gemeldet_um = NOW(), versuche = 1
        WHERE user_id = $1 AND app = $2 AND token IS DISTINCT FROM $3`, [userId, app, ausser])
      .catch(e => log.warn(`[app-daten-push] gemeldet: ${e.message}`));
    return gesendet;
  }

  /** Das Gerät hat mit diesem Abgleich alles bis [version] bekommen. */
  async function standMerken({ userId, app, token, version }) {
    if (typeof token !== 'string' || !token) return 0;
    await schema();
    const r = await pool.query(
      `/* push:stand */ UPDATE push_geraete SET stand = $4, versuche = 0
        WHERE token = $1 AND user_id = $2 AND app = $3`, [token, userId, app, version]);
    return r.rowCount || 0;
  }

  /** Geräte hinter dem Stand ihres Kontos nochmals anstossen. -> Anzahl FCM-Nachrichten. */
  async function nachfassen() {
    if (!fcm) return 0;
    await schema();
    // ::int noetig: in CASE nimmt Postgres Parameter ohne Typ als text, make_interval(mins => text) gibt es nicht
    const r = await pool.query(
      `/* push:faellig */ SELECT g.token, g.user_id, g.app, g.stand, v.version
         FROM push_geraete g
         JOIN (SELECT user_id, app, MAX(version) AS version FROM app_daten GROUP BY user_id, app) v
           ON v.user_id = g.user_id AND v.app = g.app
        WHERE g.stand IS NOT NULL AND g.stand < v.version AND g.versuche < $1::int
          AND (g.gemeldet_um IS NULL OR g.gemeldet_um < NOW() - make_interval(mins =>
                CASE WHEN g.versuche < $2::int THEN $3::int ELSE $4::int END))`,
      [VERSUCHE, RASCH, RASCH_MIN, LANGSAM_MIN]);
    const merk = new Map();
    let gesendet = 0;
    for (const z of r.rows) {
      if (!fcm.aktiv(z.app)) continue;
      try {
        const ok = await anGeraet(merk, {
          token: z.token, userId: Number(z.user_id), app: z.app, stand: z.stand, version: Number(z.version),
        });
        if (ok) gesendet += 1;
        await pool.query(
          `/* push:nachgefasst */ UPDATE push_geraete SET gemeldet_um = NOW(), versuche = versuche + 1
            WHERE token = $1 AND user_id = $2 AND app = $3`, [z.token, z.user_id, z.app]);
      } catch (e) { log.warn(`[app-daten-push] nachfassen ${z.app}: ${e.message}`); }
    }
    return gesendet;
  }

  return { melden, standMerken, nachfassen };
}

module.exports = { erstelle, nutzlast, FCM_BYTES, BROKER_BYTES, VERSUCHE };
