'use strict';
// node --test api/test/allgemeine-ports-ablauf.test.js
// Verhalten des Ablaufs mit nachgebildeter Datenbank und nachgebildeter Reservierung:
// Rollen, fremder Anschluss, fremder Block, Wettlaeufe, Aufraeumen. Die SQL-Schritte
// selbst (allgDb in server.js) laufen hier nicht – sie sind hier 1:1 als Speicher
// nachgebildet, mit denselben Bedingungen (nur offen, nicht gesperrt, …).
const test = require('node:test');
const assert = require('node:assert');
const ablauf = require('../lib/allgemeine-ports-ablauf');
const { SperreBelegt } = require('../lib/dose-geraete');
const regeln = require('../lib/allgemeine-ports');

const ERIKA = { email: 'Erika@Beispiel.example', technik: false };
const FREMD = { email: 'fremd@beispiel.example', technik: false };
const TECHNIK = { email: 'technik@beispiel.example', technik: true };

// Haus 9, Einheit 3 -> der Block kommt aus lib/adressblock.js; eine freie Adresse daraus holen.
const adressblock = require('../lib/adressblock');
const BLOCK = adressblock.blockBerechnen(9, 3);
const FREI = BLOCK.adressen.filter(a => !a.technik).map(a => a.ip);
const FREMDER_BLOCK = adressblock.blockBerechnen(9, 4).adressen.filter(a => !a.technik)[0].ip;

function welt() {
  const w = {
    jetzt: 1000000,
    anschluesse: [{ id: 1, wohnung_id: 11, haus: 9, einheit_nr: 3, bezeichnung: 'RW9-3.OG', wer: ['erika@beispiel.example'] },
      { id: 2, wohnung_id: 12, haus: 9, einheit_nr: 4, bezeichnung: 'RW9-4.OG', wer: ['fremd@beispiel.example'] }],
    ports: [{ id: 2, bezeichnung: 'Zivilschutz Nord, Dose 3', haus: 13, switch_name: 'sw-zs', switch_port: '7', notiz: 'intern', aktiv: true },
      { id: 3, bezeichnung: 'Alt', haus: 9, switch_name: null, switch_port: null, notiz: null, aktiv: false }],
    antraege: [],
    reservierungen: [],      // { id, subscriber_id, ip, mac, allgemein }
    naechste: 1,
    gemeldet: [],
    zaehler: new Map(),
    limitAus: false,
    reservierenAntwort: null,   // erzwungene Antwort von reservieren()
    vorAktivieren: null,        // Eingriff zwischen Reservierung und «aktiv setzen»
    aktivierenWirft: false,
    loesenAntwort: null,
    aufrufe: [],
  };
  const zeile = (a) => a && ({ ...a,
    port_bezeichnung: (w.ports.find(p => p.id === a.port_id) || {}).bezeichnung || null,
    wohnung_bezeichnung: (w.anschluesse.find(s => s.id === a.subscriber_id) || {}).bezeichnung || null });
  const frei = (a) => a.bearbeitet_am == null || a.bearbeitet_am < w.jetzt - 120000;
  w.d = {
    db: {
      meineAnschluesse: async (email) => w.anschluesse.filter(s => s.wer.includes(email)).map(s => ({ id: s.id, bezeichnung: s.bezeichnung, haus: s.haus })),
      anschluss: async (id) => w.anschluesse.find(s => s.id === id) || null,
      ports: async ({ nurAktive }) => w.ports.filter(p => !nurAktive || p.aktiv),
      port: async (id) => w.ports.find(p => p.id === id) || null,
      schonReserviert: async (mac, ip) => { assert.equal(w.unterSperre, mac, 'nur unter der Sperre der MAC'); return w.reservierungen.some(r => r.mac === mac || r.ip === ip); },
      antragAnlegen: async (neu, wer) => {
        assert.equal(w.unterSperre, neu.mac, 'nur unter der Sperre der MAC');
        const konflikt = regeln.antragKonflikt(w.antraege, neu);
        if (konflikt) return { konflikt };
        const a = { id: w.naechste++, ...neu, status: 'beantragt', ablehnung_grund: null, reservierung_id: null, erstellt_von: wer, bearbeitet_von: null, bearbeitet_am: null };
        w.antraege.push(a);
        return { id: a.id };
      },
      antrag: async (id) => zeile(w.antraege.find(a => a.id === id)) || null,
      antraege: async (ids) => w.antraege.filter(a => ids === null || ids.includes(a.subscriber_id)).map(zeile),
      antragSperren: async (id, wer) => {
        const a = w.antraege.find(x => x.id === id && x.status === 'beantragt' && frei(x));
        if (!a) return false;
        a.bearbeitet_am = w.jetzt; a.bearbeitet_von = wer; return true;
      },
      antragEntsperren: async (id) => { const a = w.antraege.find(x => x.id === id && x.status === 'beantragt'); if (a) { a.bearbeitet_am = null; a.bearbeitet_von = null; } },
      antragAktivieren: async (id, wer, { portId, ip, reservierungId }) => {
        if (w.vorAktivieren) w.vorAktivieren();
        if (w.aktivierenWirft) throw new Error('Datenbank weg');
        const a = w.antraege.find(x => x.id === id && x.status === 'beantragt');
        if (!a) return false;
        Object.assign(a, { status: 'aktiv', port_id: portId, ip, reservierung_id: reservierungId, bearbeitet_von: wer, bearbeitet_am: w.jetzt });
        return true;
      },
      antragAblehnen: async (id, wer, grund) => {
        const a = w.antraege.find(x => x.id === id && x.status === 'beantragt' && frei(x));
        if (!a) return false;
        Object.assign(a, { status: 'abgelehnt', ablehnung_grund: grund, bearbeitet_von: wer, bearbeitet_am: w.jetzt }); return true;
      },
      antragLoeschen: async (id) => {
        const i = w.antraege.findIndex(x => x.id === id && x.status !== 'aktiv' && (x.status !== 'beantragt' || frei(x)));
        if (i < 0) return false;
        w.antraege.splice(i, 1); return true;
      },
      antragBeenden: async (id, wer, grund) => {
        const a = w.antraege.find(x => x.id === id && x.status === 'aktiv');
        if (!a) return false;
        Object.assign(a, { status: 'entzogen', ablehnung_grund: grund, reservierung_id: null, bearbeitet_von: wer }); return true;
      },
      portAnlegen: async (p, wer) => {
        if (w.ports.some(x => x.bezeichnung === p.bezeichnung)) return { doppelt: true };
        const neu = { id: 10 + w.ports.length, ...p, erstellt_von: wer }; w.ports.push(neu); return neu;
      },
      portAendern: async (id, p) => {
        const x = w.ports.find(y => y.id === id);
        if (!x) return null;
        if (w.ports.some(y => y.id !== id && y.bezeichnung === p.bezeichnung)) return { doppelt: true };
        return Object.assign(x, p);
      },
      portLoeschen: async (id) => {
        if (!w.ports.some(p => p.id === id)) return 'fehlt';
        if (w.antraege.some(a => a.port_id === id)) return 'belegt';
        w.ports = w.ports.filter(p => p.id !== id); return 'ok';
      },
    },
    mitMacSperre: async (mac, fn) => {
      w.sperren = (w.sperren || 0) + 1;
      if (w.sperreBelegt) throw new SperreBelegt('wird gerade bearbeitet');
      w.unterSperre = mac;
      try { return await fn(); } finally { w.unterSperre = null; }
    },
    // wie server.js reservierungAnlegen: legt die Reservierung an und liefert ihre id
    reservieren: async (sub, eingabe, wer, opt) => {
      w.aufrufe.push({ was: 'reservieren', sub: sub.id, eingabe, opt });
      if (w.reservierenAntwort) return w.reservierenAntwort;
      const r = { id: 500 + w.reservierungen.length, subscriber_id: sub.id, ip: eingabe.ip, mac: eingabe.mac, allgemein: !!opt.allgemein };
      w.reservierungen.push(r);
      return [200, { ok: true, id: r.id, ip: r.ip, mac: r.mac }];
    },
    // wie server.js reservierungLoesen: loescht die Reservierung und beendet den Antrag dazu (grund !== null)
    loesen: async (subscriberId, rid, wer, opt) => {
      w.aufrufe.push({ was: 'loesen', subscriberId, rid, opt });
      if (w.loesenAntwort) return w.loesenAntwort;
      const i = w.reservierungen.findIndex(r => r.id === rid && r.subscriber_id === subscriberId);
      if (i < 0) return [404, { error: 'Reservierung nicht gefunden' }];
      w.reservierungen.splice(i, 1);
      if (opt.grund !== null) {
        const a = w.antraege.find(x => x.reservierung_id === rid && x.status === 'aktiv');
        if (a) Object.assign(a, { status: 'entzogen', ablehnung_grund: opt.grund, reservierung_id: null });
      }
      return [200, { ok: true }];
    },
    limit: (name, schluessel, anzahl) => {
      if (w.limitAus) return false;
      const k = `${name}:${schluessel}`; const n = (w.zaehler.get(k) || 0) + 1; w.zaehler.set(k, n); return n <= anzahl;
    },
    melden: async (text) => { w.gemeldet.push(text); },
    seite: 'https://beispiel.example/isp-admin.html#allgemein',
    log: { warn() {}, log() {} },
  };
  return w;
}

const antrag = (mehr = {}) => ({ subscriber_id: 1, port_id: 2, mac: '02:aa:00:00:00:01', bezeichnung: 'Keller-AP', ip: FREI[0], ...mehr });
const warten = () => new Promise(r => setImmediate(r));

test('Bewohner: beantragen im eigenen Block; Antwort ohne Technik-Angaben; Technik wird gemeldet', async () => {
  const w = welt();
  const [s, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  assert.strictEqual(s, 200);
  assert.strictEqual(a.status, 'beantragt');
  assert.ok(!('bearbeitet_von' in a) && !('erstellt_von' in a));
  await warten();
  assert.strictEqual(w.gemeldet.length, 1);
  assert.match(w.gemeldet[0], /RW9-3\.OG/);
  const [, l] = await ablauf.liste(w.d, ERIKA);
  assert.strictEqual(l.antraege.length, 1);
  assert.deepStrictEqual(l.ports, [{ id: 2, bezeichnung: 'Zivilschutz Nord, Dose 3', haus: 13 }]);   // nie Switch/Port/Notiz, keine stillgelegten
});

test('Bewohner: fremder Anschluss 403, fremder Block 400, stillgelegter Port 400 – nichts wird angelegt', async () => {
  const w = welt();
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ subscriber_id: 2, ip: FREMDER_BLOCK })))[0], 403);
  assert.strictEqual((await ablauf.beantragen(w.d, FREMD, antrag()))[0], 403);                    // Erikas Anschluss
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ ip: FREMDER_BLOCK })))[0], 400);   // Adresse der Nachbarwohnung
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ ip: '10.0.0.5' })))[0], 400);
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ port_id: 3 })))[0], 400);
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ port_id: 99 })))[0], 400);
  assert.strictEqual(w.antraege.length, 0);
  await warten();
  assert.strictEqual(w.gemeldet.length, 0);
});

test('Bewohner ohne Anschluss: sieht keine Dosen und keine Anträge', async () => {
  const w = welt();
  await ablauf.beantragen(w.d, ERIKA, antrag());
  const [s, l] = await ablauf.liste(w.d, { email: 'niemand@beispiel.example', technik: false });
  assert.strictEqual(s, 200);
  assert.deepStrictEqual([l.ports, l.antraege, l.anschluesse], [[], [], []]);
});

test('Bewohner: schon reservierte MAC/Adresse, gleiche MAC, gleiche Adresse, Begrenzung -> 409', async () => {
  const w = welt();
  w.reservierungen.push({ id: 1, subscriber_id: 2, ip: '100.64.99.250', mac: '02:aa:00:00:00:77' });
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ mac: '02:aa:00:00:00:77' })))[0], 409);
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag()))[0], 200);
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ ip: FREI[1] })))[0], 409);                           // gleiche MAC
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ mac: '02:aa:00:00:00:02' })))[0], 409);              // gleiche Adresse
  for (let i = 2; i <= regeln.HOECHSTENS_JE_ANSCHLUSS; i++) {
    assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ mac: `02:aa:00:00:00:0${i}`, ip: FREI[i] })))[0], 200);
  }
  const [s, a] = await ablauf.beantragen(w.d, ERIKA, antrag({ mac: '02:aa:00:00:00:09', ip: FREI[6] }));
  assert.strictEqual(s, 409);
  assert.match(a.error, /höchstens/);
});

test('Wettlauf beim Beantragen: zwei gleichzeitige Anträge fürs gleiche Gerät – nur einer kommt durch', async () => {
  const w = welt();
  const r = await Promise.all([ablauf.beantragen(w.d, ERIKA, antrag()), ablauf.beantragen(w.d, ERIKA, antrag({ ip: FREI[1] }))]);
  assert.deepStrictEqual(r.map(x => x[0]).sort(), [200, 409]);
  assert.strictEqual(w.antraege.length, 1);
});

test('Flut: Begrenzung je Person (429, nichts angelegt) und Gesamtgrenze der Meldungen', async () => {
  const w = welt();
  w.limitAus = true;
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag()))[0], 429);
  assert.strictEqual(w.antraege.length, 0);
  // Meldungen: mehr als die Gesamtgrenze pro Stunde gehen nicht an die Technik-Gruppe
  const v = welt();
  v.zaehler.set('isp-allgemein-meldung:alle', ablauf.MELDUNGEN_JE_STUNDE);
  assert.strictEqual((await ablauf.beantragen(v.d, ERIKA, antrag()))[0], 200);
  await warten();
  assert.strictEqual(v.gemeldet.length, 0);
  // der Zaehler je Person unterscheidet Gross-/Kleinschreibung der Mail nicht
  assert.ok(v.zaehler.has('isp-allgemein-antrag:erika@beispiel.example'));
});

test('Rollen: Bewohner bekommt auf jedem Technik-Weg 403 und nichts ändert sich', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  const vorher = JSON.stringify([w.antraege, w.ports, w.reservierungen]);
  for (const r of [
    await ablauf.technikListe(w.d, ERIKA),
    await ablauf.portSpeichern(w.d, ERIKA, null, { bezeichnung: 'Neu' }),
    await ablauf.portSpeichern(w.d, ERIKA, 2, { bezeichnung: 'Umbenannt' }),
    await ablauf.portLoeschen(w.d, ERIKA, 3),
    await ablauf.freigeben(w.d, ERIKA, a.id, {}),
    await ablauf.ablehnen(w.d, ERIKA, a.id, { grund: 'x' }),
    await ablauf.entziehen(w.d, ERIKA, a.id, { grund: 'x' }),
  ]) assert.strictEqual(r[0], 403);
  assert.strictEqual(JSON.stringify([w.antraege, w.ports, w.reservierungen]), vorher);
  assert.strictEqual(w.aufrufe.length, 0);
});

test('Freigeben: Reservierung auf dem eigenen Weg (allgemein, mit Port), Antrag aktiv, Technik sieht die MAC je Port', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  const [s, r] = await ablauf.freigeben(w.d, TECHNIK, a.id, {});
  assert.strictEqual(s, 200);
  assert.strictEqual(r.port_id, 2);
  const aufruf = w.aufrufe.find(x => x.was === 'reservieren');
  assert.strictEqual(aufruf.opt.technik, true);
  assert.strictEqual(aufruf.opt.allgemein.port.id, 2);
  assert.strictEqual(aufruf.opt.allgemein.abweichungOk, false);
  assert.strictEqual(w.reservierungen[0].allgemein, true);
  assert.strictEqual(w.antraege[0].status, 'aktiv');
  assert.strictEqual(w.antraege[0].reservierung_id, w.reservierungen[0].id);
  const [, l] = await ablauf.technikListe(w.d, TECHNIK);
  assert.strictEqual(l.ports.find(p => p.id === 2).geraete[0].mac, '02:aa:00:00:00:01');
  // nochmals freigeben geht nicht
  assert.strictEqual((await ablauf.freigeben(w.d, TECHNIK, a.id, {}))[0], 409);
  assert.strictEqual(w.reservierungen.length, 1);
});

test('Freigeben: Abweichung nur mit ausdrücklicher Bestätigung; Freitext-Antrag braucht einen Port', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag({ port_id: null, ort: 'Veloraum Haus 11, links' }));
  assert.strictEqual((await ablauf.freigeben(w.d, TECHNIK, a.id, {}))[0], 400);
  assert.strictEqual((await ablauf.freigeben(w.d, TECHNIK, a.id, { port_id: 3 }))[0], 400);    // stillgelegt
  w.reservierenAntwort = [409, { error: 'woanders gesehen', abweichung: true }];
  const [s, r] = await ablauf.freigeben(w.d, TECHNIK, a.id, { port_id: 2 });
  assert.strictEqual(s, 409);
  assert.strictEqual(r.abweichung, true);
  assert.strictEqual(w.antraege[0].status, 'beantragt');
  assert.strictEqual(w.antraege[0].bearbeitet_am, null, 'nach einem Fehlschlag ist der Antrag wieder frei');
  w.reservierenAntwort = null;
  assert.strictEqual((await ablauf.freigeben(w.d, TECHNIK, a.id, { port_id: 2, abweichung_ok: true }))[0], 200);
  assert.strictEqual(w.aufrufe.filter(x => x.was === 'reservieren').pop().opt.allgemein.abweichungOk, true);
  // nur genau true zaehlt als Bestaetigung
  const v = welt();
  const [, b] = await ablauf.beantragen(v.d, ERIKA, antrag());
  await ablauf.freigeben(v.d, TECHNIK, b.id, { abweichung_ok: 'true' });
  assert.strictEqual(v.aufrufe[0].opt.allgemein.abweichungOk, false);
});

test('Wettlauf: zwei Freigaben gleichzeitig – genau eine Reservierung', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  const r = await Promise.all([ablauf.freigeben(w.d, TECHNIK, a.id, {}), ablauf.freigeben(w.d, TECHNIK, a.id, {})]);
  assert.deepStrictEqual(r.map(x => x[0]).sort(), [200, 409]);
  assert.strictEqual(w.reservierungen.length, 1);
});

test('Wettlauf: während der Freigabe (Antrag gesperrt) kann der Bewohner nicht zurückziehen und die Technik nicht ablehnen', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  const echt = w.d.reservieren;
  let mittendrin;
  // waehrend UniFi arbeitet: der Antrag ist noch «beantragt», aber gesperrt
  w.d.reservieren = async (...arg) => {
    mittendrin = await Promise.all([ablauf.entfernen(w.d, ERIKA, a.id), ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: 'nein' })]);
    return echt(...arg);
  };
  const [s] = await ablauf.freigeben(w.d, TECHNIK, a.id, {});
  assert.strictEqual(s, 200);
  assert.strictEqual(mittendrin[0][0], 409);
  assert.match(mittendrin[0][1].error, /gerade von der Technik bearbeitet/);
  assert.strictEqual(mittendrin[1][0], 409);
  assert.strictEqual(w.antraege[0].status, 'aktiv');
  assert.strictEqual(w.reservierungen.length, 1);
});

test('Hängengebliebene Sperre (Server mittendrin abgebrochen) gibt den Antrag nach 2 Minuten wieder frei', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  assert.strictEqual(await w.d.db.antragSperren(a.id, TECHNIK.email), true);
  assert.strictEqual((await ablauf.freigeben(w.d, TECHNIK, a.id, {}))[0], 409);
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[0], 409);
  w.jetzt += 121000;
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[0], 200);
  assert.strictEqual(w.antraege.length, 0);
});

test('Aufräumen: verschwindet der Antrag zwischen Reservierung und «aktiv», wird die Reservierung zurückgenommen', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  w.vorAktivieren = () => { w.antraege.length = 0; };        // z. B. Anschluss geloescht (ON DELETE CASCADE)
  const [s] = await ablauf.freigeben(w.d, TECHNIK, a.id, {});
  assert.strictEqual(s, 409);
  assert.strictEqual(w.reservierungen.length, 0, 'keine Reservierung ohne Antrag');
  assert.strictEqual(w.aufrufe.find(x => x.was === 'loesen').opt.grund, null);
});

test('Aufräumen: Datenbankfehler beim «aktiv setzen» – Reservierung weg, Antrag wieder offen und frei', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  w.aktivierenWirft = true;
  assert.strictEqual((await ablauf.freigeben(w.d, TECHNIK, a.id, {}))[0], 409);
  assert.strictEqual(w.reservierungen.length, 0);
  assert.strictEqual(w.antraege[0].status, 'beantragt');
  assert.strictEqual(w.antraege[0].bearbeitet_am, null);
  w.aktivierenWirft = false;
  assert.strictEqual((await ablauf.freigeben(w.d, TECHNIK, a.id, {}))[0], 200);   // «MAC schon zugeordnet» bleibt nicht haengen
  // laesst sich auch die Ruecknahme nicht machen, wird das laut gesagt (500 mit Handlungsanweisung)
  const v = welt();
  const [, b] = await ablauf.beantragen(v.d, ERIKA, antrag());
  v.aktivierenWirft = true; v.loesenAntwort = [502, { error: 'UniFi' }];
  const [s, r] = await ablauf.freigeben(v.d, TECHNIK, b.id, {});
  assert.strictEqual(s, 500);
  assert.match(r.error, /von Hand lösen/);
});

test('Scheitert die Reservierung (auch mit Ausnahme), bleibt der Antrag offen und frei', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  w.d.reservieren = async () => { throw new Error('geheimes Detail'); };
  const [s, r] = await ablauf.freigeben(w.d, TECHNIK, a.id, {});
  assert.strictEqual(s, 500);
  assert.doesNotMatch(r.error, /geheim/);
  assert.strictEqual(w.antraege[0].bearbeitet_am, null);
});

test('Zurückgeben und Entziehen lösen die Reservierung; der Antrag endet mit Grund', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  await ablauf.freigeben(w.d, TECHNIK, a.id, {});
  assert.strictEqual((await ablauf.entfernen(w.d, FREMD, a.id))[0], 404);          // fremder Antrag: wie «gibt es nicht»
  assert.strictEqual(w.reservierungen.length, 1);
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[0], 200);
  assert.strictEqual(w.reservierungen.length, 0);
  assert.strictEqual(w.antraege[0].status, 'entzogen');
  assert.strictEqual(w.antraege[0].ablehnung_grund, 'Vom Bewohner zurückgegeben');
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[0], 200);          // Erledigtes aus der Liste nehmen
  assert.strictEqual(w.antraege.length, 0);

  const [, b] = await ablauf.beantragen(w.d, ERIKA, antrag());
  await ablauf.freigeben(w.d, TECHNIK, b.id, {});
  assert.strictEqual((await ablauf.entziehen(w.d, TECHNIK, b.id, { grund: '' }))[0], 400);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, b.id, { grund: 'zu spät' }))[0], 409);   // aktive entziehen, nicht ablehnen
  assert.strictEqual((await ablauf.entziehen(w.d, TECHNIK, b.id, { grund: 'Dose wird umgebaut' }))[0], 200);
  assert.strictEqual(w.reservierungen.length, 0);
  assert.strictEqual(w.antraege[0].ablehnung_grund, 'Dose wird umgebaut');
});

test('Lösen scheitert (z. B. Portweiterleitung zeigt darauf): Antrag bleibt aktiv, Fehler geht weiter', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  await ablauf.freigeben(w.d, TECHNIK, a.id, {});
  w.loesenAntwort = [409, { error: 'Auf diese Adresse zeigen noch Portweiterleitungen — zuerst diese löschen' }];
  const [s, r] = await ablauf.entziehen(w.d, TECHNIK, a.id, { grund: 'weg' });
  assert.strictEqual(s, 409);
  assert.match(r.error, /Portweiterleitungen/);
  assert.strictEqual(w.antraege[0].status, 'aktiv');
});

test('Reservierung schon weg (am Antrag vorbei gelöst): Entziehen beendet den Antrag trotzdem', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  await ablauf.freigeben(w.d, TECHNIK, a.id, {});
  w.reservierungen.length = 0;
  assert.strictEqual((await ablauf.entziehen(w.d, TECHNIK, a.id, { grund: 'aufgeräumt' }))[0], 200);
  assert.strictEqual(w.antraege[0].status, 'entzogen');
  const [, l] = await ablauf.technikListe(w.d, TECHNIK);
  assert.strictEqual(l.ports.find(p => p.id === 2).geraete.length, 0);
});

test('Ports: anlegen, doppelt 409, löschen nur ohne Anträge, unbekannt 404', async () => {
  const w = welt();
  assert.strictEqual((await ablauf.portSpeichern(w.d, TECHNIK, null, { bezeichnung: '' }))[0], 400);
  assert.strictEqual((await ablauf.portSpeichern(w.d, TECHNIK, null, { bezeichnung: 'Veloraum', switch_name: 'sw-9', switch_port: '4' }))[0], 200);
  assert.strictEqual((await ablauf.portSpeichern(w.d, TECHNIK, null, { bezeichnung: 'Veloraum' }))[0], 409);
  assert.strictEqual((await ablauf.portSpeichern(w.d, TECHNIK, 999, { bezeichnung: 'X' }))[0], 404);
  await ablauf.beantragen(w.d, ERIKA, antrag());
  assert.strictEqual((await ablauf.portLoeschen(w.d, TECHNIK, 2))[0], 409);
  assert.strictEqual((await ablauf.portLoeschen(w.d, TECHNIK, 3))[0], 200);
  assert.strictEqual((await ablauf.portLoeschen(w.d, TECHNIK, 3))[0], 404);
  assert.strictEqual((await ablauf.portLoeschen(w.d, TECHNIK, 'abc'))[0], 400);
});

test('Ablehnen: Grund Pflicht, nur offene; unbekannter Antrag 404', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, {}))[0], 400);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: 'a<b' }))[0], 400);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, 999, { grund: 'nein' }))[0], 404);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: 'Dort gibt es keine Dose' }))[0], 200);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: 'nochmal' }))[0], 409);
  const [, l] = await ablauf.liste(w.d, ERIKA);
  assert.strictEqual(l.antraege[0].ablehnung_grund, 'Dort gibt es keine Dose');
});

// --- Reihenfolge beim Loesen einer Reservierung (N7) ---
function loeseWelt({ dbFehler, unifiFehler, commitFehler, rollbackFehler } = {}) {
  const schritte = [];
  const w = {
    schritte, warn: [], error: [],
    // Zustand wie in Wirklichkeit: Datenbank (festgeschrieben) und UniFi
    dbHatReservierung: true, unifiHatAdresse: true, offen: false, vorgemerkt: false,
  };
  w.teile = {
    beginnen: async () => { schritte.push('BEGIN'); w.offen = true; },
    dbSchritte: async () => { schritte.push('db'); if (dbFehler) throw new Error('db kaputt'); w.vorgemerkt = true; },
    unifi: async () => { schritte.push('unifi'); if (unifiFehler) throw new Error('unifi weg'); w.unifiHatAdresse = false; },
    commit: async () => { schritte.push('COMMIT'); if (commitFehler) throw new Error('commit weg'); if (w.vorgemerkt) w.dbHatReservierung = false; w.offen = false; },
    rollback: async () => { schritte.push('ROLLBACK'); w.vorgemerkt = false; w.offen = false; if (rollbackFehler) throw new Error('verbindung weg'); },
    log: { warn: (...a) => w.warn.push(a.join(' ')), error: (...a) => w.error.push(a.join(' ')) },
  };
  return w;
}

test('Lösen: Datenbank in offener Transaktion, dann UniFi, dann COMMIT (N7)', async () => {
  const w = loeseWelt();
  assert.strictEqual(await ablauf.loesenInReihenfolge(w.teile), null);
  assert.deepStrictEqual(w.schritte, ['BEGIN', 'db', 'unifi', 'COMMIT']);
  assert.deepStrictEqual([w.dbHatReservierung, w.unifiHatAdresse, w.offen], [false, false, false]);
});

test('Lösen: scheitert UniFi, bleibt alles wie es war (502) – nie Datenbank leer und UniFi voll', async () => {
  const w = loeseWelt({ unifiFehler: true });
  const r = await ablauf.loesenInReihenfolge(w.teile);
  assert.strictEqual(r[0], 502);
  assert.deepStrictEqual(w.schritte, ['BEGIN', 'db', 'unifi', 'ROLLBACK']);
  assert.deepStrictEqual([w.dbHatReservierung, w.unifiHatAdresse, w.offen], [true, true, false]);
  assert.strictEqual(w.warn.length, 1);
  assert.ok(!JSON.stringify(r[1]).includes('unifi weg'), 'kein interner Fehlertext nach aussen');
});

test('Lösen: scheitert die Datenbank, wird UniFi gar nicht berührt', async () => {
  const w = loeseWelt({ dbFehler: true });
  await assert.rejects(() => ablauf.loesenInReihenfolge(w.teile), /db kaputt/);
  assert.deepStrictEqual(w.schritte, ['BEGIN', 'db', 'ROLLBACK']);
  assert.deepStrictEqual([w.dbHatReservierung, w.unifiHatAdresse, w.offen], [true, true, false]);
});

test('Lösen: scheitert der COMMIT nach UniFi, kennt die Datenbank die Reservierung noch (500, nochmals lösen)', async () => {
  const w = loeseWelt({ commitFehler: true });
  const r = await ablauf.loesenInReihenfolge(w.teile);
  assert.strictEqual(r[0], 500);
  assert.match(r[1].error, /nochmals lösen/);
  assert.ok(!JSON.stringify(r[1]).includes('commit weg'));
  // die sichere Richtung: UniFi hat nichts mehr, die Datenbank weiss es noch -> kein verwaister Eintrag in UniFi
  assert.deepStrictEqual([w.dbHatReservierung, w.unifiHatAdresse], [true, false]);
  assert.strictEqual(w.error.length, 1);
  // zweiter Versuch raeumt auf
  const z = loeseWelt();
  z.unifiHatAdresse = false;
  assert.strictEqual(await ablauf.loesenInReihenfolge(z.teile), null);
  assert.strictEqual(z.dbHatReservierung, false);
});

test('Lösen: ein scheiternder ROLLBACK verdeckt den eigentlichen Ausgang nicht', async () => {
  const w = loeseWelt({ unifiFehler: true, rollbackFehler: true });
  assert.strictEqual((await ablauf.loesenInReihenfolge(w.teile))[0], 502);
  const v = loeseWelt({ dbFehler: true, rollbackFehler: true });
  await assert.rejects(() => ablauf.loesenInReihenfolge(v.teile), /db kaputt/);
});

test('Lösen: zweiter gleichzeitiger Aufruf (Zeile schon weg) -> ROLLBACK und 404, UniFi wird nicht angefasst (N8)', async () => {
  const w = loeseWelt();
  w.teile.dbSchritte = async () => { w.schritte.push('db'); return false; };
  const r = await ablauf.loesenInReihenfolge(w.teile);
  assert.strictEqual(r[0], 404);
  assert.deepStrictEqual(w.schritte, ['BEGIN', 'db', 'ROLLBACK']);
  assert.strictEqual(w.unifiHatAdresse, true);
  // true oder nichts (aeltere Aufrufer) heisst: weiter wie bisher
  const v = loeseWelt();
  v.teile.dbSchritte = async () => { v.schritte.push('db'); v.vorgemerkt = true; return true; };
  assert.strictEqual(await ablauf.loesenInReihenfolge(v.teile), null);
  assert.deepStrictEqual(v.schritte, ['BEGIN', 'db', 'unifi', 'COMMIT']);
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function reservierungLoesen('), src.indexOf("app.post('/api/isp/subscribers/me/:id/reservierungen'"));
  assert.ok(/return \(await db\.query\('DELETE FROM isp_adress_reservierungen WHERE id = \$1 AND subscriber_id = \$2', \[rid, id\]\)\)\.rowCount > 0;/.test(fn));
});

test('server.js: reservierungLoesen ruft UniFi nur innerhalb der Reihenfolge', () => {
  const fs = require('node:fs'), path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function reservierungLoesen('), src.indexOf("app.post('/api/isp/subscribers/me/:id/reservierungen'"));
  assert.ok(fn.includes('allgAblauf.loesenInReihenfolge({'));
  assert.strictEqual(fn.split('unifiSetStaticDhcp(').length - 1, 1, 'genau ein UniFi-Aufruf');
  assert.ok(fn.indexOf('unifiSetStaticDhcp(') > fn.indexOf('loesenInReihenfolge({'), 'und der steht in der Reihenfolge, nicht davor');
  assert.ok(/unifi: \(\) => unifiSetStaticDhcp\(r\.rows\[0\]\.mac, null, null\)/.test(fn));
  assert.ok(/finally \{ db\.release\(\); \}/.test(fn));
});

// --- Angaben fuers Einrichten von Hand (Entscheid Stefan 24.12.2026) ---
test('Bewohner: aktives Gerät bekommt die Angaben des Hausnetzes der Wohnung, ein offener Antrag nicht', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  const gefragt = [];
  let geholt = 0;
  w.d.einrichtung = async () => { geholt++; return (haus, ip) => { gefragt.push([haus, ip]); return { ip, gateway: 'gw', ipv6: null }; }; };
  // offen: keine Angaben, und die UniFi-Sicht wird gar nicht erst geholt
  let [, l] = await ablauf.liste(w.d, ERIKA);
  assert.strictEqual('angaben' in l.antraege[0], false);
  assert.strictEqual(geholt, 0);
  assert.strictEqual((await ablauf.freigeben(w.d, TECHNIK, a.id, {}))[0], 200);
  [, l] = await ablauf.liste(w.d, ERIKA);
  assert.deepStrictEqual(l.antraege[0].angaben, { ip: l.antraege[0].ip, gateway: 'gw', ipv6: null });
  assert.strictEqual(gefragt.length, 1);
  assert.strictEqual(Number(gefragt[0][0]), 9);          // Haus der WOHNUNG, nicht des Ports (13)
  assert.strictEqual(gefragt[0][1], l.antraege[0].ip);
  // Netz unbekannt: null statt etwas Geratenem; ohne den Dienst: kein Feld
  w.d.einrichtung = async () => () => undefined;
  assert.strictEqual((await ablauf.liste(w.d, ERIKA))[1].antraege[0].angaben, null);
  delete w.d.einrichtung;
  assert.strictEqual('angaben' in (await ablauf.liste(w.d, ERIKA))[1].antraege[0], false);
});

test('Antrag: Pruefen und Einfuegen unter der Sperre der MAC; belegte Sperre gibt 409', async () => {
  const w = welt();
  const body = antrag();
  const [ok] = await ablauf.beantragen(w.d, ERIKA, body);
  assert.equal(ok, 200);
  assert.equal(w.sperren, 1);
  const w2 = welt(); w2.sperreBelegt = true;
  const [status, antwort] = await ablauf.beantragen(w2.d, ERIKA, body);
  assert.equal(status, 409);
  assert.match(antwort.error, /gerade bearbeitet/);
  assert.equal(w2.antraege.length, 0);
});
