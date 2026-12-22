// ═══════════════════════════════════════════════════════════════════
// Push an alle Rosenweg-Apps: "bei dir gibt es Neues, jetzt abfragen" (Entscheid 10.12.2026)
// ═══════════════════════════════════════════════════════════════════
// rosenweg-basis 0.17.0 (RosenwegPush, docs/push.md) stösst bei jeder Meldung für die
// eigene App sofort die HintergrundAbfrage an. Die Meldung geht auf beiden Wegen
// zugleich hinaus, die App nimmt, was sie gerade hat:
//
//   FCM        Datennachricht an alle angemeldeten Geräte der Person für diese App
//              (routes/push-geraete.js benachrichtigen, lib/fcm.js)
//   eigene     retained an zustellung/<user_id>/<paket> (lib/zustellung.js melden);
//   Verbindung die App merkt sich je Thema die letzte version und stösst nur bei Neuem an
//
// Inhalt immer nur { art, app, version } – nie Titel, Namen, Beträge oder Texte.
// version ist ein Zeitstempel (ms, streng steigend), damit die eigene Verbindung
// alte retained Stände erkennt.
//
// Empfänger: nur Personen, die es betrifft. Die Route gibt sie an:
//   uids    [user_id, ...]
//   emails  ['a@b.ch', ...]          (Kontakte, Melder, Bevollmächtigte – über users.email)
//   wer     (person) => bool|Promise  Rechte-Prüfung je Person, person = { id, email, groups }
//                                     (Gruppen wie bei der Anmeldung). Mit uids/emails: prüft
//                                     nur diese nach; ohne: alle aktiven Personen.
//   alle    true                      alle aktiven Personen (nur für wirklich Öffentliches)
// Inaktive Personen bekommen nie etwas; ohne Angabe niemand.
//
// Fehler beim Senden bleiben hier: melden() lehnt nie ab und wird in den Routen
// ohne await gerufen (die eigentliche Anfrage wartet nicht und scheitert nie daran).
//
// Im Server einmal eingerichtet (server.js: einrichten({...})); die Routen rufen das
// Modul direkt: require('../lib/push-melden').melden({...}). Vorher (Tests, Skripte)
// tut melden() nichts.

const PAKET = /^ch\.rosenweg4303\.[a-z0-9_]{1,40}$/;
const ART = /^[a-z][a-z0-9-]{0,39}$/;

/** App-Kennungen (Paketnamen aus lib/app.dart der Flutter-Apps). */
const APPS = Object.freeze({
  stweg: 'ch.rosenweg4303.stweg',
  zev: 'ch.rosenweg4303.zev',
  energie: 'ch.rosenweg4303.energie',
  reparatur: 'ch.rosenweg4303.reparatur',
  waschkueche: 'ch.rosenweg4303.waschkueche',
  salz: 'ch.rosenweg4303.salz',
  vollmachten: 'ch.rosenweg4303.vollmachten',
  termine: 'ch.rosenweg4303.termine',
  unterlagen: 'ch.rosenweg4303.unterlagen',
  projekte: 'ch.rosenweg4303.projekte',
  mailfreigabe: 'ch.rosenweg4303.mailfreigabe',
  internet: 'ch.rosenweg4303.internet',
  sicherungen: 'ch.rosenweg4303.sicherungen',
  zutritt: 'ch.rosenweg4303.zutritt',
  personen: 'ch.rosenweg4303.personen',
});

function gruppenLesen(json) {
  if (Array.isArray(json)) return json;
  try { const g = JSON.parse(json || '[]'); return Array.isArray(g) ? g : []; } catch { return []; }
}

function erstelle({ pool, fcm = null, benachrichtigen = null, zustellung = null, uhr = Date.now, log = console } = {}) {
  let letzte = 0;
  /** Zeitstempel, streng steigend (zwei Meldungen in derselben ms). */
  function version() {
    letzte = Math.max(uhr(), letzte + 1);
    return letzte;
  }

  /** Empfänger auflösen -> [user_id] (aktiv, ohne Doppelte). */
  async function empfaenger({ uids, emails, wer, alle }) {
    const zahlen = [...new Set((uids || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
    const adressen = [...new Set((emails || []).map(e => String(e || '').trim().toLowerCase()).filter(e => e.includes('@')))];
    const pruefen = typeof wer === 'function';
    let zeilen = [];
    if (uids || emails) {
      // Genannte Personen (wer prüft dann nur noch nach)
      if (!zahlen.length && !adressen.length) return [];
      zeilen = (await pool.query(
        `/* push-melden:genannt */ SELECT id, email, groups_json FROM users
          WHERE (id = ANY($1::int[]) OR LOWER(email) = ANY($2::text[])) AND active IS NOT FALSE`, [zahlen, adressen])).rows;
    } else if (alle || pruefen) {
      zeilen = (await pool.query(
        `/* push-melden:alle */ SELECT id, email, groups_json FROM users WHERE active IS NOT FALSE`)).rows;
    }
    const ids = new Set();
    for (const z of zeilen) {
      if (!pruefen) { ids.add(Number(z.id)); continue; }
      try {
        if (await wer({ id: Number(z.id), email: String(z.email || '').toLowerCase(), groups: gruppenLesen(z.groups_json) })) ids.add(Number(z.id));
      } catch (e) {
        log.warn(`[push-melden] Prüfung: ${e.message}`);
      }
    }
    return [...ids];
  }

  /**
   * Meldung "Neues in <art>" an die Empfänger für eine App. Lehnt nie ab.
   * -> { personen, fcm, mqtt }  (Anzahl; zum Testen und fürs Log)
   */
  async function melden({ uids, emails, wer, alle = false, app, art, version: v } = {}) {
    const aus = { personen: 0, fcm: 0, mqtt: 0 };
    try {
      if (!PAKET.test(String(app || ''))) throw new Error(`App-Kennung ungültig: ${app}`);
      if (!ART.test(String(art || ''))) throw new Error(`Art ungültig: ${art}`);
      const ids = await empfaenger({ uids, emails, wer, alle });
      aus.personen = ids.length;
      if (!ids.length) return aus;
      const ver = Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : version();
      const daten = { art, app, version: ver };
      await Promise.all(ids.map(async (userId) => {
        try {
          if (zustellung && zustellung.melden({ userId, app, version: ver, art })) aus.mqtt += 1;
        } catch (e) { log.warn(`[push-melden] ${app}/${art} mqtt: ${e.message}`); }
        try {
          if (benachrichtigen && fcm) {
            const n = Number(await benachrichtigen({ pool, fcm, userId, app, daten, log })) || 0;
            aus.fcm += n;   // erst nach dem await addieren (sonst geht ein Ergebnis verloren)
          }
        } catch (e) { log.warn(`[push-melden] ${app}/${art} fcm: ${e.message}`); }
      }));
    } catch (e) {
      log.warn(`[push-melden] ${app}/${art}: ${e.message}`);
    }
    return aus;
  }

  return { melden, empfaenger, version };
}

// ─── Gemeinsame Instanz für die Routen ─────────────────────────────
let instanz = null;

/** Einmal im Server: { pool, fcm, benachrichtigen, zustellung }. */
function einrichten(optionen) {
  instanz = erstelle(optionen);
  return instanz;
}

/** Ohne await rufen; tut vor einrichten() nichts. */
function melden(angaben) {
  if (!instanz) return Promise.resolve({ personen: 0, fcm: 0, mqtt: 0 });
  return instanz.melden(angaben).catch(() => ({ personen: 0, fcm: 0, mqtt: 0 }));
}

module.exports = { erstelle, einrichten, melden, APPS, gruppenLesen };
