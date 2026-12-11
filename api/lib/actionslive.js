// Actions-Jobs live aus dem Webhook workflow_job der GitHub-App (10.12.2026). Reine Logik.
//
// Hauptquelle fuer das NOC (Start, Job, Runner, Ende sofort), die Runner-Wahl (Stand je Seite)
// und den Ausgleich (Freimeldung an den Runner-Waechter). Der Waechter gleicht alle
// ABGLEICH_MIN Minuten mit einer vollen Abfrage ab (jobs im Bericht): danach gilt sein Stand plus
// die seither eingegangenen Ereignisse. Ohne Abgleich in den letzten GUELTIG_MS ist der Stand
// "veraltet" (z. B. nach einem API-Neustart): Wahl und Waechter fragen dann selbst bei GitHub.
//
// Seiten: eigen-linux, eigen-windows (Label self-hosted + rosenweg bzw. rosenweg-windows),
// gh (alles andere mit Labels: ubuntu-*, windows-*, macos-*; teilen sich die GitHub-Grenze).

const GUELTIG_MS = 20 * 60 * 1000;
const FERTIG_HALTEN_MS = 10 * 60 * 1000;   // fertige Jobs fuer "letzte Jobs" / Abgleich
const MAX_JOBS = 2000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$/;
const URL_GH = /^https:\/\/github\.com\/[A-Za-z0-9._\/-]{1,200}$/;
const ZEIT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const text = (v, max) => (v == null ? '' : String(v)).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const zeit = (v) => (ZEIT.test(String(v || '')) ? String(v) : null);
const id = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
const STATUS = new Set(['queued', 'in_progress', 'completed', 'waiting']);

function seite(labels) {
  const l = Array.isArray(labels) ? labels.map(String) : [];
  if (l.includes('self-hosted')) return l.includes('rosenweg-windows') ? 'eigen-windows' : l.includes('rosenweg') ? 'eigen-linux' : null;
  return l.length ? 'gh' : null;
}

function osAus(labels) {
  const l = (Array.isArray(labels) ? labels : []).map((x) => String(x).toLowerCase()).join(' ');
  return /macos/.test(l) ? 'macos' : /windows/.test(l) ? 'windows' : l ? 'linux' : null;
}

function neuerStand() {
  return { jobs: new Map(), abgleich: 0, ereignisse: 0, letztesEreignis: 0, seq: 0, freimeldungen: [] };
}

// Ein Job aus dem Webhook (payload.workflow_job + repository) oder aus dem Waechter-Abgleich
function jobAus(j, repo, privat) {
  if (!j || typeof j !== 'object' || !id(j.id) || !STATUS.has(j.status)) return null;
  return {
    id: id(j.id), run_id: id(j.run_id), repo: text(repo, 80), privat: !!privat,
    workflow: text(j.workflow_name ?? j.workflow, 100), job: text(j.name ?? j.job, 100),
    branch: text(j.head_branch ?? j.branch, 100), status: j.status,
    seite: seite(j.labels) || (['eigen-linux', 'eigen-windows', 'gh'].includes(j.seite) ? j.seite : null),
    os: osAus(j.labels) || (['linux', 'windows', 'macos'].includes(j.os) ? j.os : null),
    runner: NAME.test(String(j.runner_name ?? j.runner ?? '')) ? String(j.runner_name ?? j.runner) : '',
    url: URL_GH.test(String(j.html_url ?? j.url ?? '')) ? String(j.html_url ?? j.url) : null,
    erstellt: zeit(j.created_at ?? j.erstellt), seit: zeit(j.started_at ?? j.seit),
    ende: zeit(j.completed_at ?? j.ende), ergebnis: text(j.conclusion ?? j.ergebnis, 20),
  };
}

const RANG = { queued: 0, waiting: 0, in_progress: 1, completed: 2 };

// Webhook-Ereignis anwenden. Liefert den Job (oder null). Ein Job geht nie zurueck
// (Webhooks koennen in falscher Reihenfolge kommen).
function ereignis(st, payload, jetzt = Date.now()) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const repo = p.repository || {};
  const j = jobAus(p.workflow_job, repo.name, repo.private);
  if (!j || !j.seite) return null;
  const alt = st.jobs.get(j.id);
  if (alt && RANG[alt.status] > RANG[j.status]) return alt;
  const neu = { ...alt, ...Object.fromEntries(Object.entries(j).filter(([, v]) => v !== null && v !== '')), zeit: jetzt };
  st.jobs.set(j.id, neu);
  st.ereignisse++; st.letztesEreignis = jetzt;
  aufraeumen(st, jetzt);
  return neu;
}

// Abgleich aus dem Waechter-Bericht: offene Jobs (queued/in_progress) aller gelesenen Laeufe.
// Alles Offene, das der Waechter nicht mehr sieht und seit seinem Lesen keine Meldung hatte, ist weg.
function abgleich(st, jobs, gelesen, jetzt = Date.now()) {
  const gesehen = new Set();
  for (const x of (Array.isArray(jobs) ? jobs : []).slice(0, MAX_JOBS)) {
    const j = jobAus(x, x && x.repo, x && x.privat);
    if (!j || !j.seite) continue;
    gesehen.add(j.id);
    const alt = st.jobs.get(j.id);
    if (alt && alt.zeit > gelesen && RANG[alt.status] >= RANG[j.status]) continue;   // Webhook ist neuer
    st.jobs.set(j.id, { ...alt, ...j, zeit: gelesen });
  }
  for (const [k, j] of st.jobs) {
    if (j.status !== 'completed' && !gesehen.has(k) && j.zeit <= gelesen) st.jobs.delete(k);
  }
  st.abgleich = jetzt;
  aufraeumen(st, jetzt);
}

function aufraeumen(st, jetzt) {
  for (const [k, j] of st.jobs) if (j.status === 'completed' && jetzt - j.zeit > FERTIG_HALTEN_MS) st.jobs.delete(k);
  if (st.jobs.size > MAX_JOBS) {
    const alt = [...st.jobs.values()].sort((a, b) => a.zeit - b.zeit).slice(0, st.jobs.size - MAX_JOBS);
    for (const j of alt) st.jobs.delete(j.id);
  }
}

// gueltig: Abgleich in den letzten GUELTIG_MS und seit dem Start mindestens ein Webhook (sonst ist er
// nicht eingerichtet und der Stand waere nur der Abgleich)
const gueltig = (st, jetzt = Date.now()) => st.ereignisse > 0 && st.abgleich > 0 && jetzt - st.abgleich < GUELTIG_MS;
const offen = (st, s, status) => [...st.jobs.values()].filter((j) => j.seite === s && j.status === status);
const nachAlter = (a, b) => String(a.erstellt || '').localeCompare(String(b.erstellt || ''));

// Stand fuer die Runner-Wahl: nur Zahlen (oeffentlich lesbar).
function stand(st, jetzt = Date.now()) {
  const z = (s) => ({ laufend: offen(st, s, 'in_progress').length, wartend: offen(st, s, 'queued').length });
  const gh = { ...z('gh'), mac_laufend: offen(st, 'gh', 'in_progress').filter((j) => j.os === 'macos').length };
  // Wartezeiten (nur Zahlen) fuer den Stau-Alarm des Waechters
  const wartezeiten_s = offen(st, 'eigen-linux', 'queued').map((j) => (j.erstellt ? Math.max(0, Math.round((jetzt - Date.parse(j.erstellt)) / 1000)) : 0)).slice(0, 200);
  return {
    gueltig: gueltig(st, jetzt), abgleich_vor_s: st.abgleich ? Math.round((jetzt - st.abgleich) / 1000) : null,
    ereignis_vor_s: st.letztesEreignis ? Math.round((jetzt - st.letztesEreignis) / 1000) : null,
    eigen_linux: { ...z('eigen-linux'), wartezeiten_s }, eigen_windows: z('eigen-windows'),
    gh: { ...gh, belegt: gh.laufend + gh.wartend },
  };
}

// Freimeldung: ein Job ist fertig, sein Platz frei. Kandidaten = die aeltesten wartenden Laeufe
// oeffentlicher Repos der anderen Seite, aber nur wenn auf der freien Seite selbst nichts wartet
// (sonst nimmt GitHub den Platz sofort). gh_platz: GitHub-Platz frei und dort nichts wartend.
function freimeldung(st, job, ghMax = 20) {
  if (!job || job.status !== 'completed' || !gueltig(st)) return null;
  const s = job.seite;
  if (offen(st, s, 'queued').length) return null;
  let andere;
  if (s === 'eigen-linux') andere = offen(st, 'gh', 'queued').filter((j) => j.os === 'linux');
  else if (s === 'eigen-windows') andere = offen(st, 'gh', 'queued').filter((j) => j.os === 'windows');
  else {
    const g = stand(st).gh;
    if (g.belegt >= ghMax) return null;
    andere = [...offen(st, 'eigen-linux', 'queued'), ...offen(st, 'eigen-windows', 'queued')];
  }
  const runs = [];
  for (const j of andere.filter((x) => !x.privat && x.run_id).sort(nachAlter)) {
    if (!runs.some((r) => r.run_id === j.run_id)) runs.push({ repo: j.repo, run_id: j.run_id });
    if (runs.length >= 3) break;
  }
  if (!runs.length) return null;
  st.seq++;
  const fm = { seq: st.seq, seite: s, gh_platz: s === 'gh', kandidaten: runs, zeit: new Date().toISOString() };
  st.freimeldungen.push(fm);
  if (st.freimeldungen.length > 20) st.freimeldungen.shift();
  return fm;
}

// GitHub-gehostete Runner fuers NOC (Kacheln, Stefan 11.12.2026): je laufender Job eine Kachel,
// dazu die Grenze (Plaetze) und wie viele Jobs dort warten.
function githubSicht(st, jetzt = Date.now(), ghMax = 20) {
  const laufend = offen(st, 'gh', 'in_progress').sort((a, b) => String(a.seit || '').localeCompare(String(b.seit || '')))
    .map((j) => ({ repo: j.repo, workflow: j.workflow, job: j.job, branch: j.branch, os: j.os, runner: j.runner, url: j.url,
      seit: j.seit, laufzeit_s: j.seit ? Math.max(0, Math.round((jetzt - Date.parse(j.seit)) / 1000)) : null }));
  const wartend = offen(st, 'gh', 'queued');
  return { max: ghMax, laufend, wartend: wartend.length,
    aeltester_wartend_s: wartend.reduce((m, j) => Math.max(m, j.erstellt ? Math.round((jetzt - Date.parse(j.erstellt)) / 1000) : 0), 0) || null };
}

// NOC: Runner-Karten, Warteschlange und letzte Jobs aus dem Live-Stand ueberlagern, wenn er gilt.
function nocUeberlagern(z, st, jetzt = Date.now(), ghMax = 20) {
  if (!z || !gueltig(st, jetzt)) return z;
  const jobs = [...st.jobs.values()];
  const eigen = (j) => j.seite === 'eigen-linux' || j.seite === 'eigen-windows';
  const karte = (j) => ({ repo: j.repo, workflow: j.workflow, job: j.job, branch: j.branch, pr: null, url: j.url,
    schritt: null, schritte_fertig: null, schritte_gesamt: null, prozent: null, rest_s: null, seit: j.seit,
    laufzeit_s: j.seit ? Math.max(0, Math.round((jetzt - Date.parse(j.seit)) / 1000)) : null });
  const runner = (z.runner || []).map((r) => {
    const lauf = jobs.find((j) => j.status === 'in_progress' && j.runner === r.name);
    const fertig = jobs.find((j) => j.status === 'completed' && j.runner === r.name && r.job && j.url && j.url === r.job.url);
    if (lauf) {
      const job = r.job && r.job.url === lauf.url ? r.job : karte(lauf);   // Waechter-Fortschritt behalten
      return { ...r, online: true, busy: true, zustand: 'busy', job };
    }
    if (fertig) return { ...r, busy: false, zustand: r.online ? 'idle' : r.zustand, job: null };
    return r;
  });
  const wartend = jobs.filter((j) => eigen(j) && j.status === 'queued').sort(nachAlter);
  const warteschlange = wartend.slice(0, 15).map((j) => ({ repo: j.repo, workflow: j.workflow, job: j.job, branch: j.branch,
    pr: null, url: j.url, erstellt: j.erstellt, wartezeit_s: j.erstellt ? Math.round((jetzt - Date.parse(j.erstellt)) / 1000) : null }));
  const neueFertig = jobs.filter((j) => eigen(j) && j.status === 'completed' && j.runner)
    .map((j) => ({ repo: j.repo, workflow: j.workflow, job: j.job, branch: j.branch, pr: null, runner: j.runner, url: j.url,
      seit: j.seit, ende: j.ende, dauer_s: j.seit && j.ende ? Math.round((Date.parse(j.ende) - Date.parse(j.seit)) / 1000) : null,
      ergebnis: j.ergebnis }));
  const bekannt = new Set(neueFertig.map((x) => x.url));
  const letzte_jobs = [...neueFertig, ...(z.letzte_jobs || []).filter((x) => !bekannt.has(x.url))]
    .sort((a, b) => String(b.ende || '').localeCompare(String(a.ende || ''))).slice(0, 15);
  return { ...z, runner, warteschlange, wartend: wartend.length, letzte_jobs, github: githubSicht(st, jetzt, ghMax),
    live: { ereignis_vor_s: stand(st, jetzt).ereignis_vor_s } };
}

module.exports = { GUELTIG_MS, neuerStand, ereignis, abgleich, stand, freimeldung, nocUeberlagern, githubSicht, seite, gueltig };
