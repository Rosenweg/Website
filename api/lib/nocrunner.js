// Runner im NOC: reine Logik. Der Runner-Waechter (scripts/rw-runner-waechter.sh
// auf pve2) schickt nach jedem Lauf (jede Minute) seinen Zustand per POST; die
// Route (routes/nocrunner.js) haelt ihn im Speicher, das Cockpit holt ihn.
// Kein Zugriff auf GitHub von hier: was die API ueber die Runner weiss, hat der
// Waechter schon gelesen (GitHub-App), dieselbe Quelle wie seine Entscheide.

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;
// Der Waechter laeuft jede Minute: nach 5 Minuten ohne Bericht ist er selbst das Problem.
const STILL_MS = 5 * 60 * 1000;
// Stau: mehr als STAU_JOBS Jobs warten laenger als STAU_S (der Waechter zaehlt die langen).
const STAU_JOBS = 25;
const STAU_S = 20 * 60;
// ... oder ein einzelner Job wartet laenger als STAU_EINZEL_S.
const STAU_EINZEL_S = 45 * 60;
const istStau = (st) => !!st && (st.lange > STAU_JOBS || (st.aeltester_s || 0) > STAU_EINZEL_S);
const STAU_PAUSE_MS = 60 * 60 * 1000;

const text = (v, max) => (v == null ? '' : String(v)).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const URL_GH = /^https:\/\/github\.com\/[A-Za-z0-9._\/-]{1,200}$/;
const zahlOder = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const url = (v) => (URL_GH.test(String(v || '')) ? String(v) : null);
const ZEIT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const zeit = (v) => (ZEIT.test(String(v || '')) ? String(v) : null);
function jobPruefen(j) {
  if (!j || typeof j !== 'object') return null;
  return {
    repo: text(j.repo, 80), workflow: text(j.workflow, 100), job: text(j.job, 100),
    branch: text(j.branch, 100), pr: Number.isInteger(j.pr) ? j.pr : null, url: url(j.url),
    schritt: j.schritt ? text(j.schritt, 100) : null,
    schritte_fertig: zahlOder(j.schritte_fertig), schritte_gesamt: zahlOder(j.schritte_gesamt),
    laufzeit_s: zahlOder(j.laufzeit_s), prozent: zahlOder(j.prozent), rest_s: zahlOder(j.rest_s),
    seit: zeit(j.seit),
  };
}
// Letzte Jobs der eigenen Runner (fertig), neueste zuerst
const LETZTE_MAX = 15;
const ERGEBNISSE = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral', 'action_required', 'stale', 'startup_failure']);
function letzterPruefen(x) {
  x = x && typeof x === 'object' ? x : {};
  return {
    repo: text(x.repo, 80), workflow: text(x.workflow, 100), job: text(x.job, 100), branch: text(x.branch, 100),
    pr: Number.isInteger(x.pr) ? x.pr : null, runner: NAME.test(String(x.runner || '')) ? String(x.runner) : '',
    url: url(x.url), seit: zeit(x.seit), ende: zeit(x.ende), dauer_s: zahlOder(x.dauer_s),
    ergebnis: ERGEBNISSE.has(x.ergebnis) ? x.ergebnis : '',
  };
}
const zahl = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : null);

// Offene Laeufe: hoechstens so viele nimmt die API an (der Waechter schickt die aeltesten zuerst).
const OFFEN_MAX = 200;
const LAUF_STATUS = new Set(['in_progress', 'queued', 'waiting', 'pending', 'requested']);
const RUNNER_ARTEN = new Set(['eigen', 'github', 'macos']);
function offenPruefen(o) {
  o = o && typeof o === 'object' ? o : {};
  return {
    repo: text(o.repo, 80), workflow: text(o.workflow, 100), branch: text(o.branch, 100),
    pr: Number.isInteger(o.pr) ? o.pr : null,
    status: LAUF_STATUS.has(o.status) ? o.status : text(o.status, 20),
    event: text(o.event, 40), run_id: Number.isSafeInteger(o.run_id) && o.run_id > 0 ? o.run_id : null,
    versuch: zahl(o.versuch), url: url(o.url),
    erstellt: zeit(o.erstellt), gestartet: zeit(o.gestartet),
    alter_s: zahlOder(o.alter_s), eigen: zahl(o.eigen) || 0, github: zahl(o.github) || 0,
    mac: zahl(o.mac) || 0, wartend: zahl(o.wartend) || 0, fertig: zahl(o.fertig) || 0, gesamt: zahl(o.gesamt) || 0,
    arten: (Array.isArray(o.arten) ? o.arten : []).filter((a) => RUNNER_ARTEN.has(a)).slice(0, 3),
  };
}

// Eingang pruefen. Liefert { bericht } oder { fehler }.
function eingabePruefen(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.runner)) return { fehler: 'runner fehlt' };
  if (body.runner.length > 20) return { fehler: 'zu viele Runner' };
  const runner = [];
  for (const r of body.runner) {
    if (!r || typeof r !== 'object' || !NAME.test(String(r.name || ''))) return { fehler: 'Runner-Name ungueltig' };
    runner.push({
      name: String(r.name),
      art: r.art === 'windows' ? 'windows' : 'linux',
      knoten: text(r.knoten, 20),
      online: !!r.online,
      busy: !!r.busy,
      // vom Waechter gewollt an (Dienst laeuft bzw. Runner 1) - Windows: immer
      soll_an: !!r.soll_an,
      dienst_aktiv: !!r.dienst_aktiv,
      ct: text(r.ct, 20),
      job: jobPruefen(r.job),
      dienst_cpu_pct: zahlOder(r.dienst_cpu_pct), dienst_ram_b: zahlOder(r.dienst_ram_b),
      vm: r.vm && typeof r.vm === 'object'
        ? { cpu: zahlOder(r.vm.cpu), kerne: zahlOder(r.vm.kerne), ram: zahlOder(r.vm.ram), ram_gesamt: zahlOder(r.vm.ram_gesamt) } : null,
    });
  }
  const cts = (Array.isArray(body.cts) ? body.cts : []).slice(0, 10).map((c) => ({
    ct: text(c && c.ct, 20), knoten: text(c && c.knoten, 20), last: zahlOder(c && c.last), kerne: zahlOder(c && c.kerne),
    ram_gesamt_b: zahlOder(c && c.ram_gesamt_b), ram_frei_b: zahlOder(c && c.ram_frei_b),
  }));
  // wartende Jobs fuer eigene Runner (Linux und Windows), die am laengsten wartenden zuerst
  const warteschlange = (Array.isArray(body.warteschlange) ? body.warteschlange : []).slice(0, 15).map((w) => ({
    repo: text(w && w.repo, 80), workflow: text(w && w.workflow, 100), job: text(w && w.job, 100),
    branch: text(w && w.branch, 100), pr: w && Number.isInteger(w.pr) ? w.pr : null,
    url: url(w && w.url), erstellt: zeit(w && w.erstellt), wartezeit_s: zahlOder(w && w.wartezeit_s),
  }));
  const letzte_jobs = (Array.isArray(body.letzte_jobs) ? body.letzte_jobs : []).slice(0, LETZTE_MAX).map(letzterPruefen);
  const rel = body.release && typeof body.release === 'object' ? body.release : null;
  const relEintrag = (x) => ({
    repo: text(x && x.repo, 80), tag: text(x && x.tag, 40), seit: text(x && x.seit, 40),
    ergebnis: text(x && x.ergebnis, 40), versuche: zahlOder(x && x.versuche), url: url(x && x.url),
    grund: x && x.grund ? text(x.grund, 80) : null,
  });
  const release = rel ? {
    aktiv: !!rel.aktiv,
    parallel_max: zahlOder(rel.parallel_max),
    laeuft: (Array.isArray(rel.laeuft) ? rel.laeuft : []).slice(0, 5).map(relEintrag),
    wartend: (Array.isArray(rel.wartend) ? rel.wartend : []).slice(0, 20).map(relEintrag),
    uebersprungen: (Array.isArray(rel.uebersprungen) ? rel.uebersprungen : []).slice(0, 10).map(relEintrag),
    letzte: rel.letzte ? relEintrag(rel.letzte) : null,
    hinweis: rel.hinweis ? text(rel.hinweis, 200) : null,
  } : null;
  const st = body.stau && typeof body.stau === 'object' ? body.stau : null;
  const stau = st ? { wartend: zahlOder(st.wartend) || 0, lange: zahlOder(st.lange) || 0, aeltester_s: zahlOder(st.aeltester_s) } : null;
  // alle offenen Actions-Laeufe der Organisation (eigene Runner, GitHub, macOS, wartend)
  const offen = (Array.isArray(body.offen) ? body.offen : []).slice(0, OFFEN_MAX).map(offenPruefen);
  const sch = body.letzter_schaltvorgang;
  return { bericht: {
    runner, cts, warteschlange, letzte_jobs, release, stau, offen,
    wartend: zahl(body.wartend),
    trocken: !!body.trocken,
    fehler: body.fehler ? text(body.fehler, 300) : null,
    letzter_schaltvorgang: sch && typeof sch === 'object'
      ? { zeit: text(sch.zeit, 40), text: text(sch.text, 200) } : null,
  } };
}

// Fuer das NOC: Ampel, Warnungen, Liste.
function zusammenfassung(bericht, empfangen, jetzt = Date.now()) {
  if (!bericht) return { ampel: 'grau', waechter: { zustand: 'nie', alter_min: null }, runner: [], cts: [], warteschlange: [], letzte_jobs: [], warnungen: [], wartend: null, letzter_schaltvorgang: null };
  const alter = jetzt - empfangen;
  const still = alter > STILL_MS;
  const warnungen = [];
  if (still) warnungen.push(`Waechter meldet sich nicht (seit ${Math.round(alter / 60000)} Min)`);
  if (bericht.fehler) warnungen.push(`Waechter: ${bericht.fehler}`);
  const runner = bericht.runner.map((r) => {
    let zustand;
    if (r.online) zustand = r.busy ? 'busy' : 'idle';
    else zustand = r.dienst_aktiv ? 'startet' : 'aus';
    const ampel = (r.soll_an && !r.online) ? 'rot' : zustand === 'aus' ? 'grau' : 'gruen';
    if (r.soll_an && !r.online) warnungen.push(`${r.name} ist offline, soll aber laufen`);
    return { ...r, zustand, ampel };
  });
  const stauAktiv = istStau(bericht.stau);
  if (stauAktiv) warnungen.push(`Stau: ${bericht.stau.lange} Jobs warten laenger als ${STAU_S / 60} Min, aeltester ${Math.round((bericht.stau.aeltester_s || 0) / 60)} Min`);
  if (bericht.release && bericht.release.uebersprungen.length) warnungen.push(`Release uebersprungen: ${bericht.release.uebersprungen.map((u) => u.repo + ' ' + u.tag).join(', ')}`);
  // win-runner ist eine eigene VM, die dauernd laufen soll
  return {
    ampel: still || bericht.fehler || stauAktiv || runner.some((r) => r.ampel === 'rot') ? 'rot' : 'gruen',
    waechter: { zustand: still ? 'still' : bericht.fehler ? 'fehler' : 'ok', alter_min: Math.round(alter / 60000), trocken: bericht.trocken },
    runner,
    warnungen,
    wartend: bericht.wartend,
    cts: bericht.cts,
    warteschlange: bericht.warteschlange,
    letzte_jobs: bericht.letzte_jobs || [],
    offen: bericht.offen || [],
    release: bericht.release,
    stau: bericht.stau ? { ...bericht.stau, grenze_jobs: STAU_JOBS, grenze_min: STAU_S / 60, grenze_einzel_min: STAU_EINZEL_S / 60, aktiv: istStau(bericht.stau) } : null,
    letzter_schaltvorgang: bericht.letzter_schaltvorgang,
    zeit: new Date(empfangen).toISOString(),
  };
}

// Stau-Meldung: hoechstens eine je Stunde, dazu eine Entwarnung, wenn der Stau weg ist.
// zustand = { aktiv, gemeldet, zuletzt } wird veraendert; Rueckgabe 'alarm' | 'entwarnung' | null.
function stauEntscheiden(zustand, stau, jetzt = Date.now()) {
  if (!stau) return null;
  const ist = istStau(stau);
  if (ist) {
    zustand.aktiv = true;
    if (!zustand.gemeldet || jetzt - zustand.zuletzt >= STAU_PAUSE_MS) {
      zustand.gemeldet = true; zustand.zuletzt = jetzt;
      return 'alarm';
    }
    return null;
  }
  if (zustand.aktiv) {
    zustand.aktiv = false;
    if (zustand.gemeldet) { zustand.gemeldet = false; return 'entwarnung'; }
  }
  return null;
}

// Ohne Token (NOC_PUBLIC_OPEN): offene Laeufe und Release-Warteschlange mit Repo-, Workflow- und
// Branchnamen (Entscheid 09.12.: nur Zahlen sind nutzlos), aber ohne Links und Run-IDs.
// Feste Feldlisten, damit neue Felder nicht ungewollt oeffentlich werden; Warnungen ohne Text.
// Seit 10.12. gleich fuer die Runner-Karten (laufender Job), die Warteschlange und die letzten
// Jobs: Namen ja (dieselben Repos/Branches stehen schon in "offen"), Links nein.
const nur = (o, felder) => { const r = {}; for (const f of felder) if (o && o[f] !== undefined) r[f] = o[f]; return r; };
const OFFEN_FELDER = ['repo', 'workflow', 'branch', 'pr', 'status', 'event', 'erstellt', 'gestartet', 'alter_s',
  'eigen', 'github', 'mac', 'wartend', 'fertig', 'gesamt', 'arten'];
const REL_FELDER = ['repo', 'tag', 'seit', 'ergebnis', 'versuche'];
const JOB_FELDER = ['repo', 'workflow', 'job', 'branch', 'pr', 'seit', 'schritt', 'schritte_fertig', 'schritte_gesamt',
  'laufzeit_s', 'prozent', 'rest_s'];
const WARTE_FELDER = ['repo', 'workflow', 'job', 'branch', 'pr', 'erstellt', 'wartezeit_s'];
const GH_FELDER = ['repo', 'workflow', 'job', 'branch', 'os', 'runner', 'seit', 'laufzeit_s'];
const LETZTE_FELDER = ['repo', 'workflow', 'job', 'branch', 'pr', 'runner', 'seit', 'ende', 'dauer_s', 'ergebnis'];
const offenOeffentlich = (o) => nur(o, OFFEN_FELDER);
const relEintragOeffentlich = (x) => (x && typeof x === 'object' ? nur(x, REL_FELDER) : null);
const relOeffentlich = (r) => (r ? { aktiv: r.aktiv, parallel_max: r.parallel_max,
  laeuft: (r.laeuft || []).map(relEintragOeffentlich), wartend: (r.wartend || []).map(relEintragOeffentlich),
  uebersprungen: (r.uebersprungen || []).map(relEintragOeffentlich), letzte: relEintragOeffentlich(r.letzte) } : null);
function oeffentlich(z) {
  const job = (j) => (j ? nur(j, JOB_FELDER) : null);
  return { ...z, warnungen: z.warnungen.map(() => 'Warnung'), runner: z.runner.map((r) => ({ ...r, job: job(r.job) })),
    warteschlange: (z.warteschlange || []).map((w) => nur(w, WARTE_FELDER)),
    letzte_jobs: (z.letzte_jobs || []).map((x) => nur(x, LETZTE_FELDER)),
    ...(z.github ? { github: { ...z.github, laufend: (z.github.laufend || []).map((x) => nur(x, GH_FELDER)) } } : {}), offen: (z.offen || []).map(offenOeffentlich), release: relOeffentlich(z.release), letzter_schaltvorgang: z.letzter_schaltvorgang ? { zeit: z.letzter_schaltvorgang.zeit, text: '' } : null };
}

// Unterseite "Actions-Laeufe" (noc-actions.html): nur was die Seite braucht, laufende und
// wartende Laeufe getrennt, je die aeltesten zuerst; die Release-Warteschlange wartend nach "seit".
// Ein Lauf gilt als laufend, wenn GitHub ihn so meldet; queued/waiting/pending/requested warten.
function actionsSicht(z) {
  const offen = z.offen || [];
  const alter = (o) => -(o.alter_s || 0);
  const laufend = offen.filter((o) => o.status === 'in_progress').sort((a, b) => alter(a) - alter(b));
  const wartend = offen.filter((o) => o.status !== 'in_progress').sort((a, b) => alter(a) - alter(b));
  const summe = (k) => offen.reduce((s, o) => s + (o[k] || 0), 0);
  const rel = z.release ? { ...z.release, wartend: [...(z.release.wartend || [])].sort((a, b) => String(a.seit).localeCompare(String(b.seit))) } : null;
  const status = {};
  for (const o of offen) status[o.status] = (status[o.status] || 0) + 1;
  return {
    zeit: z.zeit || null, waechter: z.waechter, ampel: z.ampel, warnungen: z.warnungen,
    abgeschnitten: offen.length >= OFFEN_MAX,
    summen: { laeufe: offen.length, laufend: laufend.length, wartend: wartend.length, status,
      jobs_eigen: summe('eigen'), jobs_github: summe('github'), jobs_mac: summe('mac'), jobs_wartend: summe('wartend') },
    laufend, wartend, release: rel, stau: z.stau || null,
  };
}

module.exports = { actionsSicht, OFFEN_MAX, oeffentlich, stauEntscheiden, STAU_JOBS, STAU_S, STAU_EINZEL_S, eingabePruefen, zusammenfassung, STILL_MS };
