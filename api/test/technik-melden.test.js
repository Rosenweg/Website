// node --test api/test/technik-melden.test.js — Technik-Meldungen über WhatsApp und Messenger.
// Nichts geht an echte Gruppen: WhatsApp, HTTP und Mail sind Attrappen. Die Tests der
// Warteschlange brauchen Postgres: RW_TEST_DATABASE_URL=postgres://… (sonst übersprungen).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ms = require('../lib/messenger-system');
const tm = require('../lib/technik-melden');
const kw = require('../lib/kanalwacht');

const still = { log() {}, warn() {}, error() {} };
const lies = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('Text für den Messenger: WhatsApp-Sternchen und Code-Zeichen weg, Rechnungen und Listen bleiben', () => {
  assert.equal(ms.ohneWhatsappFormat('⚠️ *Zähler nicht erreichbar*\n🔧 *Neustart:*\n`pct exec 116`'), '⚠️ Zähler nicht erreichbar\n🔧 Neustart:\npct exec 116');
  assert.equal(ms.ohneWhatsappFormat('3*4*5 = 60, * offen'), '3*4*5 = 60, * offen');
});

test('Auftrag: Unterschrift mit abgeleitetem Schlüssel, 60 s gültig, Geheimnis nicht enthalten', () => {
  const t = ms.auftragToken({ art: 'melden', id: 'x', text: 'y', iss: 'gefälscht' }, 'geheim', 1000);
  const [k, r, s] = t.split('.');
  const key = crypto.createHmac('sha256', 'geheim').update('rosenweg-messenger-system-v1').digest();
  assert.equal(s, crypto.createHmac('sha256', key).update(`${k}.${r}`).digest('base64url'));
  assert.deepEqual(JSON.parse(Buffer.from(r, 'base64url')), { art: 'melden', id: 'x', text: 'y', iss: 'rosenweg-api', aud: 'rosenweg-messenger-system', iat: 1000, exp: 1060 });
});

const attrappen = ({ gid = 'g@g.us', waFehler, waHaengt } = {}) => {
  const wa = [], me = [], weg = [];
  return {
    wa, me, weg,
    t: tm.erstelle({
      log: still,
      whatsapp: {
        resolveTechnikWhatsappGroupId: async () => gid,
        queueWhatsappMessage: (m) => { if (waHaengt) return new Promise(() => {}); if (waFehler) return Promise.reject(new Error('weg')); wa.push(m); return Promise.resolve(1); },
      },
      messenger: { melden: async (m) => { me.push(m); return true; }, erledigt: async (s) => { weg.push(s); return 1; } },
    }),
  };
};

test('jede Meldung geht an beide; fehlt oder hängt WhatsApp, geht der Messenger trotzdem', async () => {
  const a = attrappen();
  assert.deepEqual(await a.t.technikMelden({ text: 'x', sourceType: 's' }), { whatsapp: true, messenger: true });
  assert.equal(a.wa.length, 1); assert.equal(a.me.length, 1);
  for (const opt of [{ gid: null }, { waFehler: true }]) {
    const b = attrappen(opt);
    assert.deepEqual(await b.t.technikMelden({ text: 'x', sourceType: 's' }), { whatsapp: false, messenger: true });
  }
  const c = attrappen({ waHaengt: true });
  c.t.technikMelden({ text: 'x', sourceType: 's' });
  await new Promise((r) => setImmediate(r));
  assert.equal(c.me.length, 1);
});

test('Entwarnung: WhatsApp bekommt sie als Nachricht, im Messenger wird nur zurückgenommen', async () => {
  const a = attrappen();
  await a.t.technikEntwarnen({ text: 'wieder da', sourceType: 's', schluessel: 'zaehler:1' });
  assert.equal(a.wa[0].body, 'wieder da');
  assert.deepEqual([a.me, a.weg], [[], ['zaehler:1']]);
});

test('Anhänge gehen als eigene WhatsApp-Nachricht, der Messenger sagt, dass sie fehlen', async () => {
  const a = attrappen();
  await a.t.technikMelden({ text: 'Voicemail', sourceType: 's', anhaenge: [{ filename: 'a.wav' }], messengerZusatz: 'Nur in WhatsApp.' });
  assert.deepEqual(a.wa.map((m) => [m.body, !!m.attachments]), [['Voicemail', false], ['', true]]);
  assert.equal(a.me[0].text, 'Voicemail\n\nNur in WhatsApp.');
});

test('ohne Adresse oder Geheimnis ist der Messenger-Weg aus und fasst die Datenbank nicht an', async () => {
  const pool = { query() { throw new Error('nicht anfassen'); } };
  for (const o of [{ url: '', serviceSecret: 'x' }, { url: 'http://x', serviceSecret: '' }]) {
    const m = ms.erstelle({ pool, log: still, ...o });
    assert.equal(m.aktiv, false);
    assert.equal(await m.melden({ text: 'x' }), false);
    assert.equal(await m.erledigt('x'), 0);
    await m.lauf();
  }
});

test('Datenbank weg: die Meldung geht einmal direkt hinaus', async () => {
  let n = 0;
  const m = ms.erstelle({ pool: { query: async () => { throw new Error('DB weg'); } }, url: 'http://x', serviceSecret: 'g', log: still,
    holen: async () => { n++; return new Response('{"ok":true}'); } });
  assert.equal(await m.melden({ text: 'x' }), true);
  assert.equal(n, 1);
});

test('WhatsApp-Zustand: gestört erst nach 15 Minuten, in Ordnung nur mit Beleg, dazwischen unklar', () => {
  const T = 1e12, vor = (min) => new Date(T - min * 60000);
  const gut = { start: vor(100), heartbeat: { is_ready: true, received_at: vor(1) }, jetzt: T };
  const z = (o) => { const r = kw.whatsappZustand({ ...gut, ...o }); return r && r.gestoert; };
  assert.equal(z({}), false);
  assert.equal(z({ start: vor(2), heartbeat: null }), null, 'kurz nach dem Start');
  assert.equal(z({ start: vor(16), heartbeat: null }), true);
  assert.equal(z({ heartbeat: { is_ready: true, received_at: vor(20) } }), true);
  assert.equal(z({ heartbeat: { is_ready: false, received_at: vor(1) }, nichtBereitSeit: vor(5) }), null);
  assert.equal(z({ heartbeat: { is_ready: false, received_at: vor(1) }, nichtBereitSeit: vor(16) }), true);
  assert.equal(z({ wartetSeit: vor(3), wartend: 1 }), null);
  assert.equal(z({ wartetSeit: vor(16), wartend: 4 }), true);
  assert.equal(z({ gescheitert: 2 }), false, 'einzelne Fehler sind kein Ausfall');
  assert.equal(z({ gescheitert: 3 }), true, 'verbunden, aber es kommt nichts an (19.–27.12.2026)');
});

test('Einbau: niemand schreibt mehr direkt in die Technik-Gruppe; Rauch und Gas ohne Schlüssel', () => {
  for (const f of ['routes/ssh-zugang.js', 'routes/stations.js', 'routes/nocrunner.js', 'lib/alarmpanel.js']) {
    assert.doesNotMatch(lies(f), /resolveTechnikWhatsappGroupId/, f);
    assert.match(lies(f), /technikMelden/, f);
  }
  // server.js: nur noch der Import, der Verweis und der WhatsApp-Weg der Kanalwacht
  assert.equal(lies('server.js').match(/resolveTechnikWhatsappGroupId\(\)/g).length, 1);
  assert.doesNotMatch(lies('lib/alarmpanel.js'), /schluessel:|technikEntwarnen/);
  assert.match(lies('server.js'), /schluessel: `zaehler:\$\{m\.id\}`/);
});

test('Broker: in Messenger-Gespräche schreibt nur der Messenger, auch die Technik nicht direkt', () => {
  const s = lies('server.js');
  const sup = s.slice(s.indexOf("app.post('/api/mqtt/superuser'"), s.indexOf("app.post('/api/mqtt/aclcheck'"));
  assert.doesNotMatch(sup, /is_technik/);
  const acl = s.slice(s.indexOf("app.post('/api/mqtt/aclcheck'"), s.indexOf('MQTT-Verwaltung + Publish'));
  const sperre = acl.indexOf('messengerThema(topic)');
  assert.ok(sperre > acl.indexOf('mj.pub_topics'), 'Messenger-JWT vorher');
  assert.ok(sperre < acl.indexOf('mqttServiceUserByUsername') && sperre < acl.indexOf('u.is_technik'), 'alle anderen nachher');
  const thema = new Function('return ' + s.match(/const messengerThema = (.*);/)[1])();
  for (const t of ['group/technik/msg/system', 'group/technik/msg', 'dm/dm-1/msg/7', 'control/technik']) assert.equal(thema(t), true, t);
  for (const t of ['bcast/notfall/msg', 'energy/r9/haupt', 'display/emergency', 'groups/x']) assert.equal(thema(t), false, t);
});

test('Broker: ein Dienst-Zugang oder Konto namens msg-… kommt nicht hinein und erbt keine Messenger-Rechte', async () => {
  const s = lies('server.js');
  const teil = s.slice(s.indexOf("app.post('/api/mqtt/getuser'"), s.indexOf("app.post('/api/mqtt/superuser'"));
  const kopf = teil.slice(teil.indexOf('async (req, res)'), teil.lastIndexOf('});') + 1);
  const jwt = { sub: 'message-store', backend: true };
  const hash = crypto.createHash('sha256').update('svc_x').digest('hex');
  const gemerkt = [];
  const handler = new Function('d', `const { ${'messengerJwtClaims msgBrokerBenutzername messengerZugang msgSitzungMerken zustellungLib zustellung mqttServiceUserByUsername geheimnisGleich authentikPasswordLogin pool crypto MQTT_PASSWORD_LOGIN'.split(' ').join(', ')} } = d; let msgAltAnmeldungen = 0; return ${kopf}`)({
    messengerJwtClaims: (t) => (t === 'JWT' ? jwt : null), msgBrokerBenutzername: (c) => 'msg-' + c.sub,
    messengerZugang: {}, msgSitzungMerken: async (u) => { gemerkt.push(u); },
    zustellungLib: { istZustellung: () => false }, zustellung: {},
    mqttServiceUserByUsername: async () => ({ password_hash: hash }), geheimnisGleich: (a, b) => a === b,
    authentikPasswordLogin: async () => ({ email: 'x' }), pool: { query: async () => ({ rows: [] }) }, crypto, MQTT_PASSWORD_LOGIN: true,
  });
  const an = async (username, password) => { let c; const res = { status: (x) => { c = x; return res; }, end() {} }; await handler({ body: { username, password } }, res); return c; };
  assert.equal(await an('msg-message-store', 'JWT'), 200, 'der Messenger selbst');
  assert.equal(await an('msg-message-store', 'svc_x'), 403);
  assert.equal(await an('msg-5', 'svc_x'), 403);
  assert.equal(await an('sensor-1', 'svc_x'), 200, 'andere Dienst-Zugänge wie bisher');
  assert.deepEqual(gemerkt, ['msg-message-store']);
  assert.match(s, /\^\(msg\|rwweb\|rwzu\)-/);
});

// ── Warteschlange mit Postgres ──────────────────────────────────────────
const URL_DB = process.env.RW_TEST_DATABASE_URL;
const mitDb = { skip: URL_DB ? false : 'RW_TEST_DATABASE_URL nicht gesetzt' };
async function umgebung(fn) {
  const { Pool } = require('pg');
  const schema = 'tm_' + crypto.randomBytes(4).toString('hex');
  const pool = new Pool({ connectionString: URL_DB, max: 1 }); // eine Verbindung: search_path gilt für alles
  await pool.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
  const st = { an: true, gespeichert: new Map(), anfragen: [], antwort: null };
  const holen = async (url, o) => {
    if (!st.an) throw new Error('ECONNREFUSED');
    if (url.endsWith('/healthz')) return new Response('{"ok":true}');
    const c = JSON.parse(Buffer.from(JSON.parse(o.body).token.split('.')[1], 'base64url'));
    st.anfragen.push(c);
    if (st.vorher) await st.vorher(c);
    if (c.art === 'melden' && !st.gespeichert.has(c.id)) st.gespeichert.set(c.id, c.text);
    if (c.art === 'zuruecknehmen') for (const id of c.ids) st.gespeichert.set(id, null);
    if (st.antwort) { const a = st.antwort; st.antwort = null; return a(); }
    return new Response('{"ok":true}');
  };
  const m = ms.erstelle({ pool, url: 'http://messenger/', serviceSecret: 'g', holen, log: still });
  try { await fn({ pool, st, m, sichtbar: () => [...st.gespeichert.values()].filter((x) => x != null) }); }
  finally { await pool.query(`DROP SCHEMA ${schema} CASCADE`); await pool.end(); }
}

test('Nachsenden: Messenger weg, dann wieder da; Antwort verloren ergibt keine zweite Nachricht', mitDb, () => umgebung(async ({ pool, st, m, sichtbar }) => {
  st.an = false;
  assert.equal(await m.melden({ text: 'eins' }), true);
  await m.lauf();
  assert.deepEqual(sichtbar(), []);
  st.an = true;
  st.antwort = () => new Response('kaputt', { status: 502 }); // angekommen, aber Antwort verloren
  await m.lauf(); await m.lauf();
  assert.deepEqual(sichtbar(), ['eins']);
  assert.equal(new Set(st.anfragen.map((a) => a.id)).size, 1);
  assert.deepEqual((await pool.query('SELECT status, text FROM messenger_meldungen')).rows, [{ status: 'gesendet', text: null }], 'Text nach der Zustellung weg');
}));

test('Zeitgrenze: verspätet mit Hinweis, nach 6 Stunden verworfen', mitDb, () => umgebung(async ({ pool, st, m, sichtbar }) => {
  st.an = false;
  await m.melden({ text: 'spät' }); await m.melden({ text: 'uralt' }); await m.lauf();
  await pool.query(`UPDATE messenger_meldungen SET erstellt_am = NOW() - (CASE WHEN text = 'uralt' THEN INTERVAL '7 hours' ELSE INTERVAL '1 hour' END)`);
  st.an = true; await m.lauf();
  assert.equal(sichtbar().length, 1);
  assert.match(sichtbar()[0], /^\(verspätet, Meldung von \d\d:\d\d\)\nspät$/);
}));

test('Erinnerung ersetzt die vorige Meldung des Vorgangs, Entwarnung nimmt den Rest zurück, andere bleiben', mitDb, () => umgebung(async ({ m, sichtbar }) => {
  await m.melden({ text: 'A1', schluessel: 'a' }); await m.melden({ text: 'A2', schluessel: 'a' });
  await m.melden({ text: 'B', schluessel: 'b' }); await m.melden({ text: 'ohne' });
  await m.lauf();
  await m.lauf();
  assert.deepEqual(sichtbar(), ['A2', 'B', 'ohne'], 'A2 ersetzt A1');
  assert.equal(await m.istOffen('a'), true);
  assert.equal(await m.erledigt('a'), 1);
  await m.lauf();
  assert.deepEqual(sichtbar(), ['B', 'ohne']);
  assert.equal(await m.istOffen('a'), false);
  await m.melden({ text: 'A3', schluessel: 'a' }); await m.lauf();
  assert.deepEqual(sichtbar(), ['B', 'ohne', 'A3'], 'neuer Alarm zum gleichen Vorgang bleibt');
}));

test('Entwarnung vor der Zustellung: gar nicht erst senden; Entwarnung mitten im Senden: danach zurücknehmen', mitDb, () => umgebung(async ({ st, m, sichtbar }) => {
  st.an = false;
  await m.melden({ text: 'nie gesehen', schluessel: 'a' }); await m.lauf();
  await m.erledigt('a');
  st.an = true; await m.lauf();
  assert.equal(st.anfragen.filter((a) => a.art === 'melden').length, 0);
  st.vorher = async (c) => { if (c.art === 'melden') { st.vorher = null; await m.erledigt('b'); } };
  await m.melden({ text: 'knapp', schluessel: 'b' });
  await m.lauf(); await m.lauf();
  assert.deepEqual(sichtbar(), []);
}));

test('ungültige Meldung blockiert die Schlange nicht; ein falscher Schlüssel hält sie an und fällt der Wacht auf', mitDb, () => umgebung(async ({ pool, st, m, sichtbar }) => {
  st.an = false; await m.melden({ text: 'schlecht' }); await m.melden({ text: 'gut' }); await m.lauf(); st.an = true;
  st.vorher = async () => { st.vorher = null; st.gespeichert.clear(); };
  st.antwort = () => { st.gespeichert.clear(); return new Response('{"error":"x"}', { status: 400 }); };
  await m.lauf();
  assert.deepEqual(sichtbar(), ['gut']);
  assert.equal(await m.pruefen(), null);
  st.antwort = () => new Response('{"error":"invalid token"}', { status: 401 });
  await m.melden({ text: 'x' });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(await m.pruefen() instanceof Date, 'healthz ist gut, aber es bleibt etwas liegen');
  assert.equal((await pool.query(`SELECT COUNT(*)::int n FROM messenger_meldungen WHERE status = 'wartet'`)).rows[0].n, 1);
}));

test('eine Meldung, die der Store mit 500 ablehnt, hält die anderen nicht auf und wird später zugestellt', mitDb, () => umgebung(async ({ pool, st, m, sichtbar }) => {
  st.an = false;
  await m.melden({ text: 'alt', schluessel: 'a' }); await m.lauf();
  st.an = true; await m.lauf();
  st.an = false;
  await m.melden({ text: 'klemmt', schluessel: 'a' }); await m.melden({ text: 'zwei' }); await m.melden({ text: 'drei' }); await m.lauf();
  st.an = true;
  let kaputt = true;
  st.vorher = async (c) => { if (kaputt && c.text === 'klemmt') st.antwort = () => { st.gespeichert.delete(c.id); return new Response('{"error":"db error"}', { status: 500 }); }; };
  await m.lauf(); await m.lauf();
  assert.deepEqual(sichtbar(), ['alt', 'zwei', 'drei'], 'die alte bleibt, bis die neue zugestellt ist');
  assert.equal(await m.pruefen(), null, 'spätere kamen durch: kein Ausfall des Messengers');
  kaputt = false; await m.lauf();
  assert.deepEqual(sichtbar(), ['zwei', 'drei', 'klemmt']);
  // 401/503 trifft alle: nach der ersten Ablehnung Schluss
  for (const status of [401, 503]) {
    st.an = false; await m.melden({ text: 'x' }); await m.melden({ text: 'y' }); await m.lauf(); st.an = true;
    const vorher = st.anfragen.length;
    st.antwort = () => { st.gespeichert.delete(st.anfragen.at(-1).id); return new Response('{}', { status }); };
    await m.lauf();
    assert.equal(st.anfragen.length, vorher + 1, String(status));
    await m.lauf();
  }
  assert.equal((await pool.query(`SELECT COUNT(*)::int n FROM messenger_meldungen WHERE status = 'wartet'`)).rows[0].n, 0);
}));

test('Schlüssel falsch, nachdem eine neuere Meldung durchkam: Ausfall wird trotzdem erkannt', mitDb, () => umgebung(async ({ st, m }) => {
  let modus = 'einzeln';
  st.vorher = async (c) => {
    if (modus === 'alle') st.antwort = () => new Response('{}', { status: 401 });
    else if (c.text === 'klemmt') st.antwort = () => new Response('{}', { status: 500 });
  };
  await m.melden({ text: 'klemmt' }); await m.lauf();
  assert.ok(await m.pruefen() instanceof Date, 'nichts Neueres kam durch');
  await m.melden({ text: 'neuer' }); await m.lauf();
  assert.equal(await m.pruefen(), null);
  modus = 'alle'; await m.lauf();
  assert.ok(await m.pruefen() instanceof Date);
  modus = 'einzeln'; await m.lauf(); await m.lauf();
  assert.equal(await m.pruefen(), null, 'nur noch die eine klemmt');
}));

test('einzeln abgelehnte Meldung: ein Hinweis, wenn sie verworfen wird; bei ganzem Ausfall und nach Entwarnung keiner', mitDb, () => umgebung(async ({ pool, st, m }) => {
  let status = 500;
  st.vorher = async () => { if (status) st.antwort = () => new Response('{}', { status }); };
  await m.melden({ text: 'a', sourceType: 'zaehler' }); await m.melden({ text: 'b', schluessel: 'v' }); await m.lauf(); await m.lauf();
  assert.deepEqual(await m.verworfene(), [], 'wird noch versucht');
  await m.erledigt('v'); status = null; await m.lauf(); // Rücknahme klappt, 'a' geht durch
  status = 500; await m.melden({ text: 'c', sourceType: 'zaehler' }); await m.lauf(); await m.lauf();
  await pool.query(`UPDATE messenger_meldungen SET erstellt_am = NOW() - INTERVAL '7 hours' WHERE status = 'wartet'`);
  await m.lauf();
  const wa = [];
  await pool.query(`CREATE TABLE whatsapp_messages (id SERIAL, direction TEXT, status TEXT, chat_id TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), sent_at TIMESTAMPTZ)`);
  const w = kw.erstelle({ pool, messenger: m, log: still, technikGruppe: async () => 'g', technikWhatsapp: async (t) => { wa.push(t); return true; },
    mail: async () => { throw new Error('WhatsApp ist gut: keine Mail'); },
    whatsappStand: () => ({ start: new Date(), heartbeat: { is_ready: true, ready_at: new Date(), received_at: new Date() }, nichtBereitSeit: null }) });
  await w.lauf(); await w.lauf();
  assert.equal(wa.length, 1);
  assert.match(wa[0], /Eine Technik-Meldung kam nicht in den Messenger[^]*\(zaehler\)/);
  status = 400; await m.melden({ text: 'd' }); await m.lauf();
  assert.equal((await m.verworfene()).length, 1, '400 sofort');
  status = 503; await m.melden({ text: 'e' }); await m.lauf(); await m.lauf();
  await pool.query(`UPDATE messenger_meldungen SET erstellt_am = NOW() - INTERVAL '7 hours' WHERE status = 'wartet'`);
  await m.lauf();
  assert.deepEqual(await m.verworfene(), [], 'ganzer Ausfall ist schon gemeldet');
  assert.equal(await m.pruefen(), null, 'nichts mehr offen');
}));

test('Kanalwacht: WhatsApp-Ausfall einmal im Messenger und danach still weg; Messenger-Ausfall in WhatsApp und Mail', mitDb, () => umgebung(async ({ pool, st, m, sichtbar }) => {
  await pool.query(`CREATE TABLE whatsapp_messages (id SERIAL, direction TEXT, status TEXT, chat_id TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), sent_at TIMESTAMPTZ)`);
  // 15 Minuten zurück: Die Datenbank zählt «sent» erst nach 10 Minuten als angekommen
  let uhr = Date.now() - 15 * 60e3, verbunden = new Date(uhr - 3600e3).toISOString();
  const wa = [], mails = [];
  const w = kw.erstelle({
    pool, messenger: m, log: still, jetzt: () => uhr,
    whatsappStand: () => ({ start: new Date(uhr - 3600e3), heartbeat: { is_ready: true, ready_at: verbunden, received_at: new Date(uhr) }, nichtBereitSeit: null }),
    technikGruppe: async () => 'technik@g.us',
    technikWhatsapp: async (t) => { wa.push(t); return true; }, mail: async (b) => { mails.push(b); },
  });
  await w.lauf(); await m.lauf();
  assert.deepEqual([sichtbar(), wa], [[], []], 'alles gut: nichts melden');
  const nachricht = (status, chat = 'technik@g.us') => pool.query(
    `INSERT INTO whatsapp_messages (direction, status, chat_id, created_at, sent_at) VALUES ('outbound',$1,$2, NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '20 minutes')`, [status, chat]);
  for (let i = 0; i < 4; i++) await nachricht('failed', 'andere@g.us');
  await nachricht('queued', 'andere@g.us');
  await nachricht('failed'); await nachricht('failed');
  await w.lauf(); await m.lauf();
  assert.deepEqual(sichtbar(), [], 'andere Gruppen und zwei einzelne Fehler zählen nicht');
  await nachricht('sent', 'andere@g.us'); await nachricht('failed');
  await w.lauf(); await w.lauf(); await m.lauf();
  assert.equal(sichtbar().length, 1, 'nur eine Meldung je Ausfall');
  assert.match(sichtbar()[0], /WhatsApp-Meldungen kommen zurzeit nicht an/);
  // Neustart des Bots (neues ready_at, kein QR-Code): die Fehler zählen weiter, der Hinweis bleibt
  for (const v of [new Date(uhr - 60e3).toISOString(), null]) {
    verbunden = v; await w.lauf(); await m.lauf();
    assert.equal(sichtbar().length, 1, 'Neustart belegt nichts');
  }
  // Neue Kopplung ohne neue Nachricht: die alten Fehler zählen nicht mehr, der Hinweis verschwindet
  await w.qrGezeigt();
  await w.lauf(); await m.lauf();
  assert.equal(sichtbar().length, 1, 'Lebenszeichen von vor dem QR-Code ist keine Kopplung');
  uhr += 30e3; await w.lauf(); await m.lauf();
  assert.deepEqual(sichtbar(), []);
  // Danach drei Fehler mit einem Neustart dazwischen: zusammen ein Ausfall
  const gekoppelt = uhr;
  const spaeter = (status = 'failed') => pool.query(`INSERT INTO whatsapp_messages (direction, status, chat_id, created_at, sent_at) VALUES ('outbound',$1,'technik@g.us', $2, $2)`, [status, new Date(gekoppelt + 1000)]);
  await spaeter(); await spaeter();
  verbunden = new Date(uhr + 2000).toISOString(); await w.lauf(); await m.lauf();
  assert.deepEqual(sichtbar(), [], 'erst zwei Fehler');
  await spaeter(); await w.lauf(); await m.lauf();
  assert.equal(sichtbar().length, 1);
  st.an = false;
  await w.lauf(); assert.equal(wa.length, 0, 'noch keine 15 Minuten');
  uhr += 31 * 60e3; await w.lauf(); await w.lauf();
  assert.equal(wa.length, 1);
  assert.equal(mails.length, 1, 'WhatsApp auch gestört: zusätzlich Mail');
  st.an = true;
  await spaeter('sent');
  await w.lauf(); await m.lauf(); await w.lauf();
  assert.deepEqual(sichtbar(), []);
  assert.equal(wa.length, 2); assert.match(wa[1], /nimmt wieder/);
}));
