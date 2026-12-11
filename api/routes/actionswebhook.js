// Webhook workflow_job der GitHub-App "Rosenweg Automatik" (10.12.2026). Logik in lib/actionslive.js.
//
//   POST /api/github/actions-webhook          GitHub (X-Hub-Signature-256 mit GITHUB_ACTIONS_WEBHOOK_SECRET)
//   GET  /api/github/actions-stand            Runner-Wahl (rosenweg-basis runner-wahl.yml): nur Zahlen, offen
//   GET  /api/isp/noc/runner/freimeldung      Runner-Waechter (pve2, X-Runner-Token + Absender-IP):
//                                             wartet bis 50 s auf eine Freimeldung (?nach=<seq>)
//
// Der Rumpf kommt roh (express.raw in server.js), damit die Signatur ueber genau die Bytes geht.
const crypto = require('crypto');
const { geheimnisGleich } = require('../lib/utils');
const live = require('../lib/actionslive');

const SECRET = process.env.GITHUB_ACTIONS_WEBHOOK_SECRET || '';
const ORG = process.env.GITHUB_ACTIONS_ORG || 'Rosenweg';
const GH_MAX = Number(process.env.RUNNER_GITHUB_MAX) > 0 ? Number(process.env.RUNNER_GITHUB_MAX) : 20;
const TOKEN = process.env.RUNNER_WAECHTER_TOKEN || '';
const IPS = (process.env.RUNNER_WAECHTER_IPS ?? '100.64.2.21').split(/[\s,]+/).filter(Boolean);

const st = live.neuerStand();
const wartende = new Set();   // offene Long-Polls der Freimeldung

function signaturOk(roh, kopf) {
  if (!SECRET || !Buffer.isBuffer(roh) || typeof kopf !== 'string' || !kopf.startsWith('sha256=')) return false;
  const soll = 'sha256=' + crypto.createHmac('sha256', SECRET).update(roh).digest('hex');
  return geheimnisGleich(kopf, soll);
}

function webhook(req, res) {
  if (!SECRET) return res.status(503).json({ error: 'GITHUB_ACTIONS_WEBHOOK_SECRET nicht gesetzt' });
  if (!signaturOk(req.body, req.headers['x-hub-signature-256'])) return res.status(401).json({ error: 'Signatur ungueltig' });
  const art = req.headers['x-github-event'];
  if (art === 'ping') return res.json({ ok: true });
  if (art !== 'workflow_job') return res.status(202).json({ ok: true, ignoriert: art || '' });
  let p;
  try { p = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).json({ error: 'kein JSON' }); }
  if (String(p?.repository?.owner?.login || '') !== ORG) return res.status(202).json({ ok: true, ignoriert: 'org' });
  const job = live.ereignis(st, p);
  res.json({ ok: true });
  if (job && p.action === 'completed') {
    const fm = live.freimeldung(st, job, GH_MAX);
    if (fm) for (const w of [...wartende]) w(fm);
  }
}

function standLesen(req, res) {
  res.set('Cache-Control', 'no-store');
  res.json(live.stand(st));
}

function absender(req) {
  return String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

function freimeldungWarten(req, res) {
  if (!TOKEN) return res.status(503).json({ error: 'RUNNER_WAECHTER_TOKEN nicht gesetzt' });
  if (!geheimnisGleich(req.headers['x-runner-token'], TOKEN)) return res.status(403).json({ error: 'Token ungueltig' });
  if (IPS.length && !IPS.includes(absender(req))) return res.status(403).json({ error: 'Absender nicht zugelassen' });
  const nach = Number(req.query.nach) || 0;
  // nach einem API-Neustart beginnt seq bei 0: der Waechter merkt es an seq < nach
  const neu = st.freimeldungen.filter((f) => f.seq > nach || nach > st.seq);
  if (neu.length) return res.json({ seq: st.seq, freimeldungen: neu });
  let fertig = false;
  const antwort = (fm) => {
    if (fertig) return; fertig = true;
    wartende.delete(antwort); clearTimeout(t);
    res.json({ seq: st.seq, freimeldungen: fm ? [fm] : [] });
  };
  const t = setTimeout(() => antwort(null), 50 * 1000);
  wartende.add(antwort);
  req.on('close', () => { if (!fertig) { fertig = true; wartende.delete(antwort); clearTimeout(t); } });
}

module.exports = { webhook, standLesen, freimeldungWarten, st, signaturOk, GH_MAX };
