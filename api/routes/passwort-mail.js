// ═══════════════════════════════════════════════════════════════════
// MAIL-HINWEIS DES PASSWORT-MANAGERS (rosenweg-passwort, Etappe «Mail-Hinweis»)
// Doku: docs/api.md 2.5 und docs/email.md «Mail-Hinweis des Passwort-Managers»
//
//   POST /api/intern/passwort/mail-hinweis
//        Authorization: Bearer <PASSWORT_MAIL_TOKEN>
//        Body {an, hinweise:[{art, person}], erinnerung?}
//
// Der Passwort-Server (passwort.rosenweg4303.ch) hat keine SMTP-Zugangsdaten.
// Er meldet hier «bei dir wartet eine Bestätigung», die API schreibt und
// sendet die Mail selbst (loggedSendMail, Gateway noreply):
//  - Text fest in dieser Datei; aus dem Body kommen nur die Art (feste Liste)
//    und der Name der Person (gesäubert). Nie Prüfcodes, Tresornamen, Links.
//  - Empfänger nur aktive Personen der Haupt-API (users, aus authentik
//    abgeglichen) in einer der Admin-Gruppen (PASSWORT_MAIL_GRUPPEN).
//  - Grenzen: je Empfänger und insgesamt (unten), Body höchstens 16 KB.
// Ein gestohlenes Token kann damit höchstens diese feste Mail an die Admins
// schicken. Token und Body werden nie geloggt.
// ═══════════════════════════════════════════════════════════════════
const express = require('express');
const { pool } = require('../lib/db');
const { geheimnisGleich } = require('../lib/utils');
const { loggedSendMail, MAIL_FROM } = require('../lib/mail');

const LINK = 'https://passwort.rosenweg4303.ch';
const MAX_BODY = '16kb';
const MAX_HINWEISE = 20;
// Grenzen (gleitendes Fenster, im Speicher): der Passwort-Server sendet höchstens
// eine Mail je Bestätigung beim Entstehen und drei Erinnerungen; das hier ist der Deckel.
const JE_EMPFAENGER = { anzahl: 10, ms: 24 * 3600 * 1000 };
const INSGESAMT = { anzahl: 40, ms: 3600 * 1000 };

const ARTEN = {
  dienst_neu: 'Der Tresor-Dienst hat sich neu angemeldet',
  dienst_ersetzt: 'Der Tresor-Dienst wurde neu eingerichtet (neuer Schlüssel)',
  neues_mitglied: 'Neues Mitglied in einem verwalteten Tresor',
  schluessel_geaendert: 'Geänderter Schlüssel einer Person',
  bestaetigung: 'Bestätigung angefragt',
};

function gruppenLesen(roh = process.env.PASSWORT_MAIL_GRUPPEN) {
  return String(roh === undefined ? 'technik,präsident,praesident' : roh)
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function bearer(req) {
  const h = String(req.headers.authorization || '');
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

// Vor dem Body-Parser: ohne gültiges Token wird nichts eingelesen.
function tokenPruefen(req, res, next) {
  const soll = process.env.PASSWORT_MAIL_TOKEN || '';
  if (soll.length < 32) return res.status(503).json({ error: 'PASSWORT_MAIL_TOKEN nicht gesetzt' });
  if (!geheimnisGleich(bearer(req), soll)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// Name der Person: nur Buchstaben, Leerzeichen, Bindestrich, Apostroph – so
// kann niemand über den Namen einen Link oder Text in die Mail schmuggeln.
function personSaeubern(wert) {
  if (typeof wert !== 'string') return '';
  return wert.normalize('NFC').replace(/[^\p{L}\p{M} '’-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
}

const EMAIL = /^[^\s@<>,;"]{1,64}@[^\s@<>,;"]{1,190}\.[^\s@<>,;"]{2,}$/;

/** Body prüfen → { an, hinweise, erinnerung } oder { status, fehler }. */
function bodyPruefen(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { status: 400, fehler: 'Body fehlt' };
  for (const k of Object.keys(b)) if (!['an', 'hinweise', 'erinnerung'].includes(k)) return { status: 400, fehler: 'unbekanntes Feld im Body' };
  if (typeof b.an !== 'string' || b.an.length > 254 || !EMAIL.test(b.an.trim())) return { status: 400, fehler: 'an ungültig' };
  if (b.erinnerung !== undefined && typeof b.erinnerung !== 'boolean') return { status: 400, fehler: 'erinnerung ungültig' };
  if (!Array.isArray(b.hinweise) || !b.hinweise.length) return { status: 400, fehler: 'hinweise fehlt' };
  if (b.hinweise.length > MAX_HINWEISE) return { status: 413, fehler: `höchstens ${MAX_HINWEISE} Hinweise` };
  const hinweise = [];
  for (const h of b.hinweise) {
    if (!h || typeof h !== 'object' || Array.isArray(h)) return { status: 400, fehler: 'hinweis ungültig' };
    for (const k of Object.keys(h)) if (k !== 'art' && k !== 'person') return { status: 400, fehler: 'unbekanntes Feld im Hinweis' };
    if (typeof h.art !== 'string' || !Object.hasOwn(ARTEN, h.art)) return { status: 400, fehler: 'art ungültig' };
    if (h.person !== undefined && (typeof h.person !== 'string' || h.person.length > 200)) return { status: 400, fehler: 'person ungültig' };
    hinweise.push({ art: h.art, person: personSaeubern(h.person) });
  }
  return { an: b.an.trim().toLowerCase(), hinweise, erinnerung: b.erinnerung === true };
}

/** Betreff und Text der Mail – fest, ohne Geheimnisse. */
function mailText({ hinweise, erinnerung }) {
  const n = hinweise.length;
  const kern = n === 1 ? 'Im Passwort-Manager wartet eine Bestätigung' : `Im Passwort-Manager warten ${n} Bestätigungen`;
  const zeilen = hinweise.map((h) => `• ${ARTEN[h.art]}${h.person ? `: ${h.person}` : ''}`);
  const text = [
    'Hallo',
    '',
    `${erinnerung ? 'Zur Erinnerung: ' : ''}${n === 1 ? 'Im Rosenweg-Passwort-Manager wartet eine Bestätigung' : `Im Rosenweg-Passwort-Manager warten ${n} Bestätigungen`} durch eine Admin-Person:`,
    '',
    ...zeilen,
    '',
    `Bitte in der App «Rosenweg Passwort» oder unter ${LINK} unter «Bestätigungen» prüfen.`,
    'Den Prüfcode und alle Einzelheiten zeigt nur die App – vergleichen Sie ihn mit der Person,',
    'bevor Sie bestätigen. Diese Mail enthält bewusst keine weiteren Angaben.',
    '',
    'Sie bekommen diese Mail, weil Sie Admin des Passwort-Managers sind. Abmelden: in der App',
    'unter Einstellungen → «Mail bei offenen Bestätigungen».',
  ].join('\n');
  return { betreff: `${erinnerung ? 'Erinnerung: ' : ''}${kern}`, text };
}

// ─── Grenzen ────────────────────────────────────────────────────────
const verlauf = { empfaenger: new Map(), alle: [] };

function grenzeOk(an, jetzt = Date.now()) {
  verlauf.alle = verlauf.alle.filter((t) => jetzt - t < INSGESAMT.ms);
  const eigene = (verlauf.empfaenger.get(an) || []).filter((t) => jetzt - t < JE_EMPFAENGER.ms);
  if (eigene.length) verlauf.empfaenger.set(an, eigene); else verlauf.empfaenger.delete(an);
  return verlauf.alle.length < INSGESAMT.anzahl && eigene.length < JE_EMPFAENGER.anzahl;
}

function grenzeZaehlen(an, jetzt = Date.now()) {
  verlauf.alle.push(jetzt);
  verlauf.empfaenger.set(an, [...(verlauf.empfaenger.get(an) || []), jetzt]);
}

// ─── Empfänger ──────────────────────────────────────────────────────
/** Aktive Person der Haupt-API (aus authentik abgeglichen) in einer Admin-Gruppe? */
async function empfaengerErlaubt(an, db = pool) {
  const r = await db.query('SELECT groups_json FROM users WHERE active = true AND LOWER(email) = $1', [an]);
  if (!r.rows.length) return false;
  const gruppen = gruppenLesen();
  if (!gruppen.length) return true;
  return r.rows.some((u) => {
    let g = [];
    try { g = JSON.parse(u.groups_json || '[]'); } catch { g = []; }
    return Array.isArray(g) && g.some((x) => gruppen.includes(String(x).toLowerCase()));
  });
}

// ─── Route ──────────────────────────────────────────────────────────
async function senden(req, res) {
  const p = bodyPruefen(req.body);
  if (p.fehler) return res.status(p.status).json({ error: p.fehler });
  try {
    if (!(await empfaengerErlaubt(p.an))) {
      console.warn('[passwort-mail] Empfänger ist keine aktive Admin-Person – nicht gesendet');
      return res.status(403).json({ error: 'empfaenger_nicht_erlaubt' });
    }
    if (!grenzeOk(p.an)) {
      console.warn('[passwort-mail] Grenze erreicht – nicht gesendet');
      return res.status(429).json({ error: 'grenze' });
    }
    grenzeZaehlen(p.an);
    const { betreff, text } = mailText(p);
    await loggedSendMail({ from: `"Rosenweg Passwort" <${MAIL_FROM}>`, to: p.an, subject: betreff, text },
      p.erinnerung ? 'passwort-hinweis-erinnerung' : 'passwort-hinweis');
    res.json({ ok: true });
  } catch (err) {
    console.error('[passwort-mail] senden:', err.message);
    res.status(502).json({ error: 'senden_fehlgeschlagen' });
  }
}

const router = express.Router();
// Eigener Body-Parser mit eigener Grenze, erst nach dem Token. Deshalb wird der
// Router in server.js vor dem globalen express.json() eingehängt.
router.post('/mail-hinweis', tokenPruefen, express.json({ limit: MAX_BODY }), senden);
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  const status = err.type === 'entity.too.large' ? 413 : (err.status >= 400 && err.status < 500 ? err.status : 400);
  res.status(status).json({ error: status === 413 ? 'Body zu gross' : 'Body ungültig' });
});

module.exports = router;
module.exports.bodyPruefen = bodyPruefen;
module.exports.mailText = mailText;
module.exports.personSaeubern = personSaeubern;
module.exports.empfaengerErlaubt = empfaengerErlaubt;
module.exports.gruppenLesen = gruppenLesen;
module.exports.grenzeOk = grenzeOk;
module.exports.grenzeZaehlen = grenzeZaehlen;
module.exports._verlauf = verlauf;
module.exports.ARTEN = ARTEN;
module.exports.JE_EMPFAENGER = JE_EMPFAENGER;
module.exports.INSGESAMT = INSGESAMT;
