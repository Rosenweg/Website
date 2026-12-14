// Mail-Relays -> Proxmox Mail Gateway (PMG, CT 230): Relay-Domain und Transport abgleichen.
//
// Was in isp_mail_relays freigegeben und aktiv ist, braucht in PMG
//   - eine Relay-Domain   (/api2/json/config/domains,   Feld domain, comment)
//   - einen Transport     (/api2/json/config/transport, Felder domain, host, port, protocol, use_mx, comment)
// Bisher hat das niemand uebertragen (pmg_synced_at war bei allen Relays leer).
//
// Standardmaessig AUS. Ein:
//   PMG_RELAY_SYNC=an
//   PMG_API_URL=https://<pmg>:8006       (ohne /api2/json)
//   PMG_API_USER=relay-sync@pmg          (eigener PMG-Benutzer, Rolle admin)
//   PMG_API_PASSWORD=…                   (nur .env)
// PMG kennt keine API-Tokens wie PVE — angemeldet wird mit Ticket (POST /access/ticket),
// Schreibzugriffe brauchen dazu den CSRFPreventionToken.
//
// Vorsicht mit Bestehendem: angefasst (geaendert/geloescht) wird nur, was diese Funktion selbst
// angelegt hat — erkennbar am Kommentar KENNUNG. Von Hand gepflegte Domains und Transporte
// (rosenweg4303.ch, whatsapp.…, Transport 'intern') bleiben unberuehrt; gibt es sie schon,
// gilt das Relay als abgeglichen.

const KENNUNG = 'rosenweg-api mail-relay';

function konfig(env = process.env) {
  if (String(env.PMG_RELAY_SYNC || '').toLowerCase() !== 'an') return null;
  const url = String(env.PMG_API_URL || '').replace(/\/+$/, '').replace(/\/api2\/json$/, '');
  if (!url || !env.PMG_API_USER || !env.PMG_API_PASSWORD) return null;
  return { url, user: env.PMG_API_USER, password: env.PMG_API_PASSWORD };
}

const klein = d => String(d || '').trim().toLowerCase().replace(/\.$/, '');
const unsers = x => String(x?.comment || '').startsWith(KENNUNG);
const bool01 = v => (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0);

/** Soll-Transport eines Relays (Felder wie die PMG-API sie erwartet). */
function sollTransport(relay) {
  return {
    domain: klein(relay.domain),
    host: String(relay.target_host || '').trim(),
    port: parseInt(relay.target_port, 10) || 25,
    protocol: 'smtp',
    use_mx: bool01(relay.target_use_mx),
    comment: `${KENNUNG} #${relay.id}`,
  };
}

/**
 * Plan aus Soll (Relays) und Ist (PMG-Listen). Rein, ohne Netz.
 * relays: Zeilen aus isp_mail_relays (alle); domains/transports: GET-Listen aus PMG.
 */
function planen(relays, domains, transports) {
  const soll = (relays || []).filter(r => r.active && (r.approval_status || 'approved') === 'approved'
    && klein(r.domain) && String(r.target_host || '').trim());
  const sollDomains = new Set(soll.map(r => klein(r.domain)));
  const istDomain = new Map((domains || []).map(d => [klein(d.domain), d]));
  const istTransport = new Map((transports || []).map(t => [klein(t.domain), t]));
  const plan = { domainsAnlegen: [], transportsAnlegen: [], transportsAendern: [], domainsLoeschen: [], transportsLoeschen: [], synchron: [] };

  for (const r of soll) {
    const d = klein(r.domain);
    if (!istDomain.has(d)) plan.domainsAnlegen.push({ domain: d, comment: `${KENNUNG} #${r.id}` });
    const t = sollTransport(r);
    const ist = istTransport.get(d);
    if (!ist) plan.transportsAnlegen.push(t);
    else if (unsers(ist) && (String(ist.host) !== t.host || (parseInt(ist.port, 10) || 25) !== t.port
      || bool01(ist.use_mx) !== t.use_mx || (ist.protocol || 'smtp') !== t.protocol)) plan.transportsAendern.push(t);
    plan.synchron.push(r.id);
  }
  // Nur was wir selbst angelegt haben und kein freigegebenes Relay mehr hat, wieder entfernen.
  for (const [d, x] of istTransport) if (unsers(x) && !sollDomains.has(d)) plan.transportsLoeschen.push(d);
  for (const [d, x] of istDomain) if (unsers(x) && !sollDomains.has(d)) plan.domainsLoeschen.push(d);
  return plan;
}

/** Kleiner PMG-Client (Ticket-Anmeldung). fetchFn austauschbar fuer Tests. */
function client(cfg, fetchFn = fetch) {
  let ticket = null;
  const basis = `${cfg.url}/api2/json`;
  async function anmelden() {
    const r = await fetchFn(`${basis}/access/ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: cfg.user, password: cfg.password }).toString(),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`PMG-Anmeldung ${r.status}`);
    const d = (await r.json()).data || {};
    if (!d.ticket) throw new Error('PMG-Anmeldung ohne Ticket');
    ticket = { cookie: `PMGAuthCookie=${encodeURIComponent(d.ticket)}`, csrf: d.CSRFPreventionToken };
  }
  async function aufruf(method, pfad, body) {
    if (!ticket) await anmelden();
    const headers = { Cookie: ticket.cookie };
    if (method !== 'GET') headers.CSRFPreventionToken = ticket.csrf;
    const opts = { method, headers, signal: AbortSignal.timeout(10000) };
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      opts.body = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString();
    }
    const r = await fetchFn(`${basis}${pfad}`, opts);
    if (!r.ok) throw new Error(`PMG ${method} ${pfad}: ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
    return (await r.json().catch(() => ({}))).data;
  }
  return { aufruf };
}

/**
 * Ein Abgleich. pool: pg-Pool; cfg aus konfig(); null -> still nichts.
 * Rueckgabe: Zusammenfassung (fuer Log/Tests).
 */
async function abgleichen(pool, cfg = konfig(), { fetchFn = fetch, log = console } = {}) {
  if (!cfg) return { aus: true };
  const pmg = client(cfg, fetchFn);
  const relays = (await pool.query(
    'SELECT id, domain, target_host, target_port, target_use_mx, active, approval_status FROM isp_mail_relays')).rows;
  const [domains, transports] = await Promise.all([
    pmg.aufruf('GET', '/config/domains'), pmg.aufruf('GET', '/config/transport')]);
  const plan = planen(relays, domains || [], transports || []);
  const fehler = [];
  const tun = async (domain, was, fn) => {
    try { await fn(); } catch (e) { fehler.push({ domain, text: `${was} ${domain}: ${e.message}` }); }
  };
  for (const d of plan.domainsAnlegen) await tun(d.domain, 'Domain anlegen', () => pmg.aufruf('POST', '/config/domains', d));
  for (const t of plan.transportsAnlegen) await tun(t.domain, 'Transport anlegen', () => pmg.aufruf('POST', '/config/transport', t));
  for (const t of plan.transportsAendern) {
    const { domain, ...rest } = t;
    await tun(domain, 'Transport aendern', () => pmg.aufruf('PUT', `/config/transport/${encodeURIComponent(domain)}`, rest));
  }
  for (const d of plan.transportsLoeschen) await tun(d, 'Transport loeschen', () => pmg.aufruf('DELETE', `/config/transport/${encodeURIComponent(d)}`));
  for (const d of plan.domainsLoeschen) await tun(d, 'Domain loeschen', () => pmg.aufruf('DELETE', `/config/domains/${encodeURIComponent(d)}`));
  // Nur Relays ohne Fehler gelten als abgeglichen.
  const fehlerDomains = new Set(fehler.map(f => f.domain));
  const ok = plan.synchron.filter(id => !fehlerDomains.has(klein(relays.find(r => r.id === id)?.domain)));
  if (ok.length) await pool.query('UPDATE isp_mail_relays SET pmg_synced_at = NOW() WHERE id = ANY($1::int[])', [ok]);
  if (fehler.length) log.warn('[pmg-sync] ' + fehler.map(f => f.text).join(' | '));
  const geaendert = plan.domainsAnlegen.length + plan.transportsAnlegen.length + plan.transportsAendern.length
    + plan.transportsLoeschen.length + plan.domainsLoeschen.length;
  if (geaendert) log.log(`[pmg-sync] ${geaendert} Aenderung(en) an PMG uebertragen`);
  return { plan, fehler, abgeglichen: ok };
}

module.exports = { KENNUNG, konfig, planen, sollTransport, client, abgleichen };
