// ═══════════════════════════════════════════════════════════════════
// SICHERUNGEN — der eine Knopf „Sicherung starten“ (Zustandsautomat)
//
// Reine Funktionen, ohne Datenbank und Netz: Schrittfolge, Meldungen und die
// Prüfung von Secure Boot und BitLocker. Der Ablauf selbst (Tabelle
// pc_sicherung_ablauf, Hintergrund-Takt, Agent-Befehle) steht in
// routes/sicherungen.js; getestet in test/sicherungen-ablauf.test.js.
//
// Schritte der Reihe nach (Schrittnamen sind Teil der Schnittstelle):
//   vorbereiten  Agent-Befehl sicherung_vorbereiten, auf das Ergebnis warten
//   pruefen      Secure Boot, BitLocker, Agent erreichbar
//   vormerken    MAC beim Netzstart-Server vormerken
//   netzstart    Agent-Befehl netzstart_einmal (der PC startet neu)
//   warten       bis das Sicherungs-System antwortet (bei Netzstart von Hand: Hinweis)
//   starten      sichern im Sicherungs-System starten (ein Versuch)
// PCs ohne Agent (und Windows im BIOS-Modus) beginnen bei „vormerken“ und
// starten den Netzstart von Hand; „vorbereiten“, „pruefen“ (und „netzstart“)
// sind dann `uebersprungen`.
// ═══════════════════════════════════════════════════════════════════

const SCHRITTE = [
  { name: 'vorbereiten', titel: 'PC vorbereiten (Treiber, Gast-Agent)' },
  { name: 'pruefen', titel: 'Prüfen (Secure Boot, BitLocker)' },
  { name: 'vormerken', titel: 'Sicherung vormerken' },
  { name: 'netzstart', titel: 'PC vom Netz starten' },
  { name: 'warten', titel: 'Warten auf das Sicherungs-System' },
  { name: 'starten', titel: 'Sicherung starten' },
];
const SCHRITT_NAMEN = SCHRITTE.map((s) => s.name);
const ZUSTAENDE = ['laeuft', 'fertig', 'fehler', 'abgebrochen'];

// Zeitlimits (Minuten)
const VORBEREITEN_MIN = 15;       // Befehl abgeholt und ausgeführt
const WARTEN_AGENT_MIN = 30;      // nach dem Netzstart-Befehl, bis das Sicherungs-System antwortet
const WARTEN_MANUELL_MIN = 120;   // Netzstart von Hand
const GESAMT_STUNDEN = 6;         // ein Ablauf, der so lange „läuft“, ist hängengeblieben
const AGENT_OFFLINE_MIN = 10;     // so lange kein Lebenszeichen des Agenten = offline
const ENDE_ANZEIGE_STUNDEN = 24;  // so lange zeigt GET /pcs einen beendeten Ablauf noch an

const MELDUNG = {
  start: 'Der Ablauf wurde gestartet.',
  vorbereitenWarten: 'Der PC holt den Vorbereitungs-Befehl gleich ab (meist innert ein bis zwei Minuten) …',
  vorbereitenLaeuft: 'Der PC spielt Treiber und Gast-Agent ein (beim ersten Mal rund 840 MB, das kann einige Minuten dauern) …',
  pruefen: 'Secure Boot und BitLocker werden geprüft …',
  vormerken: 'Der PC wird beim Netzstart-Server vorgemerkt …',
  netzstartWarten: 'Der PC holt den Netzstart-Befehl gleich ab …',
  netzstartLaeuft: 'Der PC startet in etwa 2 Minuten neu und meldet sich dann im Sicherungs-System …',
  wartenAgent: 'Der PC startet neu und meldet sich gleich im Sicherungs-System …',
  wartenManuell: 'Bitte jetzt den PC von Hand vom Netz starten: beim Einschalten das Startmenü öffnen (meist F12 oder Esc) und „Netzwerk“ bzw. „PXE“ wählen. Die Seite wartet, bis er sich meldet.',
  wartenOhneAdresse: 'Der PC ist noch nicht im Netz zu sehen – die Seite wartet, bis er sich meldet …',
  starten: 'Die Sicherung wird gestartet …',
  secureBoot: 'Secure Boot ist an – im BIOS ausschalten, dann nochmal.',
  keineMac: 'Keine MAC-Adresse bekannt – beim PC unter „⚙ Eintrag“ eintragen, dann nochmal.',
  vormerkenFehlt: (fehlt) => `Vormerken ist noch nicht eingerichtet (${fehlt}) – das kann die Technik einrichten.`,
  sichernFehlt: (fehlt) => `Sichern ist noch nicht eingerichtet (${fehlt}) – das kann die Technik einrichten.`,
  agentOffline: (min) => `Der PC meldet sich nicht beim Rosenweg-Server (seit ${min == null ? 'langem' : min + ' Min.'} kein Lebenszeichen) – bitte prüfen, ob er an und mit dem Netz verbunden ist, dann nochmal.`,
  befehlNichtAbgeholt: 'Der PC hat den Befehl nicht abgeholt – ist er an und mit dem Netz verbunden? Dann nochmal.',
  vorbereitenZeit: `Der PC hat nicht innert ${VORBEREITEN_MIN} Minuten auf die Vorbereitung geantwortet – bitte prüfen, ob er an ist, dann nochmal.`,
  warteZeit: (manuell) => `Der PC hat sich nicht im Sicherungs-System gemeldet (${manuell ? WARTEN_MANUELL_MIN + ' Minuten' : WARTEN_AGENT_MIN + ' Minuten'} gewartet). Die Vormerkung wurde zurückgenommen – bitte nochmal von vorn.`,
  gesamtZeit: `Der Ablauf hat länger als ${GESAMT_STUNDEN} Stunden gedauert und wurde beendet.`,
  nurTechnikAgent: 'Befehle an den Rosenweg-Agenten (Vorbereiten, Netzstart) darf nur die Gruppe technik schicken. Dieser Ablauf merkt den PC vor und wartet auf den Netzstart von Hand; Secure Boot und BitLocker bitte selbst prüfen.',
  stationWeg: 'Der PC ist nicht mehr in der Liste.',
  keinNetzstartMehr: 'Der PC wurde schon zum Netzstart aufgefordert – abbrechen geht jetzt nicht mehr. Bitte warten, bis er im Sicherungs-System ist.',
  vormerkungOffen: ' Die Vormerkung liess sich nicht entfernen – bitte unter „Technik“ → „Vormerkung entfernen“ nachholen.',
};

/** Der Agent hat sich so lange nicht gemeldet, dass wir ihn als offline ansehen? */
function agentOffline(gesehenAm, jetzt = new Date()) {
  if (!gesehenAm) return { offline: true, minuten: null };
  const min = Math.floor((jetzt - new Date(gesehenAm)) / 60000);
  return { offline: min >= AGENT_OFFLINE_MIN, minuten: min };
}

/**
 * Secure Boot und BitLocker nach der Vorbereitung beurteilen.
 *   v        Ergebnis von V.vorbereitungParsen (oder null)
 *   inventar stations.agent_inventar->'verschluesselung' (Liste {laufwerk, schutz, zustand}) oder null;
 *            zählt nur, wenn die Vorbereitung BitLocker nicht feststellen konnte.
 * Rückgabe { fehler: text } (Abbruch) oder { manuell: bool, hinweise: [text] }.
 */
function pruefenBewerten(v, inventar) {
  if (!v) return { fehler: 'Die Vorbereitung hat kein lesbares Ergebnis geliefert – bitte nochmal; wenn es wieder so ist, die Technik fragen.' };
  if (v.treiber !== 'ok') {
    return { fehler: `Die Vorbereitung ist fehlgeschlagen${v.treiber_fehler ? ': ' + v.treiber_fehler : ' (Treiber nicht eingespielt)'} – bitte nochmal; wenn es wieder so ist, die Technik fragen.` };
  }
  const probleme = [];
  if (v.secure_boot === 'an') probleme.push(MELDUNG.secureBoot);
  let bl = v.bitlocker === 'an';
  let laufwerke = v.bitlocker_laufwerke || [];
  if (v.bitlocker === 'unbekannt' && Array.isArray(inventar)) {
    const an = inventar.filter((x) => x && x.schutz === 'an');
    if (an.length) { bl = true; laufwerke = an.map((x) => x.laufwerk); }
  }
  if (bl) {
    probleme.push(`BitLocker ist an${laufwerke.length ? ' (' + laufwerke.join(', ') + ')' : ''} – das Abbild wäre verschlüsselt und ohne Schlüssel wertlos. Erst die Technik fragen (Wiederherstellungsschlüssel sichern, BitLocker ausschalten), dann nochmal.`);
  }
  if (probleme.length) return { fehler: probleme.join(' ') };
  const hinweise = [];
  let manuell = false;
  if (v.secure_boot === 'bios') { manuell = true; hinweise.push('Der PC startet im BIOS-Modus (kein UEFI): der Netzstart geht nicht per Knopf, sondern nur von Hand.'); }
  if (v.secure_boot === 'unbekannt') hinweise.push('Secure Boot liess sich nicht feststellen.');
  if (v.gastagent !== 'ok') hinweise.push('Der QEMU-Gast-Agent fehlt: Umstellen auf virtio und sauberes Herunterfahren der VM gehen später nicht.');
  return { manuell, hinweise };
}

/**
 * Die Schrittliste für die Seite und die App.
 * a = { schritt, zustand, mit_agent, manuell }. Je Schritt:
 *   zustand  offen | laeuft | fertig | fehler | abgebrochen | uebersprungen
 */
function schrittListe(a) {
  const idx = SCHRITT_NAMEN.indexOf(a.schritt);
  return SCHRITTE.map((s, i) => {
    let titel = s.titel;
    let zustand;
    const uebersprungen = (!a.mit_agent && (s.name === 'vorbereiten' || s.name === 'pruefen'))
      || (a.manuell && s.name === 'netzstart');
    if (s.name === 'warten' && a.manuell) titel = 'Warten, bis der PC von Hand vom Netz gestartet wird';
    if (uebersprungen) zustand = 'uebersprungen';
    else if (a.zustand === 'fertig') zustand = 'fertig';
    else if (i < idx) zustand = 'fertig';
    else if (i === idx) zustand = a.zustand === 'laeuft' ? 'laeuft' : a.zustand;
    else zustand = 'offen';
    return { name: s.name, titel, zustand };
  });
}

/** Zeile der Tabelle -> Objekt für GET /pcs. */
function ablaufZeile(r, agentGesehen = null) {
  if (!r) return null;
  const a = {
    id: Number(r.id),
    schritt: r.schritt,
    zustand: r.zustand,
    meldung: r.meldung || null,
    hinweise: Array.isArray(r.hinweise) ? r.hinweise : [],
    manuell: Boolean(r.manuell),
    mit_agent: Boolean(r.mit_agent),
    von: r.gestartet_von || null,
    gestartet_am: r.gestartet_am,
    aktualisiert_am: r.aktualisiert_am,
    beendet_am: r.beendet_am || null,
    lauf: r.lauf_id ? Number(r.lauf_id) : null,
  };
  a.schritte = schrittListe(a);
  a.fortschritt = ablaufFortschritt(r, agentGesehen);
  return a;
}

/** Beendete Abläufe verschwinden nach einem Tag aus GET /pcs. */
function ablaufSichtbar(r, jetzt = new Date()) {
  if (!r) return false;
  if (r.zustand === 'laeuft') return true;
  return Boolean(r.beendet_am) && jetzt - new Date(r.beendet_am) < ENDE_ANZEIGE_STUNDEN * 3600 * 1000;
}

// Ab so vielen Minuten in einem Schritt sagt die Anzeige „dauert länger als üblich“ (von Hand: null = nie).
const UEBLICH_MIN = { vorbereiten: 8, pruefen: 2, vormerken: 2, netzstart: 4, warten: 8, starten: 3 };
const LEBENSZEICHEN_MIN = 5;      // der Agent meldet sich alle 2 Minuten (ausser während er einen Befehl ausführt)
const LAUF_STILL_MIN = 20;        // Sicherung läuft, aber die Anzeige steht so lange
const LAUF_FUNK_MIN = 5;          // so lange keine Verbindung zum Sicherungs-System

/** „unter 1 Min.“, „4 Min.“, „2 h 5 Min.“ */
function dauer(min) {
  const m = Math.floor(min);
  if (m < 1) return 'unter 1 Min.';
  return m < 60 ? `${m} Min.` : `${Math.floor(m / 60)} h ${m % 60} Min.`;
}

/**
 * Fortschritt eines laufenden Ablaufs: { anteil 0..1, text, warnung }. `anteil` zählt nur
 * erledigte Schritte (ehrlich, keine erfundenen Prozente); ob es vorangeht, sagen Dauer und
 * `warnung` (null = alles im Rahmen). null, wenn der Ablauf nicht läuft.
 */
function ablaufFortschritt(r, agentGesehen = null, jetzt = new Date()) {
  if (!r || r.zustand !== 'laeuft') return null;
  const liste = schrittListe(r).filter((s) => s.zustand !== 'uebersprungen');
  const i = Math.max(0, liste.findIndex((s) => s.zustand === 'laeuft'));
  const min = Math.max(0, minutenSeit(r.schritt_seit, jetzt));
  const teile = [`Schritt ${i + 1} von ${liste.length}`, `seit ${dauer(min)}`];
  let warnung = null;
  // Solange der PC einen Befehl erst abholen muss, zählt sein Lebenszeichen; beim Ausführen schweigt er.
  if ([MELDUNG.vorbereitenWarten, MELDUNG.netzstartWarten].includes(r.meldung) && agentGesehen) {
    const still = Math.max(0, minutenSeit(agentGesehen, jetzt));
    teile.push(`PC zuletzt gemeldet vor ${dauer(still)}`);
    if (still >= LEBENSZEICHEN_MIN) warnung = `Der PC meldet sich seit ${dauer(still)} nicht – ist er an und mit dem Netz verbunden?`;
  }
  const vonHand = r.schritt === 'warten' && r.manuell;
  if (!warnung && !vonHand && min >= (UEBLICH_MIN[r.schritt] ?? Infinity)) {
    const limit = { vorbereiten: VORBEREITEN_MIN, warten: WARTEN_AGENT_MIN }[r.schritt];
    warnung = `Dauert länger als üblich und steckt vielleicht fest.${limit ? ` Nach ${limit} Min. bricht es von selbst ab.` : ''}`;
  }
  return { anteil: i / liste.length, text: teile.join(' · '), warnung };
}

/**
 * Geht eine laufende Sicherung voran? { text, warnung } oder null, wenn sie beendet ist.
 * l = { am, beendet_am, zuletzt_erreicht, fortschritt_am, status }.
 */
function laufFortschritt(l, jetzt = new Date()) {
  if (!l || l.beendet_am) return null;
  const funk = Math.max(0, minutenSeit(l.zuletzt_erreicht || l.am, jetzt));
  if (funk >= LAUF_FUNK_MIN) return { text: `läuft seit ${dauer(minutenSeit(l.am, jetzt))}`, warnung: `Seit ${dauer(funk)} keine Verbindung zum PC – ist er noch an?` };
  const still = Math.max(0, minutenSeit(l.fortschritt_am || l.am, jetzt));
  // Ein altes Abbild (ohne Rechnername im Status) meldet nur ganze Schritte; die dauern Stunden.
  const genau = Boolean(l.status?.rechner);
  return {
    text: `läuft seit ${dauer(minutenSeit(l.am, jetzt))}${genau ? ` · letzter Fortschritt vor ${dauer(still)}` : ''}`,
    warnung: genau && still >= LAUF_STILL_MIN ? `Seit ${dauer(still)} kein Fortschritt – steckt vielleicht fest.` : null,
  };
}

const minutenSeit = (t, jetzt = new Date()) => (t ? (jetzt - new Date(t)) / 60000 : Infinity);

module.exports = {
  SCHRITTE, SCHRITT_NAMEN, ZUSTAENDE, MELDUNG,
  VORBEREITEN_MIN, WARTEN_AGENT_MIN, WARTEN_MANUELL_MIN, GESAMT_STUNDEN, AGENT_OFFLINE_MIN,
  agentOffline, pruefenBewerten, schrittListe, ablaufZeile, ablaufSichtbar, minutenSeit,
  ablaufFortschritt, laufFortschritt,
};
