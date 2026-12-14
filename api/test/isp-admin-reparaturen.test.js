// node --test api/test/isp-admin-reparaturen.test.js — Reparaturen isp-admin:
// Mail-Relays im 5-Minuten-Lauf, PMG-Abgleich, Aenderungsprotokoll, Switch-Liste, Dialoge, dns-info.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const EventEmitter = require('node:events');

const mx = require('../lib/mail-relay-mx');
const pmg = require('../lib/pmg-relay-sync');
const prot = require('../lib/isp-protokoll');
const { istEchterSwitch } = require('../lib/isp-unifi');

const wurzel = path.join(__dirname, '..', '..');
const server = fs.readFileSync(path.join(wurzel, 'api', 'server.js'), 'utf8');
const seite = fs.readFileSync(path.join(wurzel, 'isp-admin.html'), 'utf8');

// ── 1. MX-Pruefung ────────────────────────────────────────────────────
test('mxPasst: nur exakte Namen, Punkt am Ende egal', () => {
  const erlaubt = ['public.rosenweg4303.ch', 'pmg.rosenweg4303.ch'];
  assert.equal(mx.mxPasst([{ exchange: 'pmg.rosenweg4303.ch.' }], erlaubt), true);
  assert.equal(mx.mxPasst([{ exchange: 'PMG.Rosenweg4303.ch' }], erlaubt), true);
  assert.equal(mx.mxPasst([{ exchange: 'pmg.rosenweg4303.ch.fremd.example' }], erlaubt), false);
  assert.equal(mx.mxPasst(null, erlaubt), false);
});

test('mxAktualisierung: 5-Minuten-Lauf (kein Admin) hebt pending_dns nur auf pending_admin', () => {
  const u = mx.mxAktualisierung({ approval_status: 'pending_dns' }, { matches: true, admin: false });
  assert.equal(u.approval_status, 'pending_admin');
  assert.equal(u.active, undefined);
  const ohne = mx.mxAktualisierung({ approval_status: 'pending_dns' }, { matches: false });
  assert.deepEqual(Object.keys(ohne), ['last_dns_check_at']);
});

test('mxAktualisierung: Admin schaltet frei, ausser bei Kunden-Zielen (IMAPS/SMTPS)', () => {
  assert.equal(mx.mxAktualisierung({ approval_status: 'pending_dns' }, { matches: true, admin: true }).approval_status, 'approved');
  const kz = mx.mxAktualisierung({ approval_status: 'pending_dns', imap_host: '10.0.0.1' }, { matches: true, admin: true });
  assert.equal(kz.approval_status, 'pending_admin');
  // Besitzer bei schon freigegebenem Relay: nur Zeitstempel
  const b = mx.mxAktualisierung({ approval_status: 'approved' }, { matches: true, admin: false });
  assert.equal(b.approval_status, undefined);
  assert.ok(b.dns_verified_at);
});

test('server: Knopf und 5-Minuten-Lauf nutzen dieselbe Pruefung', () => {
  const lauf = server.slice(server.indexOf('async function ispRecheckPendingDns'), server.indexOf('setInterval(ispRecheckPendingDns'));
  assert.match(lauf, /FROM isp_mail_relays WHERE approval_status = 'pending_dns'/);
  assert.match(lauf, /mailRelayMxPruefen\(r, \{ admin: false \}\)/);
  assert.match(lauf, /pmgRelaySync\.abgleichen\(pool\)/);
  assert.match(server, /res\.json\(await mailRelayMxPruefen\(v, \{ admin: ispIsAdmin\(req\) \}\)\)/);
  assert.equal((server.match(/mailRelayMx\.mxAktualisierung/g) || []).length, 1, 'keine Doppellogik');
});

// ── 2. PMG-Abgleich ───────────────────────────────────────────────────
test('konfig: ohne PMG_RELAY_SYNC=an oder ohne Zugang aus', () => {
  assert.equal(pmg.konfig({}), null);
  assert.equal(pmg.konfig({ PMG_RELAY_SYNC: 'an', PMG_API_URL: 'https://p:8006' }), null);
  assert.equal(pmg.konfig({ PMG_API_URL: 'https://p:8006', PMG_API_USER: 'u@pmg', PMG_API_PASSWORD: 'x' }), null);
  assert.deepEqual(pmg.konfig({ PMG_RELAY_SYNC: 'an', PMG_API_URL: 'https://p:8006/api2/json/', PMG_API_USER: 'u@pmg', PMG_API_PASSWORD: 'x' }),
    { url: 'https://p:8006', user: 'u@pmg', password: 'x' });
});

const relay = (id, domain, extra = {}) => ({ id, domain, target_host: `mail.${domain}`, target_port: 25,
  target_use_mx: false, active: true, approval_status: 'approved', ...extra });

test('planen: anlegen, aendern, nur eigene Eintraege entfernen, Fremdes nie anfassen', () => {
  const K = pmg.KENNUNG;
  const plan = pmg.planen(
    [relay(1, 'neu.ch'), relay(2, 'alt.ch', { target_host: 'mx2.alt.ch' }), relay(3, 'aus.ch', { active: false }),
     relay(4, 'wartet.ch', { approval_status: 'pending_admin' }), relay(5, 'rosenweg4303.ch')],
    [{ domain: 'alt.ch', comment: `${K} #2` }, { domain: 'weg.ch', comment: `${K} #9` },
     { domain: 'rosenweg4303.ch', comment: 'von Hand' }, { domain: 'hand.ch', comment: '' }],
    [{ domain: 'alt.ch', host: 'mx1.alt.ch', port: 25, use_mx: 0, protocol: 'smtp', comment: `${K} #2` },
     { domain: 'weg.ch', host: 'x', comment: `${K} #9` },
     { domain: 'rosenweg4303.ch', host: '100.64.2.22', comment: 'von Hand' }],
  );
  assert.deepEqual(plan.domainsAnlegen.map(d => d.domain), ['neu.ch']);
  assert.deepEqual(plan.transportsAnlegen.map(t => t.domain), ['neu.ch']);
  assert.deepEqual(plan.transportsAendern.map(t => t.host), ['mx2.alt.ch']);
  assert.deepEqual(plan.transportsLoeschen, ['weg.ch']);
  assert.deepEqual(plan.domainsLoeschen, ['weg.ch']);
  assert.deepEqual(plan.synchron.sort(), [1, 2, 5]);
});

function attrappe({ scheitern = [] } = {}) {
  const aufrufe = [];
  const fetchFn = async (url, opts = {}) => {
    const pfad = url.replace(/^https:\/\/pmg:8006\/api2\/json/, '');
    aufrufe.push({ method: opts.method || 'GET', pfad, headers: opts.headers || {}, body: opts.body || '' });
    const antwort = (data, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => ({ data }), text: async () => 'kaputt' });
    if (pfad === '/access/ticket') return antwort({ ticket: 'PMG:t', CSRFPreventionToken: 'csrf1' });
    if (scheitern.some(s => pfad.includes(s) && opts.method !== 'GET')) return antwort(null, false);
    if (pfad === '/config/domains' && (opts.method || 'GET') === 'GET') return antwort([]);
    if (pfad === '/config/transport' && (opts.method || 'GET') === 'GET') return antwort([]);
    return antwort(null);
  };
  return { aufrufe, fetchFn };
}
function poolAttrappe(rows) {
  const queries = [];
  return { queries, query: async (sql, params) => { queries.push({ sql, params }); return { rows: /^SELECT/.test(sql) ? rows : [] }; } };
}
const stumm = { log() {}, warn() {} };

test('abgleichen: aus ohne Konfiguration, kein Netz', async () => {
  const pool = poolAttrappe([]);
  assert.deepEqual(await pmg.abgleichen(pool, null), { aus: true });
  assert.equal(pool.queries.length, 0);
});

test('abgleichen: Ticket, CSRF bei Schreibzugriff, Domain + Transport anlegen, pmg_synced_at setzen', async () => {
  const a = attrappe();
  const pool = poolAttrappe([relay(7, 'kunde.ch', { target_use_mx: true })]);
  const cfg = { url: 'https://pmg:8006', user: 'sync@pmg', password: 'geheim' };
  const erg = await pmg.abgleichen(pool, cfg, { fetchFn: a.fetchFn, log: stumm });
  assert.equal(a.aufrufe[0].pfad, '/access/ticket');
  const post = a.aufrufe.filter(x => x.method === 'POST' && x.pfad.startsWith('/config/'));
  assert.deepEqual(post.map(x => x.pfad), ['/config/domains', '/config/transport']);
  for (const p of post) {
    assert.equal(p.headers.CSRFPreventionToken, 'csrf1');
    assert.match(p.headers.Cookie, /^PMGAuthCookie=/);
  }
  const t = new URLSearchParams(post[1].body);
  assert.equal(t.get('domain'), 'kunde.ch');
  assert.equal(t.get('host'), 'mail.kunde.ch');
  assert.equal(t.get('use_mx'), '1');
  assert.match(t.get('comment'), /^rosenweg-api mail-relay #7$/);
  assert.deepEqual(erg.abgeglichen, [7]);
  assert.ok(pool.queries.some(q => /pmg_synced_at = NOW\(\)/.test(q.sql) && q.params[0][0] === 7));
});

test('abgleichen: Fehler bei einer Domain -> diese nicht als abgeglichen markiert', async () => {
  const a = attrappe({ scheitern: ['/config/transport'] });
  const pool = poolAttrappe([relay(8, 'b.ch')]);
  const erg = await pmg.abgleichen(pool, { url: 'https://pmg:8006', user: 'u', password: 'p' }, { fetchFn: a.fetchFn, log: stumm });
  assert.deepEqual(erg.abgeglichen, []);
  assert.equal(erg.fehler.length, 1);
  assert.ok(!pool.queries.some(q => /pmg_synced_at/.test(q.sql)));
});

// ── 3. Protokoll ──────────────────────────────────────────────────────
test('eintrag: Aenderungen der gewuenschten Bereiche, nur Erfolge, keine Geheimnisse', () => {
  const e = prot.eintrag('PUT', '/vlan-requests/12', { status: 'approved', wlan_password: 'x1', gewuenschter_name: 'Büro' }, 200);
  assert.equal(e.bereich, 'isp');
  assert.equal(e.aktion, 'geaendert');
  assert.equal(e.ziel, 'Netz-Antrag #12 · Büro');
  assert.match(e.detail, /status=approved/);
  assert.match(e.detail, /wlan_password=\*\*\*/);
  assert.doesNotMatch(e.detail, /x1/);

  assert.equal(prot.eintrag('POST', '/vlan-requests/12/provision', {}, 200).aktion, 'provisioniert');
  assert.equal(prot.eintrag('DELETE', '/subscribers/3', undefined, 200).ziel, 'Anschluss #3');
  assert.equal(prot.eintrag('POST', '/subscribers', { mac: 'aa:bb' }, 200).aktion, 'angelegt');
  assert.equal(prot.eintrag('PUT', '/subscribers/me/4/mac', {}, 200).aktion, 'mac-geaendert');
  assert.equal(prot.eintrag('DELETE', '/subscribers/4/reservierungen/9', {}, 200).aktion, 'reservierung-geloescht');
  assert.equal(prot.eintrag('POST', '/client-vlan-routers/2/bootstrap', {}, 200).aktion, 'bootstrap');
  assert.equal(prot.eintrag('DELETE', '/mail-relays/5', {}, 200).ziel, 'Mail-Relay #5');
  assert.equal(prot.eintrag('POST', '/mail-relays', { domain: 'k.ch', dkim_private_key: 'abc' }, 200).detail.includes('abc'), false);
  assert.equal(prot.eintrag('PUT', '/reverse-proxy/1', {}, 200).ziel, 'Reverse-Proxy #1');
  assert.equal(prot.eintrag('POST', '/redirects/1/recheck-dns', {}, 200).aktion, 'dns-geprueft');
  // nicht protokolliert: Fehler, Lesen, Maschinen-Meldungen
  assert.equal(prot.eintrag('PUT', '/subscribers/3', {}, 403), null);
  assert.equal(prot.eintrag('GET', '/subscribers', {}, 200), null);
  assert.equal(prot.eintrag('POST', '/outbound-usage/ingest', {}, 200), null);
  assert.equal(prot.eintrag('POST', '/noc/runner', {}, 200), null);
});

test('middleware: schreibt nach Abschluss, nur mit angemeldeter Person', async () => {
  const geschrieben = [];
  const mw = prot.middleware(async (req, e) => { geschrieben.push(e); });
  const lauf = (req, status) => new Promise(resolve => {
    const res = new EventEmitter(); res.statusCode = status;
    mw(req, res, () => { res.emit('finish'); setImmediate(resolve); });
  });
  await lauf({ method: 'DELETE', path: '/redirects/4', body: {}, user: { email: 'a@b' } }, 200);
  await lauf({ method: 'DELETE', path: '/redirects/5', body: {} }, 200); // ohne Anmeldung
  await lauf({ method: 'DELETE', path: '/redirects/6', body: {}, user: { email: 'a@b' } }, 500);
  assert.deepEqual(geschrieben.map(e => e.ziel), ['Weiterleitung #4']);
});

test('server: Protokoll-Middleware steht vor der ersten /api/isp-Route', () => {
  const mw = server.indexOf("app.use('/api/isp', ispProtokollLib.middleware(");
  const ersteRoute = server.search(/app\.(get|post|put|delete)\('\/api\/isp\//);
  assert.ok(mw > 0 && mw < ersteRoute);
});

test('seite: Protokoll hat einen eigenen Bereich, nicht mehr den Kasten vpn-wohnsitz', () => {
  const f = seite.slice(seite.indexOf('async function ispProtokoll'), seite.indexOf('async function delVpn'));
  assert.match(f, /isp-protokoll-liste/);
  assert.doesNotMatch(f, /vpn-wohnsitz/);
  assert.match(seite, /id="isp-protokoll"/);
});

// ── 4. Kleines ────────────────────────────────────────────────────────
test('istEchterSwitch: keine USP-RPS, keine Ein-Port-Geraete', () => {
  const ports = n => Array.from({ length: n }, (_, i) => ({ port_idx: i + 1 }));
  assert.equal(istEchterSwitch({ type: 'usw', model: 'US24P250', port_table: ports(26) }), true);
  assert.equal(istEchterSwitch({ type: 'usw', model: 'USPRPS', port_table: ports(8) }), false);
  assert.equal(istEchterSwitch({ type: 'usw', model: 'X', model_name: 'USP-RPS-Pro', port_table: ports(8) }), false);
  assert.equal(istEchterSwitch({ type: 'usw', model: 'X', port_table: ports(1) }), false);
  assert.equal(istEchterSwitch({ type: 'uap', model: 'U6LR', port_table: ports(2) }), false);
  assert.match(server, /\.filter\(istEchterSwitch\)/);
});

test('seite: Dialoge werden gezielt geschlossen', () => {
  assert.doesNotMatch(seite, /document\.querySelector\('\.fixed[^']*'\)\?\.remove\(\)/);
  assert.match(seite, /const dialogSchliessen = feldId => document\.getElementById\(feldId\)\?\.closest\('\.fixed\.inset-0'\)\?\.remove\(\)/);
});

test('dns-info: liefert pmg_hostname und fehlende AAAA; Seite warnt statt leer', () => {
  const r = server.slice(server.indexOf("app.get('/api/isp/dns-info'"), server.indexOf("app.get('/api/isp/dns-info'") + 1200);
  assert.match(r, /pmg_hostname: ISP_PMG_HOSTNAME/);
  assert.match(r, /ohne_aaaa/);
  assert.match(seite, /kein AAAA/);
  assert.match(seite, /\$\{dnsAdressen\(dnsInfo, pmgMx\)\}/);
});
