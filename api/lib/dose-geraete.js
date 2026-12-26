// Geraete an der Wohnungsdose OHNE feste Adresse (Tabelle isp_dose_geraete).
//
// Die Freigabeliste einer Dose (MAC-Sperre) bestand bisher aus der MAC am Anschluss und den
// Reservierungen – und eine Reservierung braucht eine feste Adresse im Hausnetz. Ein Geraet, das
// nur in einem eigenen Netz der Wohnung lebt, liess sich darum nicht zulassen: sobald es eine
// einzige Reservierung gab, war es ausgesperrt. Hier steht, wer zusaetzlich an die Dose darf.
// Entscheid Stefan 26.12.2026 (Frage 6, «Ja»); ~/status/isp-dose-netze.md.
//
// Eine MAC gibt es nur an EINEM Ort: Anschluss (mac_dot1x), Reservierung oder hier. Geprueft wird
// unter mitSperre() (Advisory-Lock je MAC), damit zwei gleichzeitige Anfragen sich nicht
// ueberholen. Reine Logik ohne Netz; die Datenbank kommt als Argument.
'use strict';

const { technikMacEingabe } = require('./mac-eingabe');

// Hoechstens so viele Geraete je Dose, Reservierungen und Eintraege hier zusammen. Setzung, nicht
// gemessen: wie viele MACs die Port-Sicherheit von UniFi und die Bridge-Filter der CRS309
// vertragen, ist nicht belegt. Bestehende Reservierungen bleiben in jedem Fall gueltig – die
// Grenze gilt nur fuer neue Eintraege hier.
const HOECHSTENS_JE_DOSE = 32;

/** Eingabe pruefen. Liefert { mac, bezeichnung } oder { fehler }. */
function eingabePruefen(eingabe) {
  const e = technikMacEingabe(eingabe && eingabe.mac);
  if (e.fehler) return { fehler: e.fehler };
  if (!e.mac) return { fehler: 'Bitte geben Sie die MAC-Adresse des Geräts ein.' };
  const bezeichnung = String((eingabe && eingabe.bezeichnung) || '').trim();
  if (!bezeichnung || bezeichnung.length > 80 || /[<>\u0000-\u001F\u007F]/.test(bezeichnung)) {
    return { fehler: 'Bitte geben Sie dem Gerät einen Namen (höchstens 80 Zeichen, ohne < und >).' };
  }
  return { mac: e.mac, bezeichnung };
}

// Wo ist eine MAC schon vergeben? $1 = MAC klein mit Doppelpunkten.
const VERGEBEN_SQL = `
  SELECT 'reservierung' AS ort, subscriber_id FROM isp_adress_reservierungen WHERE LOWER(mac) = $1
  UNION ALL SELECT 'anschluss' AS ort, id AS subscriber_id FROM isp_subscribers WHERE LOWER(mac_dot1x) = $1
  UNION ALL SELECT 'geraet' AS ort, subscriber_id FROM isp_dose_geraete WHERE LOWER(mac) = $1`;

/**
 * Ist die MAC schon vergeben? db: Pool oder Client. Liefert null oder einen Text (Sie-Form).
 * Wem sie gehoert, wird nie genannt – nur, ob es der eigene Anschluss ist.
 */
async function macVergeben(db, mac, eigeneId = null) {
  // macZeilen: fehlt die Tabelle isp_dose_geraete noch (frische DB vor der Migration), die zwei alten Orte
  return vergebenText(await macZeilen(db, mac), eigeneId);
}
/**
 * Darf diese MAC die MAC am Anschluss (mac_dot1x) von eigeneId werden? Liefert null oder einen
 * Text. Nicht, wenn sie an einem ANDEREN Anschluss steht (dort als MAC, Reservierung oder
 * Geraet) oder irgendwo als Geraet ohne feste Adresse. Eine eigene Reservierung stoert nicht
 * (so war es schon), der eigene bisherige Wert auch nicht. eigeneId null = neuer Anschluss.
 */
function anschlussMacFehler(zeilen, eigeneId = null) {
  for (const z of zeilen || []) {
    if (z.ort === 'geraet') return 'Diese MAC-Adresse ist schon als Gerät an einer Netzwerkdose eingetragen. Bitte entfernen Sie sie dort zuerst.';
    if (eigeneId == null || Number(z.subscriber_id) !== Number(eigeneId)) {
      return z.ort === 'anschluss' ? 'Diese MAC ist bereits einem anderen Anschluss zugeordnet.'
        : 'Diese MAC-Adresse hat an einem anderen Anschluss schon eine feste Adresse.';
    }
  }
  return null;
}
/**
 * Darf eine feste Adresse aus UniFi als Reservierung von eigeneId uebernommen werden?
 * Liefert null oder den Ort, an dem die MAC schon steht (fuer das Protokoll).
 * eigeneAnschlussMac: die MAC am eigenen Anschluss wird gerade selbst zur Reservierung
 * (Umzug der alten Geraete-MAC) – dieser eine Treffer stoert dann nicht.
 */
function uebernahmeHindernis(zeilen, eigeneId, { eigeneAnschlussMac = false } = {}) {
  const treffer = (zeilen || []).find(z => !(eigeneAnschlussMac && z.ort === 'anschluss' && Number(z.subscriber_id) === Number(eigeneId)));
  return treffer ? `${treffer.ort}, Anschluss ${Number(treffer.subscriber_id)}` : null;
}
async function macZeilen(db, mac) {
  try { return (await db.query(VERGEBEN_SQL, [mac])).rows; }
  catch (e) {
    if (e.code !== '42P01') throw e;
    return (await db.query(VERGEBEN_SQL.split('UNION ALL').slice(0, 2).join('UNION ALL'), [mac])).rows;
  }
}
function vergebenText(zeilen, eigeneId = null) {
  if (!zeilen || !zeilen.length) return null;
  const eigen = eigeneId != null && zeilen.every(z => Number(z.subscriber_id) === Number(eigeneId));
  if (!eigen) return 'Diese MAC-Adresse ist schon an einem anderen Anschluss eingetragen.';
  const ort = zeilen[0].ort;
  if (ort === 'reservierung') return 'Dieses Gerät hat an diesem Anschluss schon eine feste Adresse und ist damit zugelassen.';
  if (ort === 'anschluss') return 'Dieses Gerät ist schon als Gerät des Anschlusses eingetragen und damit zugelassen.';
  return 'Dieses Gerät ist an diesem Anschluss schon eingetragen.';
}

/** Text, wenn die Dose voll ist, sonst null. anzahl = Geraete auf der Freigabeliste heute. */
function grenzeFehler(anzahl) {
  return Number(anzahl) >= HOECHSTENS_JE_DOSE
    ? `An dieser Netzwerkdose sind schon ${HOECHSTENS_JE_DOSE} Geräte eingetragen. Mehr geht nicht – bitte entfernen Sie zuerst ein Gerät.`
    : null;
}

/**
 * Was aendert sich an der MAC-Sperre der Dose? vorher/nachher = Anzahl Geraete auf der
 * Freigabeliste (MAC am Anschluss + Reservierungen an der Dose + Eintraege hier).
 * sperre_neu: der erste Eintrag schaltet die Sperre ein – alles andere ist ab jetzt ausgesperrt.
 * sperre_offen: der letzte Eintrag ist weg – die Dose laesst wieder jedes Geraet zu.
 */
function sperreWechsel(vorher, nachher) {
  return { sperre_neu: Number(vorher) === 0 && Number(nachher) > 0, sperre_offen: Number(vorher) > 0 && Number(nachher) === 0 };
}
const TEXT_SPERRE_NEU = 'Ab jetzt lässt diese Netzwerkdose nur noch eingetragene Geräte zu.';
const TEXT_SPERRE_OFFEN = 'An dieser Netzwerkdose ist kein Gerät mehr eingetragen. Sie lässt jetzt wieder jedes Gerät zu.';

/**
 * fn unter einem Advisory-Lock der Datenbank ausfuehren (gilt ueber mehrere API-Instanzen).
 * Try-Lock mit Warten OHNE gehaltene Verbindung: ein blockierendes pg_advisory_lock hielte je
 * Wartendem eine Pool-Verbindung, und fn braucht selbst eine (wie mitWlanconfSperre in server.js).
 */
async function mitSperre(pool, schluessel, fn, opt = {}) {
  // Wer die Sperre haelt, haelt eine Pool-Verbindung, und fn braucht weitere. Darum duerfen
  // in diesem Prozess nur wenige zugleich hinein – sonst leerten viele gleichzeitige Anfragen
  // mit verschiedenen Schluesseln den Pool, und alle warteten aufeinander.
  // Die Zeitgrenze gilt fuer beides zusammen: Anstehen und Warten auf die Sperre.
  // opt.plaetze: eigene Gruppe von Plaetzen (dosePlaetze) – sonst die fuer MAC-Adressen.
  const bis = Date.now() + (opt.wartenMs ?? WARTEN_MS);
  const frei = await (opt.plaetze || macPlaetze)(bis);
  try { return await mitSperreJetzt(pool, schluessel, fn, { ...opt, wartenMs: Math.max(0, bis - Date.now()) }); }
  finally { frei(); }
}
const WARTEN_MS = 15000;
const GLEICHZEITIG = 2;
function neuePlaetze(anzahl) {
  let belegt = 0;
  const wartende = [];
  return bis => {
    const freigeben = () => { const n = wartende.shift(); if (n) n(freigeben); else belegt--; };
    if (belegt < anzahl) { belegt++; return Promise.resolve(freigeben); }
    return new Promise((ok, nein) => {
      const dran = frei => { clearTimeout(uhr); ok(frei); };
      // Zeit um: aus der Schlange nehmen, sonst bekaeme spaeter jemand den Platz, der nicht mehr wartet.
      const uhr = setTimeout(() => {
        const i = wartende.indexOf(dran);
        if (i >= 0) wartende.splice(i, 1);
        nein(new SperreBelegt('Gerade werden andere Geräte bearbeitet. Bitte versuchen Sie es gleich noch einmal.'));
      }, Math.max(0, bis - Date.now()));
      wartende.push(dran);
    });
  };
}
const macPlaetze = neuePlaetze(GLEICHZEITIG);
// «Netze an der Dose» wartet unter der Sperre auf UniFi. Eigene Plaetze, damit ein langsamer
// Switch nicht das Reservieren im ganzen Haus aufhaelt. Zusammen hoechstens 4 gehaltene Verbindungen.
const dosePlaetze = neuePlaetze(GLEICHZEITIG);
// Auch als mitSperreInnen: zweite Sperre INNERHALB einer mitSperre (nimmt keinen weiteren Platz –
// sonst warteten zwei Halter gegenseitig auf den Platz des anderen), oder allein, wo der
// Aufrufer selbst schon nur einen Lauf zugleich zulaesst.
async function mitSperreJetzt(pool, schluessel, fn, { wartenMs = WARTEN_MS, schlaf = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const bis = Date.now() + wartenMs;
  for (;;) {
    const client = await pool.connect();
    let kaputt = false;
    try {
      const haben = (await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [schluessel])).rows[0].ok;
      if (haben) {
        try { return await fn(); }
        finally {
          await client.query('SELECT pg_advisory_unlock(hashtext($1))', [schluessel]).catch(() => { kaputt = true; });
        }
      }
    } finally { client.release(kaputt); }
    if (Date.now() > bis) throw new SperreBelegt('Diese MAC-Adresse wird gerade bearbeitet. Bitte versuchen Sie es gleich noch einmal.');
    await schlaf(100 + Math.floor(Math.random() * 150));
  }
}
class SperreBelegt extends Error {}
const macSchluessel = mac => `isp-mac:${String(mac).toLowerCase()}`;
const doseNetzeSchluessel = id => `isp-dose-netze:${Number(id)}`;
const doseSchluessel = id => `isp-dose:${Number(id)}`;
const TEXT_SPERRE_NICHT_GESETZT = 'Das Gerät ist eingetragen. Die Netzwerkdose konnte die Sperre aber nicht setzen – bitte melden Sie das der Technik.';

module.exports = {
  HOECHSTENS_JE_DOSE, eingabePruefen, VERGEBEN_SQL, macVergeben, macZeilen, vergebenText, anschlussMacFehler, uebernahmeHindernis, grenzeFehler,
  sperreWechsel, TEXT_SPERRE_NEU, TEXT_SPERRE_OFFEN, TEXT_SPERRE_NICHT_GESETZT, mitSperre, mitSperreInnen: mitSperreJetzt, SperreBelegt, macSchluessel, doseSchluessel, doseNetzeSchluessel, dosePlaetze, GLEICHZEITIG,
};
