// Ausweis eines GitHub-Actions-Laufs prüfen (OIDC), ohne hinterlegtes Geheimnis.
//
// GitHub stellt jedem Lauf mit "id-token: write" auf Wunsch ein kurzlebiges,
// signiertes Token aus. Darin steht, aus welchem Repo, welchem Zweig und
// welchem Workflow der Lauf kommt: kein Passwort im Repo, nichts, was abläuft
// oder abhanden kommt.
//
// Der Zweig bestimmt den Kanal, der Aufrufer kann ihn nicht wählen:
//   Zweig test -> Kanal test (Teststationen), nimmt einen Tarball entgegen
//   Zweig main -> Kanal main (alle Stationen), gibt nur frei, was schon über
//                 den Zweig test in den Kanal test kam (routes/stations.js)
const crypto = require('crypto');
const https = require('https');

const AUSSTELLER = 'https://token.actions.githubusercontent.com';
const EMPFAENGER = 'https://www.rosenweg4303.ch/stationen-os';
// Die Nummern bleiben auch dann richtig, wenn ein Name frei und neu vergeben wird.
const ERWARTET = {
  repository: 'Rosenweg/os-stationen',
  repository_id: '1318341361',
  repository_owner_id: '213691969',
  // Auf den eigenen Runnern läuft auch Code aus Pull Requests; ein dort
  // abgegriffener Ausweis soll nicht gelten.
  runner_environment: 'github-hosted',
};
const WORKFLOW = 'Rosenweg/os-stationen/.github/workflows/ci.yml';
const KANAL_ZU_REF = new Map([['refs/heads/test', 'test'], ['refs/heads/main', 'main']]);
// workflow_dispatch: Paket-Freigaben (pakete/freigabe.py) starten die CI so.
// Alle Stationen: nur ein Push oder Merge durch dieses Konto (stefan-ffr). Ein
// Token aus einem Workflow oder einer GitHub App könnte main sonst selbst
// schieben und die CI starten; einen Branch-Schutz gibt es im Gratisplan nicht.
const FREIGEBER_ID = '75080111';
const EREIGNISSE = ['push', 'workflow_dispatch'];
const UHR_SPIEL = 60;                    // Sekunden
const SCHLUESSEL_HALTEN = 60 * 60 * 1000;
const NACHLADEN_FRUEHESTENS = 60 * 1000; // unbekannte kid: nicht bei jedem Versuch nachladen

class AusweisFehler extends Error {}

let schluessel = new Map();
let geladenAm = 0;
let versuchtAm = 0;
let ladend = null;

// Kein fetch: der Container läuft mit NODE_TLS_REJECT_UNAUTHORIZED=0. Wer hier
// eigene Schlüssel unterschieben kann, stellt sich selbst Ausweise aus; darum
// wird das Zertifikat ausdrücklich geprüft.
function jsonHolen(url) {
  return new Promise((ja, nein) => {
    const req = https.get(url, { rejectUnauthorized: true, timeout: 10000 }, (r) => {
      if (r.statusCode !== 200) { r.resume(); nein(new Error(`HTTP ${r.statusCode}`)); return; }
      let text = '';
      r.setEncoding('utf8');
      r.on('data', (d) => { text += d; if (text.length > 262144) req.destroy(new Error('Antwort zu gross')); });
      r.on('error', nein);
      r.on('end', () => { try { ja(JSON.parse(text)); } catch (e) { nein(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('Zeit abgelaufen')));
    req.on('error', nein);
  });
}

async function schluesselLaden(holen) {
  versuchtAm = Date.now();
  const satz = await holen(`${AUSSTELLER}/.well-known/jwks`);
  const neu = new Map();
  for (const k of satz.keys || []) {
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

/** Gibt die Angaben des Laufs samt kanal zurück oder wirft AusweisFehler. */
async function pruefen(token, { holen = jsonHolen, jetzt = Date.now() } = {}) {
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
  const kanal = KANAL_ZU_REF.get(a.ref);
  if (!kanal) throw new AusweisFehler('Nicht erlaubt: ref');
  if (a.workflow_ref !== `${WORKFLOW}@${a.ref}`) throw new AusweisFehler('Nicht erlaubt: workflow_ref');
  if (!EREIGNISSE.includes(a.event_name)) throw new AusweisFehler('Nicht erlaubt: event_name');
  if (kanal === 'main' && (a.event_name !== 'push' || a.actor_id !== FREIGEBER_ID)) {
    throw new AusweisFehler('main gibt nur ein Push des Freigebers frei');
  }
  if (!/^[0-9a-f]{40}$/.test(a.sha || '')) throw new AusweisFehler('Commit fehlt');
  return { ...a, kanal };
}

/** Express: nur ein CI-Lauf von os-stationen auf test oder main kommt durch. */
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

module.exports = { pruefen, jsonHolen, nurWorkflow, AusweisFehler, AUSSTELLER, EMPFAENGER, ERWARTET, WORKFLOW, FREIGEBER_ID };
