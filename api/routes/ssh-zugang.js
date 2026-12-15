// ═══════════════════════════════════════════════════════════════════
// SSH-ZUGANG — Schluessel im Profil, Hosts, Zugriffsmatrix
//
// Drei Teile:
//   1. Selbstbedienung: Jede Person pflegt ihre oeffentlichen
//      Schluessel selbst — von Hand und/oder aus einem GitHub-Konto.
//      Die beiden Quellen ergaenzen sich.
//   2. Host-Schnittstelle: sshd fragt beim Anmelden ueber
//      AuthorizedKeysCommand hier nach. Der Host nennt dabei seinen
//      Namen und traegt sich damit selbst in die Hostliste ein.
//   3. Zugriffsmatrix: Wer darf auf welchen Host, mit oder ohne
//      passwortloses sudo. Grundregel ist Technik/Praesident ueberall;
//      einzelne Hosts oder Personen lassen sich davon abweichend regeln.
//
// Sicherheitsgrenze: Lesen ist unkritisch, oeffentliche Schluessel sind
// oeffentlich. Kritisch ist das Schreiben — wer einen Schluessel in ein
// Profil legt, bekommt eine Shell, und mit sudo eine Wurzel. Darum
// schreibt hier nur eine per SSO angemeldete Person ihre eigenen
// Schluessel, die Matrix nur Technik/Praesident, und jede Aenderung
// laeuft ueber den Audit-Trigger der Tabellen.
// ═══════════════════════════════════════════════════════════════════
const express = require('express');
const { pool } = require('../lib/db');
const { authMiddleware, requireUserLogin } = require('../middleware/auth');
const kartenAdmin = require('../lib/kartenadmin'); // Admin-Aktionen mit der Karte
const { isTechnik, isPraesident } = require('../lib/groups');
const { schluesselPruefen, alsZeile, githubSchluessel, GITHUB_BENUTZER } = require('../lib/sshkeys');
const { queueWhatsappMessage, resolveTechnikWhatsappGroupId } = require('../lib/whatsapp');
const { geheimnisGleich, fehlerFuerClient } = require('../lib/utils');
const { dienstwachtText } = require('../lib/dienstwacht');
const kerberos = require('../lib/kerberos');
const sitzungRegeln = require('../lib/ssh-sitzung');

const router = express.Router();

const HOST_TOKEN = process.env.SSH_HOST_TOKEN || '';
// Dienstwacht: ein Befund, der innerhalb dieser Zeit wiederkommt, wird nicht nochmals gemeldet.
const WACHT_RUHE_STUNDEN = Number(process.env.DIENSTWACHT_RUHE_STUNDEN || 6);
const WACHT_LISTE_URL = process.env.DIENSTWACHT_LISTE_URL || 'https://isp.rosenweg4303.ch/isp-admin.html#dienstwacht';
const HOSTNAME_MUSTER = /^[a-zA-Z0-9]([a-zA-Z0-9._-]{0,118}[a-zA-Z0-9])?$/;
// Unix-Login. Bewusst eng: Dieser Wert geht in eine Datei, die sudo liest,
// und in einen Dateinamen im Zwischenspeicher auf dem Host. Punkte sind
// erlaubt, weil die Anmeldenamen aus dem Verzeichnis so aussehen
// (stefan.mueller); das fuehrende [a-z_] schliesst '.' und '..' aus, und
// ein Schraegstrich kommt gar nicht erst vor.
const LOGIN_MUSTER = /^[a-z_][a-z0-9._-]{0,31}$/;
// Systemkonten bekommen nie Schluessel aus dem Portal. Waere der
// Benutzername in Authentik aenderbar (oder hiesse jemand dort "root"),
// landete sein Schluessel sonst in root's authorized_keys.
const SYSTEM_LOGINS = new Set(['root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail',
  'news', 'uucp', 'proxy', 'www-data', 'backup', 'list', 'irc', 'gnats', 'nobody', 'sshd',
  'messagebus', 'postgres', 'postfix', 'docker', 'syslog', 'admin', 'administrator', 'operator',
  // Lokale Betriebskonten (Ansible, Workflows, Handarbeit, Image-Standard):
  // ein gleichnamiges Portal-Konto bekaeme sonst deren Shell samt sudo.
  'claude', 'ansible', 'github', 'ubuntu', 'debian', 'pi',
  // Weitere hostspezifische Konten ohne Codeaenderung, kommagetrennt.
  ...String(process.env.SSH_GESPERRTE_LOGINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)]);
function loginErlaubt(login) {
  const l = String(login || '').toLowerCase();
  return LOGIN_MUSTER.test(l) && !SYSTEM_LOGINS.has(l) && !l.startsWith('systemd-') && !l.startsWith('_');
}

// Fehlversuche je Absender (X-Forwarded-For von rechts, ohne eigene Proxys).
// Ein richtiger Token geht immer durch: sshd haengt am AuthorizedKeysCommand,
// eine Sperre fuer alle hinter demselben Proxy sperrte die Technik aus.
// Falsche Tokens bekommen nach 20 Versuchen in 10 Minuten nur noch 429.
const HOST_FEHL_FENSTER_MS = 10 * 60 * 1000;
const hostFehlversuche = new Map();
setInterval(() => {
  const jetzt = Date.now();
  for (const [k, v] of hostFehlversuche) if (!v.some(t => jetzt - t < HOST_FEHL_FENSTER_MS)) hostFehlversuche.delete(k);
}, 10 * 60 * 1000).unref();

function requireHostToken(req, res, next) {
  if (!HOST_TOKEN) return res.status(503).json({ error: 'SSH_HOST_TOKEN nicht gesetzt' });
  const gesendet = String(req.headers['x-host-token'] || '');
  if (geheimnisGleich(gesendet, HOST_TOKEN)) return next();
  // Von rechts den ersten Eintrag, der kein eigener Proxy-Hop ist.
  const kette = [...String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean), req.socket?.remoteAddress || ''];
  const proxyHop = (a) => /^(::ffff:)?(100\.64\.2\.|127\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) || a === '::1';
  let key = kette[0] || 'unbekannt';
  for (let i = kette.length - 1; i >= 0; i -= 1) if (kette[i] && !proxyHop(kette[i])) { key = kette[i]; break; }
  const jetzt = Date.now();
  const liste = [...(hostFehlversuche.get(key) || []).filter(t => jetzt - t < HOST_FEHL_FENSTER_MS), jetzt];
  hostFehlversuche.set(key, liste);
  if (liste.length > 20) {
    if (liste.length === 21) console.warn(`[ssh] Viele falsche Host-Tokens von ${key}`);
    return res.status(429).json({ error: 'Zu viele Fehlversuche' });
  }
  return res.status(403).json({ error: 'forbidden' });
}

function requireTechnik(req, res, next) {
  const groups = req.user?.groups || [];
  if (!isTechnik(groups) && !isPraesident(groups)) return res.status(403).json({ error: 'Nur für Technik oder Präsident' });
  kartenAdmin.vermerken(req, res); // mit der Karte: Protokoll + Quittung (lib/kartenadmin.js)
  next();
}

// 'Präsident' und 'praesident' sind dieselbe Gruppe — in der Matrix
// steht die schriftlose Form, damit ein Vergleich genuegt.
function gruppenNormieren(groups) {
  return (groups || []).map(g => String(g).toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue'));
}

function gruppenVonUser(row) {
  try { return gruppenNormieren(JSON.parse(row.groups_json || '[]')); } catch { return []; }
}

// ─── Host meldet sich an ────────────────────────────────────────────
// Jeder Abruf haelt die Liste aktuell. Ein Host, der seit Monaten nicht
// mehr gefragt hat, faellt dadurch von selbst auf.
async function hostRegistrieren(hostname, adresse) {
  const r = await pool.query(
    `INSERT INTO ssh_hosts (hostname, adresse, abfragen)
     VALUES ($1, $2, 1)
     ON CONFLICT (hostname) DO UPDATE
       SET zuletzt_gesehen = NOW(),
           abfragen = ssh_hosts.abfragen + 1,
           adresse = COALESCE(EXCLUDED.adresse, ssh_hosts.adresse)
     RETURNING id, hostname, aktiv, sitzungsgebunden`,
    [hostname, adresse || null]);
  return r.rows[0];
}

// ─── Zugriff aufloesen ──────────────────────────────────────────────
// Spezifischer schlaegt allgemeiner: Benutzer vor Gruppe, ein einzelner
// Host vor der Regel fuer alle. Findet sich keine Regel, gibt es nichts.
async function zugriffErmitteln(login, host) {
  if (!loginErlaubt(login)) return { erlaubt: false, grund: 'Systemkonto' };
  const u = await pool.query(
    `SELECT id, email, name, username, groups_json, active
       FROM users WHERE LOWER(username) = LOWER($1)`, [login]);
  const user = u.rows[0];
  if (!user || user.active === false) return { erlaubt: false, grund: 'Kein aktiver Benutzer' };
  if (host && host.aktiv === false) return { erlaubt: false, grund: 'Host stillgelegt', user };

  const gruppen = gruppenVonUser(user);

  // Technik ist fest verdrahtet und kommt ueberall hin, mit sudo. Das
  // steht bewusst hier im Code und nicht als Regel in der Matrix: Eine
  // Regel laesst sich ueber die Oberflaeche loeschen, und wer die
  // Technik aus der Matrix wirft, sperrt genau die Leute aus, die den
  // Fehler wieder beheben muessten. Ein Entzug greift fuer sie nicht —
  // das ist der Sinn der Sache, nicht ein Versehen.
  if (isTechnik(gruppen)) {
    return { erlaubt: true, sudo: true, user, regel: { fest: true, subjekt_typ: 'gruppe', subjekt: 'technik', ssh: true, sudo: true } };
  }

  const r = await pool.query(
    `SELECT ssh, sudo, subjekt_typ, subjekt, host_id,
            (CASE WHEN subjekt_typ = 'benutzer' THEN 2 ELSE 0 END)
          + (CASE WHEN host_id IS NOT NULL     THEN 1 ELSE 0 END) AS rang
       FROM ssh_zugriff
      WHERE (host_id IS NULL OR host_id = $1)
        AND ( (subjekt_typ = 'benutzer' AND LOWER(subjekt) = LOWER($2))
           OR (subjekt_typ = 'gruppe'   AND LOWER(subjekt) = ANY($3::text[])) )
      ORDER BY rang DESC
      LIMIT 1`,
    [host ? host.id : null, user.username || '', gruppen]);

  const regel = r.rows[0];
  if (!regel) return { erlaubt: false, grund: 'Keine Regel trifft zu', user };
  if (!regel.ssh) return { erlaubt: false, grund: 'Zugang ausdrücklich entzogen', user, regel };

  // Auf eine Station kommt nur die Technik. Punkt. Sie ist oben bereits
  // durch, hier endet also alles andere — auch wenn die Matrix es
  // erlaubte und die Person gerade davorsitzt.
  //
  // Der Gedanke dahinter: Eine Station ist der Arbeitsplatz eines
  // Menschen, kein Dienst. Wer sich dort anmeldet, will arbeiten und
  // nicht damit rechnen, dass ihm jemand ueber die Schulter schaut.
  // Fernzugriff darauf ist Wartung, und Wartung ist Technik.
  //
  // Die Gegenrichtung bleibt davon unberuehrt: Von der Station aus kommt
  // man mit dem Sitzungsschluessel ueberall hin, wo die Matrix es sagt.
  if (host && host.sitzungsgebunden) {
    return { erlaubt: false, grund: 'Station: Zugriff nur für die Technik', user, regel };
  }

  return { erlaubt: true, sudo: !!regel.sudo, user, regel };
}

// Ein Sitzungsschluessel gilt nur, solange die Sitzung laeuft, die ihn
// hervorgebracht hat. Das steht hier und nicht bloss im Abmeldepfad:
// Eine abgestuerzte Station meldet sich nie ab, und ihr Schluessel waere
// sonst der einzige im System, den niemand je zurueckzieht — genau das
// Gegenteil dessen, wofuer er gemacht ist.
async function schluesselVonUser(userId) {
  const r = await pool.query(
    `SELECT s.id, s.quelle, s.typ, s.blob_b64, s.kommentar, s.fingerprint,
            s.label, s.erstellt_am, s.zuletzt_gesehen, s.sitzung_host, s.nachweis
       FROM ssh_schluessel s
       JOIN users u ON u.id = s.user_id
      WHERE s.user_id = $1
        AND ( s.quelle <> 'sitzung'
              OR ( s.erstellt_am > NOW() - ($3 || ' minutes')::interval
                   AND EXISTS (SELECT 1 FROM ssh_sitzung z
                                WHERE z.host = s.sitzung_host
                                  AND z.login = LOWER(u.username)
                                  AND z.zuletzt_gesehen > NOW() - ($2 || ' minutes')::interval) ) )
      ORDER BY s.quelle, s.erstellt_am`,
    [userId, String(SITZUNG_FRIST_MINUTEN), String(SITZUNG_SCHLUESSEL_MINUTEN)]);
  return r.rows;
}

// ─── GitHub-Abgleich ────────────────────────────────────────────────
// Ersetzt genau die Zeilen mit quelle='github'. Von Hand hinterlegte
// Schluessel bleiben unberuehrt — die beiden Quellen ergaenzen sich.
async function githubAbgleich(userId, benutzer) {
  if (!benutzer) {
    const w = await pool.query(`DELETE FROM ssh_schluessel WHERE user_id = $1 AND quelle = 'github'`, [userId]);
    return { entfernt: w.rowCount, uebernommen: 0 };
  }
  const keys = await githubSchluessel(benutzer);
  const behalten = [];
  let uebernommen = 0;
  for (const k of keys) {
    behalten.push(k.fingerprint);
    // Liegt derselbe Schluessel schon von Hand vor, bleibt er 'manuell'
    // — sonst wuerde ein Abgleich ihn stillschweigend uebernehmen und
    // beim Entfernen des GitHub-Kontos mitloeschen.
    const r = await pool.query(
      `INSERT INTO ssh_schluessel (user_id, quelle, typ, blob_b64, kommentar, fingerprint, label)
       VALUES ($1, 'github', $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, fingerprint) DO NOTHING`,
      [userId, k.typ, k.blobB64, k.kommentar || null, k.fingerprint, `GitHub: ${benutzer}`]);
    uebernommen += r.rowCount;
  }
  const w = await pool.query(
    `DELETE FROM ssh_schluessel
      WHERE user_id = $1 AND quelle = 'github' AND NOT (fingerprint = ANY($2::text[]))`,
    [userId, behalten]);
  return { entfernt: w.rowCount, uebernommen, gefunden: keys.length };
}

// Nur die eigenen Meldungen aus githubSchluessel an den Client geben;
// DB-/Netzfehler bleiben im Log (Fehlertexte verraten sonst Interna).
function githubFehlerText(err) {
  const m = String(err?.message || '');
  if (/^(Ungültiger GitHub-Benutzername$|GitHub-Konto "|GitHub antwortete mit \d+$|Antwort von GitHub unplausibel gross$)/.test(m)) return m;
  return fehlerFuerClient(err, 'GitHub-Abgleich fehlgeschlagen');
}

// Periodischer Lauf. Ein Fehler bei einer Person darf die uebrigen
// nicht aufhalten — GitHub ist erreichbar oder eben nicht.
async function githubAbgleichAlle() {
  const r = await pool.query(
    `SELECT id, github_benutzer FROM users WHERE github_benutzer IS NOT NULL AND active = true`);
  let ok = 0, fehler = 0;
  for (const u of r.rows) {
    try { await githubAbgleich(u.id, u.github_benutzer); ok++; }
    catch (e) { fehler++; console.warn(`[ssh] GitHub-Abgleich für User ${u.id} fehlgeschlagen:`, e.message); }
  }
  if (ok || fehler) console.log(`[ssh] GitHub-Abgleich: ${ok} erfolgreich, ${fehler} fehlgeschlagen`);
  return { ok, fehler };
}

// ════════════════════════════════════════════════════════════════════
// 1. Selbstbedienung im Profil
// ════════════════════════════════════════════════════════════════════

// GET /api/ssh/me — eigene Schluessel und wo man damit hinkommt
router.get('/me', authMiddleware, requireUserLogin, async (req, res) => {
  try {
    const u = await pool.query(
      `SELECT id, username, github_benutzer, groups_json FROM users WHERE id = $1`, [req.user.id]);
    const user = u.rows[0];
    if (!user) return res.status(404).json({ error: 'Benutzer nicht gefunden' });

    const hosts = await pool.query(
      `SELECT id, hostname, adresse, zuletzt_gesehen, aktiv FROM ssh_hosts ORDER BY hostname`);
    const erreichbar = [];
    for (const h of hosts.rows) {
      const z = await zugriffErmitteln(user.username, h);
      if (z.erlaubt) erreichbar.push({ hostname: h.hostname, sudo: z.sudo, zuletzt_gesehen: h.zuletzt_gesehen });
    }

    res.json({
      username: user.username,
      github_benutzer: user.github_benutzer,
      schluessel: await schluesselVonUser(user.id),
      hosts: erreichbar,
      hinweis: user.username ? null : 'Ohne Benutzernamen im Konto lässt sich kein Systemzugang zuordnen.',
    });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// POST /api/ssh/me/schluessel — einen Schluessel von Hand hinterlegen
router.post('/me/schluessel', authMiddleware, kartenAdmin.bestaetigungVerlangen, requireUserLogin, async (req, res) => {
  try {
    const { pubkey, label } = req.body || {};
    let k;
    try { k = schluesselPruefen(pubkey); }
    catch (e) { return res.status(400).json({ error: e.message }); }

    const r = await pool.query(
      `INSERT INTO ssh_schluessel (user_id, quelle, typ, blob_b64, kommentar, fingerprint, label)
       VALUES ($1, 'manuell', $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, fingerprint) DO NOTHING
       RETURNING id, quelle, typ, kommentar, fingerprint, label, erstellt_am`,
      [req.user.id, k.typ, k.blobB64, k.kommentar || null, k.fingerprint,
       (label || k.kommentar || 'Schlüssel').slice(0, 100)]);
    if (!r.rows.length) return res.status(409).json({ error: 'Dieser Schlüssel ist bereits hinterlegt' });
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// DELETE /api/ssh/me/schluessel/:id
router.delete('/me/schluessel/:id', authMiddleware, requireUserLogin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Ungültige ID' });
    const r = await pool.query(
      `DELETE FROM ssh_schluessel WHERE id = $1 AND user_id = $2 RETURNING id, quelle`, [id, req.user.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Nicht gefunden' });
    // Ein GitHub-Schluessel kommt beim naechsten Abgleich wieder — das
    // ist kein Fehler, sondern der Sinn der Quelle. Sagen wir es aber.
    res.json({ ok: true, wiederkehrend: r.rows[0].quelle === 'github' });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// PUT /api/ssh/me/github  { benutzer: 'name' | null }
router.put('/me/github', authMiddleware, kartenAdmin.bestaetigungVerlangen, requireUserLogin, async (req, res) => {
  try {
    const roh = req.body?.benutzer;
    const benutzer = roh === null || roh === '' ? null : String(roh).trim();
    if (benutzer !== null && !GITHUB_BENUTZER.test(benutzer)) {
      return res.status(400).json({ error: 'Ungültiger GitHub-Benutzername' });
    }
    let ergebnis;
    try { ergebnis = await githubAbgleich(req.user.id, benutzer); }
    catch (e) { return res.status(400).json({ error: githubFehlerText(e) }); }
    await pool.query(`UPDATE users SET github_benutzer = $1, updated_at = NOW() WHERE id = $2`,
      [benutzer, req.user.id]);
    res.json({ github_benutzer: benutzer, ...ergebnis, schluessel: await schluesselVonUser(req.user.id) });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// POST /api/ssh/me/github/abgleich — von Hand nachziehen
router.post('/me/github/abgleich', authMiddleware, kartenAdmin.bestaetigungVerlangen, requireUserLogin, async (req, res) => {
  try {
    const u = await pool.query(`SELECT github_benutzer FROM users WHERE id = $1`, [req.user.id]);
    const benutzer = u.rows[0]?.github_benutzer;
    if (!benutzer) return res.status(400).json({ error: 'Kein GitHub-Konto hinterlegt' });
    const ergebnis = await githubAbgleich(req.user.id, benutzer);
    res.json({ ...ergebnis, schluessel: await schluesselVonUser(req.user.id) });
  } catch (err) { res.status(400).json({ error: githubFehlerText(err) }); }
});

// ════════════════════════════════════════════════════════════════════
// 2. Host-Schnittstelle
// ════════════════════════════════════════════════════════════════════

// GET /api/ssh/authorized-keys/:login — von sshd aufgerufen.
// Antwortet in text/plain, eine Zeile je Schluessel. Bei jedem Zweifel
// eine leere Liste: Ein stiller Fehlschlag sperrt aus, ein falsches
// Ja liesse jemanden herein.
router.get('/authorized-keys/:login', requireHostToken, async (req, res) => {
  res.type('text/plain');
  try {
    const login = String(req.params.login || '').toLowerCase();
    const hostname = String(req.headers['x-host-name'] || req.query.host || '').trim();
    if (!loginErlaubt(login)) return res.status(400).send('');
    if (!HOSTNAME_MUSTER.test(hostname)) return res.status(400).send('');

    const host = await hostRegistrieren(hostname, req.headers['x-host-adresse'] || null);
    const z = await zugriffErmitteln(login, host);
    if (!z.erlaubt) return res.send('');

    // Mit sudo zaehlt ein Sitzungsschluessel nur, wenn die Anmeldung mit
    // einem Kerberos-Ticket der Person belegt ist. Allein mit dem
    // gemeinsamen Host-Token koennte eine gekaperte Station sich als jede
    // Person ausgeben.
    const keys = (await schluesselVonUser(z.user.id)).filter(k => sitzungsschluesselZaehlt(k, z.sudo));
    if (keys.length) {
      await pool.query(`UPDATE ssh_schluessel SET zuletzt_gesehen = NOW() WHERE user_id = $1`, [z.user.id]);
    }
    res.send(keys.map(alsZeile).join('\n') + (keys.length ? '\n' : ''));
  } catch (err) {
    console.error('[ssh] authorized-keys:', err.message);
    res.status(500).send('');
  }
});

// GET /api/ssh/konten — wer auf diesem Host ein Konto haben soll.
// Der Host legt danach an, was fehlt, und sperrt, was hier nicht mehr
// steht. Anders als bei den Schluesseln geht das nicht live beim
// Anmelden: Ein Unix-Konto muss existieren, bevor sshd ueberhaupt nach
// Schluesseln fragt — sonst weist es die Anmeldung vorher ab.
router.get('/konten', requireHostToken, async (req, res) => {
  try {
    const hostname = String(req.headers['x-host-name'] || req.query.host || '').trim();
    if (!HOSTNAME_MUSTER.test(hostname)) return res.status(400).json({ error: 'Hostname fehlt oder ist ungültig' });
    const host = await hostRegistrieren(hostname, req.headers['x-host-adresse'] || null);

    // Nur Personen mit Schluessel. Ein Konto ohne Schluessel waere eine
    // Tuer ohne Klinke — niemand kaeme hinein, und beim Aufraeumen
    // wuesste niemand mehr, wozu es einmal da war.
    const u = await pool.query(
      `SELECT DISTINCT u.username, u.name
         FROM users u
         JOIN ssh_schluessel s ON s.user_id = u.id
        WHERE u.active = true AND u.username IS NOT NULL
        ORDER BY u.username`);

    const konten = [];
    for (const row of u.rows) {
      const login = String(row.username).toLowerCase();
      if (!loginErlaubt(login)) continue;
      const z = await zugriffErmitteln(row.username, host);
      if (z.erlaubt) konten.push({ login, name: row.name || login, sudo: !!z.sudo });
    }
    res.json({ host: hostname, konten });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// ════════════════════════════════════════════════════════════════════
// 2a. Sitzungsgebundener Zugang — Stationen und Laptops
//
// Ein Server steht dauerhaft; eine Station gehoert waehrend einer
// Sitzung einem Menschen. Dort soll der Zugang mit der Anmeldung
// entstehen und mit der Abmeldung vergehen. Die Matrix bleibt gueltig,
// bekommt aber eine zweite Bedingung: Wer nicht angemeldet ist, kommt
// nicht hinein — auch mit gueltigem Schluessel nicht.
//
// Technik bleibt davon ausgenommen. Eine Station, an der niemand sitzt,
// waere sonst fuer niemanden erreichbar, und ausgerechnet dann braucht
// man sie am ehesten.
// ════════════════════════════════════════════════════════════════════

// Eine Sitzung, von der wir zu lange nichts gehoert haben, gilt als
// beendet. Ein abgestuerztes Geraet meldet sich nie ab — ohne diese
// Frist bliebe sein Zugang fuer immer offen.
//
// Seit dem 15.12.2026: Die Station meldet jede Minute ein Lebenszeichen.
// Fehlt es 5 Minuten, gilt der Schluessel nirgends mehr (Linux-Hosts
// fragen bei jeder Anmeldung neu, RouterOS wird sofort abgeglichen).
// Ein Sitzungsschluessel lebt hoechstens gut eine Stunde; die Station
// erneuert ihn stuendlich mit frischem Kerberos-Ticket.
const SITZUNG_FRIST_MINUTEN = Number(process.env.SSH_SITZUNG_FRIST_MIN || 5);
const SITZUNG_SCHLUESSEL_MINUTEN = Number(process.env.SSH_SITZUNG_SCHLUESSEL_MIN || 70);
const SITZUNG_NACHWEIS = sitzungRegeln.nachweisModus();
const sitzungsschluesselZaehlt = (k, sudo) => sitzungRegeln.sitzungsschluesselZaehlt(k, sudo, SITZUNG_NACHWEIS);

// Wird nach jeder Sitzungsaenderung aufgerufen (server.js: RouterOS sofort
// abgleichen). Fehler hier duerfen die Anmeldung nie stoeren.
let sitzungGeaendertHaken = null;
function sitzungGeaendert() {
  if (!sitzungGeaendertHaken) return;
  try { Promise.resolve(sitzungGeaendertHaken()).catch(() => {}); } catch { /* egal */ }
}

// Kerberos-Nachweis aus "Authorization: Negotiate …". Ergebnis:
// { nachweis: 'kerberos' } | { nachweis: null } (kein Header) | { fehler }
async function sitzungNachweis(req, login) {
  const h = req.headers.authorization;
  if (!h || !/^Negotiate\s/i.test(h)) return { nachweis: null };
  if (!kerberos.bereit()) return { fehler: 'Kerberos ist in der API nicht eingerichtet', status: 503 };
  const k = await kerberos.pruefen(h);
  if (!k.ok) return { fehler: `Kerberos: ${k.grund}`, status: 401 };
  if (!sitzungRegeln.principalPasst(k, login, kerberos.REALM)) {
    return { fehler: `Kerberos: Ticket gehört nicht ${login}`, status: 403 };
  }
  return { nachweis: 'kerberos' };
}

async function istStationHost(hostname) {
  const h = await pool.query(
    `SELECT 1 FROM ssh_hosts WHERE hostname = $1 AND sitzungsgebunden = true AND aktiv IS NOT FALSE LIMIT 1`, [hostname]);
  if (h.rows.length) return true;
  try {
    const kurz = hostname.toLowerCase().split('.')[0];
    // Ohne 'windows' und 'chromecast': beide stehen nur wegen ihrer
    // Einstellungen in der Stationsliste (Standarddrucker, Anzeige) und sind
    // keine Station mit sitzungsgebundenem SSH.
    const s = await pool.query(
      `SELECT 1 FROM stations WHERE revoked_at IS NULL AND status = 'aktiv' AND role NOT IN ('windows', 'chromecast')
          AND (LOWER(hostname) = $1 OR LOWER(id) = $1) LIMIT 1`, [kurz]);
    return s.rows.length > 0;
  } catch (e) {
    // Tabelle fehlt (noch keine Station registriert) -> keine Station.
    console.warn('[ssh] Stationsliste nicht lesbar:', e.message);
    return false;
  }
}

async function hatSudoIrgendwo(login, gruppen) {
  if (isTechnik(gruppen) || isPraesident(gruppen)) return true;
  const r = await pool.query(
    `SELECT 1 FROM ssh_zugriff
      WHERE ssh AND sudo
        AND ( (subjekt_typ = 'benutzer' AND LOWER(subjekt) = LOWER($1))
           OR (subjekt_typ = 'gruppe'   AND LOWER(subjekt) = ANY($2::text[])) )
      LIMIT 1`, [login, gruppen]);
  return r.rows.length > 0;
}

// POST /api/ssh/sitzung  { login }  — Anmeldung an einer Station
router.post('/sitzung', requireHostToken, async (req, res) => {
  try {
    const hostname = String(req.headers['x-host-name'] || req.query.host || '').trim();
    const login = String(req.body?.login || '').trim().toLowerCase();
    if (!HOSTNAME_MUSTER.test(hostname)) return res.status(400).json({ error: 'Hostname fehlt oder ist ungültig' });
    if (!loginErlaubt(login)) return res.status(400).json({ error: 'Ungültiger Anmeldename' });

    // Sitzungen meldet nur eine Station. Der Host-Token ist fuer alle Hosts
    // derselbe; ohne diese Pruefung haette jeder Host (oder wer den Token
    // kennt) unter erfundenem Namen Sitzungen und Schluessel anlegen koennen.
    // Bekannt ist ein Host als Station, wenn er schon sitzungsgebunden ist
    // oder als aktive Station registriert ist.
    if (!(await istStationHost(hostname))) {
      console.warn(`[ssh] Sitzung abgelehnt: '${hostname}' ist keine bekannte Station`);
      return res.status(403).json({ error: 'Host ist keine registrierte Station' });
    }

    // Kerberos: Die Station schickt ein Ticket der angemeldeten Person mit
    // (curl --negotiate). Fragt sie mit ?nachweis=kerberos ohne Header,
    // antworten wir mit der Aufforderung, die curl dafuer braucht.
    const n = await sitzungNachweis(req, login);
    if (n.fehler) {
      console.warn(`[ssh] Sitzung ${login}@${hostname}: ${n.fehler}`);
      return res.status(n.status).json({ error: n.fehler });
    }
    if (!n.nachweis && req.query.nachweis === 'kerberos') {
      res.set('WWW-Authenticate', 'Negotiate');
      return res.status(401).json({ error: 'Kerberos-Ticket erwartet' });
    }

    await hostRegistrieren(hostname, req.headers['x-host-adresse'] || null);
    // Wer Sitzungen meldet, ist eine Station. Das muss niemand von Hand
    // eintragen — der erste Anmeldevorgang sagt es.
    await pool.query(`UPDATE ssh_hosts SET sitzungsgebunden = true WHERE hostname = $1`, [hostname]);

    await pool.query(
      `INSERT INTO ssh_sitzung (host, login) VALUES ($1, $2)
       ON CONFLICT (host, login) DO UPDATE SET zuletzt_gesehen = NOW()`,
      [hostname, login]);

    // Die Station erzeugt beim Anmelden ein frisches Schluesselpaar und
    // reicht hier den oeffentlichen Teil ein. Damit kommt die Person von
    // dieser Station aus ueberall hin, wo die Matrix sie vorsieht — ohne
    // ihren persoenlichen privaten Schluessel auf ein geteiltes Geraet
    // legen zu muessen. Beim Abmelden verschwindet er wieder, hier wie
    // dort. Was die Sitzung nicht ueberlebt, kann auch niemand finden.
    let schluessel = null;
    if (req.body?.pubkey) {
      let k;
      try { k = schluesselPruefen(req.body.pubkey); }
      catch (e) { return res.status(400).json({ error: e.message }); }
      const u = await pool.query(
        `SELECT id, groups_json FROM users WHERE LOWER(username) = LOWER($1) AND active = true`, [login]);
      if (!u.rows.length) return res.status(404).json({ error: 'Unbekannter Anmeldename' });
      // Ohne Kerberos-Nachweis haengt der Schluessel nur am gemeinsamen
      // Host-Token. Dann gibt es ihn nur im Uebergang und nur ohne sudo.
      if (!n.nachweis && (SITZUNG_NACHWEIS === 'pflicht' || await hatSudoIrgendwo(login, gruppenVonUser(u.rows[0])))) {
        sitzungGeaendert();
        return res.json({ ok: true, host: hostname, login, schluessel: null,
          hinweis: 'Sitzungsschlüssel nur mit Kerberos-Ticket der AD-Anmeldung.' });
      }
      // Erneuerung: der neue Schluessel ersetzt den alten derselben Sitzung.
      await pool.query(
        `DELETE FROM ssh_schluessel WHERE user_id = $1 AND quelle = 'sitzung' AND sitzung_host = $2 AND fingerprint <> $3`,
        [u.rows[0].id, hostname, k.fingerprint]);
      await pool.query(
        `INSERT INTO ssh_schluessel (user_id, quelle, typ, blob_b64, kommentar, fingerprint, label, sitzung_host, nachweis)
         VALUES ($1, 'sitzung', $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (user_id, fingerprint) DO UPDATE SET zuletzt_gesehen = NOW()`,
        [u.rows[0].id, k.typ, k.blobB64, k.kommentar || null, k.fingerprint,
         `Sitzung auf ${hostname}`.slice(0, 100), hostname, n.nachweis]);
      schluessel = k.fingerprint;
    }

    sitzungGeaendert();
    res.json({ ok: true, host: hostname, login, schluessel, nachweis: n.nachweis,
      gueltig_minuten: SITZUNG_SCHLUESSEL_MINUTEN, lebenszeichen_minuten: SITZUNG_FRIST_MINUTEN });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// DELETE /api/ssh/sitzung  { login }  — Abmeldung
router.delete('/sitzung', requireHostToken, async (req, res) => {
  try {
    const hostname = String(req.headers['x-host-name'] || req.query.host || '').trim();
    const login = String(req.body?.login || req.query.login || '').trim().toLowerCase();
    if (!HOSTNAME_MUSTER.test(hostname)) return res.status(400).json({ error: 'Hostname fehlt oder ist ungültig' });
    const r = login
      ? await pool.query(`DELETE FROM ssh_sitzung WHERE host = $1 AND login = $2`, [hostname, login])
      : await pool.query(`DELETE FROM ssh_sitzung WHERE host = $1`, [hostname]);

    // Der Sitzungsschluessel geht mit. Bliebe er stehen, waere er das
    // Gegenteil dessen, wofuer er gemacht ist: ein Zugang, den niemand
    // mehr im Blick hat, weil die Sitzung laengst vorbei ist.
    const k = login
      ? await pool.query(
          `DELETE FROM ssh_schluessel s USING users u
            WHERE s.user_id = u.id AND s.quelle = 'sitzung'
              AND s.sitzung_host = $1 AND LOWER(u.username) = $2`, [hostname, login])
      : await pool.query(
          `DELETE FROM ssh_schluessel WHERE quelle = 'sitzung' AND sitzung_host = $1`, [hostname]);

    sitzungGeaendert();
    res.json({ ok: true, beendet: r.rowCount, schluessel_entfernt: k.rowCount });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// POST /api/ssh/sitzung/lebenszeichen  { logins: [...] }  — jede Minute
// Haelt nur bestehende Sitzungen am Leben, legt keine an. Antwortet mit den
// Logins, die die API nicht (mehr) kennt: die Station meldet sie neu an.
router.post('/sitzung/lebenszeichen', requireHostToken, async (req, res) => {
  try {
    const hostname = String(req.headers['x-host-name'] || req.query.host || '').trim();
    if (!HOSTNAME_MUSTER.test(hostname)) return res.status(400).json({ error: 'Hostname fehlt oder ist ungültig' });
    if (!(await istStationHost(hostname))) return res.status(403).json({ error: 'Host ist keine registrierte Station' });
    const logins = [...new Set((Array.isArray(req.body?.logins) ? req.body.logins : [])
      .map((l) => String(l || '').trim().toLowerCase()).filter(loginErlaubt))].slice(0, 50);
    const r = logins.length
      ? await pool.query(
          `UPDATE ssh_sitzung SET zuletzt_gesehen = NOW()
            WHERE host = $1 AND login = ANY($2::text[])
              AND zuletzt_gesehen > NOW() - ($3 || ' minutes')::interval
          RETURNING login`, [hostname, logins, String(SITZUNG_FRIST_MINUTEN)])
      : { rows: [] };
    const bekannt = new Set(r.rows.map((x) => x.login));
    res.json({ ok: true, unbekannt: logins.filter((l) => !bekannt.has(l)) });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// GET /api/ssh/sitzungen — wer sitzt gerade wo (Technik)
router.get('/sitzungen', authMiddleware, requireTechnik, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT host, login, angemeldet_seit, zuletzt_gesehen,
              (zuletzt_gesehen < NOW() - ($1 || ' minutes')::interval) AS veraltet
         FROM ssh_sitzung ORDER BY host, login`, [String(SITZUNG_FRIST_MINUTEN)]);
    res.json({ sitzungen: r.rows, frist_minuten: SITZUNG_FRIST_MINUTEN, nachweis: SITZUNG_NACHWEIS });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// ════════════════════════════════════════════════════════════════════
// 2b. Dienstwacht
//
// Proxmox weiss nur, ob ein Container laeuft. Das genuegt nicht: Am
// 29. August 2026 standen drei Ausfaelle zwischen vier und siebzehn
// Tagen unbemerkt — leere VLAN-Tabellen im VPN, ein haengendes
// networking.service, ein toter Domaenencontroller. Alle drei Container
// liefen die ganze Zeit tadellos. Kaputt war der Dienst darin.
//
// Also meldet jeder Knoten, was bei ihm und in seinen Containern
// fehlgeschlagen ist oder seit Ewigkeiten "activating" sagt.
// ════════════════════════════════════════════════════════════════════

// POST /api/ssh/dienste  { knoten, befunde: [{host, ebene, unit, zustand}] }
// Der Bericht ist vollstaendig: Was nicht drinsteht, gilt als behoben.
router.post('/dienste', requireHostToken, async (req, res) => {
  try {
    const knoten = String(req.body?.knoten || '').trim();
    if (!HOSTNAME_MUSTER.test(knoten)) return res.status(400).json({ error: 'knoten fehlt oder ist ungültig' });
    const befunde = Array.isArray(req.body?.befunde) ? req.body.befunde.slice(0, 2000) : [];
    await pool.query(
      `INSERT INTO dienst_wacht_knoten (knoten, zuletzt) VALUES ($1, NOW())
       ON CONFLICT (knoten) DO UPDATE SET zuletzt = NOW(), stumm_gemeldet_am = NULL`, [knoten]);

    const gesehen = [];
    const neu = [];
    for (const b of befunde) {
      const host = String(b.host || '').slice(0, 120);
      const unit = String(b.unit || '').slice(0, 160);
      const zustand = b.zustand === 'activating' ? 'activating' : 'failed';
      const ebene = b.ebene === 'knoten' ? 'knoten' : 'container';
      if (!host || !unit) continue;
      gesehen.push(`${host}|${unit}`);
      const r = await pool.query(
        `INSERT INTO dienst_wacht (host, knoten, ebene, unit, zustand, seit, zuletzt_gesehen)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
         ON CONFLICT (host, unit) DO UPDATE
           SET zustand = EXCLUDED.zustand, zuletzt_gesehen = NOW(), knoten = EXCLUDED.knoten
         RETURNING (xmax = 0) AS ist_neu`,
        [host, knoten, ebene, unit, zustand]);
      if (r.rows[0]?.ist_neu) neu.push({ host, unit, zustand });
    }

    // Was dieser Knoten nicht mehr meldet, ist behoben. Nur seine
    // eigenen Zeilen anfassen — die anderen Knoten melden fuer sich.
    const weg = await pool.query(
      `DELETE FROM dienst_wacht
        WHERE knoten = $1 AND NOT (host || '|' || unit = ANY($2::text[]))`,
      [knoten, gesehen]);

    // Neue Befunde melden. Eine Wacht, die niemanden weckt, ist keine —
    // genau daran sind die drei Ausfaelle vom 29. August vorbeigelaufen.
    // Nur Neues, sonst wird die Meldung zur Tapete und niemand liest sie.
    // Und nur einmal je Ruhezeit: Ein Dienst, der in einem ueberlasteten
    // Container flackert, kam am 07.12.2026 sonst alle halbe Stunde wieder.
    let gemeldet = 0;
    if (neu.length) {
      try {
        const schluessel = neu.map(n => `${n.host}|${n.unit}`);
        const kuerzlich = await pool.query(
          `SELECT host || '|' || unit AS k FROM dienst_wacht_gemeldet
            WHERE host || '|' || unit = ANY($1::text[])
              AND gemeldet_am > NOW() - make_interval(hours => $2::int)`, [schluessel, WACHT_RUHE_STUNDEN]);
        const still = new Set(kuerzlich.rows.map(x => x.k));
        const melden = neu.filter(n => !still.has(`${n.host}|${n.unit}`));
        if (melden.length) {
          await pool.query(
            `INSERT INTO dienst_wacht_gemeldet (host, unit, gemeldet_am)
             SELECT split_part(k, '|', 1), substr(k, strpos(k, '|') + 1), NOW() FROM unnest($1::text[]) AS k
             ON CONFLICT (host, unit) DO UPDATE SET gemeldet_am = NOW()`,
            [melden.map(n => `${n.host}|${n.unit}`)]);
          const gesamt = (await pool.query(
            `SELECT count(*)::int AS n, count(DISTINCT host)::int AS hosts,
                    count(*) FILTER (WHERE seit < NOW() - INTERVAL '1 day')::int AS alt
               FROM dienst_wacht`)).rows[0];
          const gid = await resolveTechnikWhatsappGroupId();
          if (gid) await queueWhatsappMessage({
            chatId: gid,
            body: dienstwachtText({ knoten, melden, gesamt, url: WACHT_LISTE_URL }),
            sourceType: 'dienst-wacht',
          });
          gemeldet = melden.length;
        }
        // Alte Merkzeilen weg, sonst waechst die Tabelle mit jedem je gesehenen Dienst.
        await pool.query(`DELETE FROM dienst_wacht_gemeldet WHERE gemeldet_am < NOW() - INTERVAL '7 days'`);
      } catch (e) { console.warn('[dienstwacht] Meldung fehlgeschlagen:', e.message); }
    }

    res.json({ aufgenommen: gesehen.length, neu: neu.length, gemeldet, behoben: weg.rowCount });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// GET /api/ssh/dienste — was gerade im Argen liegt (Technik)
router.get('/dienste', authMiddleware, requireTechnik, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT host, knoten, ebene, unit, zustand, seit, zuletzt_gesehen,
              EXTRACT(EPOCH FROM (NOW() - seit))::bigint AS sekunden
         FROM dienst_wacht
        ORDER BY seit, host, unit`);
    // Knoten, die sich laenger nicht gemeldet haben, sind selbst ein
    // Befund — eine stille Wacht ist keine.
    const stumm = await pool.query(
      `SELECT knoten, zuletzt FROM dienst_wacht_knoten
        WHERE zuletzt < NOW() - INTERVAL '30 minutes' ORDER BY knoten`);
    res.json({ befunde: r.rows, stumme_knoten: stumm.rows });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// Verstummte Knoten aktiv melden — einmal je Ausfall, per Mail (kommt auch an,
// wenn WhatsApp gerade das Kaputte ist) und WhatsApp.
async function stummeKnotenMelden() {
  try {
    const r = await pool.query(
      `UPDATE dienst_wacht_knoten SET stumm_gemeldet_am = NOW()
        WHERE zuletzt < NOW() - INTERVAL '45 minutes' AND stumm_gemeldet_am IS NULL
        RETURNING knoten, zuletzt`);
    if (!r.rows.length) return;
    const zeilen = r.rows.map(k => `• ${k.knoten}: letzter Bericht ${new Date(k.zuletzt).toLocaleString('de-CH', { timeZone: 'Europe/Zurich' })}`).join('\n');
    const text = `Dienstwacht: ${r.rows.length} Knoten melden sich nicht mehr\n${zeilen}\n\nTimer rw-dienstwacht.timer, HOST_TOKEN und API_BASE auf dem Knoten prüfen.`;
    console.warn('[dienstwacht] ' + text.split('\n')[0]);
    const { loggedSendMail, MAIL_FROM } = require('../lib/mail');
    const empf = (await pool.query(
      `SELECT DISTINCT email FROM users WHERE active = true AND email IS NOT NULL AND groups_json::jsonb ? 'technik'`)).rows.map(x => x.email);
    if (empf.length) await loggedSendMail({ from: MAIL_FROM, to: empf.join(', '), subject: '⚠ Dienstwacht: Knoten verstummt', text }, 'dienst-wacht-stumm').catch(e => console.warn('[dienstwacht] Mail:', e.message));
    const gid = await resolveTechnikWhatsappGroupId();
    if (gid) await queueWhatsappMessage({ chatId: gid, body: text, sourceType: 'dienst-wacht' }).catch(() => {});
  } catch (e) { console.warn('[dienstwacht] stumm-Pruefung:', e.message); }
}
setInterval(stummeKnotenMelden, 10 * 60 * 1000).unref();

// ════════════════════════════════════════════════════════════════════
// 3. Zugriffsmatrix (Technik/Praesident)
// ════════════════════════════════════════════════════════════════════

// GET /api/ssh/hosts — was sich bisher gemeldet hat
router.get('/hosts', authMiddleware, requireTechnik, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT id, hostname, adresse, erst_gesehen, zuletzt_gesehen, abfragen, aktiv, notiz
         FROM ssh_hosts ORDER BY aktiv DESC, hostname`);
    res.json({ hosts: r.rows });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// PATCH /api/ssh/hosts/:id  { aktiv, notiz }
router.patch('/hosts/:id', authMiddleware, requireTechnik, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Ungültige ID' });
    const { aktiv, notiz } = req.body || {};
    const r = await pool.query(
      `UPDATE ssh_hosts
          SET aktiv = COALESCE($2, aktiv),
              notiz = COALESCE($3, notiz)
        WHERE id = $1 RETURNING id, hostname, aktiv, notiz`,
      [id, typeof aktiv === 'boolean' ? aktiv : null, notiz === undefined ? null : String(notiz).slice(0, 500)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Nicht gefunden' });
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// GET /api/ssh/matrix — Regeln, dazu die aufgeloeste Wirkung je Person
router.get('/matrix', authMiddleware, requireTechnik, async (req, res) => {
  try {
    const regeln = await pool.query(
      `SELECT z.id, z.host_id, h.hostname, z.subjekt_typ, z.subjekt, z.ssh, z.sudo, z.notiz, z.erstellt_am
         FROM ssh_zugriff z LEFT JOIN ssh_hosts h ON h.id = z.host_id
        ORDER BY h.hostname NULLS FIRST, z.subjekt_typ, z.subjekt`);

    // Wirkung: nur Personen, die ueberhaupt einen Schluessel haben —
    // ohne Schluessel ist jede Regel folgenlos.
    const hosts = await pool.query(`SELECT id, hostname, aktiv FROM ssh_hosts ORDER BY hostname`);
    const personen = await pool.query(
      `SELECT DISTINCT u.id, u.username, u.name
         FROM users u JOIN ssh_schluessel s ON s.user_id = u.id
        WHERE u.active = true AND u.username IS NOT NULL ORDER BY u.username`);
    const wirkung = [];
    for (const p of personen.rows) {
      const zeile = { username: p.username, name: p.name, hosts: {} };
      for (const h of hosts.rows) {
        const z = await zugriffErmitteln(p.username, h);
        zeile.hosts[h.hostname] = z.erlaubt ? (z.sudo ? 'sudo' : 'ssh') : '—';
      }
      wirkung.push(zeile);
    }
    // Die feste Regel steht nicht in der Tabelle, gehoert aber ins Bild —
    // sonst sieht die Oberflaeche eine Matrix, die nicht die ganze
    // Wahrheit ist.
    const fest = [{
      subjekt_typ: 'gruppe', subjekt: 'technik', ssh: true, sudo: true,
      notiz: 'Fest im Code verdrahtet — gilt auf allen Hosts und lässt sich hier nicht entziehen.',
    }];
    res.json({ regeln: regeln.rows, fest, hosts: hosts.rows, wirkung });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// POST /api/ssh/matrix — Regel anlegen oder aendern
router.post('/matrix', authMiddleware, requireTechnik, kartenAdmin.bestaetigungVerlangen, async (req, res) => {
  try {
    const { host_id, subjekt_typ, subjekt, ssh, sudo, notiz } = req.body || {};
    if (!['gruppe', 'benutzer'].includes(subjekt_typ)) {
      return res.status(400).json({ error: "subjekt_typ muss 'gruppe' oder 'benutzer' sein" });
    }
    const wert = String(subjekt || '').trim();
    if (!wert || wert.length > 120) return res.status(400).json({ error: 'Subjekt fehlt' });
    const hostId = host_id === null || host_id === undefined || host_id === '' ? null : parseInt(host_id, 10);
    if (hostId !== null && !Number.isInteger(hostId)) return res.status(400).json({ error: 'Ungültige host_id' });

    // sudo ohne ssh waere wirkungslos und nur verwirrend.
    const sshWert = ssh !== false;
    const sudoWert = sshWert && sudo === true;

    // Erst aendern, dann anlegen. Die Eindeutigkeit haengt an zwei
    // Teil-Indizes (mit und ohne host_id); ein ON CONFLICT koennte
    // darauf nur mit genau passendem Index-Ausdruck schliessen, und
    // ein Griff daneben liefe in eine Ausnahme statt in den Update.
    const upd = await pool.query(
      `UPDATE ssh_zugriff SET ssh = $1, sudo = $2, notiz = $3
        WHERE subjekt_typ = $4 AND LOWER(subjekt) = LOWER($5)
          AND (($6::int IS NULL AND host_id IS NULL) OR host_id = $6)
        RETURNING id`,
      [sshWert, sudoWert, notiz ? String(notiz).slice(0, 500) : null, subjekt_typ, wert, hostId]);
    if (upd.rows.length) return res.json({ id: upd.rows[0].id, neu: false });

    const r = await pool.query(
      `INSERT INTO ssh_zugriff (host_id, subjekt_typ, subjekt, ssh, sudo, notiz)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [hostId, subjekt_typ, wert, sshWert, sudoWert, notiz ? String(notiz).slice(0, 500) : null]);
    res.json({ id: r.rows[0].id, neu: true });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// DELETE /api/ssh/matrix/:id
router.delete('/matrix/:id', authMiddleware, requireTechnik, kartenAdmin.bestaetigungVerlangen, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Ungültige ID' });
    const r = await pool.query(`DELETE FROM ssh_zugriff WHERE id = $1 RETURNING id`, [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Nicht gefunden' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: fehlerFuerClient(err) }); }
});

// Fuer Geraete ohne AuthorizedKeysCommand (RouterOS, lib/routeros-konten.js): wer laut
// Matrix auf diesen Host darf, mit sudo-Flag und Schluesseln. Gleiche Regeln wie
// GET /konten; der Host traegt sich dabei in ssh_hosts ein. Sitzungsschluessel filtert
// der Aufrufer (fuer sudo zaehlen sie nie).
async function kontenMitSchluesseln(hostname, adresse = null) {
  if (!HOSTNAME_MUSTER.test(String(hostname || ''))) throw new Error('Hostname ungültig');
  const host = await hostRegistrieren(hostname, adresse);
  const u = await pool.query(
    `SELECT DISTINCT u.id, u.username
       FROM users u
       JOIN ssh_schluessel s ON s.user_id = u.id
      WHERE u.active = true AND u.username IS NOT NULL
      ORDER BY u.username`);
  const konten = [];
  const gesehen = new Set();
  for (const row of u.rows) {
    const login = String(row.username).toLowerCase();
    if (!loginErlaubt(login)) continue;
    // Gleicher Login in anderer Schreibweise: mehrdeutig, keinem ein Konto geben.
    if (gesehen.has(login)) { const i = konten.findIndex((k) => k.login === login); if (i >= 0) konten.splice(i, 1); continue; }
    gesehen.add(login);
    const z = await zugriffErmitteln(row.username, host);
    // Rechte und Schlüssel müssen vom selben Benutzer stammen.
    if (!z.erlaubt || !z.user || z.user.id !== row.id) continue;
    const schluessel = (await schluesselVonUser(z.user.id)).filter((k) => sitzungsschluesselZaehlt(k, z.sudo));
    konten.push({ login, sudo: !!z.sudo, schluessel });
  }
  return konten;
}

router.githubAbgleichAlle = githubAbgleichAlle;
router.kontenMitSchluesseln = kontenMitSchluesseln;
router.sitzungGeaendertSetzen = (f) => { sitzungGeaendertHaken = f; };
module.exports = router;
