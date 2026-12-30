// Ausweis eines GitHub-Actions-Laufs prüfen (OIDC), ohne hinterlegtes Geheimnis.
//
// GitHub stellt jedem Lauf mit "id-token: write" auf Wunsch ein kurzlebiges,
// signiertes Token aus. Darin steht, aus welchem Repo, welchem Zweig und
// welchem Workflow der Lauf kommt. Mehr braucht es nicht, um einen Stand der
// Stationen automatisch in den Kanal "test" zu legen: kein Passwort im Repo,
// nichts, was abläuft oder abhanden kommt.
//
// Der Ausweis gilt nur für den Kanal "test" (die Route setzt ihn fest). Die
// Freigabe für alle Stationen bleibt ein bewusster Schritt mit Konto.
const crypto = require('crypto');

const AUSSTELLER = 'https://token.actions.githubusercontent.com';
const EMPFAENGER = 'https://www.rosenweg4303.ch/stationen-test';
// Die Nummern bleiben auch dann richtig, wenn ein Name frei und neu vergeben wird.
const ERWARTET = {
  repository: 'Rosenweg/os-stationen',
  repository_id: '1318341361',
  repository_owner_id: '213691969',
  ref: 'refs/heads/main',
  workflow_ref: 'Rosenweg/os-stationen/.github/workflows/test-veroeffentlichen.yml@refs/heads/main',
};
const EREIGNISSE = ['workflow_run', 'workflow_dispatch'];
const UHR_SPIEL = 60;                    // Sekunden
const SCHLUESSEL_HALTEN = 60 * 60 * 1000;
const NACHLADEN_FRUEHESTENS = 60 * 1000; // unbekannte kid: nicht bei jedem Versuch nachladen

class AusweisFehler extends Error {}

let schluessel = new Map();
let geladenAm = 0;
let versuchtAm = 0;
let ladend = null;

async function schluesselLaden(holen) {
  versuchtAm = Date.now();
  const r = await holen(`${AUSSTELLER}/.well-known/jwks`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`GitHub-Schlüssel nicht lesbar (HTTP ${r.status})`);
  const neu = new Map();
  for (const k of (await r.json()).keys || []) {
    if (k.kty === 'RSA' && k.kid) neu.set(k.kid, crypto.createPublicKey({ key: k, format: 'jwk' }));
  }
  if (!neu.size) throw new Error('GitHub-Schlüssel nicht lesbar (leer)');
  schluessel = neu;
  geladenAm = Date.now();
}

async function schluesselZu(kid, holen) {
  const alt = Date.now() - geladenAm > SCHLUESSEL_HALTEN;
  if ((alt || !schluessel.has(kid)) && Date.now() - versuchtAm > NACHLADEN_FRUEHESTENS) {
    ladend = ladend || schluesselLaden(holen).finally(() => { ladend = null; });
  }
  if (ladend) await ladend;
  return schluessel.get(kid) || null;
}

const teil = (s) => {
  const o = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('kein Objekt');
  return o;
};

/** Gibt die Angaben des Laufs zurück oder wirft AusweisFehler. */
async function pruefen(token, { holen = fetch, jetzt = Date.now() } = {}) {
  const stuecke = String(token || '').split('.');
  if (stuecke.length !== 3 || token.length > 8192) throw new AusweisFehler('Kein Ausweis');
  let kopf; let a;
  try { kopf = teil(stuecke[0]); a = teil(stuecke[1]); } catch { throw new AusweisFehler('Ausweis nicht lesbar'); }

  // Verfahren fest vorgeben, nie aus dem Token übernehmen.
  if (kopf.alg !== 'RS256' || typeof kopf.kid !== 'string') throw new AusweisFehler('Unbekanntes Verfahren');
  // Vor dem Schlüsselabruf: was nicht von GitHub sein will, löst auch keinen aus.
  if (a.iss !== AUSSTELLER) throw new AusweisFehler('Falscher Aussteller');

  const pub = await schluesselZu(kopf.kid, holen);
  if (!pub) throw new AusweisFehler('Unbekannter Schlüssel');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${stuecke[0]}.${stuecke[1]}`), pub,
    Buffer.from(stuecke[2], 'base64url'));
  if (!ok) throw new AusweisFehler('Unterschrift ungültig');

  const s = jetzt / 1000;
  if (!Number.isFinite(a.exp) || a.exp + UHR_SPIEL < s) throw new AusweisFehler('Ausweis abgelaufen');
  if (!Number.isFinite(a.nbf) || a.nbf - UHR_SPIEL > s) throw new AusweisFehler('Ausweis noch nicht gültig');
  if (a.aud !== EMPFAENGER) throw new AusweisFehler('Ausweis für einen anderen Empfänger');
  for (const [feld, wert] of Object.entries(ERWARTET)) {
    if (a[feld] !== wert) throw new AusweisFehler(`Nicht erlaubt: ${feld}`);
  }
  if (!EREIGNISSE.includes(a.event_name)) throw new AusweisFehler('Nicht erlaubt: event_name');
  if (!/^[0-9a-f]{40}$/.test(a.sha || '')) throw new AusweisFehler('Commit fehlt');
  return a;
}

/** Express: nur ein Lauf des Veröffentlichungs-Workflows auf main kommt durch. */
async function nurWorkflow(req, res, next) {
  try {
    req.lauf = await pruefen((req.headers.authorization || '').replace(/^Bearer /, ''));
    next();
  } catch (e) {
    if (e instanceof AusweisFehler) {
      console.warn(`[stations] GitHub-Ausweis abgelehnt: ${e.message}`);
      return res.status(401).json({ error: e.message });
    }
    console.error(`[stations] GitHub-Ausweis nicht prüfbar: ${e.message}`);
    res.status(503).json({ error: 'Ausweis im Moment nicht prüfbar' });
  }
}

module.exports = { pruefen, nurWorkflow, AusweisFehler, AUSSTELLER, EMPFAENGER, ERWARTET };
