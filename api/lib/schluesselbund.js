// Schlüssel für den Schlüsselbund (gnome-keyring) der Linux-Stationen, einer je Person.
//
// Warum: Der Schlüsselbund war mit dem Passwort der Anmeldung verschlüsselt. Wer sich mit der
// Rosenweg-Karte anmeldet, tippt keines, und der Schlüsselbund blieb zu (Entscheid Stefan
// 31.12.2026). Die Station holt den Schlüssel nach JEDER Anmeldung mit dem Kerberos-Ticket der
// Person, egal ob Karte oder Passwort. Jede Person bekommt nur ihren eigenen.
//
// In der Datenbank steht er verschlüsselt (AES-256-GCM, gebunden an den Benutzernamen). Der
// Schlüssel dafür wird aus STATION_PERSIST_SECRET abgeleitet, ein eigener Zweck heisst ein
// eigener abgeleiteter Schlüssel. Ein Datenbank-Abzug allein öffnet also nichts.
// STATION_PERSIST_SECRET zu wechseln macht die gespeicherten Schlüssel unlesbar (wie bei
// /persist): die Route antwortet dann 500 und legt NICHT still neue an.
const crypto = require('crypto');

const ZWECK = 'schluesselbund-v1';
const AUFBEWAHRUNG_TAGE = 90;

function hauptschluessel(geheimnis = process.env.STATION_PERSIST_SECRET || '') {
  return geheimnis ? crypto.createHmac('sha256', geheimnis).update(ZWECK).digest() : null;
}

/** Benutzername aus dem geprüften Ticket — oder null, wenn es kein Personenkonto dieser Domäne ist. */
function personAusTicket(k, realm) {
  if (!k || k.ok !== true) return null;
  if (String(k.realm || '').toUpperCase() !== String(realm || '').toUpperCase()) return null;
  const name = String(k.principal || '').toLowerCase();
  // Computerkonten enden auf $, Dienste haben einen Schrägstrich: beide nicht.
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) ? name : null;
}

function verschluesseln(klar, person, haupt) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', haupt, iv);
  c.setAAD(Buffer.from(person));
  const daten = Buffer.concat([c.update(klar, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), daten.toString('base64url')].join('.');
}

function entschluesseln(wert, person, haupt) {
  const [v, iv, tag, daten] = String(wert || '').split('.');
  if (v !== 'v1' || !iv || !tag || !daten) throw new Error('Schlüsselbund-Eintrag unlesbar');
  const t = Buffer.from(tag, 'base64url');
  if (t.length !== 16) throw new Error('Schlüsselbund-Eintrag unlesbar');
  const d = crypto.createDecipheriv('aes-256-gcm', haupt, Buffer.from(iv, 'base64url'));
  d.setAAD(Buffer.from(person));
  d.setAuthTag(t);
  return Buffer.concat([d.update(Buffer.from(daten, 'base64url')), d.final()]).toString('utf8');
}

let schemaBereit = null;
function schema(pool) {
  return (schemaBereit ||= pool.query(`
    CREATE TABLE IF NOT EXISTS station_schluesselbund (
      person TEXT PRIMARY KEY, schluessel TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS station_schluesselbund_abrufe (
      id BIGSERIAL PRIMARY KEY, person TEXT NOT NULL, ip TEXT, neu BOOLEAN NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_ssba_zeit ON station_schluesselbund_abrufe(created_at);
  `).catch((e) => { schemaBereit = null; throw e; }));
}

/** Schlüssel der Person holen, beim ersten Mal anlegen. Jeder Abruf wird vermerkt. */
async function holen(pool, person, ip, haupt = hauptschluessel()) {
  if (!haupt) throw new Error('STATION_PERSIST_SECRET fehlt');
  await schema(pool);
  const neuer = verschluesseln(crypto.randomBytes(32).toString('base64url'), person, haupt);
  // Melden sich zwei Stationen gleichzeitig zum ersten Mal, gewinnt eine; gelesen wird immer,
  // was in der Tabelle steht.
  const ein = await pool.query(
    'INSERT INTO station_schluesselbund (person, schluessel) VALUES ($1, $2) ON CONFLICT (person) DO NOTHING', [person, neuer]);
  const r = await pool.query('SELECT schluessel FROM station_schluesselbund WHERE person = $1', [person]);
  const klar = entschluesseln(r.rows[0]?.schluessel, person, haupt);
  // Erst vermerken, dann herausgeben: ohne Eintrag kein Schlüssel.
  await pool.query('INSERT INTO station_schluesselbund_abrufe (person, ip, neu) VALUES ($1, $2, $3)', [person, ip, ein.rowCount === 1]);
  if (Math.random() < 0.02) {
    pool.query('DELETE FROM station_schluesselbund_abrufe WHERE created_at < NOW() - make_interval(days => $1::int)', [AUFBEWAHRUNG_TAGE]).catch(() => {});
  }
  return klar;
}

module.exports = { hauptschluessel, personAusTicket, verschluesseln, entschluesseln, holen };
