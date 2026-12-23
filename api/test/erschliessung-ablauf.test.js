'use strict';
// node --test api/test/erschliessung-ablauf.test.js
// Verhalten des Ablaufs mit nachgebildeter Datenbank: fremdes Objekt, fremde Antrags-Nummer,
// Bewohner auf Technik-Wegen, doppelter Antrag, Zurueckziehen nur bei «beantragt», Begrenzung.
// Die SQL-Schritte selbst (erschlDb in server.js) laufen hier nicht – der Speicher unten bildet
// sie mit denselben Bedingungen nach.
const test = require('node:test');
const assert = require('node:assert');
const ablauf = require('../lib/erschliessung-ablauf');

const ERIKA = { email: 'Erika@Beispiel.example', technik: false };
const FREMD = { email: 'fremd@beispiel.example', technik: false };
const TECHNIK = { email: 'technik@beispiel.example', technik: true };

function welt() {
  const w = {
    // Kontakte, wie die Datenbank sie HEUTE als gueltig liefert (kuenftige/archivierte stehen gar nicht drin)
    kontakte: [
      { email: 'erika@beispiel.example', wohnung_id: 80, rolle: 'eigentuemer,verwalter' },
      { email: 'erika@beispiel.example', wohnung_id: 81, rolle: 'mieter' },
      { email: 'fremd@beispiel.example', wohnung_id: 82, rolle: 'mieter' },
      { email: 'fremd@beispiel.example', wohnung_id: 80, rolle: 'kontaktperson' },
    ],
    wohnungen: { 80: 'RW11-2.OG', 81: 'RW9-3.OG', 82: 'Hobbyraum 4' },
    aktiveAnschluesse: new Map([[81, 501]]),      // wohnung_id -> subscriber_id (nur status = aktiv)
    antraege: [],
    naechste: 1,
    gemeldet: [],
    zaehler: new Map(),
  };
  const zeile = (a) => a && ({ ...a, wohnung_bezeichnung: w.wohnungen[a.wohnung_id], stweg: 1 });
  w.d = {
    db: {
      objekte: async (email) => w.kontakte.filter(k => k.email === email).map(k => ({
        wohnung_id: k.wohnung_id, bezeichnung: w.wohnungen[k.wohnung_id], art: 'wohnung', rolle: k.rolle,
        hat_anschluss: w.aktiveAnschluesse.has(k.wohnung_id),
        offener_antrag: w.antraege.some(a => a.wohnung_id === k.wohnung_id && a.status === 'beantragt') })),
      anlegen: async (neu, email, rolle) => {
        if (w.antraege.some(a => a.wohnung_id === neu.wohnung_id && a.status === 'beantragt')) return { doppelt: true };   // wie der Unique-Index
        const a = { id: w.naechste++, ...neu, antragsteller_email: email, antragsteller_rolle: rolle, status: 'beantragt', ablehnung_grund: null,
          subscriber_id: null, bearbeitet_von: null, ausgeblendet_am: null, kosten_gelesen_am: 'jetzt', created_at: 'jetzt' };
        w.antraege.push(a);
        return { id: a.id };
      },
      antrag: async (id) => zeile(w.antraege.find(a => a.id === id)) || null,
      meine: async (email) => w.antraege.filter(a => a.antragsteller_email.toLowerCase() === email && !a.ausgeblendet_am).map(zeile),
      zurueckziehen: async (id, email) => {
        const a = w.antraege.find(x => x.id === id && x.antragsteller_email.toLowerCase() === email && x.status === 'beantragt');
        if (!a) return false;
        a.status = 'zurueckgezogen'; return true;
      },
      ausblenden: async (id, email) => {
        const a = w.antraege.find(x => x.id === id && x.antragsteller_email.toLowerCase() === email && x.status !== 'beantragt' && !x.ausgeblendet_am);
        if (!a) return false;
        a.ausgeblendet_am = 'jetzt'; return true;
      },
      alle: async () => w.antraege.map(zeile),
      ablehnen: async (id, wer, grund) => {
        const a = w.antraege.find(x => x.id === id && x.status === 'beantragt');
        if (!a) return false;
        Object.assign(a, { status: 'abgelehnt', ablehnung_grund: grund, bearbeitet_von: wer }); return true;
      },
      erledigen: async (id, wer) => {
        const a = w.antraege.find(x => x.id === id && x.status === 'beantragt' && w.aktiveAnschluesse.has(x.wohnung_id));
        if (!a) return null;
        Object.assign(a, { status: 'erledigt', subscriber_id: w.aktiveAnschluesse.get(a.wohnung_id), bearbeitet_von: wer });
        return a.subscriber_id;
      },
    },
    limit: (name, schluessel, anzahl) => { const k = `${name}:${schluessel}`; const n = (w.zaehler.get(k) || 0) + 1; w.zaehler.set(k, n); return n <= anzahl; },
    melden: async (text) => { w.gemeldet.push(text); },
    seite: 'https://beispiel.example/isp-admin.html#erschliessung',
    log: { warn() {}, log() {} },
  };
  return w;
}

const antrag = (mehr = {}) => ({ wohnung_id: 80, art: 'lan', bemerkung: 'Dose im Wohnzimmer', kosten_gelesen: true, ...mehr });
const warten = () => new Promise(r => setImmediate(r));

test('Liste: nur Objekte mit gültigem Kontakt und ohne aktiven Anschluss; Arten und Kostenhinweis vom Server', async () => {
  const w = welt();
  const [s, l] = await ablauf.liste(w.d, ERIKA);
  assert.strictEqual(s, 200);
  assert.deepStrictEqual(l.objekte, [{ wohnung_id: 80, bezeichnung: 'RW11-2.OG', art: 'wohnung' }]);   // 81 hat einen aktiven Anschluss
  assert.strictEqual(l.arten.length, 4);
  assert.match(l.kosten_hinweis, /nach Aufwand/);
  const [, niemand] = await ablauf.liste(w.d, { email: 'niemand@beispiel.example', technik: false });
  assert.deepStrictEqual([niemand.objekte, niemand.antraege], [[], []]);
});

test('Beantragen: jede Rolle mit gültigem Kontakt; Rolle wird für die Technik festgehalten; Meldung ohne Freitext', async () => {
  const w = welt();
  const [s, a] = await ablauf.beantragen(w.d, ERIKA, antrag({ bemerkung: 'bitte https://boese.example' }));
  assert.strictEqual(s, 200);
  assert.strictEqual(a.status, 'beantragt');
  assert.ok(!('antragsteller_email' in a) && !('bearbeitet_von' in a));
  assert.strictEqual(w.antraege[0].antragsteller_rolle, 'eigentuemer,verwalter');
  assert.strictEqual(w.antraege[0].kosten_gelesen_am, 'jetzt');
  await warten();
  assert.strictEqual(w.gemeldet.length, 1);
  assert.ok(!w.gemeldet[0].includes('boese'));
  const [, t] = await ablauf.technikListe(w.d, TECHNIK);
  assert.strictEqual(t.antraege[0].rolle_text, 'Eigentümer, Verwaltung');
  assert.strictEqual(t.antraege[0].art_text, 'LAN (Netzwerkkabel)');
});

test('Fremdes Objekt 403, Objekt mit aktivem Anschluss 409, künftiger Kontakt (noch nicht gültig) 403 – nichts wird angelegt', async () => {
  const w = welt();
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ wohnung_id: 82 })))[0], 403);   // Objekt von jemand anderem
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ wohnung_id: 999 })))[0], 403);
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ wohnung_id: 81 })))[0], 409);   // hat schon einen aktiven Anschluss
  // Kuenftiger Mieter: die Datenbank liefert seinen Kontakt erst ab gueltig_ab – bis dahin wie fremd
  assert.strictEqual((await ablauf.beantragen(w.d, { email: 'zukunft@beispiel.example', technik: false }, antrag()))[0], 403);
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ kosten_gelesen: 'true' })))[0], 400);
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag({ wohnung_id: '80' })))[0], 400);
  assert.strictEqual(w.antraege.length, 0);
  await warten();
  assert.strictEqual(w.gemeldet.length, 0);
  assert.strictEqual(w.zaehler.size, 0, 'abgewiesene Versuche zählen nicht gegen die Tagesgrenze');
});

test('Doppelter Antrag 409 – auch von einer anderen Person mit Kontakt zum selben Objekt und auch im Wettlauf', async () => {
  const w = welt();
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag()))[0], 200);
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag()))[0], 409);
  assert.strictEqual((await ablauf.beantragen(w.d, FREMD, antrag()))[0], 409);       // Kontaktperson desselben Objekts
  const v = welt();
  const r = await Promise.all([ablauf.beantragen(v.d, ERIKA, antrag()), ablauf.beantragen(v.d, FREMD, antrag())]);
  assert.deepStrictEqual(r.map(x => x[0]).sort(), [200, 409]);
  assert.strictEqual(v.antraege.length, 1);
});

test('Flut: zurückziehen und neu stellen – höchstens 3 Anträge je Objekt und Tag, danach 429 ohne Meldung', async () => {
  const w = welt();
  for (let i = 0; i < ablauf.ANTRAEGE_JE_TAG; i++) {
    const [s, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
    assert.strictEqual(s, 200);
    assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[0], 200);
  }
  const [s, r] = await ablauf.beantragen(w.d, ERIKA, antrag());
  assert.strictEqual(s, 429);
  assert.match(r.error, /Höchstens 3/);
  await warten();
  assert.strictEqual(w.gemeldet.length, ablauf.ANTRAEGE_JE_TAG);
  assert.strictEqual(w.antraege.length, ablauf.ANTRAEGE_JE_TAG, 'zurückgezogene Anträge bleiben als Zeile erhalten');
  // Gesamtgrenze der Meldungen an die Gruppe
  const v = welt();
  v.zaehler.set('isp-erschliessung-meldung:alle', ablauf.MELDUNGEN_JE_STUNDE);
  assert.strictEqual((await ablauf.beantragen(v.d, ERIKA, antrag()))[0], 200);
  await warten();
  assert.strictEqual(v.gemeldet.length, 0);
});

test('Zurückziehen nur bei «beantragt»; die Zeile mit dem bestätigten Kostenhinweis bleibt immer', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  const [s, r] = await ablauf.entfernen(w.d, ERIKA, a.id);
  assert.deepStrictEqual([s, r.status], [200, 'zurueckgezogen']);
  assert.strictEqual(w.antraege[0].status, 'zurueckgezogen');
  assert.strictEqual(w.antraege[0].kosten_gelesen_am, 'jetzt');
  // danach: nur noch ausblenden – die Zeile bleibt, die Technik sieht sie weiter
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[0], 200);
  assert.strictEqual(w.antraege.length, 1);
  assert.strictEqual(w.antraege[0].status, 'zurueckgezogen');
  assert.strictEqual((await ablauf.liste(w.d, ERIKA))[1].antraege.length, 0);
  assert.strictEqual((await ablauf.technikListe(w.d, TECHNIK))[1].antraege.length, 1);
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[0], 404, 'Ausgeblendetes gibt es für die Person nicht mehr');
});

test('Abgelehnt/erledigt: die Person kann nur ausblenden – Grund, Bearbeiter und Nachweis bleiben', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: 'Kein Leerrohr' }))[0], 200);
  assert.strictEqual((await ablauf.liste(w.d, ERIKA))[1].antraege[0].ablehnung_grund, 'Kein Leerrohr');
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[0], 200);
  assert.deepStrictEqual([w.antraege[0].status, w.antraege[0].ablehnung_grund, w.antraege[0].bearbeitet_von, w.antraege[0].kosten_gelesen_am],
    ['abgelehnt', 'Kein Leerrohr', 'technik@beispiel.example', 'jetzt']);
  assert.ok(w.antraege[0].ausgeblendet_am);
});

test('Wettlauf: die Technik lehnt ab, während die Person zurückzieht – 409 statt stillem Überschreiben', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  const echt = w.d.db.zurueckziehen;
  w.d.db.zurueckziehen = async (...arg) => { await ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: 'nein' }); return echt(...arg); };
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[0], 409);
  assert.strictEqual(w.antraege[0].status, 'abgelehnt');
});

test('Fremde Antrags-Nummer 404 (nicht 403): Nummern lassen sich nicht abtasten; nichts ändert sich', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  assert.strictEqual((await ablauf.entfernen(w.d, FREMD, a.id))[0], 404);     // auch als Kontaktperson desselben Objekts
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, 999))[0], 404);
  for (const unsinn of ['abc', '1 OR 1=1', '-1', '0', '1.5', '']) assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, unsinn))[0], 400, unsinn);
  assert.strictEqual(w.antraege[0].status, 'beantragt');
});

test('Rollen: Bewohner bekommt auf jedem Technik-Weg 403 und nichts ändert sich', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  w.aktiveAnschluesse.set(80, 777);
  const vorher = JSON.stringify(w.antraege);
  for (const r of [
    await ablauf.technikListe(w.d, ERIKA),
    await ablauf.ablehnen(w.d, ERIKA, a.id, { grund: 'x' }),
    await ablauf.erledigen(w.d, ERIKA, a.id),
  ]) assert.strictEqual(r[0], 403);
  assert.strictEqual(JSON.stringify(w.antraege), vorher);
});

test('Erledigen: nur offene und nur mit aktivem Anschluss am Objekt; verknüpft genau diesen', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  const [s, r] = await ablauf.erledigen(w.d, TECHNIK, a.id);
  assert.strictEqual(s, 409);
  assert.match(r.error, /keinen aktiven Anschluss/);       // geplant/gekuendigt/inaktiv zaehlen nicht
  w.aktiveAnschluesse.set(80, 777);
  assert.deepStrictEqual(await ablauf.erledigen(w.d, TECHNIK, a.id), [200, { ok: true, subscriber_id: 777 }]);
  assert.strictEqual((await ablauf.erledigen(w.d, TECHNIK, a.id))[0], 409);
  assert.strictEqual((await ablauf.erledigen(w.d, TECHNIK, 999))[0], 404);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: 'zu spät' }))[0], 409);
  assert.strictEqual((await ablauf.liste(w.d, ERIKA))[1].antraege[0].status, 'erledigt');
});

test('Ablehnen: Grund Pflicht und sauber; unbekannter Antrag 404', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, {}))[0], 400);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: 'a<b' }))[0], 400);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: ['x'] }))[0], 400);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, 999, { grund: 'nein' }))[0], 404);
  assert.strictEqual((await ablauf.ablehnen(w.d, TECHNIK, a.id, { grund: 'Kein Leerrohr' }))[0], 200);
  // nach einer Ablehnung darf neu beantragt werden (zaehlt gegen die Tagesgrenze)
  assert.strictEqual((await ablauf.beantragen(w.d, ERIKA, antrag()))[0], 200);
});

test('Grenzen: 3 je Objekt gelten für alle Personen des Objekts; je Person 20 am Tag über alle Objekte', async () => {
  // je Objekt: auch die Kontaktperson desselben Objekts kommt nach drei Antraegen nicht mehr durch
  const w = welt();
  for (let i = 0; i < ablauf.ANTRAEGE_JE_TAG; i++) {
    const [s, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
    assert.strictEqual(s, 200);
    await ablauf.entfernen(w.d, ERIKA, a.id);
  }
  const [s1, r1] = await ablauf.beantragen(w.d, FREMD, antrag());
  assert.strictEqual(s1, 429);
  assert.match(r1.error, /Höchstens 3 .*Objekt/);
  // je Person: die Grenze eines Objekts sperrt kein anderes Objekt …
  assert.strictEqual(w.zaehler.get('isp-erschliessung-objekt:80'), ablauf.ANTRAEGE_JE_TAG + 1);
  assert.strictEqual(w.zaehler.get('isp-erschliessung-objekt:81'), undefined);
  // … aber nach 20 Antraegen am Tag ist fuer die Person Schluss, bevor das Objekt gezaehlt wird
  const v = welt();
  v.zaehler.set('isp-erschliessung-person:erika@beispiel.example', ablauf.ANTRAEGE_JE_PERSON_TAG);
  const [s2, r2] = await ablauf.beantragen(v.d, ERIKA, antrag());
  assert.strictEqual(s2, 429);
  assert.match(r2.error, /Höchstens 20 /);
  assert.strictEqual(v.zaehler.get('isp-erschliessung-objekt:80'), undefined);
  assert.strictEqual(v.antraege.length, 0);
  assert.strictEqual(ablauf.ANTRAEGE_JE_PERSON_TAG, 20);
});

test('Entfernen nennt den Ausgang fürs Protokoll: zurückgezogen oder ausgeblendet', async () => {
  const w = welt();
  const [, a] = await ablauf.beantragen(w.d, ERIKA, antrag());
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[1].aktion, 'zurueckgezogen');
  assert.strictEqual((await ablauf.entfernen(w.d, ERIKA, a.id))[1].aktion, 'ausgeblendet');
});

test('Technik-Liste: verwaister Antrag und bestehender geplanter Anschluss werden gekennzeichnet', async () => {
  const w = welt();
  await ablauf.beantragen(w.d, ERIKA, antrag());
  const alle = w.d.db.alle;
  w.d.db.alle = async () => (await alle()).map(z => ({ ...z, kontakt_gilt: false, anschluss_id: 12, anschluss_status: 'geplant' }));
  const [, t] = await ablauf.technikListe(w.d, TECHNIK);
  assert.strictEqual(t.antraege[0].kontakt_ungueltig, true);
  assert.deepStrictEqual(t.antraege[0].anschluss, { id: 12, status: 'geplant' });
});
