// node --test api/test/isp-stoerung.test.js — Rosenweg Internet: "Stoerung melden" zeigt zuerst,
// was im eigenen Haus schon bekannt ist (GET /api/isp/stoerungen/meine).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const s = require('../lib/isp-stoerung');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const VLAN = { 99: 9, 139: 13 };
const w = (id, scope, extra = {}) => ({ id, title: `W${id}`, scope, status: 'active', severity: 'warning', ...extra });

test('scope: alle, leer und ohne Angaben gelten fuer alle Haeuser', () => {
  assert.equal(s.betrifftHaeuser({ all: true }, [9], VLAN), 'alle');
  assert.equal(s.betrifftHaeuser({}, [9], VLAN), 'alle');
  assert.equal(s.betrifftHaeuser(null, [9], VLAN), 'alle');
  assert.equal(s.betrifftHaeuser({ houses: [] }, [9], VLAN), 'alle');
});

test('scope: Haeuser und VLANs treffen nur die Bewohner dieser Haeuser', () => {
  assert.equal(s.betrifftHaeuser({ houses: [9] }, [9], VLAN), 'haus');
  assert.equal(s.betrifftHaeuser({ houses: ['9', 13] }, [13], VLAN), 'haus');
  assert.equal(s.betrifftHaeuser({ houses: [13] }, [9], VLAN), null);
  assert.equal(s.betrifftHaeuser({ vlans: [99] }, [9], VLAN), 'haus');
  assert.equal(s.betrifftHaeuser({ vlans: [99] }, [13], VLAN), null);
  // ein VLAN ohne Haus (eigenes Netz) betrifft kein Haus
  assert.equal(s.betrifftHaeuser({ vlans: [4711] }, [9], VLAN), null);
  // Haus und VLAN zusammen
  assert.equal(s.betrifftHaeuser({ houses: [2], vlans: [139] }, [13], VLAN), 'haus');
});

test('wer in keinem Haus wohnt, sieht nur Wartungen fuer alle', () => {
  const r = s.wartungenFuerHaeuser([w(1, { all: true }), w(2, { houses: [9] })], [], VLAN);
  assert.deepEqual(r.map(x => x.id), [1]);
});

test('Liste: nur das Noetige, mit Art der Betroffenheit', () => {
  const r = s.wartungenFuerHaeuser([
    w(1, { houses: [9] }, { description: 'Switch-Tausch', start_at: '2026-11-30T20:00:00Z', geheim: 'x' }),
    w(2, { houses: [13] }), w(3, { all: true }),
  ], [9], VLAN);
  assert.deepEqual(r.map(x => [x.id, x.betrifft]), [[1, 'haus'], [3, 'alle']]);
  assert.equal(r[0].description, 'Switch-Tausch');
  assert.equal(r[0].geheim, undefined);
  assert.equal(r[0].scope, undefined);
  assert.deepEqual(s.wartungenFuerHaeuser(null, [9]), []);
});

test('Endpunkt: Anmeldung, Haus aus Wohnung/Hobbyraum, keine Admin-Felder', () => {
  const i = server.indexOf("app.get('/api/isp/stoerungen/meine'");
  assert.ok(i > 0);
  const j = server.indexOf('\napp.', i + 10);
  const r = server.slice(i, j);
  assert.match(r, /authMiddleware/);
  // Haeuser der Person: ispHaeuserVon (auch fuer den Push, internetMelden)
  assert.match(r, /ispHaeuserVon\(req\.user\.email\)/);
  const h = server.slice(server.indexOf('async function ispHaeuserVon('), i);
  assert.match(h, /getUserVlanOptions/);
  assert.match(h, /'wohnung'/);
  assert.match(h, /'hobbyraum'/);
  assert.match(r, /ispStoerung\.wartungenFuerHaeuser/);
  assert.match(server, /const ispStoerung = require\('\.\/lib\/isp-stoerung'\)/);
  assert.doesNotMatch(r, /SELECT \*/);
  // auto_source geht nie roh hinaus, nur als Ja/Nein "automatisch" (lib/isp-stoerung.js)
  assert.equal((r.match(/auto_source/g) || []).length, 1);
});

test('Push an Rosenweg Internet: alle, Bewohner der Haeuser oder niemand', () => {
  assert.deepEqual(s.pushEmpfaenger({ all: true }, VLAN), { alle: true });
  assert.deepEqual(s.pushEmpfaenger(null, VLAN), { alle: true });
  assert.deepEqual(s.pushEmpfaenger({ houses: [13, 9] }, VLAN), { haeuser: [9, 13] });
  assert.deepEqual(s.pushEmpfaenger({ vlans: [99] }, VLAN), { haeuser: [9] });
  assert.equal(s.pushEmpfaenger({ vlans: [4711] }, VLAN), null);
  // Bereich geaendert: alte und neue Haeuser; eines davon "alle" -> alle
  assert.deepEqual(s.pushEmpfaenger([{ houses: [9] }, { houses: [13] }], VLAN), { haeuser: [9, 13] });
  assert.deepEqual(s.pushEmpfaenger([{ houses: [9] }, {}], VLAN), { alle: true });
});

test('server.js: Push bei jeder Aenderung an isp_maintenance, Empfaenger wie /stoerungen/meine', () => {
  assert.match(server, /function internetMelden\(\.\.\.zeilen\)[\s\S]{0,400}ispStoerung\.pushEmpfaenger\(scopes, vlanZuHaus\)/);
  assert.match(server, /internetMelden\(prev\.rows\[0\], updated\)/);
  assert.match(server, /DELETE FROM isp_maintenance WHERE id = \$1 RETURNING scope, auto_source/);
  assert.match(server, /const haeuser = await ispHaeuserVon\(req\.user\.email\)/);
});

test('automatische Geraete-Meldungen: in der Liste gekennzeichnet, kein Push', () => {
  assert.equal(s.vonHand({ auto_source: 'manual' }), true);
  assert.equal(s.vonHand({ auto_source: null }), true);
  assert.equal(s.vonHand({ auto_source: 'unifi_device_update' }), false);
  const [a, b] = s.wartungenFuerHaeuser([w(1, {}), w(2, {}, { auto_source: 'unifi_device_update' })], [9], VLAN);
  assert.equal(a.automatisch, false);
  assert.equal(b.automatisch, true);
  assert.equal('auto_source' in b, false);
  assert.match(server, /zeilen\.filter\(z => z && ispStoerung\.vonHand\(z\)\)/);
  // die automatischen Stellen (openAndNotify, Geraet wieder online) rufen den Push nicht
  const auto = server.slice(server.indexOf('async function maintHandleDeviceUpdate('), server.indexOf('async function maintPollUnifiDevices('));
  assert.doesNotMatch(auto, /internetMelden/);
});
