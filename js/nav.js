/**
 * Shared Navigation Component for Rosenweg Website
 * Loads STWEG data from /site-config.json (single source of truth)
 * Include via: <script src="/js/nav.js"></script>
 * Then call: RosenwegNav.init({ active: 'services' })
 */
// Wer Salz buchen darf (api/routes/salz.js LAGER_START): Rosenweg 2+4 =
// stweg7-bewohner, 9 = r9-bewohner, Kooperation im Rosenweg 10 =
// stweg4-bewohner, dazu die Technik. Steht im Bewohner-Menü (für Bewohner)
// und unter „Betrieb & Admin“ (daraus leiten die Stationen ab, wer den
// Starter der App Rosenweg Salz sieht, api/lib/stationapps.js).
const SALZ_NAV_GRUPPEN = 'technik,praesident,stweg7-bewohner,r9-bewohner,stweg4-bewohner';

// Mein Telefon und Smartphones: jede Person mit Rosenweg-Konto in einer
// Hausgruppe (die Seiten selbst verlangen nur die Anmeldung).
const TELEFON_NAV_GRUPPEN = 'bewohner,eigentuemer,ausschuss,technik,praesident,verwaltung';
// Waschküche: Räume gibt es nur für die eigene STWEG (api /api/wasch/rooms),
// also Bewohner/Eigentümer, dazu das Seitenrecht „waschküche“.
const WASCH_NAV_GRUPPEN = 'waschküche,bewohner,eigentuemer,technik,praesident';

// Web-Versionen der Rosenweg-Apps (Flutter, `flutter build web`): ausgerollt nach
// /app/<kurzname>/ (scripts/rw-web-ausrollen.sh --app), mit der Anmeldung der
// Website (eine Anmeldung für alles). Absolute Adresse, damit der Eintrag auch
// auf den Subdomains (stwegN., admin., ausschuss.) stimmt.
const APP_WEB = 'https://rosenweg4303.ch/app/';

// Menü „Verwaltung“ (Hausverwaltung je STWEG: stwegN-verwaltung, meg-verwaltung,
// api/lib/groups.js VERWALTUNG_GROUPS; ÜBERGANG: alte Gruppe „Verwaltung“). Das
// Menü selbst erscheint nur für diese Gruppen (data-nur-gruppe, auch nicht für Technik –
// die hat „Admin ↗“), jeder Eintrag nur mit dem Seitenrecht. Rechte-Schlüssel
// nur mit Umlaut (die API führt ASCII-Zeilen zusammen, api/lib/rechte-schluessel.js).
// Ohne eigenen Eintrag: kontakte (Reiter in der Objektverwaltung), verwaltung
// (öffentliche Seite „Hausverwaltung“ im Bewohner-Menü). Waschküche: die
// Verwaltung sieht Räume und Belegung ihrer STWEG (nur lesen, reservieren
// bleibt bei den Bewohnern); die Admin-Seite prüft auf Technik.
const VERWALTUNG_NAV_GRUPPE = 'verwaltung,' // ÜBERGANG, nach dem Umhängen in Authentik streichen
  + [1, 2, 3, 4, 5, 6, 7].map(n => `stweg${n}-verwaltung`).join(',') + ',meg-verwaltung';
const VERWALTUNG_NAV = [
  { label: '🏢 Objektverwaltung', href: 'objektverwaltung.html', key: 'verwaltung', permAny: 'objektverwaltung,wohnungsverwaltung,bewohner-verwaltung' },
  { label: '✍️ Unterschriften-Rückläufe', href: 'unterschriftenliste-ruecklaeufe.html', key: 'ruecklaeufe', permAny: 'wohnungsverwaltung' },
  { label: '🔧 Reklamationen', href: 'reklamationen.html', key: 'reklamationen', permAny: 'reklamationen' },
  { label: '🧰 Handwerker & Lieferanten', href: 'handwerker.html', key: 'handwerker', permAny: 'handwerker' },
  { label: '📝 Vollmachten', href: 'vollmachten.html', key: 'vollmachten', permAny: 'vollmachten' },
  { label: '💸 Auslagen', href: 'auslagen.html', key: 'auslagen', permAny: 'auslagen' },
  { label: '🏗 Projekte', href: 'projekte.html', key: 'projekte', permAny: 'projekte' },
  // Mitteilungen der STWEG schreiben: Rosenweg STWEG (Web-Version), Rechte wie in der App
  { label: '📣 STWEG-Mitteilungen', href: APP_WEB + 'stweg/', key: 'stweg-mitteilungen', permAny: 'stweg-mitteilungen' },
  { label: '🧺 Waschküche (Belegung)', href: 'waschkueche.html', key: 'waschküche', permAny: 'waschküche-admin' },
  { label: '🔢 Zähler & Verbrauch', href: 'zaehler.html', key: 'zähler', permAny: 'zähler' },
  { label: '⚡ Energie-Monitor', href: 'energie-monitor.html', key: 'energie', permAny: 'energie-monitor' },
  { label: '✉️ E-Mail-Verteiler', href: 'email-verteiler.html', key: 'verteiler', permAny: 'email-verteiler' },
];

// Services-Menu: kategorisierte Gruppen. Wird seit der Umstellung auf Rollen-
// Bereiche (Ausschuss ↗, Admin ↗) NICHT mehr als Menü gezeichnet; die Einträge
// fürs Volk stehen im Bewohner-Menü, die der Hausverwaltung in VERWALTUNG_NAV.
// Die Liste bleibt, weil api/lib/stationapps.js daraus die Starter der
// Stationen ableitet. Permissions: perm = data-perm, permAny = data-perm-any.
const SERVICES_GROUPS = [
  {
    title: 'Verwaltung & Objekte',
    icon: '🏠',
    items: [
      { label: 'Objektverwaltung', href: 'objektverwaltung.html', activeKey: 'verwaltung', permAny: 'wohnungsverwaltung,bewohner-verwaltung,verwaltung' },
      { label: 'Personen (Stammdaten)', href: 'personen.html', activeKey: 'personen', permAny: 'wohnungsverwaltung' },
      { label: 'Grundbuch erfassen', href: 'grundbuch.html', activeKey: 'grundbuch', permAny: 'eigentuemer,ausschuss' },
      { label: 'Verwaltung', href: 'verwaltung-admin.html', activeKey: 'verwaltungadmin', permAny: 'ausschuss,technik,praesident,verwaltung' },
      { label: 'Brief-Tracking', href: 'brief-tracking.html', activeKey: 'brief-tracking', permAny: 'ausschuss,technik,praesident' },
      { label: 'Vollmachten', href: 'vollmachten.html', activeKey: 'vollmachten', permAny: 'eigentuemer,ausschuss,technik,praesident,verwaltung,bewohner' },
      { label: 'Sitzungs-Doodle', href: 'sitzungs-doodle.html', activeKey: 'sitzungs-doodle', permAny: 'eigentuemer,ausschuss,technik,praesident,verwaltung,bewohner' },
    ],
  },
  {
    title: 'E-Mail',
    icon: '✉',
    items: [
      { label: 'E-Mail-Verteiler', href: 'email-verteiler.html', activeKey: 'verteiler', perm: 'email-verteiler' },
      { label: 'E-Mail-Archiv', href: 'email-archiv.html', activeKey: 'archiv', perm: 'email-archiv' },
      { label: 'E-Mail-Log', href: 'email-log.html', activeKey: 'emaillog', permAny: 'technik,praesident,ausschuss' },
    ],
  },
  {
    title: 'Mail-Outbox (Genehmigung)',
    icon: '🟡',
    items: [
      { label: 'Mail Outbox', href: 'verwaltung-mail-outbox.html', activeKey: 'verwaltung-mail-outbox', permAny: 'technik,praesident,mail-compose', badgeIds: ['nav-vmq-badge', 'nav-vmq-badge-mobile'] },
      { label: 'Mail schreiben (Ad-hoc)', href: 'mail-compose.html', activeKey: 'mail-compose', perm: 'mail-compose' },
      { label: 'Empfänger-Stammdaten', href: 'mail-empfaenger-admin.html', activeKey: 'mail-empfänger', perm: 'mail-empfänger' },
      { label: 'Freigabe-Regeln', href: 'mail-approval-config.html', activeKey: 'mail-approval-config', permAny: 'technik,praesident' },
      { label: 'Templates', href: 'mail-templates.html', activeKey: 'mail-templates', permAny: 'technik,praesident' },
    ],
  },
  {
    title: 'WhatsApp & Meldungen',
    icon: '💬',
    items: [
      { label: 'WhatsApp-Gateway', href: 'https://whatsapp.rosenweg4303.ch/', activeKey: 'whatsapp-bot', permAny: 'technik,praesident' },
      { label: 'Mein Telefon', href: 'mein-telefon.html', activeKey: 'mein-telefon', permAny: 'bewohner,eigentuemer,ausschuss,technik,praesident,verwaltung' },
      { label: 'Smartphones', href: 'smartphones.html', activeKey: 'smartphones', permAny: 'technik,praesident,bewohner' },
      { label: 'Reklamationen', href: 'reklamationen.html', activeKey: 'reklamationen', perm: 'reklamationen' },
      { label: 'Melde-Orte (QR-Codes)', href: 'melde-orte.html', activeKey: 'melde-orte', perm: 'reklamationen' },
      { label: 'Türschilder & Aushänge (QR)', href: 'tuerschilder.html', activeKey: 'tuerschilder', perm: 'reklamationen' },
      { label: 'Reklamationen (meine STWEG)', href: 'pages/reklamationen.html', activeKey: 'reklamationen', permAny: 'bewohner,eigentuemer,ausschuss,technik,praesident,verwaltung', stwegOnly: true },
    ],
  },
  {
    title: 'Betrieb & Admin',
    icon: '⚙',
    items: [
      { label: 'Energie-Monitor', href: 'energie-monitor.html', activeKey: 'energie', perm: 'energie-monitor' },
      { label: 'Zähler & Verbrauch', href: 'zaehler.html', activeKey: 'zähler', perm: 'zähler' },
      { label: 'Auslagen / Vorschüsse', href: 'auslagen.html', activeKey: 'auslagen', perm: 'auslagen' },
      { label: 'Stundensatz (Auslagen)', href: 'auslagen-stundensatz.html', activeKey: 'auslagen-stundensatz', perm: 'auslagen-stundensatz' },
      { label: 'Handwerker & Lieferanten', href: 'handwerker.html', activeKey: 'handwerker', perm: 'handwerker' },
      // Die Seite zeigt nur, was /api/salz/ich erlaubt. Die Stationen nehmen
      // für den App-Starter zusätzlich die Gruppen, die im Portal je Lager
      // stehen (api/lib/stationapps.js, ZUSATZ_GRUPPEN).
      { label: 'Salzvorrat', href: 'salz.html', activeKey: 'salz', permAny: SALZ_NAV_GRUPPEN },
      { label: 'Proxmox', href: 'proxmox-verwaltung.html', activeKey: 'proxmox', perm: 'proxmox-verwaltung' },
      // PBX-Admin (Asterisk, eigene Web-UI in CT 220): Seitenrecht pbx-admin = Technik + Präsident
      { label: 'PBX-Admin (Telefonanlage)', href: 'https://pbx.rosenweg4303.ch/', activeKey: 'pbx-admin', perm: 'pbx-admin' },
      // Zutrittsverwaltung (UniFi Access, eigener Host; die Seite verlangt
      // requireAdmin). Kennung auf den Stationen: rosenweg-access — dort ersetzt
      // sie die App Rosenweg Zutritt (os-stationen, pakete/rosenweg-zutritt).
      { label: 'Zutritt', href: 'https://access.rosenweg4303.ch/', activeKey: 'access', permAny: 'technik,praesident' },
      { label: 'Stationen', href: 'stationen.html', activeKey: 'stationen', permAny: 'technik,praesident' },
      { label: 'Sicherungen', href: 'sicherungen.html', activeKey: 'sicherungen', permAny: 'technik,praesident' },
      { label: 'Scanner', href: 'scanner.html', activeKey: 'scanner', permAny: 'technik,praesident' },
      { label: 'SSH-Zugang', href: 'ssh-zugriffsmatrix.html', activeKey: 'ssh-zugang', permAny: 'technik,praesident' },
      { label: 'NOC', href: 'noc-fullscreen.html', activeKey: 'noc', permAny: 'technik,praesident' },
      { label: 'Konto-Loeschungen', href: 'loeschungen.html', activeKey: 'loeschungen', perm: 'loeschungen' },
    ],
  },
];

const RosenwegNav = {
  _config: null,

  _esc(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },

  _renderServiceItem(item, base, active, isMobile) {
    // STWEG-only-Eintraege (relative pages/-Links) nur auf STWEG-Sites zeigen,
    // sonst broken Link auf www/isp.
    if (item.stwegOnly && !this._isStwegSite()) return '';
    const permAttr = item.perm
      ? `data-perm="${this._esc(item.perm)}"`
      : item.permAny ? `data-perm-any="${this._esc(item.permAny)}"` : '';
    const activeClass = active === item.activeKey
      ? (isMobile ? 'bg-blue-50 text-blue-700 font-medium' : 'bg-blue-50 text-blue-600')
      : 'text-gray-700 hover:bg-gray-50 hover:text-blue-600';
    const cls = isMobile
      ? `block px-3 py-2 rounded text-sm ${activeClass}`
      : `block px-3 py-1.5 rounded text-sm ${activeClass}`;
    const badge = (item.badgeIds || []).length > 0
      ? `<span id="${item.badgeIds[isMobile ? 1 : 0] || item.badgeIds[0]}" class="hidden bg-amber-100 text-amber-800 text-xs px-1.5 py-0.5 rounded-full font-semibold ml-2"></span>`
      : '';
    const flex = badge ? 'flex items-center justify-between' : '';
    return `<a href="${base}${item.href}" ${permAttr} class="${cls} ${flex}"><span>${this._esc(item.label)}</span>${badge}</a>`;
  },

  _renderServicesMegaMenu(active, base) {
    const cols = SERVICES_GROUPS.map(g => `
      <div class="nav-mega-col" data-mega-col="${this._esc(g.title)}">
        <h3 class="text-xs font-bold uppercase tracking-wide text-gray-500 mb-2 px-3 flex items-center gap-1.5">
          <span class="text-base">${g.icon}</span>${this._esc(g.title)}
        </h3>
        <div class="space-y-0.5">
          ${g.items.map(it => this._renderServiceItem(it, base, active, false)).join('\n          ')}
        </div>
      </div>`).join('');
    return `
      <div class="nav-dropdown-menu hidden absolute left-0 mt-1 bg-white rounded-xl shadow-2xl border border-gray-200 p-5 z-50" style="width: min(1100px, calc(100vw - 2rem));">
        <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-x-4 gap-y-3">
          ${cols}
        </div>
      </div>`;
  },

  _renderServicesMobile(active, base) {
    return SERVICES_GROUPS.map((g, i) => `
      <details class="nav-mobile-group" data-mobile-group="${this._esc(g.title)}"${i === 0 ? ' open' : ''}>
        <summary class="px-3 py-2 text-xs font-semibold text-gray-500 uppercase cursor-pointer flex items-center gap-1.5 hover:bg-gray-50 rounded">
          <span>${g.icon}</span>${this._esc(g.title)}
        </summary>
        <div class="pl-2 space-y-0.5">
          ${g.items.map(it => this._renderServiceItem(it, base, active, true)).join('\n          ')}
        </div>
      </details>`).join('');
  },

  async init(opts = {}) {
    const nav = document.getElementById('main-nav');
    if (!nav) return;

    const active = opts.active || '';
    const basePath = opts.basePath || this._detectBasePath();

    // Audience-Subdomains (admin./ausschuss.rosenweg4303.ch): fokussierte Nav,
    // Seiten-Zuordnung live aus den Zugriffsrechten (/api/nav/audience-map).
    const host = (typeof window !== 'undefined' && window.location.hostname) || '';
    const audience = host === 'admin.rosenweg4303.ch' ? 'admin'
      : host === 'ausschuss.rosenweg4303.ch' ? 'ausschuss' : null;
    if (audience) {
      let map = {};
      try { const r = await fetch('/api/nav/audience-map'); if (r.ok) map = await r.json(); } catch {}
      nav.innerHTML = this._renderAudience(audience, map, active);
      this._setupDropdowns();
      this._setupAuth(basePath);
      this._publishNavHeight(nav);
      return;
    }

    // Satelliten-Subdomains (z.B. mqtt.rosenweg4303.ch) setzen window.__NAV_BASE__,
    // damit Logo + Home + Menü auf die Hauptseite (www) zeigen statt relativ auf den
    // eigenen Host. Der site-config-/Auth-Pfad bleibt relativ (same-origin, kein CORS).
    const linkBase = (typeof window !== 'undefined' && window.__NAV_BASE__) || basePath;

    this._injectMobileAssets(linkBase);
    await this._loadConfig(basePath);
    nav.innerHTML = this._render(active, linkBase);
    this._setupMobile();
    this._setupDropdowns();
    this._setupAuth(basePath);
    this._wrapLooseTables();
    this._observeDynamicTables();
    this._publishNavHeight(nav);
  },

  // Nav-Höhe als CSS-Variable veroeffentlichen, damit Seiten mit
  // position:sticky;top:Npx nicht auf hartgecodete Pixel angewiesen sind.
  // Beispiel: .search-bar { position: sticky; top: var(--rosenweg-nav-h, 64px); }
  _publishNavHeight(nav) {
    const set = () => {
      const h = nav.offsetHeight || 64;
      document.documentElement.style.setProperty('--rosenweg-nav-h', h + 'px');
    };
    set();
    // Bei Viewport-Wechsel (Hamburger oeffnen/schliessen) neu messen
    window.addEventListener('resize', set);
    new ResizeObserver(set).observe(nav);
  },

  // MutationObserver: viele Seiten rendern Tabellen dynamisch via
  // el.innerHTML = '&lt;table&gt;...'. Diese werden vom initialen Wrap nicht
  // erfasst. Wir beobachten body für neue Tabellen und wrappen sie
  // nachtraeglich.
  _observeDynamicTables() {
    const obs = new MutationObserver(muts => {
      let hasNewTable = false;
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'TABLE' || n.querySelector?.('table')) {
            hasNewTable = true; break;
          }
        }
        if (hasNewTable) break;
      }
      if (hasNewTable) this._wrapLooseTables();
    });
    obs.observe(document.body, { childList: true, subtree: true });
  },

  // Mobile-Optimization Layer: laedt /css/mobile.css einmal global, setzt
  // theme-color und apple-touch-icon damit die Seite als PWA-Vorstufe
  // ordentlich aussieht auf iPhone-Home-Screen.
  _injectMobileAssets(base) {
    if (document.getElementById('rosenweg-mobile-css')) return;
    const head = document.head;
    // CSS
    const link = document.createElement('link');
    link.id = 'rosenweg-mobile-css';
    link.rel = 'stylesheet';
    link.href = base + 'css/mobile.css?v=1';
    head.appendChild(link);
    // theme-color (Browser-UI faerben)
    if (!document.querySelector('meta[name="theme-color"]')) {
      const tc = document.createElement('meta');
      tc.name = 'theme-color';
      tc.content = '#1e40af'; // Tailwind blue-800
      head.appendChild(tc);
    }
    // Apple Touch Icon
    if (!document.querySelector('link[rel="apple-touch-icon"]')) {
      const ai = document.createElement('link');
      ai.rel = 'apple-touch-icon';
      ai.href = base + 'logo-rosenweg.png';
      head.appendChild(ai);
    }
    // Apple Mobile Web App für 'Add to Home Screen'-Erlebnis
    if (!document.querySelector('meta[name="apple-mobile-web-app-capable"]')) {
      const am = document.createElement('meta');
      am.name = 'apple-mobile-web-app-capable';
      am.content = 'yes';
      head.appendChild(am);
    }
  },

  // Tabellen ohne overflow-x-auto-Wrapper bekommen automatisch einen,
  // damit sie auf Mobile horizontal scrollen statt das Layout zu sprengen.
  _wrapLooseTables() {
    const tables = document.querySelectorAll('table');
    tables.forEach(t => {
      const parent = t.parentElement;
      if (!parent) return;
      // Hat schon einen Scroll-Wrapper? Dann nichts tun.
      const pc = parent.className || '';
      if (/overflow-x-auto|overflow-auto|table-mobile-wrap/.test(pc)) return;
      // Tabellen in Modal-Dialogen mit fixer Höhe ueberspringen
      if (parent.closest('.fixed.inset-0')) return;
      const wrap = document.createElement('div');
      wrap.className = 'table-mobile-wrap';
      parent.insertBefore(wrap, t);
      wrap.appendChild(t);
    });
  },

  async _loadConfig(base) {
    if (this._config) return;
    try {
      const res = await fetch(base + 'site-config.json');
      this._config = await res.json();
    } catch (e) {
      this._config = { stwegen: [] };
    }
  },

  _detectBasePath() {
    const path = window.location.pathname;
    if (path.includes('/stweg')) {
      if (path.includes('/pages/')) return '../../';
      if (path.includes('/stweg')) return '../';
    }
    return '/';
  },

  // Sind wir auf einer STWEG-Webseite? (stweg1-7/meg-Subdomain, rosenweg9/rosenweg1-Domain,
  // oder Direktzugriff /stwegN/...). Steuert STWEG-only-Nav-Eintraege (relative pages/-Links).
  // Adresse der Reklamationsseite der aktuellen STWEG-Seite, sonst null.
  // Subdomain stwegN.rosenweg4303.ch: /pages/reklamationen.html; Direktzugriff
  // /stwegN/…: /stwegN/pages/reklamationen.html.
  _stwegReklHref() {
    if (typeof window === 'undefined' || !this._isStwegSite()) return null;
    const m = (window.location.pathname || '').match(/^\/(stweg[1-7]|meg)\//);
    return m ? `/${m[1]}/pages/reklamationen.html` : '/pages/reklamationen.html';
  },

  _isStwegSite() {
    const h = (typeof window !== 'undefined' && window.location.hostname) || '';
    const p = (typeof window !== 'undefined' && window.location.pathname) || '';
    return /^(stweg[1-7]|meg)\.rosenweg4303\.ch$/.test(h)
      || /(^|\.)rosenweg9\.ch$/.test(h)
      || /(^|\.)rosenweg1\.ch$/.test(h)
      || p.includes('/stweg');
  },

  // Seiten-Registry = nur METADATEN (Datei/Label/Gruppe/perm-Schlüssel).
  // Die AUDIENCE pro Seite wird NICHT hier festgelegt, sondern live aus den
  // Zugriffsrechten abgeleitet (api /api/nav/audience-map, Schlüssel = perm):
  //   *-ausschuss-Gruppe -> ausschuss · nur technik/Präsident -> admin.
  // Seite ohne Rechte-Eintrag = nur technik = admin.
  _pages() {
    return [
      { href: 'https://isp.rosenweg4303.ch/', label: 'ISP / Netzwerk', group: 'Infrastruktur', perm: 'isp' },
      { href: 'proxmox-verwaltung.html', label: 'Proxmox', group: 'Infrastruktur', perm: 'proxmox-verwaltung' },
      { href: 'stationen.html', label: 'Stationen', group: 'Infrastruktur', perm: 'stationen', aud: ['admin'] },
      { href: 'sicherungen.html', label: 'Sicherungen (PBS, PC-Abbilder)', group: 'Infrastruktur', permAny: 'technik,praesident', aud: ['admin'] },
      { href: 'scanner.html', label: 'Scanner (Konten, Passwort-Zettel)', group: 'Infrastruktur', permAny: 'technik,praesident', aud: ['admin'] },
      { href: 'ssh-zugriffsmatrix.html', label: 'SSH-Zugang & Zugriffsmatrix', group: 'Infrastruktur', permAny: 'technik,praesident', aud: ['admin'] },
      { href: 'noc-fullscreen.html', label: 'NOC — Wandbildschirm', group: 'Infrastruktur', permAny: 'technik,praesident', aud: ['admin'] },
      { href: 'energie-config.html', label: 'Zählerverwaltung', group: 'Infrastruktur', perm: 'energie-config' },
      { href: 'https://mqtt.rosenweg4303.ch/', label: 'MQTT-Browser', group: 'Infrastruktur', perm: 'mqtt' },
      { href: 'https://whatsapp.rosenweg4303.ch/', label: 'WhatsApp-Gateway', group: 'Infrastruktur', perm: 'whatsapp-bot', aud: ['admin'] },
      { href: 'https://pbx.rosenweg4303.ch/', label: 'PBX-Admin (Telefonanlage)', group: 'Infrastruktur', perm: 'pbx-admin', aud: ['admin'] },
      { href: 'mail-approval-config.html', label: 'Mail-Freigabe-Regeln', group: 'Mail-Betrieb', perm: 'mail-approval-config' },
      { href: 'mail-templates.html', label: 'Vorlagen', group: 'Mail-Betrieb', perm: 'mail-templates' },
      { href: 'email-log.html', label: 'Mail-Log', group: 'Mail-Betrieb', perm: 'email-log' },
      { href: 'email-archiv.html', label: 'Mail-Archiv', group: 'Mail-Betrieb', perm: 'email-archiv' },
      { href: 'mail-empfaenger-admin.html', label: 'Empfänger', group: 'Mail-Betrieb', perm: 'mail-empfänger' },
      { href: 'verwaltung-mail-outbox.html', label: 'Mail-Outbox', group: 'Mail-Betrieb', perm: 'verwaltung-mail-outbox' },
      { href: 'email-verteiler.html', label: 'Mail-Verteiler', group: 'Mail-Betrieb', perm: 'email-verteiler', aud: ['admin'] },
      { href: 'rechteverwaltung.html', label: 'Rechte', group: 'System', perm: 'rechteverwaltung' },
      { href: 'verwaltung-admin.html', label: 'Hausverwaltung-Admin', group: 'System', perm: 'verwaltung-admin' },
      { href: 'auslagen.html', label: 'Auslagen', group: 'Vorgänge', perm: 'auslagen' },
      { href: 'auslagen-stundensatz.html', label: 'Stundensätze', group: 'Vorgänge', perm: 'auslagen-stundensatz' },
      { href: 'handwerker.html', label: 'Handwerker', group: 'Vorgänge', perm: 'handwerker' },
      { href: 'salz.html', label: 'Salzvorrat', group: 'Vorgänge', permAny: 'technik,praesident', aud: ['admin'] },
      { href: 'vollmachten.html', label: 'Vollmachten', group: 'Vorgänge', perm: 'vollmachten' },
      { href: 'projekte.html', label: 'Projekte', group: 'Vorgänge', perm: 'projekte' },
      { href: 'reklamationen.html', label: 'Reklamationen', group: 'Vorgänge', perm: 'reklamationen' },
      { href: 'melde-orte.html', label: 'Melde-Orte (QR)', group: 'Vorgänge', perm: 'reklamationen' },
      { href: 'tuerschilder.html', label: 'Türschilder & Aushänge (QR)', group: 'Vorgänge', perm: 'reklamationen' },
      { href: 'loeschungen.html', label: 'Löschungen', group: 'Vorgänge', perm: 'loeschungen' },
      { href: 'echtheitspruefung.html', label: 'Echtheitsprüfung', group: 'Vorgänge', perm: 'echtheitspruefung' },
      { href: 'brief-tracking.html', label: 'Brief-Tracking', group: 'Vorgänge', perm: 'brief-tracking' },
      { href: 'objektverwaltung.html', label: 'Objektverwaltung', group: 'Verwaltung', perm: 'objektverwaltung', aud: ['admin', 'ausschuss'] },
      { href: 'unterschriftenliste-ruecklaeufe.html', label: 'Unterschriften-Rückläufe', group: 'Verwaltung', perm: 'wohnungsverwaltung', aud: ['admin', 'ausschuss'] },
      { href: 'grundbuch.html', label: 'Grundbuch', group: 'Verwaltung', perm: 'grundbuch' },
      { href: 'stweg-module.html', label: 'STWEG-Module', group: 'Verwaltung', perm: 'stweg-module', aud: ['admin', 'ausschuss'] },
      { href: APP_WEB + 'stweg/', label: 'STWEG-Mitteilungen', group: 'Verwaltung', perm: 'stweg-mitteilungen', aud: ['admin', 'ausschuss'] },
      { href: 'mail-compose.html', label: 'Mail schreiben', group: 'Mail-Betrieb', perm: 'mail-compose' },
    ];
  },

  // Fokussierte Audience-Nav (admin./ausschuss.) — Logo->Hauptseite, gruppierte
  // Dropdowns; welche Seite in welche Audience faellt, kommt aus `map` (Rechte).
  _renderAudience(audience, map, active) {
    const home = 'https://www.rosenweg4303.ch/';
    const curr = ((typeof window !== 'undefined' && window.location.pathname.split('/').pop()) || '').toLowerCase();
    const pages = this._pages().filter(p => (p.aud || (map && map[p.perm]) || ['admin']).includes(audience));
    const groups = {};
    pages.forEach(p => { (groups[p.group] = groups[p.group] || []).push(p); });
    const link = (p) => {
      const ext = /^https?:/.test(p.href);
      const href = ext ? p.href : '/' + p.href;
      const act = (!ext && p.href.toLowerCase() === curr) ? 'bg-blue-50 text-blue-600 font-medium' : 'text-gray-700 hover:bg-gray-50';
      return `<a href="${this._esc(href)}" class="${act} block px-4 py-2 text-sm rounded">${this._esc(p.label)}${ext ? ' ↗' : ''}</a>`;
    };
    const dropdowns = Object.entries(groups).map(([g, ps]) => `
      <div class="relative nav-dropdown">
        <button class="text-gray-700 hover:text-blue-600 px-3 py-2 text-sm transition flex items-center gap-1">${this._esc(g)}
          <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/></svg></button>
        <div class="nav-dropdown-menu hidden absolute left-0 mt-1 w-56 bg-white rounded-lg shadow-lg border py-1 z-50">${ps.map(link).join('')}</div>
      </div>`).join('');
    const labelMap = { admin: 'Admin · Technik / Präsident', ausschuss: 'Ausschuss' };
    return `
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
      <div class="flex justify-between items-center h-16">
        <div class="flex items-center gap-3 min-w-0">
          <a href="${home}" class="flex items-center shrink-0" title="Zur Hauptseite"><img src="${home}logo-rosenweg.png" alt="Rosenweg" class="h-10 w-auto"></a>
          <span class="text-gray-300 hidden sm:inline">/</span>
          <span class="font-semibold text-gray-800 truncate">${this._esc(labelMap[audience] || audience)}</span>
        </div>
        <div class="hidden md:flex items-center gap-1">${dropdowns}</div>
        <div class="flex items-center gap-2">
          <a href="${home}" class="px-3 py-2 text-sm text-gray-500 hover:text-blue-600 transition hidden sm:inline">← Hauptseite</a>
          <div id="nav-auth" class="hidden sm:flex items-center gap-2 pl-2 border-l">
            <a href="${home}profil.html" id="nav-user-link" class="text-sm text-gray-600 hover:text-blue-600 hidden"></a>
            <button id="nav-login-btn" class="text-sm bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 transition hidden">Anmelden</button>
            <button id="nav-logout-btn" class="text-sm text-gray-500 hover:text-red-600 transition hidden">Abmelden</button>
          </div>
        </div>
      </div>
    </div>`;
  },

  _renderSatellite(cfg, base) {
    const links = (cfg.links || []).map(l => {
      const href = /^https?:/.test(l.href) ? l.href : base + l.href;
      return `<a href="${this._esc(href)}" class="px-3 py-2 text-sm text-gray-600 hover:text-blue-600 transition">${this._esc(l.label)}</a>`;
    }).join('');
    return `
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
      <div class="flex justify-between items-center h-16">
        <div class="flex items-center gap-3 min-w-0">
          <a href="${base}" class="flex items-center shrink-0" title="Zur Hauptseite">
            <img src="${base}logo-rosenweg.png" alt="Rosenweg" class="h-10 w-auto">
          </a>
          ${cfg.title ? `<span class="text-gray-300 hidden sm:inline">/</span><span class="font-semibold text-gray-800 truncate">${this._esc(cfg.title)}</span>` : ''}
        </div>
        <div class="flex items-center gap-1">
          <div class="hidden sm:flex items-center gap-1">${links}</div>
          <a href="${base}" class="px-3 py-2 text-sm text-gray-500 hover:text-blue-600 transition">← Hauptseite</a>
          <div id="nav-auth" class="hidden sm:flex items-center gap-2 ml-2 pl-2 border-l">
            <a href="${base}profil.html" id="nav-user-link" class="text-sm text-gray-600 hover:text-blue-600 hidden"></a>
            <button id="nav-login-btn" class="text-sm bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 transition hidden">Anmelden</button>
            <button id="nav-logout-btn" class="text-sm text-gray-500 hover:text-red-600 transition hidden">Abmelden</button>
          </div>
        </div>
      </div>
    </div>`;
  },

  _render(active, base) {
    // Satelliten-/Kompakt-Nav (z.B. mqtt.rosenweg4303.ch): nur Logo -> Hauptseite,
    // Seitentitel + wenige passende Links. Verhindert die ueberladene Hauptnav.
    if (typeof window !== 'undefined' && window.__NAV_SATELLITE__) {
      return this._renderSatellite(window.__NAV_SATELLITE__, base);
    }
    const a = (key) => active === key ? 'text-blue-600 font-semibold' : 'text-gray-700 hover:text-blue-600';
    const dropA = (key) => active === key ? 'bg-blue-50 text-blue-600' : 'text-gray-700 hover:bg-gray-50';
    const stwegen = this._config?.stwegen || [];
    // Auf einer STWEG-Seite: deren Reklamationsseite (stwegN/pages/reklamationen.html)
    // im Bewohner-Menue verlinken (Entscheid Stefan 27.11.2026: Seiten bleiben).
    const reklHref = this._stwegReklHref();
    const stwegReklD = reklHref ? `<a href="${this._esc(reklHref)}" class="${dropA('reklamationen')} block px-4 py-2 text-sm">📋 Reklamationen dieser STWEG</a>` : '';
    const stwegReklM = reklHref ? `<a href="${this._esc(reklHref)}" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📋 Reklamationen dieser STWEG</a>` : '';

    // STWEG/MEG leben in eigenen Frontend-Containern auf Subdomains
    // (stwegN.rosenweg4303.ch, meg.rosenweg4303.ch). Links daher absolut
    // ueber den slug aus site-config — nicht mehr ueber den www-Pfad.
    const sub = s => `https://${this._esc(s.slug || ('stweg' + parseInt(s.nr)))}.rosenweg4303.ch/`;

    const desktopLinks = stwegen.map(s => {
      const label = `${this._esc(s.name)} – ${this._esc(s.adressen)}`;
      const sep = s.nr === 8 ? '<hr class="my-1">' : '';
      return `${sep}<a href="${sub(s)}" class="${dropA(s.slug || ('stweg' + parseInt(s.nr)))} block px-4 py-2 text-sm">${label}</a>`;
    }).join('\n              ');

    const mobileLinks = stwegen.map(s =>
      `<a href="${sub(s)}" class="text-sm text-gray-700 hover:bg-gray-100 rounded px-2 py-1">${this._esc(s.name)}</a>`
    ).join('\n          ');

    return `
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
      <div class="flex justify-between h-16">
        <div class="flex items-center">
          <a href="${base}" class="flex items-center">
            <img src="${base}logo-rosenweg.png" alt="Rosenweg" class="h-12 w-auto">
            <span class="ml-2 text-lg font-semibold text-gray-800 hidden sm:block">Rosenweg</span>
          </a>
        </div>

        <!-- Desktop Nav -->
        <div class="hidden lg:flex items-center space-x-1">
          <a href="${base}dashboard.html" class="${a('dashboard')} px-3 py-2 text-sm transition">📊 Dashboard</a>

          <!-- Gebäude Dropdown -->
          <div class="relative nav-dropdown">
            <button class="${a('gebaeude')} px-3 py-2 text-sm transition flex items-center gap-1">
              Gebäude
              <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/></svg>
            </button>
            <div class="nav-dropdown-menu hidden absolute left-0 mt-1 w-56 bg-white rounded-lg shadow-lg border py-1 z-50">
              ${desktopLinks}
            </div>
          </div>

          <!-- Bewohner-Dropdown (Info + Service für alle / Bewohner / Eigentümer) -->
          <!-- WLAN und TV liegen NUR auf dem ISP-Frontend: Das Haupt-Dockerfile
               entfernt wlan.html und tv.html aus diesem Image. Relative Links
               darauf antworten hier mit 404 — am 29.08.2026 so vorgefunden.
               Darum absolut. Dasselbe gilt fuer isp*.html, netzwerk.html,
               verbindungen.html, dmarc.html und accesspoints.html, die schon absolut verlinkt sind. -->
          <div class="relative nav-dropdown">
            <button class="${a('bewohner')} px-3 py-2 text-sm transition flex items-center gap-1">
              Bewohner
              <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/></svg>
            </button>
            <div class="nav-dropdown-menu hidden absolute left-0 mt-1 w-56 bg-white rounded-lg shadow-lg border py-1 z-50">
              <a href="${base}telefonbuch.html" class="${dropA('telefonbuch')} block px-4 py-2 text-sm">📇 Telefonbuch</a>
              <a href="https://isp.rosenweg4303.ch/wlan.html" class="${dropA('wlan')} block px-4 py-2 text-sm">📶 WLAN-Zugang</a>
              <a href="https://isp.rosenweg4303.ch/accesspoints.html" data-perm-any="technik" class="${dropA('accesspoints')} block px-4 py-2 text-sm">📡 Access Points</a>
              <a href="https://isp.rosenweg4303.ch/tv.html" class="${dropA('tv')} block px-4 py-2 text-sm">📺 TV / Fernsehen</a>
              <a href="https://pwa.rosenweg4303.ch/reparatur/" class="block px-4 py-2 text-sm text-gray-600 hover:bg-gray-50">🔧 Schaden melden ↗</a>
              ${stwegReklD}
              <a href="${base}mein-telefon.html" data-perm-any="${TELEFON_NAV_GRUPPEN}" class="${dropA('mein-telefon')} block px-4 py-2 text-sm">📞 Mein Telefon</a>
              <a href="${base}smartphones.html" data-perm-any="${TELEFON_NAV_GRUPPEN}" class="${dropA('smartphones')} block px-4 py-2 text-sm">📱 Smartphones</a>
              <a href="${APP_WEB}wetter/" class="block px-4 py-2 text-sm text-gray-600 hover:bg-gray-50">🌦 Wetter</a>
              <a href="${base}apps.html" class="${dropA('apps')} block px-4 py-2 text-sm">📲 Rosenweg-Apps</a>
              <a href="${base}waschkueche.html" data-perm-any="${WASCH_NAV_GRUPPEN}" class="${dropA('waschküche')} block px-4 py-2 text-sm">🧺 Waschküche</a>
              <a href="${base}salz.html" data-perm-any="${SALZ_NAV_GRUPPEN}" class="${dropA('salz')} block px-4 py-2 text-sm">🧂 Salzvorrat</a>
              <a href="${base}vollmachten.html" data-perm-any="eigentuemer,ausschuss,technik,praesident,verwaltung,bewohner" class="${dropA('vollmachten')} block px-4 py-2 text-sm">📝 Vollmachten</a>
              <a href="${base}projekte.html" data-perm-any="eigentuemer" class="${dropA('projekte')} block px-4 py-2 text-sm">🏗 Projekte</a>
              <a href="${base}anlagen.html" class="${dropA('anlagen')} block px-4 py-2 text-sm">⚙️ Steuerung / Anlagen</a>
              <div class="border-t my-1"></div>
              <a href="${base}anfahrt.html" class="${dropA('anfahrt')} block px-4 py-2 text-sm">🚗 Anfahrt &amp; Parken</a>
              <a href="${base}entsorgung.html" class="${dropA('entsorgung')} block px-4 py-2 text-sm">♻️ Entsorgung</a>
              <a href="${base}verwaltung.html" class="${dropA('hausverwaltung')} block px-4 py-2 text-sm">🏢 Hausverwaltung</a>
              <a href="https://isp.rosenweg4303.ch/" class="block px-4 py-2 text-sm text-gray-600 hover:bg-gray-50">🌐 Internet / ISP ↗</a>
              <a href="${base}#dokumente" class="${dropA('dokumente')} block px-4 py-2 text-sm">📁 Dokumente</a>
            </div>
          </div>

          <!-- Hausverwaltung: eigenes Menü, nur für die Gruppe „Verwaltung“ (Ausschuss und
               Technik haben ihre Bereiche unten). Jeder Eintrag nur mit dem Seitenrecht. -->
          <div class="relative nav-dropdown" data-nur-gruppe="${VERWALTUNG_NAV_GRUPPE}">
            <button class="${VERWALTUNG_NAV.some(v => v.key === active) ? 'text-blue-600 font-semibold' : 'text-gray-700 hover:text-blue-600'} px-3 py-2 text-sm transition flex items-center gap-1">
              Verwaltung
              <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/></svg>
            </button>
            <div class="nav-dropdown-menu hidden absolute left-0 mt-1 w-60 bg-white rounded-lg shadow-lg border py-1 z-50">
              ${VERWALTUNG_NAV.map(v => `<a href="${/^https?:/.test(v.href) ? v.href : base + v.href}" data-perm-any="${v.permAny}" class="${dropA(v.key)} block px-4 py-2 text-sm">${v.label}</a>`).join('\n              ')}
            </div>
          </div>

          <!-- Rollen-Bereiche statt Services-Halde: Admin/Ausschuss-Tools leben auf ihren Audience-Subdomains -->
          <a href="https://ausschuss.rosenweg4303.ch/" data-perm-any="ausschuss" class="px-3 py-2 text-sm text-gray-600 hover:text-blue-600 transition">Ausschuss ↗</a>
          <a href="https://admin.rosenweg4303.ch/" data-perm-any="technik,praesident" class="px-3 py-2 text-sm text-gray-600 hover:text-blue-600 transition">Admin ↗</a>

          <a href="${base}rechteverwaltung.html" data-perm="rechteverwaltung" class="${a('rechte')} px-3 py-2 text-sm transition">Rechte</a>
          <a href="${base}profil.html" id="nav-profil-link" class="${a('profil')} px-3 py-2 text-sm transition hidden items-center gap-1">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"/></svg>
            Mein Profil
          </a>
          <a href="${base}hilfe.html" class="${a('hilfe')} px-3 py-2 text-sm transition">Hilfe</a>
          <a href="${base}#kontakt" class="${a('kontakt')} px-3 py-2 text-sm transition">Kontakt</a>
        </div>

        <!-- Auth + Mobile -->
        <div class="flex items-center gap-2">
          <button id="nav-ki-search-btn" onclick="RosenwegSearch.open()" class="hidden p-2 text-gray-600 hover:text-blue-600 rounded-full hover:bg-gray-100" title="KI-Suche (Strg+K)" aria-label="KI-Suche">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-4.35-4.35M11 4a7 7 0 100 14 7 7 0 000-14z"/></svg>
          </button>
          <div id="nav-auth" class="hidden sm:flex items-center gap-2">
            <a href="${base}profil.html" id="nav-user-link" class="text-sm text-gray-600 hover:text-blue-600 hidden"></a>
            <button id="nav-login-btn" class="text-sm bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 transition hidden">Anmelden</button>
            <button id="nav-logout-btn" class="text-sm text-gray-500 hover:text-red-600 transition hidden">Abmelden</button>
          </div>
          <button id="nav-mobile-toggle" class="lg:hidden text-gray-700 hover:text-blue-600 p-2">
            <svg class="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"/>
            </svg>
          </button>
        </div>
      </div>
    </div>

    <!-- Mobile Menu -->
    <div id="nav-mobile-menu" class="hidden lg:hidden bg-white border-t">
      <div class="px-4 py-3 space-y-1">
        <a href="${base}dashboard.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded">📊 Dashboard</a>

        <div class="px-3 py-2 text-xs font-semibold text-gray-400 uppercase">Gebäude</div>
        <div class="grid grid-cols-2 gap-1 px-3">
          ${mobileLinks}
        </div>

        <div class="px-3 py-2 text-xs font-semibold text-gray-400 uppercase">Bewohner</div>
        <a href="${base}telefonbuch.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📇 Telefonbuch</a>
        <a href="https://isp.rosenweg4303.ch/wlan.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📶 WLAN-Zugang</a>
        <a href="https://isp.rosenweg4303.ch/accesspoints.html" data-perm-any="technik" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📡 Access Points</a>
        <a href="https://isp.rosenweg4303.ch/tv.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📺 TV / Fernsehen</a>
        <a href="https://pwa.rosenweg4303.ch/reparatur/" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">🔧 Schaden melden ↗</a>
        ${stwegReklM}
        <a href="${base}mein-telefon.html" data-perm-any="${TELEFON_NAV_GRUPPEN}" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📞 Mein Telefon</a>
        <a href="${base}smartphones.html" data-perm-any="${TELEFON_NAV_GRUPPEN}" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📱 Smartphones</a>
        <a href="${APP_WEB}wetter/" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">🌦 Wetter</a>
        <a href="${base}apps.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📲 Rosenweg-Apps</a>
        <a href="${base}waschkueche.html" data-perm-any="${WASCH_NAV_GRUPPEN}" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">🧺 Waschküche</a>
        <a href="${base}salz.html" data-perm-any="${SALZ_NAV_GRUPPEN}" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">🧂 Salzvorrat</a>
        <a href="${base}vollmachten.html" data-perm-any="eigentuemer,ausschuss,technik,praesident,verwaltung,bewohner" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📝 Vollmachten</a>
        <a href="${base}projekte.html" data-perm-any="eigentuemer" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">🏗 Projekte</a>
        <a href="${base}anlagen.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">⚙️ Steuerung / Anlagen</a>
        <a href="${base}anfahrt.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">🚗 Anfahrt &amp; Parken</a>
        <a href="${base}entsorgung.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">♻️ Entsorgung</a>
        <a href="${base}verwaltung.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">🏢 Hausverwaltung</a>
        <a href="https://isp.rosenweg4303.ch/" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">🌐 Internet / ISP ↗</a>
        <a href="${base}#dokumente" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">📁 Dokumente</a>

        <div data-nur-gruppe="${VERWALTUNG_NAV_GRUPPE}">
          <div class="px-3 py-2 text-xs font-semibold text-gray-400 uppercase">Verwaltung</div>
          ${VERWALTUNG_NAV.map(v => `<a href="${/^https?:/.test(v.href) ? v.href : base + v.href}" data-perm-any="${v.permAny}" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">${v.label}</a>`).join('\n          ')}
        </div>

        <div class="px-3 py-2 text-xs font-semibold text-gray-400 uppercase">Bereiche</div>
        <a href="https://ausschuss.rosenweg4303.ch/" data-perm-any="ausschuss" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">👔 Ausschuss-Bereich ↗</a>
        <a href="https://admin.rosenweg4303.ch/" data-perm-any="technik,praesident" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">🔧 Admin-Bereich ↗</a>

        <hr class="my-2">
        <a href="${base}rechteverwaltung.html" data-perm="rechteverwaltung" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">Rechte</a>
        <a href="${base}profil.html" id="nav-profil-link-mobile" class="px-3 py-2 text-blue-700 font-medium hover:bg-blue-50 rounded text-sm hidden items-center gap-2">
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"/></svg>
          Mein Profil
        </a>
        <a href="${base}hilfe.html" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">Hilfe</a>
        <a href="${base}#kontakt" class="block px-3 py-2 text-gray-700 hover:bg-gray-100 rounded text-sm">Kontakt</a>

        <div id="nav-mobile-auth" class="pt-2 border-t mt-2"></div>
      </div>
    </div>`;
  },

  _setupMobile() {
    const toggle = document.getElementById('nav-mobile-toggle');
    const menu = document.getElementById('nav-mobile-menu');
    if (toggle && menu) {
      toggle.addEventListener('click', () => menu.classList.toggle('hidden'));
    }
  },

  _setupDropdowns() {
    document.querySelectorAll('.nav-dropdown').forEach(dd => {
      const btn = dd.querySelector('button');
      const menu = dd.querySelector('.nav-dropdown-menu');
      let timeout;

      dd.addEventListener('mouseenter', () => {
        clearTimeout(timeout);
        menu.classList.remove('hidden');
      });
      dd.addEventListener('mouseleave', () => {
        timeout = setTimeout(() => menu.classList.add('hidden'), 150);
      });
      btn.addEventListener('click', () => menu.classList.toggle('hidden'));
    });

    // Close dropdowns when clicking outside
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.nav-dropdown')) {
        document.querySelectorAll('.nav-dropdown-menu').forEach(m => m.classList.add('hidden'));
      }
    });
  },

  _applyPermissions(user) {
    const hasPerm = (page) => {
      if (!user) return false;
      const groupsLower = (user.groups || []).map(g => String(g).toLowerCase());
      // Admin-Gruppen sehen alles
      if (groupsLower.some(g => g === 'technik' || g === 'präsident' || g === 'praesident')) return true;
      const perms = user.permissions || {};
      // 1. Permission-basiert (z.B. 'wohnungsverwaltung', 'energie-monitor')
      if (perms[page] === 'read' || perms[page] === 'write') return true;
      // 2. Gruppen-basiert (z.B. data-perm-any="eigentuemer" matcht Gruppe "eigentuemer")
      const pageL = String(page).toLowerCase();
      if (groupsLower.includes(pageL)) return true;
      // 3. STWEG-spezifische Gruppen (z.B. data-perm-any="ausschuss" matcht "stweg2-ausschuss")
      if (groupsLower.some(g => g === pageL || g.endsWith('-' + pageL) || g.startsWith(pageL + '-'))) return true;
      return false;
    };

    // Hide individual links the user has no permission for
    document.querySelectorAll('[data-perm]').forEach(el => {
      const page = el.dataset.perm;
      if (!hasPerm(page)) {
        el.style.display = 'none';
      }
    });

    // Support data-perm-any="page1,page2" (show if user has ANY of the permissions)
    document.querySelectorAll('[data-perm-any]').forEach(el => {
      const pages = el.dataset.permAny.split(',');
      if (!pages.some(page => hasPerm(page.trim()))) {
        el.style.display = 'none';
      }
    });

    // data-nur-gruppe="verwaltung": nur für Mitglieder genau dieser Gruppe (kein
    // Technik-Durchgriff, die hat ihren eigenen Bereich), und nur wenn darin
    // mindestens ein Eintrag sichtbar bleibt.
    const gruppenL = (user?.groups || []).map(g => String(g).toLowerCase());
    document.querySelectorAll('[data-nur-gruppe]').forEach(el => {
      const soll = el.dataset.nurGruppe.split(',').map(s => s.trim().toLowerCase());
      const drin = soll.some(g => gruppenL.includes(g));
      const links = Array.from(el.querySelectorAll('a'));
      if (!drin || !links.some(a => a.style.display !== 'none')) el.style.display = 'none';
    });

    // Mega-Menu: pro Spalte prüfen ob alle Links versteckt → Spalte verstecken
    document.querySelectorAll('.nav-mega-col').forEach(col => {
      const links = col.querySelectorAll('a');
      const anyVisible = Array.from(links).some(a => a.style.display !== 'none');
      if (!anyVisible) col.style.display = 'none';
    });
    // Mobile-Akkordion: pro details-Gruppe analog
    document.querySelectorAll('.nav-mobile-group').forEach(grp => {
      const links = grp.querySelectorAll('a');
      const anyVisible = Array.from(links).some(a => a.style.display !== 'none');
      if (!anyVisible) grp.style.display = 'none';
    });

    // Hide "Services" Trigger ganz wenn keine Spalte sichtbar
    document.querySelectorAll('[data-perm-group="services"]').forEach(group => {
      const visibleCols = group.querySelectorAll('.nav-mega-col:not([style*="display: none"])');
      if (visibleCols.length === 0) group.style.display = 'none';
    });

    // Hide mobile "Services" section header wenn keine Gruppe sichtbar
    document.querySelectorAll('[data-perm-section="services"]').forEach(header => {
      const container = header.nextElementSibling;
      if (!container) return;
      const visibleGroups = container.querySelectorAll('.nav-mobile-group:not([style*="display: none"])');
      if (visibleGroups.length === 0) {
        header.style.display = 'none';
        container.style.display = 'none';
      }
    });

    // Pending-Badge für Technik/Präsident: Anzahl Mails in der Verwaltungs-Mail-Queue
    const groupsLower = (user?.groups || []).map(g => String(g).toLowerCase());
    if (groupsLower.some(g => g === 'technik' || g === 'präsident' || g === 'praesident')) {
      // L7: nur pollen wenn Tab sichtbar (spart Strom/Requests bei Hintergrund-Tabs)
      if (!this._vmqInterval) {
        if (typeof window !== 'undefined' && typeof window.intervalWhenVisible === 'function') {
          this._vmqInterval = window.intervalWhenVisible(() => this._updateMailQueueBadge(), 60000);
        } else {
          this._updateMailQueueBadge();
          this._vmqInterval = setInterval(() => this._updateMailQueueBadge(), 60000);
        }
      }
    }
  },

  async _updateMailQueueBadge() {
    try {
      const r = await fetch('/api/verwaltung-mail-queue/pending-count', { credentials: 'include' });
      if (!r.ok) return;
      const data = await r.json();
      const count = data.count || 0;
      ['nav-vmq-badge', 'nav-vmq-badge-mobile'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        if (count > 0) {
          el.textContent = count;
          el.classList.remove('hidden');
        } else {
          el.classList.add('hidden');
        }
      });
    } catch {}
  },

  _setupAuth(base) {
    const authDiv = document.getElementById('nav-auth');
    const loginBtn = document.getElementById('nav-login-btn');
    const logoutBtn = document.getElementById('nav-logout-btn');
    const userLink = document.getElementById('nav-user-link');
    const mobileAuth = document.getElementById('nav-mobile-auth');

    if (typeof AuthentikAuth === 'undefined') {
      authDiv?.classList.remove('hidden');
      loginBtn?.classList.remove('hidden');
      loginBtn?.addEventListener('click', () => {
        window.location.href = `/api/auth/login?redirect=${encodeURIComponent(window.location.pathname)}`;
      });
      // No auth available - hide all permission-gated links
      this._applyPermissions(null);
      return;
    }

    AuthentikAuth.init({
      requireAuth: false,
      onLogin: (user) => {
        authDiv?.classList.remove('hidden');
        userLink.textContent = user.name || user.email;
        userLink.classList.remove('hidden');
        logoutBtn.classList.remove('hidden');
        logoutBtn.addEventListener('click', () => AuthentikAuth.logout());
        // Mein-Profil Eintrag in Hauptnav (Desktop + Mobile) sichtbar machen
        document.getElementById('nav-profil-link')?.classList.replace('hidden', 'inline-flex');
        document.getElementById('nav-profil-link-mobile')?.classList.replace('hidden', 'flex');

        if (mobileAuth) {
          mobileAuth.innerHTML = `
            <a href="${base}profil.html" class="block px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded">${this._esc(user.name || user.email)}</a>
            <button onclick="AuthentikAuth.logout()" class="block w-full text-left px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded">Abmelden</button>`;
        }

        this._applyPermissions(user);
        // KI-Such-Lupe nur für eingeloggte User anzeigen
        document.getElementById('nav-ki-search-btn')?.classList.remove('hidden');
      },
    }).then(user => {
      if (!user) {
        authDiv?.classList.remove('hidden');
        loginBtn?.classList.remove('hidden');
        loginBtn?.addEventListener('click', () => AuthentikAuth.login());
        if (mobileAuth) {
          mobileAuth.innerHTML = `<button onclick="AuthentikAuth.login()" class="block w-full text-left px-3 py-2 text-sm text-blue-600 hover:bg-blue-50 rounded">Anmelden</button>`;
        }
        // Not logged in - hide permission-gated links
        this._applyPermissions(null);
      }
    });
  },
};

// ─── KI-Suche (globales Modul, über RosenwegSearch.open() aufrufbar) ───
const RosenwegSearch = {
  _modal: null,
  _esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); },
  init() {
    if (this._modal) return;
    const wrap = document.createElement('div');
    wrap.id = 'rw-ki-search-modal';
    wrap.className = 'hidden fixed inset-0 z-[100] bg-black/40 flex items-start justify-center pt-12 sm:pt-20 px-4';
    wrap.innerHTML = `
      <div class="bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[80vh] overflow-hidden flex flex-col" onclick="event.stopPropagation()">
        <div class="px-4 py-3 border-b flex items-center gap-3">
          <svg class="w-5 h-5 text-gray-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-4.35-4.35M11 4a7 7 0 100 14 7 7 0 000-14z"/></svg>
          <input id="rw-ki-search-input" type="search" placeholder="Suche nach Person, Handwerker, Vollmacht, Mail, ..." autocomplete="off" class="flex-1 outline-none text-sm py-1.5">
          <kbd class="hidden sm:inline text-xs text-gray-400 border rounded px-1.5 py-0.5">ESC</kbd>
        </div>
        <div id="rw-ki-search-status" class="hidden px-4 py-2 text-xs text-gray-500"></div>
        <div id="rw-ki-search-answer" class="hidden px-4 py-3 bg-blue-50 border-b text-sm text-blue-900"></div>
        <div id="rw-ki-search-hits" class="overflow-y-auto"></div>
        <div class="px-4 py-2 border-t text-xs text-gray-400 flex justify-between">
          <span>Powered by Claude Haiku 4.5</span>
          <span>Strg+K / Cmd+K zum Oeffnen</span>
        </div>
      </div>`;
    wrap.addEventListener('click', () => this.close());
    document.body.appendChild(wrap);
    this._modal = wrap;
    const input = document.getElementById('rw-ki-search-input');
    let t;
    input.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(() => this._run(input.value), 350);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'k' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.open(); }
      if (e.key === 'Escape' && !this._modal.classList.contains('hidden')) this.close();
    });
  },
  open() {
    this.init();
    this._modal.classList.remove('hidden');
    setTimeout(() => document.getElementById('rw-ki-search-input')?.focus(), 20);
  },
  close() {
    this._modal?.classList.add('hidden');
    document.getElementById('rw-ki-search-input').value = '';
    document.getElementById('rw-ki-search-hits').innerHTML = '';
    document.getElementById('rw-ki-search-answer').classList.add('hidden');
    document.getElementById('rw-ki-search-status').classList.add('hidden');
  },
  async _run(q) {
    const stat = document.getElementById('rw-ki-search-status');
    const ans = document.getElementById('rw-ki-search-answer');
    const hits = document.getElementById('rw-ki-search-hits');
    if (!q || q.trim().length < 2) {
      stat.classList.add('hidden'); ans.classList.add('hidden'); hits.innerHTML = '';
      return;
    }
    stat.classList.remove('hidden'); stat.textContent = 'Suche & KI-Auswertung…';
    ans.classList.add('hidden');
    try {
      const r = await AuthentikAuth.apiFetch('/api/ki-search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q }),
      });
      const d = await r.json();
      stat.classList.add('hidden');
      if (d.answer) {
        ans.textContent = d.answer;
        ans.classList.remove('hidden');
      }
      const typColors = {
        Person: 'bg-blue-100 text-blue-800',
        Handwerker: 'bg-purple-100 text-purple-800',
        Vollmacht: 'bg-amber-100 text-amber-800',
        Reklamation: 'bg-red-100 text-red-800',
        'E-Mail': 'bg-gray-100 text-gray-700',
        Verwaltung: 'bg-emerald-100 text-emerald-800',
        Wohnung: 'bg-indigo-100 text-indigo-800',
        Projekt: 'bg-pink-100 text-pink-800',
      };
      if (!d.hits || d.hits.length === 0) {
        hits.innerHTML = '<div class="p-8 text-center text-gray-400 italic">Keine Treffer.</div>';
        return;
      }
      hits.innerHTML = d.hits.map(h => `
        <a href="${this._esc(h.url)}" class="flex items-start gap-3 px-4 py-3 border-b hover:bg-blue-50 transition">
          <span class="text-xs ${typColors[h.typ] || 'bg-gray-100 text-gray-700'} px-2 py-0.5 rounded shrink-0 mt-0.5">${this._esc(h.typ)}</span>
          <div class="flex-1 min-w-0">
            <div class="font-medium text-sm text-gray-900 truncate">${this._esc(h.titel)}</div>
            ${h.sub ? `<div class="text-xs text-gray-500 truncate">${this._esc(h.sub)}</div>` : ''}
          </div>
          <svg class="w-4 h-4 text-gray-300 shrink-0 mt-1" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"/></svg>
        </a>
      `).join('');
    } catch (e) {
      stat.classList.remove('hidden');
      stat.textContent = 'Fehler: ' + e.message;
    }
  },
};
window.RosenwegSearch = RosenwegSearch;

// ── Cookie-Hinweis: technisch notwendiges Login-Cookie (DSGVO-consent-frei, kein
// Tracking). Einmaliger Info-Banner; Bestätigung subdomain-übergreifend gespeichert. ──
(function () {
  function showCookieNotice() {
    if (document.cookie.indexOf('rw_cookie_ack=1') !== -1) return;
    if (document.getElementById('rw-cookie-notice')) return;
    var dom = /rosenweg4303\.ch$/.test(location.hostname) ? '; domain=.rosenweg4303.ch' : '';
    var bar = document.createElement('div');
    bar.id = 'rw-cookie-notice';
    bar.setAttribute('role', 'note');
    bar.style.cssText = 'position:fixed;bottom:0;left:0;right:0;z-index:9998;background:#1f2937;color:#fff;padding:12px 16px;font:14px/1.5 system-ui,-apple-system,sans-serif;display:flex;gap:14px;align-items:center;flex-wrap:wrap;box-shadow:0 -2px 12px rgba(0,0,0,.25)';
    bar.innerHTML = '<span style="flex:1 1 280px">🍪 Diese Seite verwendet nur ein <strong>technisch notwendiges Cookie</strong>, um dich über alle Bereiche hinweg eingeloggt zu halten — kein Tracking, keine Werbung, keine Drittanbieter-Cookies.</span>';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Verstanden';
    btn.style.cssText = 'flex:0 0 auto;background:#3b82f6;color:#fff;border:0;border-radius:6px;padding:8px 18px;font-weight:600;cursor:pointer';
    btn.addEventListener('click', function () {
      var sec = location.protocol === 'https:' ? '; secure' : '';
      document.cookie = 'rw_cookie_ack=1; path=/; max-age=' + (365 * 24 * 3600) + '; samesite=lax' + dom + sec;
      bar.remove();
    });
    bar.appendChild(btn);
    (document.body || document.documentElement).appendChild(bar);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showCookieNotice);
  else showCookieNotice();
})();
