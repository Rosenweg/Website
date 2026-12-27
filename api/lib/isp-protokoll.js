// Internet (ISP): Aenderungen ins Protokoll (admin_protokoll, Bereich 'isp').
//
// Bisher standen dort nur angesehene WLAN-Passwoerter/VPN-Konfigurationen und VPN-Sperren.
// Jetzt auch jede erfolgreiche Aenderung an Anschluessen, Fix-IPs, Client-VLAN-Routern,
// Netz-Antraegen, Mail-Relays, Reverse-Proxy und Weiterleitungen.
//
// Eingehaengt als EINE Middleware vor den ISP-Routen (server.js) statt einer Zeile je Route:
// sie schreibt, wenn die Antwort fertig ist (res 'finish', Status < 400). So bleiben die
// Routen selbst unangetastet. Was nicht in REGELN steht, wird nicht protokolliert
// (z. B. Maschinen-Meldungen wie /noc/runner oder /outbound-usage/ingest).

const REGELN = [
  // [Muster auf den Pfad nach /api/isp, Bereichsname, Aktion je Methode (oder fest)]
  [/^\/subscribers\/me\/(\d+)\/mac$/, 'Anschluss', 'mac-geaendert'],
  [/^\/subscribers(?:\/me)?\/(\d+)\/reservierungen(?:\/(\d+))?$/, 'Anschluss', 'reservierung'],
  [/^\/subscribers(?:\/(\d+))?$/, 'Anschluss'],
  [/^\/erschliessung\/(\d+)\/ablehnen$/, 'Erschliessungs-Antrag', 'abgelehnt'],
  [/^\/erschliessung\/(\d+)\/erledigen$/, 'Erschliessungs-Antrag', 'erledigt'],
  // Zwei moegliche Ausgaenge: der Weg nennt ihn (res.locals.ispProtokollAktion), sonst steht beides da.
  [/^\/erschliessung\/me\/(\d+)$/, 'Erschliessungs-Antrag', ['zurueckgezogen', 'ausgeblendet']],
  [/^\/erschliessung\/me$/, 'Erschliessungs-Antrag', 'beantragt'],
  [/^\/fixed-ips(?:\/(\d+))?$/, 'Fix-IP'],
  [/^\/client-vlan-routers\/bootstrap-all$/, 'Client-VLAN-Router', 'bootstrap-alle'],
  [/^\/client-vlan-routers\/(\d+)\/bootstrap$/, 'Client-VLAN-Router', 'bootstrap'],
  [/^\/client-vlan-routers(?:\/(\d+))?$/, 'Client-VLAN-Router'],
  [/^\/vlan-requests\/(\d+)\/provision$/, 'Netz-Antrag', 'provisioniert'],
  [/^\/vlan-requests\/(\d+)\/wlan-passwort$/, 'Netz-Antrag', 'wlan-passwort-geaendert'],
  [/^\/vlan-requests(?:\/(\d+))?$/, 'Netz-Antrag'],
  [/^\/mail-relays\/(\d+)\/smarthost$/, 'Mail-Relay', 'smarthost'],
  [/^\/mail-relays\/(\d+)\/recheck-dns$/, 'Mail-Relay', 'mx-geprueft'],
  [/^\/mail-relays(?:\/(\d+))?$/, 'Mail-Relay'],
  [/^\/reverse-proxy\/(\d+)\/dns-einrichten$/, 'Reverse-Proxy', 'dns-eingerichtet'],
  [/^\/reverse-proxy\/(\d+)\/recheck-dns$/, 'Reverse-Proxy', 'dns-geprueft'],
  [/^\/reverse-proxy(?:\/(\d+))?$/, 'Reverse-Proxy'],
  [/^\/redirects\/(\d+)\/dns-einrichten$/, 'Weiterleitung', 'dns-eingerichtet'],
  [/^\/redirects\/(\d+)\/recheck-dns$/, 'Weiterleitung', 'dns-geprueft'],
  [/^\/redirects(?:\/(\d+))?$/, 'Weiterleitung'],
  [/^\/allgemeine-ports\/antraege\/(\d+)\/freigeben$/, 'Allgemeiner Port: Antrag', 'freigegeben'],
  [/^\/allgemeine-ports\/antraege\/(\d+)\/ablehnen$/, 'Allgemeiner Port: Antrag', 'abgelehnt'],
  [/^\/allgemeine-ports\/antraege\/(\d+)\/entziehen$/, 'Allgemeiner Port: Antrag', 'entzogen'],
  [/^\/allgemeine-ports\/me(?:\/(\d+))?$/, 'Allgemeiner Port: Antrag'],
  [/^\/allgemeine-ports(?:\/(\d+))?$/, 'Allgemeiner Port'],
  [/^\/portfreigaben\/(\d+)\/bewilligen$/, 'Portweiterleitung', 'bewilligt'],
  [/^\/portfreigaben\/(\d+)\/ablehnen$/, 'Portweiterleitung', 'abgelehnt'],
  [/^\/portfreigaben\/abgleich$/, 'Portweiterleitung', 'abgeglichen'],
  [/^\/portfreigaben(?:\/me)?(?:\/(\d+))?$/, 'Portweiterleitung'],
  // Nur wer wirklich gestartet bzw. abgebrochen hat: wer das letzte Ergebnis bekommt, steht nicht im Protokoll
  [/^\/internet-messung(?:\/[A-Za-z0-9_-]+)?$/, 'Messung ins Internet', { nur: ['gestartet', 'abgebrochen'] }],
];

const AKTION_JE_METHODE = { POST: 'angelegt', PUT: 'geaendert', PATCH: 'geaendert', DELETE: 'geloescht' };

// Keine Geheimnisse ins Protokoll: solche Felder erscheinen nur als «***».
const GEHEIM = /pass|passwort|secret|token|key|psk|private|schluessel/i;
// Namen, die das Ziel lesbar machen (in dieser Reihenfolge, erster gefundener).
const NAMENSFELDER = ['domain', 'hostname', 'source_host', 'gewuenschter_name', 'name', 'bezeichnung', 'mac', 'ip', 'user_email'];

function wert(v) {
  if (v === null || v === undefined) return '–';
  if (Array.isArray(v)) return v.map(wert).join(',');
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 80);
  return String(v).slice(0, 80);
}

/** Kurze, geheimnisfreie Beschreibung des Bodys: "feld=wert, …" */
function bodyText(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const teile = Object.keys(body).map(k => `${k}=${GEHEIM.test(k) ? '***' : wert(body[k])}`);
  return teile.length ? teile.join(', ').slice(0, 1500) : null;
}

/**
 * Eintrag fuer eine Anfrage oder null. pfad = Pfad nach /api/isp (ohne Query).
 * status = HTTP-Status der Antwort; nur Erfolge (< 400) werden protokolliert.
 * ausgang = was der Weg tatsaechlich getan hat; zaehlt nur bei Regeln mit einer Liste
 *           moeglicher Aktionen und nur, wenn er in dieser Liste steht. Bei { nur: […] } gibt es
 *           ohne passenden Ausgang keinen Eintrag.
 */
function eintrag(methode, pfad, body, status, ausgang) {
  const m = String(methode || '').toUpperCase();
  if (!AKTION_JE_METHODE[m] || !(status < 400)) return null;
  const p = String(pfad || '').split('?')[0].replace(/\/+$/, '');
  for (const [muster, bereichName, feste] of REGELN) {
    const t = muster.exec(p);
    if (!t) continue;
    if (feste?.nur && !feste.nur.includes(ausgang)) return null;
    const id = t[1];
    const name = body && typeof body === 'object' ? NAMENSFELDER.map(f => body[f]).find(v => typeof v === 'string' && v) : null;
    const ziel = [bereichName + (id ? ` #${id}` : ''), t[2] ? `Eintrag #${t[2]}` : null, name].filter(Boolean).join(' · ');
    const aktion = feste?.nur ? ausgang : Array.isArray(feste)
      ? (feste.includes(ausgang) ? ausgang : feste.join('-oder-'))
      : feste
        ? (feste === 'reservierung' ? `reservierung-${AKTION_JE_METHODE[m]}` : feste)
        : AKTION_JE_METHODE[m];
    return { bereich: 'isp', aktion, ziel, detail: bodyText(body) };
  }
  return null;
}

/**
 * Express-Middleware fuer app.use('/api/isp', …). schreiben(req, eintrag) -> Promise.
 * Fehler beim Schreiben halten nichts auf.
 */
function middleware(schreiben) {
  return (req, res, next) => {
    // Ausgang immer setzen (null = der Weg hat keinen genannt); die Wege ueberschreiben ihn.
    if (res.locals) res.locals.ispProtokollAktion = null;
    if (AKTION_JE_METHODE[req.method]) {
      const pfad = req.path;
      res.on('finish', () => {
        const ausgang = res.locals && typeof res.locals.ispProtokollAktion === 'string' ? res.locals.ispProtokollAktion : null;
        const e = eintrag(req.method, pfad, req.body, res.statusCode, ausgang);
        if (e && req.user) Promise.resolve().then(() => schreiben(req, e)).catch(err => console.error('[isp-protokoll]', err.message));
      });
    }
    next();
  };
}

module.exports = { REGELN, eintrag, bodyText, middleware };
