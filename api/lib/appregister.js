// Register der Rosenweg-Apps (apps-register.json im Repo-Wurzelverzeichnis).
//
// Eine Quelle für
//  - /apps und die Release-Annahme der PBX (pbx/api/app.py holt es über
//    GET /api/apps/register, alle 5 Minuten, mit Kopie auf der Platte),
//  - die Karten-Sitzungen (routes/app-karte.js: Anzeigename der App kommt
//    aus dem Register, nicht aus der Anfrage),
//  - die App-Kennung im Protokoll (lib/appkennung.js: bekannte Apps).
//
// Früher stand das Register fest in pbx/api/app.py (APPS_REGISTER,
// APPS_KATALOG_REPOS, APPS_KATALOG_INFO): jede neue App brauchte einen
// PBX-Deploy. Jetzt: Eintrag in apps-register.json, Haupt-API ausrollen.
//
//   apps:    Apps mit eigenem Repo für mehrere Plattformen (Flutter), Schlüssel
//            = kurzer Name ("vm", "salz"). Felder: name, repo, paket, logo,
//            reihenfolge, text, fuer, technik?, logos?
//   katalog: Android-Apps aus dem Katalog der geteilten Telefone, Schlüssel =
//            Paketname. Felder: repo, logo?, name?, text?, fuer?, technik?, logos?,
//            nicht_oeffentlich? (kein Download auf /apps)
//            weitere_repos? { "Rosenweg/<repo>": ["linux-deb","macos","windows"] }: weitere Repos
//            derselben Karte, die nur die genannten Desktop-Plattformen ausliefern (nie Android: das
//            bleibt beim Hauptrepo). Beispiel: Rosenweg Messenger, Android aus messages-rosenweg,
//            Desktop aus rosenweg-messenger. Die Teil-Releases verdraengen sich nicht (je Plattform
//            die neueste Datei, siehe pbx/api/test_apps_teilplattformen.py).
//   nur_privat (apps und katalog, Ja/Nein): die App gehoert nur auf private Handys und nie auf geteilte
//            Telefone (Rosenweg Anmeldung, Plan docs/plans/rosenweg-anmeldung-sso.md 2.5): die Anlage
//            nimmt sie beim ersten Android-Release nicht in den Katalog der Telefone auf, liefert sie
//            Rosenweg Geraet nicht aus und /apps fuehrt sie nicht unter "geteilte Telefone".
//   logos:   (apps und katalog) Symbole der anderen Gruppenfarben, { blau, gruen }:
//            Pfad wie logo. 'logo' ist das rote Standard-Symbol; /apps zeigt
//            je App alle vorhandenen Farben nebeneinander.
//   aufgegeben (freiwillig): Apps, die es nicht mehr gibt, Schlüssel = Paketname.
//            Felder: name?, ersetzt_durch? (Paketname). /apps zeigt sie nicht mehr,
//            auch wenn sie noch im Katalog der geteilten Telefone steht; ein Paket
//            darf nicht zugleich unter apps oder katalog stehen. Beispiel: Rosenweg
//            Karten, in Rosenweg Zutritt aufgegangen (Stefan 27.11.2026).
//   Felder mit "_" am Anfang sind Notizen und werden nicht ausgewertet.
const DESKTOP_PLATTFORMEN = ['linux-deb', 'macos', 'windows'];   // wie APPS_PLATTFORMEN in pbx/api/app.py, ohne android
const fs = require('fs');
const path = require('path');

const PAKET_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,6}$/;
const SCHLUESSEL_RE = /^[a-z][a-z0-9-]{0,30}$/;
const LOGO_RE = /^\/[A-Za-z0-9/_.-]+(\?v=[A-Za-z0-9]{1,20})?$/;
const REPO_RE = /^Rosenweg\/[A-Za-z0-9._-]{1,100}$/;

// Im Container liegt die Datei neben server.js, im Repo eine Ebene über api/.
const KANDIDATEN = [
  process.env.APPS_REGISTER_DATEI,
  path.join(__dirname, '..', 'apps-register.json'),
  path.join(__dirname, '..', '..', 'apps-register.json'),
].filter(Boolean);

/** Fehlerliste (leer = in Ordnung). Rein, für Tests und beim Laden. */
function pruefen(d) {
  const fehler = [];
  if (!d || typeof d !== 'object') return ['kein Objekt'];
  if (d.version !== 1) fehler.push('version muss 1 sein');
  const apps = d.apps && typeof d.apps === 'object' ? d.apps : null;
  const katalog = d.katalog && typeof d.katalog === 'object' ? d.katalog : null;
  if (!apps) fehler.push('apps fehlt');
  if (!katalog) fehler.push('katalog fehlt');
  const pakete = new Map(), repos = new Map();
  const merken = (art, wert, wo) => {
    const karte = art === 'paket' ? pakete : repos;
    if (karte.has(wert)) fehler.push(`${art} ${wert} doppelt (${karte.get(wert)}, ${wo})`);
    else karte.set(wert, wo);
  };
  const text = (v) => v === undefined || typeof v === 'string';
  const logos = (v, wo) => {
    if (v === undefined) return;
    if (!v || typeof v !== 'object' || Array.isArray(v)) { fehler.push(`${wo}: logos ist kein Objekt`); return; }
    for (const [farbe, pfad] of Object.entries(v)) {
      if (farbe !== 'blau' && farbe !== 'gruen') fehler.push(`${wo}: logos.${farbe} unbekannt (blau, gruen)`);
      else if (typeof pfad !== 'string' || !LOGO_RE.test(pfad)) fehler.push(`${wo}: logos.${farbe} ist kein Pfad`);
    }
  };
  for (const [k, e] of Object.entries(apps || {})) {
    const wo = `apps.${k}`;
    if (!SCHLUESSEL_RE.test(k)) fehler.push(`${wo}: Schlüssel ungültig`);
    if (!e || typeof e !== 'object') { fehler.push(`${wo}: kein Objekt`); continue; }
    if (typeof e.name !== 'string' || !e.name.trim()) fehler.push(`${wo}: name fehlt`);
    if (!REPO_RE.test(String(e.repo || ''))) fehler.push(`${wo}: repo ungültig`); else merken('repo', e.repo, wo);
    if (!PAKET_RE.test(String(e.paket || ''))) fehler.push(`${wo}: paket ungültig`); else merken('paket', e.paket, wo);
    if (!Number.isInteger(e.reihenfolge)) fehler.push(`${wo}: reihenfolge fehlt`);
    for (const f of ['logo', 'text', 'fuer']) if (!text(e[f])) fehler.push(`${wo}: ${f} ist kein Text`);
    for (const f of ['technik', 'nur_privat']) {
      if (e[f] !== undefined && typeof e[f] !== 'boolean') fehler.push(`${wo}: ${f} ist kein Ja/Nein`);
    }
    logos(e.logos, wo);
  }
  for (const [p, e] of Object.entries(katalog || {})) {
    const wo = `katalog.${p}`;
    if (!PAKET_RE.test(p)) fehler.push(`${wo}: Paketname ungültig`); else merken('paket', p, wo);
    if (!e || typeof e !== 'object') { fehler.push(`${wo}: kein Objekt`); continue; }
    if (!REPO_RE.test(String(e.repo || ''))) fehler.push(`${wo}: repo ungültig`); else merken('repo', e.repo, wo);
    for (const f of ['logo', 'name', 'text', 'fuer']) if (!text(e[f])) fehler.push(`${wo}: ${f} ist kein Text`);
    logos(e.logos, wo);
    if (e.weitere_repos !== undefined) {
      const w = e.weitere_repos;
      if (!w || typeof w !== 'object' || Array.isArray(w)) fehler.push(`${wo}: weitere_repos ist kein Objekt`);
      else for (const [r, pfs] of Object.entries(w)) {
        if (!REPO_RE.test(r)) { fehler.push(`${wo}: weitere_repos ${r} ungültig`); continue; }
        merken('repo', r, `${wo}.weitere_repos`);
        if (!Array.isArray(pfs) || !pfs.length || pfs.some((x) => !DESKTOP_PLATTFORMEN.includes(x))) {
          fehler.push(`${wo}: weitere_repos ${r}: Plattformen nur aus ${DESKTOP_PLATTFORMEN.join(', ')}`);
        }
      }
    }
    for (const f of ['technik', 'nicht_oeffentlich', 'nur_privat']) {
      if (e[f] !== undefined && typeof e[f] !== 'boolean') fehler.push(`${wo}: ${f} ist kein Ja/Nein`);
    }
  }
  const aufgegeben = d.aufgegeben === undefined ? {} : d.aufgegeben;
  if (!aufgegeben || typeof aufgegeben !== 'object' || Array.isArray(aufgegeben)) fehler.push('aufgegeben ist kein Objekt');
  else {
    for (const [p, e] of Object.entries(aufgegeben)) {
      const wo = `aufgegeben.${p}`;
      if (!PAKET_RE.test(p)) fehler.push(`${wo}: Paketname ungültig`); else merken('paket', p, wo);
      if (!e || typeof e !== 'object') { fehler.push(`${wo}: kein Objekt`); continue; }
      if (!text(e.name)) fehler.push(`${wo}: name ist kein Text`);
      if (e.ersetzt_durch !== undefined && !PAKET_RE.test(String(e.ersetzt_durch))) fehler.push(`${wo}: ersetzt_durch ungültig`);
    }
  }
  return fehler;
}

let stand = { datei: null, mtime: 0, daten: null, geprueft: 0 };

/** Register lesen (neu, wenn sich die Datei geändert hat; höchstens alle 10 s nachsehen). */
function register() {
  const jetzt = Date.now();
  if (stand.daten && jetzt - stand.geprueft < 10 * 1000) return stand.daten;
  stand.geprueft = jetzt;
  for (const datei of KANDIDATEN) {
    let st;
    try { st = fs.statSync(datei); } catch { continue; }
    if (stand.daten && stand.datei === datei && stand.mtime === st.mtimeMs) return stand.daten;
    try {
      const d = JSON.parse(fs.readFileSync(datei, 'utf8'));
      const fehler = pruefen(d);
      if (fehler.length) {
        console.error(`[apps-register] ${datei} ungültig: ${fehler.slice(0, 5).join('; ')}`);
        break; // die letzte gute Fassung behalten
      }
      stand = { datei, mtime: st.mtimeMs, daten: d, geprueft: jetzt };
      return d;
    } catch (e) {
      console.error(`[apps-register] ${datei}: ${e.message}`);
      break;
    }
  }
  return stand.daten || { version: 1, apps: {}, katalog: {} };
}

/** Eintrag zu einem Paketnamen: { art:'app'|'katalog', schluessel, name, technik } oder null. */
function nachPaket(paket, d = register()) {
  const p = String(paket || '');
  for (const [k, e] of Object.entries(d.apps || {})) {
    if (e.paket === p) return { art: 'app', schluessel: k, name: e.name, technik: !!e.technik };
  }
  const e = d.katalog?.[p];
  if (e) return { art: 'katalog', schluessel: p, name: e.name || null, technik: !!e.technik };
  return null;
}

/** Für GET /api/apps/register: ohne Notizfelder (_…). */
function oeffentlich(d = register()) {
  const ohneNotiz = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')));
  const je = (obj) => Object.fromEntries(Object.entries(obj || {}).map(([k, e]) => [k, ohneNotiz(e)]));
  return { version: d.version, apps: je(d.apps), katalog: je(d.katalog), aufgegeben: je(d.aufgegeben) };
}

module.exports = { register, pruefen, nachPaket, oeffentlich, PAKET_RE };
