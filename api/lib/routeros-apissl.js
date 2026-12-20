// RouterOS-API über TLS (Dienst api-ssl, Port 8729) -- ersetzt die REST-API
// (www/www-ssl), die auf den Rosenweg-MikroTiks abgeschaltet wird (Entscheid
// Stefan 20.12.2026: offen bleiben nur Winbox, api-ssl und SSH).
//
// Protokoll laut MikroTik-Doku (manual.mikrotik.com, Developer Guides > API,
// Stand RouterOS 7.26):
//   - Wort = kodierte Länge + Inhalt; Satz = Wörter + Wort der Länge 0.
//   - Längen: 1 Byte bis 0x7F, 2 Byte (| 0x8000) bis 0x3FFF, 3 Byte
//     (| 0xC00000) bis 0x1FFFFF, 4 Byte (| 0xE0000000) bis 0xFFFFFFF, sonst
//     0xF0 + 4 Byte. Erstes Byte >= 0xF8 ist ein Steuerbyte -> Abbruch.
//   - Befehl «/menu/befehl», Attribute «=name=wert», Abfragen «?name=wert»
//     (nur print), API-Attribut «.tag=...».
//   - Antworten: !re (Daten), !done (Ende, ggf. =ret=), !trap (Fehler,
//     =message=, =category=, danach noch !done), !empty (keine Daten),
//     !fatal (Verbindung wird geschlossen).
//   - Anmeldung (ab RouterOS 6.43): /login =name=... =password=... -> !done;
//     falsch -> !trap «invalid user name or password». Antwortet der Router
//     mit =ret= (Challenge), ist er zu alt -> Fehler, kein MD5-Verfahren.
//
// Eigene kleine Umsetzung ohne Abhängigkeit: das Protokoll ist klein, wir
// brauchen TLS mit Fingerabdruck-Prüfung VOR dem Login und die Abbildung der
// bisherigen REST-Aufrufe; die npm-Clients (node-routeros, routeros-client)
// werden kaum gepflegt bzw. bringen eigene TLS-Logik mit.
//
// TLS: Geprüft wird IMMER, und zwar über den SHA-256-Fingerabdruck des
// Geräte-Zertifikats (selbstsigniert auf dem Switch, keine CA). Node ruft
// checkServerIdentity nur auf, wenn die Kette gültig ist -- bei einem
// selbstsignierten Zertifikat also nie. Darum: rejectUnauthorized aus, und
// dieselbe Prüfung (fingerabdruckPruefen) läuft in checkServerIdentity UND
// nach dem Handshake, bevor irgendein Byte (Login, Passwort) gesendet wird.
// Ohne gültigen Fingerabdruck wird gar nicht erst verbunden.
//
// Verbindungen: eine pro Gerät+Konto, Befehle laufen darüber gleichzeitig
// (Tags). Nach kurzer Ruhe (2 s) wird sie geschlossen. Bei Zeitlimit,
// Verbindungsfehler oder !fatal wird sie verworfen; die nächste Anfrage
// verbindet neu.
'use strict';

const tls = require('tls');
const crypto = require('crypto');

const STANDARD_PORT = 8729;
const LEERLAUF_MS = 2000;

class ApiFehler extends Error {
  // art: trap | fatal | login | tls | zeit | verbindung | eingabe
  constructor(message, { art, kategorie, detail } = {}) {
    super(message);
    this.name = 'ApiFehler';
    this.art = art || null;
    this.kategorie = kategorie != null ? kategorie : null;
    this.detail = detail || null;
  }
}

// ---- Fingerabdruck ----

// «AB:CD:...», «abcd...» oder «sha256:ab cd ...» -> 64 Hex-Zeichen klein, sonst null
function fingerabdruckNorm(fp) {
  if (fp == null) return null;
  const n = String(fp).trim().toLowerCase().replace(/^sha-?256[:=]?/, '').replace(/[\s:-]/g, '');
  return /^[0-9a-f]{64}$/.test(n) ? n : null;
}

// Gibt einen Fehler zurück (wie checkServerIdentity), wenn das Zertifikat nicht
// den erwarteten Fingerabdruck hat; sonst undefined.
function fingerabdruckPruefen(erwartet, cert) {
  const soll = fingerabdruckNorm(erwartet);
  const ist = fingerabdruckNorm(cert && cert.fingerprint256);
  if (!soll) return new ApiFehler('kein gültiger Zertifikats-Fingerabdruck konfiguriert', { art: 'tls' });
  if (!ist) return new ApiFehler('Gerät hat kein Zertifikat geliefert', { art: 'tls' });
  const a = Buffer.from(soll, 'hex');
  const b = Buffer.from(ist, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return new ApiFehler(`Zertifikats-Fingerabdruck stimmt nicht (Gerät: ${ist})`, { art: 'tls' });
  }
  return undefined;
}

// ---- Wörter und Sätze ----

function laengeKodieren(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x4000) { const b = Buffer.alloc(2); b.writeUInt16BE(n | 0x8000); return b; }
  if (n < 0x200000) { const b = Buffer.alloc(3); b.writeUIntBE(n | 0xC00000, 0, 3); return b; }
  if (n < 0x10000000) { const b = Buffer.alloc(4); b.writeUInt32BE((n | 0xE0000000) >>> 0); return b; }
  const b = Buffer.alloc(5); b[0] = 0xF0; b.writeUInt32BE(n >>> 0, 1); return b;
}

// Länge am Anfang von buf lesen -> { laenge, kopf } oder null (zu wenig Daten)
function laengeLesen(buf) {
  if (!buf.length) return null;
  const b0 = buf[0];
  let kopf;
  if (b0 < 0x80) return { laenge: b0, kopf: 1 };
  if (b0 < 0xC0) kopf = 2;
  else if (b0 < 0xE0) kopf = 3;
  else if (b0 < 0xF0) kopf = 4;
  else if (b0 === 0xF0) kopf = 5;
  else throw new ApiFehler(`unbekanntes Steuerbyte 0x${b0.toString(16)}`, { art: 'verbindung' });
  if (buf.length < kopf) return null;
  if (kopf === 2) return { laenge: buf.readUInt16BE(0) & 0x3FFF, kopf };
  if (kopf === 3) return { laenge: buf.readUIntBE(0, 3) & 0x1FFFFF, kopf };
  if (kopf === 4) return { laenge: buf.readUInt32BE(0) & 0x0FFFFFFF, kopf };
  return { laenge: buf.readUInt32BE(1), kopf };
}

function satzKodieren(woerter) {
  const teile = [];
  for (const w of woerter) {
    const b = Buffer.from(String(w), 'utf8');
    teile.push(laengeKodieren(b.length), b);
  }
  teile.push(Buffer.from([0]));
  return Buffer.concat(teile);
}

// Inkrementeller Leser: futtern(chunk) -> fertige Sätze (Listen von Strings)
class SatzLeser {
  constructor() { this.puffer = Buffer.alloc(0); this.satz = []; }
  futtern(chunk) {
    this.puffer = this.puffer.length ? Buffer.concat([this.puffer, chunk]) : chunk;
    const fertig = [];
    for (;;) {
      const l = laengeLesen(this.puffer);
      if (!l || this.puffer.length < l.kopf + l.laenge) break;
      const wort = this.puffer.subarray(l.kopf, l.kopf + l.laenge).toString('utf8');
      this.puffer = this.puffer.subarray(l.kopf + l.laenge);
      if (l.laenge === 0) { if (this.satz.length) fertig.push(this.satz); this.satz = []; } else this.satz.push(wort);
    }
    return fertig;
  }
}

// Satz -> { typ: '!re'|..., attr: {name: wert}, tag }
function antwortLesen(woerter) {
  const [typ, ...rest] = woerter;
  const attr = {};
  const text = []; // freie Wörter, z. B. der Grund bei !fatal
  let tag = null;
  for (const w of rest) {
    if (w.startsWith('=')) {
      const i = w.indexOf('=', 1);
      if (i < 0) attr[w.slice(1)] = ''; else attr[w.slice(1, i)] = w.slice(i + 1);
    } else if (w.startsWith('.tag=')) tag = w.slice(5);
    else text.push(w);
  }
  return { typ, attr, tag, text };
}

// ---- Verbindung ----

class Verbindung {
  constructor(socket) {
    this.socket = socket;
    this.offen = new Map(); // tag -> { re, trap, ok, nein, timer }
    this.naechsterTag = 1;
    this.kaputt = null;
    const leser = new SatzLeser();
    socket.on('data', chunk => {
      let saetze;
      try { saetze = leser.futtern(chunk); } catch (e) { return this.abbrechen(e); }
      for (const s of saetze) this.antwort(antwortLesen(s));
    });
    socket.on('error', e => this.abbrechen(new ApiFehler(`Verbindung: ${e.message}`, { art: 'verbindung' })));
    socket.on('close', () => this.abbrechen(new ApiFehler('Verbindung vom Gerät geschlossen', { art: 'verbindung' })));
  }

  antwort({ typ, attr, tag, text }) {
    if (typ === '!fatal') {
      return this.abbrechen(new ApiFehler(`!fatal: ${attr.message || text.join(' ') || 'unbekannt'}`, { art: 'fatal' }));
    }
    // Antwort ohne Tag: nur zuordnen, wenn genau ein Befehl offen ist
    const b = this.offen.get(tag) || (tag == null && this.offen.size === 1 ? [...this.offen.values()][0] : null);
    if (b && tag == null) tag = [...this.offen.keys()][0];
    if (!b) return; // Antwort ohne bekannten Befehl (z. B. nach Zeitlimit) -> verwerfen
    if (typ === '!re') b.re.push(attr);
    else if (typ === '!trap') { if (!b.trap) b.trap = attr; }
    else if (typ === '!done') {
      this.offen.delete(tag);
      clearTimeout(b.timer);
      if (b.trap) {
        const m = b.trap.message || 'Fehler';
        b.nein(new ApiFehler(m, { art: 'trap', kategorie: b.trap.category != null ? Number(b.trap.category) : null, detail: m }));
      } else b.ok({ re: b.re, done: attr });
    }
    // !empty: keine Daten, !done folgt
  }

  abbrechen(fehler) {
    if (!this.kaputt) this.kaputt = fehler;
    for (const [tag, b] of this.offen) { clearTimeout(b.timer); b.nein(fehler); this.offen.delete(tag); }
    this.socket.destroy();
  }

  // woerter: ['/interface/print', '=.proplist=...', '?name=x'] -> { re: [..], done: {..} }
  befehl(woerter, { timeoutMs = 8000 } = {}) {
    if (this.kaputt) return Promise.reject(this.kaputt);
    const tag = String(this.naechsterTag++);
    return new Promise((ok, nein) => {
      const timer = setTimeout(() => {
        this.offen.delete(tag);
        nein(new ApiFehler(`Zeitlimit ${timeoutMs} ms überschritten`, { art: 'zeit' }));
        // Gerät hängt: Verbindung verwerfen, die nächste Anfrage verbindet neu
        this.abbrechen(new ApiFehler(`Verbindung nach Zeitlimit (${timeoutMs} ms) verworfen`, { art: 'zeit' }));
      }, timeoutMs);
      this.offen.set(tag, { re: [], trap: null, ok, nein, timer });
      this.socket.write(satzKodieren([...woerter, `.tag=${tag}`]));
    });
  }

  schliessen() { this.socket.end(); this.socket.destroy(); }
}

// TLS aufbauen, Fingerabdruck prüfen, anmelden. ziel: { host, port, fingerabdruck, user, passwort }
function verbinden(ziel, { timeoutMs = 8000 } = {}) {
  const fp = fingerabdruckNorm(ziel.fingerabdruck);
  if (!fp) return Promise.reject(new ApiFehler('kein gültiger Zertifikats-Fingerabdruck (SHA-256) konfiguriert, Gerät wird nicht angesprochen', { art: 'tls' }));
  return new Promise((ok, nein) => {
    let fertig = false;
    const ende = (fehler, wert) => {
      if (fertig) return;
      fertig = true;
      clearTimeout(timer);
      if (fehler) { socket.destroy(); nein(fehler); } else ok(wert);
    };
    const socket = tls.connect({
      host: ziel.host,
      port: ziel.port || STANDARD_PORT,
      // Selbstsigniertes Gerätezertifikat: die Kette kann Node nicht prüfen,
      // geprüft wird stattdessen der Fingerabdruck (s. Kopfkommentar).
      rejectUnauthorized: false,
      checkServerIdentity: (_host, cert) => fingerabdruckPruefen(fp, cert),
      // RouterOS bietet für api-ssl höchstens TLS 1.2 an (tls-version any|only-1.2)
      minVersion: 'TLSv1.2',
    });
    const timer = setTimeout(() => ende(new ApiFehler(`Zeitlimit ${timeoutMs} ms überschritten (Verbindung)`, { art: 'zeit' })), timeoutMs);
    socket.once('error', e => ende(new ApiFehler(`Verbindung: ${e.message}`, { art: 'verbindung' })));
    socket.once('secureConnect', async () => {
      // Erst prüfen, dann senden: ohne passenden Fingerabdruck geht kein Byte raus.
      const f = fingerabdruckPruefen(fp, socket.getPeerCertificate());
      if (f) return ende(f);
      const v = new Verbindung(socket);
      try {
        const r = await v.befehl(['/login', `=name=${ziel.user}`, `=password=${ziel.passwort || ''}`], { timeoutMs });
        if (r.done.ret) throw new ApiFehler('Gerät verlangt das alte Login-Verfahren (RouterOS vor 6.43), nicht unterstützt', { art: 'login' });
        ende(null, v);
      } catch (e) {
        ende(e.art === 'trap' ? new ApiFehler(`Anmeldung abgelehnt: ${e.message}`, { art: 'login', detail: e.message }) : e);
      }
    });
  });
}

// ---- Pool: eine Verbindung je Gerät+Konto, kurz offen gehalten ----

function erstellePool({ leerlaufMs = LEERLAUF_MS } = {}) {
  const eintraege = new Map();
  const schluessel = z => [z.host, z.port || STANDARD_PORT, z.user, fingerabdruckNorm(z.fingerabdruck),
    crypto.createHash('sha256').update(String(z.passwort || '')).digest('hex').slice(0, 16)].join('|');

  function weg(key, e) {
    clearTimeout(e.timer);
    if (eintraege.get(key) === e) eintraege.delete(key);
    e.verbindung.then(v => v.schliessen(), () => {});
  }

  async function ausfuehren(ziel, woerter, { timeoutMs = 8000 } = {}) {
    const key = schluessel(ziel);
    let e = eintraege.get(key);
    // Vom Gerät geschlossene Verbindung (Neustart, Leerlauf) nicht wiederverwenden
    if (e && e.fertig && e.fertig.kaputt) { weg(key, e); e = null; }
    if (!e) {
      const neu = { verbindung: verbinden(ziel, { timeoutMs }), aktiv: 0, timer: null, fertig: null };
      neu.verbindung.then(v => { neu.fertig = v; }, () => weg(key, neu));
      e = neu;
      eintraege.set(key, e);
    }
    e.aktiv++;
    clearTimeout(e.timer);
    try {
      const v = await e.verbindung;
      return await v.befehl(woerter, { timeoutMs });
    } catch (err) {
      if (err.art !== 'trap') weg(key, e); // Verbindung unbrauchbar
      throw err;
    } finally {
      e.aktiv--;
      if (!e.aktiv && eintraege.get(key) === e) {
        e.timer = setTimeout(() => weg(key, e), leerlaufMs);
        e.timer.unref?.();
      }
    }
  }

  function leeren() { for (const [key, e] of [...eintraege]) weg(key, e); }

  return { ausfuehren, leeren, groesse: () => eintraege.size };
}

// ---- Adapter: REST-Aufruf -> API-Satz, Antwort wie die REST-API ----

// Menüs mit genau einem Eintrag: REST liefert ein Objekt statt einer Liste.
const EINZEL_MENUES = new Set([
  '/system/resource', '/system/routerboard', '/system/routerboard/settings', '/system/identity',
  '/system/clock', '/system/license', '/system/note', '/ip/dns', '/ip/settings', '/ipv6/settings',
  '/ip/ssh', '/ip/cloud', '/interface/bridge/settings', '/system/ntp/client',
]);

function wert(v) {
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (Array.isArray(v)) return v.map(String).join(',');
  if (typeof v === 'object') throw new ApiFehler('verschachtelte Werte werden nicht unterstützt', { art: 'eingabe' });
  return String(v);
}
const attribute = body => (body && typeof body === 'object')
  ? Object.entries(body).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `=${k}=${wert(v)}`)
  : [];

// REST-Pfad zerlegen: '/interface/vlan/*1A?.proplist=a,b' -> { teile, suche }
function pfadZerlegen(pfad) {
  const s = String(pfad || '');
  const i = s.indexOf('?');
  const teile = (i < 0 ? s : s.slice(0, i)).split('/').filter(Boolean).map(t => decodeURIComponent(t));
  if (!teile.length) throw new ApiFehler(`Pfad "${pfad}" ungültig`, { art: 'eingabe' });
  return { teile, suche: new URLSearchParams(i < 0 ? '' : s.slice(i + 1)) };
}
const istId = t => /^\*[0-9A-Fa-f]+$/.test(t);

// Ergibt { woerter, form } -- form sagt, wie die Antwort zurückgebaut wird:
// liste | eins | einsMitId | neu | leer | befehl
function restZuApi(methode, pfad, body) {
  const m = String(methode || '').toUpperCase();
  const { teile, suche } = pfadZerlegen(pfad);
  if (m === 'GET') {
    const id = teile.length > 1 && istId(teile[teile.length - 1]) ? teile.pop() : null;
    const menue = '/' + teile.join('/');
    const woerter = [`${menue}/print`];
    // .proplist u. ä. sind Attribute, alles andere Abfragen (nur Gleichheit, wie REST)
    for (const [k, v] of suche) woerter.push(k.startsWith('.') && k !== '.id' ? `=${k}=${v}` : `?${k}=${v}`);
    if (id) woerter.push(`?.id=${id}`);
    return { woerter, form: id ? 'einsMitId' : (EINZEL_MENUES.has(menue) ? 'eins' : 'liste') };
  }
  if (m === 'PUT') return { woerter: [`/${teile.join('/')}/add`, ...attribute(body)], form: 'neu' };
  if (m === 'PATCH' || m === 'DELETE') {
    if (teile.length < 2) throw new ApiFehler(`${m} ${pfad}: ID fehlt`, { art: 'eingabe' });
    const id = teile.pop();
    const befehl = m === 'PATCH' ? 'set' : 'remove';
    const woerter = [`/${teile.join('/')}/${befehl}`, `=.id=${id}`];
    if (m === 'PATCH') woerter.push(...attribute(Object.fromEntries(Object.entries(body || {}).filter(([k]) => k !== '.id'))));
    return { woerter, form: 'leer' };
  }
  if (m === 'POST') return { woerter: ['/' + teile.join('/'), ...attribute(body)], form: 'befehl' };
  throw new ApiFehler(`Methode ${methode} nicht unterstützt`, { art: 'eingabe' });
}

function antwortWieRest(form, { re, done }) {
  if (form === 'liste') return re;
  if (form === 'eins') return re[0] || {};
  if (form === 'einsMitId') {
    if (!re.length) throw new ApiFehler('no such item', { art: 'trap', detail: 'no such item' });
    return re[0];
  }
  if (form === 'neu') return done.ret != null ? { '.id': done.ret } : {};
  if (form === 'befehl') return re.length ? re : (done.ret != null ? { ret: done.ret } : []);
  return null;
}

const standardPool = erstellePool();

// Ein REST-artiger Aufruf über api-ssl. ziel: { host, port, fingerabdruck, user, passwort }
async function restAnfrage(ziel, methode, pfad, body, { timeoutMs = 8000, pool = standardPool } = {}) {
  const { woerter, form } = restZuApi(methode, pfad, body);
  return antwortWieRest(form, await pool.ausfuehren(ziel, woerter, { timeoutMs }));
}

module.exports = {
  STANDARD_PORT, ApiFehler,
  fingerabdruckNorm, fingerabdruckPruefen,
  laengeKodieren, laengeLesen, satzKodieren, SatzLeser, antwortLesen,
  verbinden, erstellePool, restZuApi, antwortWieRest, restAnfrage,
  poolLeeren: () => standardPool.leeren(),
};
