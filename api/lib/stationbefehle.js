// ═══════════════════════════════════════════════════════════════════
// Befehle an den Rosenweg-Agenten anlegen — EIN Weg für alle
//
// Benutzt von routes/stationen-v2.js (POST /api/stations/v2/admin/:id/befehle)
// und vom Ablauf „Sicherung starten“ (routes/sicherungen.js). Hier stehen die
// Prüfungen, damit kein Weg sie umgehen kann: Station da, kein Probebetrieb,
// Befehl und Plattform gültig, höchstens OFFEN_MAX offene Befehle, Eintrag im
// Ereignisprotokoll. Wer Befehle schicken darf, entscheidet darfBefehle():
// nur die Gruppe technik (strenger als Präsident/Admin, Entscheid Stefan 27.11.2026).
// ═══════════════════════════════════════════════════════════════════
const { isTechnik } = require('./groups');
const P = require('./stationprotokoll');

const OFFEN_MAX = 10;

/** Darf diese Person Agent-Befehle schicken (auch indirekt über den Ablauf)? */
const darfBefehle = (user) => isTechnik(user?.groups || []);

/**
 * Befehl anlegen. Rückgabe { code, body }: 201 mit der Befehlszeile, sonst Fehlercode mit { error }.
 * deps: { pool, ereignis(stationId, art, wer, text) }; wen: Name für Protokoll und angelegt_von.
 */
async function befehlAnlegen(deps, stationId, art, parameter, wen) {
  const { pool, ereignis } = deps;
  const { rows: [st] } = await pool.query(
    'SELECT id, agent_protokoll, agent_plattform, agent_modus FROM stations WHERE id = $1 AND revoked_at IS NULL', [stationId]);
  if (!st) return { code: 404, body: { error: 'Station nicht gefunden' } };
  if (st.agent_modus === 'parallel') return { code: 409, body: { error: 'Der neue Agent läuft hier nur zur Probe neben dem alten — Befehle gibt es erst nach der Umstellung' } };
  const plattform = Number(st.agent_protokoll) === P.PROTOKOLL ? st.agent_plattform : null;
  const e = P.befehlPruefen(String(art || ''), parameter, plattform);
  if (e.fehler) return { code: 400, body: { error: e.fehler } };
  const offen = await pool.query(
    'SELECT COUNT(*)::int AS n FROM station_befehle WHERE station_id = $1 AND abgeholt_am IS NULL AND erledigt_am IS NULL', [st.id]);
  if (offen.rows[0].n >= OFFEN_MAX) return { code: 429, body: { error: 'Schon zu viele offene Befehle für diese Station' } };
  const { rows: [b] } = await pool.query(
    `INSERT INTO station_befehle (station_id, art, parameter, angelegt_von, gueltig_bis)
     VALUES ($1, $2, $3::jsonb, $4, NOW() + make_interval(mins => $5))
     RETURNING id, art, parameter, angelegt_von, angelegt_am, gueltig_bis`,
    [st.id, e.wert.art, JSON.stringify(e.wert.parameter), wen, e.wert.minuten]);
  const titel = P.BEFEHLE[e.wert.art].titel;
  const zusatz = e.wert.parameter.text ? `: ${e.wert.parameter.text}` : '';
  await ereignis(st.id, 'befehl-angelegt', wen, `${titel}${zusatz}`);
  console.log(`[stationen-v2] Befehl ${e.wert.art} an '${st.id}' von ${wen}`);
  return { code: 201, body: b };
}

module.exports = { OFFEN_MAX, darfBefehle, befehlAnlegen };
