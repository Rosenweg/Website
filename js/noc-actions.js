// noc-actions — Unterseite des NOC (noc-actions.html): alle laufenden und wartenden
// GitHub-Actions-Laeufe der Organisation Rosenweg und die Release-Warteschlange.
//
// Daten: GET /api/isp/noc/public/actions (X-Noc-Token) bzw. /api/isp/noc/actions (angemeldet,
// Technik/Praesident). Die API liest nicht selbst bei GitHub: sie gibt den letzten Bericht des
// Runner-Waechters (pve2) weiter, dieselbe Quelle wie die Runner-Kachel. Darum kostet diese
// Seite kein GitHub-Kontingent; die Antwort traegt ein ETag (304 ohne neuen Bericht).
//
// Zugang wie im Cockpit (js/noc-cockpit.js): #token=… bzw. der im Tab gemerkte Wandbild-Token
// (sessionStorage noc_wandbild_token, vom Wandbild uebernommen) → oeffentlicher Endpunkt;
// sonst angemeldet → geschuetzter Endpunkt; sonst oeffentlich ohne Ausweis (NOC_PUBLIC_OPEN).
(function () {
  'use strict';

  const INTERVALL_MS = 30000;
  const SPEICHER = 'noc_wandbild_token';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // Token aus der Adresse lesen, merken (fuer F5) und aus der Adresszeile nehmen.
  const params = new URLSearchParams(location.search);
  const hashParams = new URLSearchParams((location.hash || '').replace(/^#/, ''));
  const urlToken = hashParams.get('token') || params.get('token') || '';
  let token = urlToken;
  try {
    if (urlToken) sessionStorage.setItem(SPEICHER, urlToken);
    token = token || sessionStorage.getItem(SPEICHER) || '';
  } catch (e) { /* Speicher gesperrt */ }
  if (urlToken) {
    params.delete('token');
    const rest = params.toString();
    try { history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '')); } catch (e) { /* egal */ }
  }
  // Aus isp-admin (eingebettetes Cockpit) zurueck dorthin, sonst zum Wandbild.
  if (document.referrer && /\/isp-admin(\.html)?(\?|#|$)/.test(new URL(document.referrer, location.href).pathname)) {
    $('zurueck').href = '/isp-admin.html';
  }

  const holen = (pfad) => {
    const auth = window.AuthentikAuth;
    if (!token && auth?.isLoggedIn?.()) return auth.apiFetch(pfad.replace('/public/', '/'), { cache: 'no-cache' });
    return fetch(pfad, { cache: 'no-cache', headers: token ? { 'X-Noc-Token': token } : {} });
  };

  const STATUS = {
    in_progress: ['läuft', 'text-emerald-300'],
    queued: ['in Warteschlange', 'text-amber-300'],
    waiting: ['wartet auf Freigabe', 'text-sky-300'],
    pending: ['wartet (Concurrency)', 'text-sky-300'],
    requested: ['angefragt', 'text-amber-300'],
  };
  const EREIGNIS = {
    push: 'Push', pull_request: 'PR', pull_request_target: 'PR (Ziel)', workflow_dispatch: 'von Hand / Wächter',
    schedule: 'Zeitplan', workflow_run: 'nach Lauf', workflow_call: 'Aufruf', release: 'Release',
    repository_dispatch: 'Auslöser', merge_group: 'Merge-Queue', dynamic: 'GitHub', create: 'Erstellt',
  };
  const ART = { eigen: 'eigen', github: 'GitHub', macos: 'macOS' };

  // Dauer kurz: 45 s, 12 min, 3 h 05, 2 T
  function dauer(s) {
    if (s == null || !Number.isFinite(s)) return '—';
    s = Math.max(0, Math.round(s));
    if (s < 90) return s + ' s';
    const m = Math.round(s / 60);
    if (m < 120) return m + ' min';
    const h = Math.floor(m / 60);
    if (h < 48) return h + ' h ' + String(m % 60).padStart(2, '0');
    return Math.round(h / 24) + ' T';
  }
  const uhr = (t) => (t ? new Date(t).toLocaleString('de-CH', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');

  let daten = null;      // letzte Antwort
  let empfangen = 0;     // wann geholt (fuer Laeufe ohne Zeitstempel)
  let laeuft = false;

  // Sekunden seit einem Zeitpunkt; ohne Zeitstempel: Alter laut Bericht + Zeit seit dem Bericht
  function seit(iso, alterS) {
    if (iso) return (Date.now() - new Date(iso).getTime()) / 1000;
    if (alterS == null) return null;
    const bericht = daten?.zeit ? new Date(daten.zeit).getTime() : empfangen;
    return alterS + (Date.now() - bericht) / 1000;
  }

  function zeile(o, istLaufend) {
    const repo = o.repo ? o.repo.replace(/^rosenweg-/, '') : '';
    const kopf = repo ? `${esc(repo)} · ${esc(o.workflow)}` : esc(STATUS[o.status]?.[0] || o.status);
    const name = o.url ? `<a class="gh" href="${esc(o.url)}" target="_blank" rel="noopener" title="auf GitHub öffnen">${kopf} ↗</a>` : kopf;
    const ref = [o.pr ? 'PR #' + o.pr : '', o.branch || ''].filter(Boolean).join(' · ');
    const ereignis = EREIGNIS[o.event] || o.event || '';
    const [stText, stKlasse] = STATUS[o.status] || [o.status || '—', 'text-slate-300'];
    const jobs = o.gesamt ? `${o.fertig}/${o.gesamt} fertig` : 'keine Jobs';
    const jobsWo = [o.eigen ? o.eigen + ' eigen' : '', o.github ? o.github + ' GitHub' : '', o.mac ? o.mac + ' macOS' : '',
      o.wartend ? `<span class="text-amber-300">${o.wartend} wartend</span>` : ''].filter(Boolean).join(', ');
    const arten = (o.arten || []).map((a) => `<span class="noc-tag tag-${esc(a)}">${esc(ART[a] || a)}</span>`).join(' ') || '<span class="text-slate-500">—</span>';
    // Laufend: Dauer seit Start; wartend: Wartezeit seit Anlage
    const t = istLaufend ? seit(o.gestartet || o.erstellt, o.alter_s) : seit(o.erstellt, o.alter_s);
    const titel = `angelegt ${uhr(o.erstellt)}${o.gestartet ? ' · gestartet ' + uhr(o.gestartet) : ''}${o.versuch > 1 ? ' · Versuch ' + o.versuch : ''}${o.run_id ? ' · Lauf ' + o.run_id : ''}`;
    return `<div class="lauf st-${esc(o.status)}" title="${esc(titel)}">
      <div class="name">${name}</div>
      <div class="zahl text-right lg:hidden">${esc(dauer(t))}</div>
      <div class="leise">${esc(ref || '—')}${ereignis ? ' · ' + esc(ereignis) : ''}${o.versuch > 1 ? ' · Versuch ' + o.versuch : ''}</div>
      <div class="${stKlasse} whitespace-nowrap lg:hidden text-right">${esc(stText)}</div>
      <div class="${stKlasse} whitespace-nowrap hidden lg:block">${esc(stText)}</div>
      <div class="leise">${jobs}${jobsWo ? ' · ' + jobsWo : ''}</div>
      <div class="flex flex-wrap gap-1 lg:justify-start justify-end">${arten}</div>
      <div class="zahl text-right hidden lg:block">${esc(dauer(t))}</div>
    </div>`;
  }

  function passt(o, f) {
    if (!f) return true;
    return [o.repo, o.workflow, o.branch, o.event, o.status, o.pr ? '#' + o.pr : ''].join(' ').toLowerCase().includes(f);
  }

  function releaseZeichnen(rl) {
    const ziel = $('release');
    if (!rl) {
      $('z-release').textContent = '—';
      $('z-release-leise').textContent = 'kein Stand vom Wächter';
      $('led-release').className = 'noc-led led-grau';
      ziel.innerHTML = '<div class="text-xs text-slate-500">Der Wächter meldet keine Release-Warteschlange.</div>';
      return;
    }
    const kurz = (r) => esc(String(r || '').replace(/^rosenweg-/, ''));
    const link = (x, inhalt) => (x.url ? `<a class="gh" href="${esc(x.url)}" target="_blank" rel="noopener">${inhalt} ↗</a>` : inhalt);
    const laufend = rl.laeuft || [];
    const wartend = rl.wartend || [];
    const skip = rl.uebersprungen || [];
    $('z-release').textContent = laufend.length + ' / ' + wartend.length;
    $('z-release-leise').textContent = 'läuft / wartend' + (rl.aktiv ? '' : ' · ausgeschaltet') + (skip.length ? ' · ' + skip.length + ' übersprungen' : '');
    $('led-release').className = 'noc-led ' + (skip.length ? 'led-red' : !rl.aktiv ? 'led-grau' : laufend.length ? 'led-green' : 'led-amber');
    $('k-release').textContent = (rl.aktiv ? 'aktiv' : 'aus') + (rl.parallel_max ? ' · höchstens ' + rl.parallel_max + ' gleichzeitig' : '');
    const liste = (arr, f) => (arr.length ? arr.map(f).join('') : '<div class="text-slate-500">—</div>');
    const zeileR = (inhalt, rechts) => `<div class="flex justify-between gap-2 py-0.5"><span class="truncate">${inhalt}</span><span class="shrink-0 text-slate-400">${rechts}</span></div>`;
    ziel.innerHTML = `
      <div class="noc-tile text-xs">
        <div class="noc-label">Läuft</div>
        ${liste(laufend, (x) => zeileR(link(x, `<span class="text-emerald-300">${kurz(x.repo)}</span> ${esc(x.tag)}${x.versuche ? ' (2. Versuch)' : ''}`), 'seit ' + esc(dauer(seit(x.seit)))))}
        <div class="noc-label mt-3">Wartend (Reihenfolge nach Merge-Zeit)</div>
        ${liste(wartend, (x, i) => zeileR(`<span class="text-slate-500">${i + 1}.</span> ${kurz(x.repo)} ${esc(x.tag)}`, 'fällig seit ' + esc(dauer(seit(x.seit)))))}
      </div>
      <div class="noc-tile text-xs">
        <div class="noc-label">Zuletzt</div>
        ${rl.letzte ? zeileR(link(rl.letzte, `${kurz(rl.letzte.repo)} ${esc(rl.letzte.tag)}`), esc(rl.letzte.ergebnis || '')) : '<div class="text-slate-500">—</div>'}
        <div class="noc-label mt-3">Übersprungen</div>
        ${liste(skip, (x) => zeileR(link(x, `<span class="text-rose-300">${kurz(x.repo)}</span> ${esc(x.tag)}`), esc(x.grund || 'zweimal fehlgeschlagen')))}
        ${rl.hinweis ? `<div class="mt-3 text-amber-300">${esc(rl.hinweis)}</div>` : ''}
      </div>`;
  }

  function zeichnen() {
    const d = daten;
    if (!d) return;
    const f = $('filter').value.trim().toLowerCase();
    const s = d.summen || {};
    $('z-laufend').textContent = s.laufend ?? '—';
    $('z-wartend').textContent = s.wartend ?? '—';
    const st = s.status || {};
    $('z-laufend-leise').textContent = (s.laeufe ?? 0) + ' offene Läufe' + (d.abgeschnitten ? ' (gekürzt)' : '');
    $('z-wartend-leise').textContent = ['queued', 'waiting', 'pending', 'requested'].filter((k) => st[k]).map((k) => st[k] + ' ' + STATUS[k][0]).join(' · ') || 'nichts wartet';
    $('z-jobs').textContent = (s.jobs_eigen || 0) + (s.jobs_github || 0) + (s.jobs_mac || 0);
    $('z-jobs-leise').textContent = `${s.jobs_eigen || 0} eigen · ${s.jobs_github || 0} GitHub · ${s.jobs_mac || 0} macOS · ${s.jobs_wartend || 0} Jobs wartend`;
    const laufend = (d.laufend || []).filter((o) => passt(o, f));
    const wartend = (d.wartend || []).filter((o) => passt(o, f));
    $('k-laufend').textContent = laufend.length + (f ? ' von ' + (d.laufend || []).length : '');
    $('k-wartend').textContent = wartend.length + (f ? ' von ' + (d.wartend || []).length : '');
    $('liste-laufend').innerHTML = laufend.length ? laufend.map((o) => zeile(o, true)).join('') : '<div class="text-xs text-slate-500">nichts läuft</div>';
    $('liste-wartend').innerHTML = wartend.length ? wartend.map((o) => zeile(o, false)).join('') : '<div class="text-xs text-slate-500">nichts wartet</div>';
    releaseZeichnen(d.release);
    const w = d.waechter || {};
    const wText = { ok: 'Wächter läuft', still: 'Wächter still', fehler: 'Wächter meldet Fehler', nie: 'Wächter hat nie gemeldet' }[w.zustand] || '';
    $('led').className = 'noc-led ' + ({ gruen: 'led-green', rot: 'led-red' }[d.ampel] || 'led-grau');
    $('stand').textContent = (d.zeit ? 'Stand ' + new Date(d.zeit).toLocaleTimeString('de-CH') : 'kein Bericht') + (wText ? ' · ' + wText : '');
    $('warnungen').textContent = (d.warnungen || []).join(' · ');
    $('fuss').textContent = d.stau && d.stau.aktiv ? `STAU: ${d.stau.lange} Jobs warten länger als ${d.stau.grenze_min} Min` : '';
  }

  function fehler(text) {
    const e = $('fehler');
    e.textContent = text || '';
    e.classList.toggle('hidden', !text);
  }

  async function laden() {
    if (laeuft || document.hidden) return;
    laeuft = true;
    try {
      const r = await holen('/api/isp/noc/public/actions');
      if (r.status === 401 || r.status === 403) {
        fehler(token ? 'Token ungültig.' : 'Kein Zugang: bitte anmelden (Technik/Präsident) oder die Seite aus dem NOC-Wandbild öffnen.');
        $('led').className = 'noc-led led-red';
        return;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      daten = await r.json();
      empfangen = Date.now();
      fehler('');
      zeichnen();
    } catch (e) {
      fehler('Actions-Läufe nicht lesbar: ' + e.message);
      $('led').className = 'noc-led led-red';
    } finally {
      laeuft = false;
    }
  }

  async function start() {
    // Anmeldung nur pruefen, nicht erzwingen: das Wandbild kommt mit Token.
    if (!token && window.AuthentikAuth?.init) {
      try { await window.AuthentikAuth.init({ requireAuth: false }); } catch (e) { /* dann ohne */ }
    }
    $('filter').addEventListener('input', zeichnen);
    $('jetzt').addEventListener('click', laden);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) laden(); });
    laden();
    setInterval(laden, INTERVALL_MS);
    // Dauern und Wartezeiten zwischen zwei Abrufen weiterzaehlen (ohne neuen Abruf)
    setInterval(() => { if (!document.hidden && document.activeElement !== $('filter')) zeichnen(); }, 10000);
  }

  start();
}());
