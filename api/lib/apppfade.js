// Geltungsbereich der Kind-Token (Rosenweg Anmeldung, Welle 1; Plan docs/plans/rosenweg-anmeldung-sso.md 2.3).
//
// Die Begleit-App "Rosenweg Anmeldung" haelt die Haupt-Anmeldung und leitet fuer jede Rosenweg-App ein
// kurzes Kind-Token ab (POST /api/apps/sitzung/ableiten, art 'abgeleitet', 5 Minuten). Das Kind-Token
// darf nur, was die Config app_pfade (Umgebungsvariable APP_PFADE, JSON) fuer das Paket erlaubt —
// so kann eine kompromittierte App die Haupt-API weniger ansprechen als ihre Person.
//
//   APP_PFADE = {"*": ["/api/"], "ch.rosenweg4303.salz": ["/api/salz/", "GET /api/auth/me"]}
//
// Eintrag wie portal_pfade der Telefonanlage (pbx/api/app.py):
//   "/api/salz/"        alles darunter, alle Methoden
//   "/api/auth/me"      genau dieser Pfad, alle Methoden
//   "GET /api/me"       nur mit diesen Methoden (mehrere: "GET,PUT /api/me")
// Gilt "*" und der Eintrag des Pakets zusammen (wie bei portal_pfade). Ein leerer Eintrag fuer das
// Paket ([]) und "*" fehlt: kein API-Zugang. Standard ohne Config: alle Pakete {"*": ["/api/"]}, die
// Android-Apps aus dem Katalog der Telefone (Fossify-Forks, Rosenweg Geraet) bekommen KEIN API-Token
// (Entscheid Stefan 01.12.2026, Frage 3): sie brauchen nur das Nextcloud-App-Passwort.
//
// Immer gesperrt (auch wenn die Config es erlaubte): was einen Ausweis aendert oder erzeugt
// (lib/sperrliste.js, gilt in authMiddleware schon vorher) und was weitere Sitzungen ableitet,
// QR/Handy-Codes ausstellt oder fremde Sitzungen aendert (IMMER_GESPERRT). Rein, ohne Datenbank.
const sperrliste = require('./sperrliste');
const appregister = require('./appregister');

const STANDARD = { '*': ['/api/'] };

/**
 * Feste Eintraege fuer Katalog-Apps, die trotzdem ein Kind-Token brauchen (gelten, solange APP_PFADE
 * fuer das Paket nichts anderes sagt; [] dort sperrt). Rosenweg Debug: der Debug-Server prueft das
 * Token der App mit GET /api/auth/me (Rosenweg/rosenweg-debug server/src/anmeldung/geraeteToken.ts),
 * sonst bleibt die App "nicht angemeldet" (Xoro-Tablet, 21.12.2026). Entscheid Stefan 21.12.2026, Uhr und
 * Telefon ebenso (21.12.2026).
 */
const FEST = {
  'ch.rosenweg4303.debug': ['GET /api/auth/me'],
  // Rosenweg Uhr: Wecker/Timer/Schlummern abgleichen (clock-rosenweg rosenweg/UhrAbgleich.kt, UhrPush.kt,
  // UhrZustellung.kt). Ohne Eintrag gleicht sie seit der zentralen Anmeldung nicht mehr ab (Xoro + A37,
  // 21.12.2026). Nur die eigenen App-Daten.
  'ch.rosenweg4303.clock': [
    'GET,PUT /api/me/app-daten/ch.rosenweg4303.clock',
    'POST /api/me/push-geraete',
    'POST /api/me/zustellung',
  ],
  // Rosenweg Telefon: eigene Nummer einrichten; die Telefonanlage prueft rw_app_-Tokens mit
  // GET /api/auth/me (pbx/api/app.py). Verlauf und Kontakte laufen ueber den SIP-Zugang.
  'ch.rosenweg4303.phone': ['GET /api/auth/me'],
};

/** Pakete (relativ zu /api/, Segmentgrenze), die ein Kind-Token nie erreicht; methoden = nur diese gesperrt. */
const IMMER_GESPERRT = [
  { pfad: 'apps/sitzung/ableiten' },                       // kein Kind vom Kind
  { pfad: 'apps/qr-ausweis' },                              // keine Anmelde-QR ausstellen
  { pfad: 'apps/handy-code' },                              // keine Handy-Codes bestaetigen
  { pfad: 'apps/sitzung', methoden: ['POST', 'DELETE', 'PUT'] },   // erneuern, abmelden, Zugang entziehen
  { pfad: 'apps/sitzungen', methoden: ['POST', 'DELETE', 'PUT'] }, // fremde Sitzungen abmelden
];

/** Config (JSON-Text oder Objekt) -> Regeln; ungueltig -> STANDARD. */
function regeln(roh) {
  if (roh === undefined || roh === null || roh === '') return STANDARD;
  let r = roh;
  if (typeof roh === 'string') { try { r = JSON.parse(roh); } catch { return STANDARD; } }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return STANDARD;
  const aus = {};
  for (const [k, v] of Object.entries(r)) {
    if (!Array.isArray(v)) return STANDARD;
    aus[k] = v.map(String);
  }
  return aus;
}

/**
 * Welche Eintraege gelten fuer dieses Paket? null = kein API-Zugang (Katalog-App ohne eigenen Eintrag,
 * oder weder "*" noch der Eintrag des Pakets vorhanden).
 * register: Ergebnis von appregister.register() (nur fuer "katalog" gebraucht).
 */
function eintraegeFuer(paket, r = regeln(process.env.APP_PFADE), register = appregister.register()) {
  const p = String(paket || '');
  const eigen = Object.prototype.hasOwnProperty.call(r, p) ? r[p]
    : (Object.prototype.hasOwnProperty.call(FEST, p) ? FEST[p] : null);
  const imKatalog = !!register?.katalog && Object.prototype.hasOwnProperty.call(register.katalog, p);
  const alle = !imKatalog && Array.isArray(r['*']) ? r['*'] : [];
  if (eigen === null && imKatalog) return null;   // Fossify-Forks, Rosenweg Geraet: nur Nextcloud
  const liste = [...alle, ...(eigen || [])];
  return liste.length ? liste : null;
}

/** Hat das Paket ueberhaupt API-Zugang (darf ableiten ein Kind-Token ausstellen)? */
function hatApiZugang(paket, r, register) {
  return eintraegeFuer(paket, r, register) !== null;
}

function immerGesperrt(methode, weg) {
  const m = String(methode || '').toUpperCase();
  return IMMER_GESPERRT.some(g => (weg === g.pfad || weg.startsWith(g.pfad + '/')) && (!g.methoden || g.methoden.includes(m)));
}

/**
 * Darf ein Kind-Token dieses Pakets die Anfrage stellen?
 * vollerPfad: wie in authMiddleware (ohne /api/, klein, ohne Query).
 */
function erlaubt(paket, methode, vollerPfad, r, register) {
  const weg = sperrliste.pfadNormal(vollerPfad);
  const m = String(methode || '').toUpperCase();
  if (sperrliste.karteGesperrt(m, weg) || immerGesperrt(m, weg)) return false;
  const liste = eintraegeFuer(paket, r, register);
  if (!liste) return false;
  const voll = '/api/' + weg;
  for (const eintrag of liste) {
    const teile = String(eintrag).trim().split(/\s+/, 2);
    const [methoden, muster] = teile.length === 2 ? [teile[0].toUpperCase().split(','), teile[1]] : [null, teile[0]];
    if (methoden && !methoden.includes(m)) continue;
    const mu = muster.toLowerCase();
    if ((mu.endsWith('/') && voll.startsWith(mu)) || voll === mu || voll + '/' === mu) return true;
  }
  return false;
}

// ─── Kind-Token mit Admin-Rechten (Welle 4, Entscheid Stefan 20.12.2026) ─────────────────────────
//
// Kind-Token sind sonst nie Admin (Gruppen Technik/Praesident werden gestrichen, Befund 2 der Pruefung
// von PR 276). Apps, die ohne Admin nichts koennen, wuerden ueber die Begleit-App sonst nur Bewohner-
// Rechte bekommen. Fuer diese Pakete behaelt das Kind-Token die Gruppen der Person (Admin nur, wenn die
// Person Technik/Praesident IST - das Token gibt nie mehr als die Person hat). Umgebungsvariable
// APP_ADMIN (JSON-Liste von Paketen) ersetzt die Standardliste; [] = keine.
const ADMIN_STANDARD = [
  'ch.rosenweg4303.karten',
  'ch.rosenweg4303.salz',
  'ch.rosenweg4303.sicherungen',
  'ch.rosenweg4303.zutritt',
  'ch.rosenweg4303.meintelefon',
  // Rosenweg ISP: der Bereich «Technik» der App (alles aus isp-admin.html, Entscheid Stefan 23.12.2026:
  // «alles wie im Web», Technik «wie am eigenen Gerät»). Ohne den Eintrag sah eine Technik-Person am
  // eigenen Handy über die Rosenweg Anmeldung nur die Bewohner-Sicht (Meldung Stefan 24.12.2026).
  'ch.rosenweg4303.internet',
];

/** Config (JSON-Text oder Liste) -> Pakete; ungueltig oder leer -> ADMIN_STANDARD. */
function adminApps(roh = process.env.APP_ADMIN) {
  if (roh === undefined || roh === null || roh === '') return ADMIN_STANDARD;
  let r = roh;
  if (typeof roh === 'string') { try { r = JSON.parse(roh); } catch { return ADMIN_STANDARD; } }
  return Array.isArray(r) ? r.map(String) : ADMIN_STANDARD;
}

/** Darf das Kind-Token dieses Pakets die Admin-Gruppen der Person behalten? */
function adminErlaubt(paket, roh) {
  const p = String(paket || '');
  return p !== '' && adminApps(roh).includes(p);
}

module.exports = { STANDARD, FEST, IMMER_GESPERRT, ADMIN_STANDARD, regeln, eintraegeFuer, hatApiZugang, erlaubt, adminApps, adminErlaubt };
