// node --test api/test/routeros.test.js
// RouterOS-REST-Client (lib/routeros.js) gegen eine Attrappe der CRS309
// «r9-wohnungen»: lokaler http-Server mit /rest/... im Speicher, Aufbau wie
// auf dem Gerät (eine Bridge pro Netz, VLAN-Interfaces je Port, Uplink sfp8).
// Keine echten Geräte.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { erstelleRouteros, konfigurationLesen, passwortLesen, einheitAusPort, RouterosFehler } = require('../lib/routeros');

const UPLINK = 'sfp-sfpplus8';

function attrappe() {
  const z = {
    resource: { 'board-name': 'CRS309-1G-8S+', version: '7.22 (stable)' },
    routerboard: { model: 'CRS309-1G-8S+' },
    ethernet: [
      { '.id': '*1', name: 'sfp1-9.2OG.3', running: 'false' },
      { '.id': '*6', name: 'sfp6-9.EG.3', comment: 'Wohnung 9.EG.3', running: 'true', speed: '10G-baseSR-LR' },
      { '.id': '*7', name: 'sfp-sfpplus7', running: 'false' },
      { '.id': '*8', name: UPLINK, comment: 'GBT', running: 'true', speed: '10G-baseSR-LR' },
    ],
    bridge: [
      { '.id': '*b1', name: 'RW9-Clients', comment: 'rosenweg: VLAN 99 RW9-Clients' },
      { '.id': '*b2', name: 'Rosenweg-Guest', comment: 'rosenweg: VLAN 8 Rosenweg-Guest' },
      { '.id': '*b3', name: 'Juro-9.EG.3-914', comment: 'juro: Juro 9.EG.3' },
    ],
    vlan: [
      { '.id': '*u99', name: 'SFP8-RW9-Clients', interface: UPLINK, 'vlan-id': '99' },
      { '.id': '*u8', name: 'SFP8-Rosenweg-Guest', interface: UPLINK, 'vlan-id': '8' },
      { '.id': '*u9', name: 'SFP8-RK-Clients', interface: UPLINK, 'vlan-id': '9' }, // nicht in Bridge
      { '.id': '*u914', name: 'SFP8-Juro-914', interface: UPLINK, 'vlan-id': '914', comment: 'juro: 914' },
      { '.id': '*j1', name: '9.EG.3-Juro', interface: 'sfp6-9.EG.3', 'vlan-id': '914', comment: 'juro: Wohnung' },
    ],
    port: [
      { '.id': '*p1', bridge: 'RW9-Clients', interface: 'SFP8-RW9-Clients' },
      { '.id': '*p2', bridge: 'Rosenweg-Guest', interface: 'SFP8-Rosenweg-Guest' },
      { '.id': '*p3', bridge: 'Juro-9.EG.3-914', interface: 'SFP8-Juro-914', comment: 'juro: uplink' },
      { '.id': '*p4', bridge: 'Juro-9.EG.3-914', interface: '9.EG.3-Juro', comment: 'juro: wohnung' },
    ],
    filter: [
      // fremde Regel (Juro), darf weder geändert noch verschoben werden
      { '.id': '*f1', chain: 'forward', 'in-interface': '9.EG.3-Juro', action: 'drop', comment: 'juro: Test' },
    ],
    log: [],
    naechsteId: 100,
  };
  const listen = {
    '/rest/interface/bridge/filter': 'filter',
    '/rest/interface/bridge/port': 'port', '/rest/interface/bridge': 'bridge',
    '/rest/interface/vlan': 'vlan', '/rest/interface/ethernet': 'ethernet',
  };
  const server = http.createServer((req, res) => {
    let roh = '';
    req.on('data', c => { roh += c; });
    req.on('end', () => {
      const antwort = (status, daten) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(daten)); };
      z.log.push({ methode: req.method, pfad: req.url, body: roh ? JSON.parse(roh) : undefined });
      if (req.headers.authorization !== 'Basic ' + Buffer.from('rosenweg-api:geheim').toString('base64')) {
        return antwort(401, { error: 401, message: 'Unauthorized' });
      }
      if (req.url === '/rest/system/resource') return antwort(200, z.resource);
      if (req.url === '/rest/system/routerboard') return antwort(200, z.routerboard);
      if (req.url === '/rest/langsam') return; // nie antworten -> Zeitlimit
      // längster passender Pfad zuerst (bridge/port vor bridge)
      const basis = Object.keys(listen).find(k => req.url === k || req.url.startsWith(k + '/*'));
      if (!basis) return antwort(400, { error: 400, message: 'Bad Request', detail: 'no such command' });
      const arr = z[listen[basis]];
      const id = req.url.length > basis.length ? decodeURIComponent(req.url.slice(basis.length + 1)) : null;
      if (req.method === 'GET' && !id) return antwort(200, arr);
      if (req.method === 'PUT' && !id) {
        const body = JSON.parse(roh);
        if (body['vlan-id'] === '4000') return antwort(400, { error: 400, message: 'Bad Request', detail: 'failure: vlan already exists' });
        if (body.chain && String(body['src-mac-address'] || '').startsWith('EE:EE:EE:EE:EE:EE')) return antwort(400, { error: 400, message: 'Bad Request', detail: 'failure: test' });
        // wie RouterOS 7.22: src-mac-address ohne Maske wird abgelehnt
        if (body['src-mac-address'] && !String(body['src-mac-address']).includes('/')) return antwort(400, { error: 400, message: 'Bad Request', detail: 'invalid value for argument src-mac-address' });
        const { 'place-before': vor, ...rest } = body;
        const neu = { '.id': '*' + (z.naechsteId++).toString(16), ...rest };
        if (vor != null) {
          const i = arr.findIndex(x => x['.id'] === vor);
          if (i < 0) return antwort(400, { error: 400, message: 'Bad Request', detail: 'no such item' });
          arr.splice(i, 0, neu);
        } else arr.push(neu);
        return antwort(201, neu);
      }
      const i = arr.findIndex(x => x['.id'] === id);
      if (i < 0) return antwort(404, { error: 404, message: 'Not Found' });
      if (req.method === 'PATCH') { Object.assign(arr[i], JSON.parse(roh)); return antwort(200, arr[i]); }
      if (req.method === 'DELETE') { arr.splice(i, 1); res.writeHead(204); return res.end(); }
      return antwort(400, { error: 400, message: 'Bad Request' });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, z, port: server.address().port })));
}

async function mitAttrappe(fn, { passwort = 'geheim', timeoutMs, extra = {} } = {}) {
  const a = await attrappe();
  try {
    const ros = erstelleRouteros({ switches: konfigurationLesen({ ROUTEROS_SWITCHES: JSON.stringify([{
      name: 'r9-wohnungen', host: `127.0.0.1:${a.port}`, protokoll: 'http', user: 'rosenweg-api', passwort, ...extra }]) }), timeoutMs });
    await fn(ros, a.z);
  } finally { a.server.closeAllConnections?.(); a.server.close(); }
}

const schreibend = z => z.log.filter(l => l.methode !== 'GET');
const vlanIf = (z, name) => z.vlan.find(v => v.name === name);
const bport = (z, name) => z.port.find(p => p.interface === name);

test('ohne Konfiguration: leere Liste, nichts bricht', async () => {
  assert.deepEqual(konfigurationLesen({}), []);
  assert.deepEqual(konfigurationLesen({ ROUTEROS_SWITCHES: '' }), []);
  const ros = erstelleRouteros({ env: {} });
  assert.deepEqual(await ros.switchesAuflisten(), []);
  assert.equal(ros.istRouterosSwitch('USW-24'), false);
  assert.equal(ros.istRouterosSwitch(null), false);
  await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp6-9.EG.3', 99), RouterosFehler);
});

test('Konfiguration: kaputtes JSON still aus, Defaults', () => {
  const warn = console.warn; console.warn = () => {};
  try { assert.deepEqual(konfigurationLesen({ ROUTEROS_SWITCHES: '[{' }), []); } finally { console.warn = warn; }
  const k = konfigurationLesen({ ROUTEROS_SWITCHES: JSON.stringify([{ name: 'r9-wohnungen', host: '100.64.99.2', tls_unsicher: true }, { name: 'ohne-host' }]) });
  assert.equal(k.length, 1);
  assert.equal(k[0].user, 'rosenweg-api');
  assert.equal(k[0].protokoll, 'https');
  assert.equal(k[0].uplink, 'sfp-sfpplus8');
  assert.equal(k[0].vlan_name, '{einheit}-{bridge}');
  assert.equal(k[0].tls_unsicher, true);
  assert.equal(konfigurationLesen({ ROUTEROS_SWITCHES: '[{"name":"a","host":"b","protokoll":"HTTP"}]' })[0].protokoll, 'http');
});

test('Passwort aus Secret-Datei, sonst Env', () => {
  const datei = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ros-')), 'pw');
  fs.writeFileSync(datei, 'aus-datei\n');
  assert.equal(passwortLesen({ passwort_datei: datei }, {}), 'aus-datei');
  assert.equal(passwortLesen({ passwort_datei: '/gibt/es/nicht' }, { ROUTEROS_PASSWORD: 'aus-env' }), 'aus-env');
});

test('Einheit aus Portname', () => {
  assert.equal(einheitAusPort('sfp6-9.EG.3'), '9.EG.3');
  assert.equal(einheitAusPort('sfp-sfpplus2-9.2OG.3'), '9.2OG.3');
  assert.equal(einheitAusPort('sfp-sfpplus7'), 'sfp-sfpplus7');
});

test('switchesAuflisten: Modell, Netze aus dem Uplink, Ports mit VLAN-Interfaces', async () => {
  await mitAttrappe(async (ros, z) => {
    const [sw] = await ros.switchesAuflisten();
    assert.equal(sw.typ, 'routeros');
    assert.equal(sw.model, 'CRS309-1G-8S+');
    // VLAN 9 (RK-Clients) hängt in keiner Bridge -> kein Netz
    assert.deepEqual(sw.netze, [{ vlan: 8, bridge: 'Rosenweg-Guest' }, { vlan: 99, bridge: 'RW9-Clients' }, { vlan: 914, bridge: 'Juro-9.EG.3-914' }]);
    const p6 = sw.ports.find(p => p.name === 'sfp6-9.EG.3');
    assert.equal(p6.idx, 'sfp6-9.EG.3');
    assert.equal(p6.running, true);
    assert.deepEqual(p6.vlans, [{ name: '9.EG.3-Juro', vlan: 914, bridge: 'Juro-9.EG.3-914', comment: 'juro: Wohnung', eigen: false, juro: true }]);
    assert.equal(sw.ports.find(p => p.name === UPLINK).uplink, true);
    assert.equal(schreibend(z).length, 0);
  });
});

test('portVlanSetzen: VLAN-Interfaces je Netz in die Bridge, Juro bleibt', async () => {
  await mitAttrappe(async (ros, z) => {
    const r = await ros.portVlanSetzen('r9-wohnungen', 'sfp6-9.EG.3', [99, 8]);
    assert.deepEqual(r.vlans, [99, 8]);
    assert.deepEqual(vlanIf(z, '9.EG.3-RW9-Clients'), { '.id': vlanIf(z, '9.EG.3-RW9-Clients')['.id'],
      name: '9.EG.3-RW9-Clients', interface: 'sfp6-9.EG.3', 'vlan-id': '99', comment: 'rosenweg: VLAN 99' });
    assert.equal(bport(z, '9.EG.3-RW9-Clients').bridge, 'RW9-Clients');
    assert.equal(vlanIf(z, '9.EG.3-Rosenweg-Guest')['vlan-id'], '8');
    assert.equal(bport(z, '9.EG.3-Rosenweg-Guest').bridge, 'Rosenweg-Guest');
    assert.ok(vlanIf(z, '9.EG.3-Juro'), 'Juro-VLAN bleibt');
    assert.ok(bport(z, '9.EG.3-Juro'));

    const p = await ros.portLesen('r9-wohnungen', 'sfp6-9.EG.3');
    assert.deepEqual(p.vlans.map(v => [v.vlan, v.bridge, v.eigen]).sort(),
      [[8, 'Rosenweg-Guest', true], [914, 'Juro-9.EG.3-914', false], [99, 'RW9-Clients', true]].sort());
  });
});

test('portVlanSetzen: idempotent, zweiter Aufruf schreibt nichts', async () => {
  await mitAttrappe(async (ros, z) => {
    await ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', 99);
    const vorher = schreibend(z).length;
    const r = await ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', [99]);
    assert.deepEqual(r.schritte, []);
    assert.equal(schreibend(z).length, vorher);
  });
});

test('portVlanSetzen: Wechsel entfernt nur eigene VLAN-Interfaces, Freigeben macht Port tot', async () => {
  await mitAttrappe(async (ros, z) => {
    // von Hand angelegt, ohne Präfix: bleibt
    z.vlan.push({ '.id': '*h1', name: 'hand-50', interface: 'sfp1-9.2OG.3', 'vlan-id': '50' });
    await ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', [99, 8]);
    await ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', 99);
    assert.equal(vlanIf(z, '9.2OG.3-Rosenweg-Guest'), undefined);
    assert.equal(bport(z, '9.2OG.3-Rosenweg-Guest'), undefined);
    assert.ok(vlanIf(z, '9.2OG.3-RW9-Clients'));

    await ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', null);
    assert.deepEqual(z.vlan.filter(v => v.interface === 'sfp1-9.2OG.3').map(v => v.name), ['hand-50']);
    assert.equal(z.port.some(p => p.interface.startsWith('9.2OG.3-')), false);
    // kein pvid/keine Default-Bridge: der Ethernet-Port selbst wird nie in eine Bridge gehängt
    assert.equal(z.port.some(p => p.interface === 'sfp1-9.2OG.3'), false);
    // Uplink-Einträge unberührt
    assert.ok(bport(z, 'SFP8-RW9-Clients'));
  });
});

test('Juro-Port: Freigeben lässt juro:-Einträge stehen', async () => {
  await mitAttrappe(async (ros, z) => {
    await ros.portVlanSetzen('r9-wohnungen', 'sfp6-9.EG.3', 99);
    await ros.portVlanSetzen('r9-wohnungen', 'sfp6-9.EG.3', []);
    assert.deepEqual(z.vlan.filter(v => v.interface === 'sfp6-9.EG.3').map(v => v.name), ['9.EG.3-Juro']);
    assert.ok(bport(z, '9.EG.3-Juro'));
  });
});

test('fail-closed: VLAN ohne Bridge, Juro-Bridge, fremder Eintrag, Uplink -- nichts wird geschrieben', async () => {
  await mitAttrappe(async (ros, z) => {
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', [99, 98]), /VLAN 98 hat auf r9-wohnungen keine Bridge/);
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', 9), /VLAN 9 hat .* keine Bridge/);
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', 914), /gehört Juro/);
    z.vlan.push({ '.id': '*h2', name: 'hand-99', interface: 'sfp-sfpplus7', 'vlan-id': '99' });
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus7', 99), /fremder Eintrag \(hand-99\)/);
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', UPLINK, 99), /Uplink/);
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'ether1', 99), /nicht gefunden/);
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', 5000), /VLAN "5000" ungültig/);
    // Namenskollision
    z.vlan.push({ '.id': '*h3', name: '9.2OG.3-RW9-Clients', interface: 'sfp-sfpplus7', 'vlan-id': '98' });
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp1-9.2OG.3', 99), /schon vergeben/);
    assert.equal(schreibend(z).length, 0);
  });
});

test('Namensschema konfigurierbar, anderer Uplink', async () => {
  await mitAttrappe(async (ros, z) => {
    await ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus7', 99);
    assert.ok(vlanIf(z, 'sfp-sfpplus7-v99'));
  }, { extra: { vlan_name: '{port}-v{vlan}' } });
  await mitAttrappe(async (ros) => {
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus7', 99), /keine Bridge \(kein VLAN-Interface auf sfp1-9.2OG.3/);
  }, { extra: { uplink: 'sfp1-9.2OG.3' } });
});

test('Fehler: RouterOS-Meldung message/detail', async () => {
  await mitAttrappe(async (ros, z) => {
    z.vlan.push({ '.id': '*u4000', name: 'SFP8-4000', interface: UPLINK, 'vlan-id': '4000' });
    z.port.push({ '.id': '*p4000', bridge: 'RW9-Clients', interface: 'SFP8-4000' });
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus7', 4000),
      e => e instanceof RouterosFehler && e.status === 400 && e.detail === 'failure: vlan already exists'
        && /Bad Request: failure: vlan already exists/.test(e.message));
    await assert.rejects(ros.anfrage('r9-wohnungen', 'GET', '/gibts/nicht'), /no such command/);
  });
});

test('Fehler: falsches Passwort und nicht erreichbarer Switch in der Liste', async () => {
  await mitAttrappe(async (ros) => {
    await assert.rejects(ros.portLesen('r9-wohnungen', 'sfp6-9.EG.3'), e => e.status === 401 && /Unauthorized/.test(e.message));
    const [sw] = await ros.switchesAuflisten();
    assert.equal(sw.typ, 'routeros');
    assert.deepEqual(sw.ports, []);
    assert.match(sw.fehler, /Unauthorized/);
  }, { passwort: 'falsch' });
});

test('Zeitlimit wird gemeldet', async () => {
  await mitAttrappe(async (ros) => {
    await assert.rejects(ros.anfrage('r9-wohnungen', 'GET', '/langsam'), /Zeitlimit 200 ms/);
  }, { timeoutMs: 200 });
});

// --- MAC-Sperre (Bridge-Filter) ---
const sperre = (z, port) => z.filter.filter(f => f.comment === `rosenweg: MAC-Sperre ${port}`)
  .map(f => [f.chain, f['in-interface'], f.action, f['src-mac-address'] ? f['src-mac-address'].split('/')[0] : null]);
const P1 = 'sfp1-9.2OG.3';
const A = 'AA:BB:CC:00:00:01', B = 'AA:BB:CC:00:00:02';

test('MAC-Sperre: accept je MAC vor drop, je VLAN-Interface und Kette, vor dem Bridge-Port', async () => {
  await mitAttrappe(async (ros, z) => {
    const r = await ros.portVlanSetzen('r9-wohnungen', P1, [99, 8], { macs: ['aa:bb:cc:00:00:01', 'AA-BB-CC-00-00-02'] });
    assert.deepEqual(r.mac_sperre, { aktiv: true, macs: [A, B], interfaces: ['9.2OG.3-RW9-Clients', '9.2OG.3-Rosenweg-Guest'] });
    assert.deepEqual(sperre(z, P1), [
      ['forward', '9.2OG.3-RW9-Clients', 'accept', A], ['forward', '9.2OG.3-RW9-Clients', 'accept', B], ['forward', '9.2OG.3-RW9-Clients', 'drop', null],
      ['input', '9.2OG.3-RW9-Clients', 'accept', A], ['input', '9.2OG.3-RW9-Clients', 'accept', B], ['input', '9.2OG.3-RW9-Clients', 'drop', null],
      ['forward', '9.2OG.3-Rosenweg-Guest', 'accept', A], ['forward', '9.2OG.3-Rosenweg-Guest', 'accept', B], ['forward', '9.2OG.3-Rosenweg-Guest', 'drop', null],
      ['input', '9.2OG.3-Rosenweg-Guest', 'accept', A], ['input', '9.2OG.3-Rosenweg-Guest', 'accept', B], ['input', '9.2OG.3-Rosenweg-Guest', 'drop', null],
    ]);
    // Juro-Regel bleibt zuerst und unverändert
    assert.deepEqual(z.filter[0], { '.id': '*f1', chain: 'forward', 'in-interface': '9.EG.3-Juro', action: 'drop', comment: 'juro: Test' });
    // Reihenfolge der Schreibvorgänge: VLAN-Interface, Filter, dann Bridge-Port
    const w = schreibend(z).map(l => l.pfad);
    const ersterFilter = w.indexOf('/rest/interface/bridge/filter');
    assert.ok(w.indexOf('/rest/interface/vlan') < ersterFilter);
    assert.ok(ersterFilter < w.indexOf('/rest/interface/bridge/port'));
    const p = await ros.portLesen('r9-wohnungen', P1);
    assert.deepEqual(p.mac_sperre, [A, B]);
  });
});

test('MAC-Sperre: idempotent, zweiter Aufruf schreibt nichts', async () => {
  await mitAttrappe(async (ros, z) => {
    await ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [A] });
    const vorher = schreibend(z).length;
    const r = await ros.portVlanSetzen('r9-wohnungen', P1, [99], { macs: [A.toLowerCase(), A] });
    assert.deepEqual(r.schritte, []);
    assert.equal(schreibend(z).length, vorher);
  });
});

test('MAC-Sperre: MAC-Wechsel fügt neue vor drop ein, dann alte weg; Juro-Regel bleibt an ihrem Platz', async () => {
  await mitAttrappe(async (ros, z) => {
    await ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [A] });
    // fremde Regel zwischen unseren Regeln: wird nicht verschoben
    const i = z.filter.findIndex(f => f.action === 'drop' && f['in-interface'] === '9.2OG.3-RW9-Clients' && f.chain === 'forward');
    z.filter.splice(i, 0, { '.id': '*h9', chain: 'forward', action: 'accept', 'dst-mac-address': 'FF:FF:FF:FF:FF:FF' });
    const reihenfolgeFremd = () => z.filter.filter(f => !String(f.comment || '').startsWith('rosenweg:')).map(f => f['.id']);
    const fremdVorher = reihenfolgeFremd();
    await ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [B] });
    assert.deepEqual(sperre(z, P1), [
      ['forward', '9.2OG.3-RW9-Clients', 'accept', B], ['forward', '9.2OG.3-RW9-Clients', 'drop', null],
      ['input', '9.2OG.3-RW9-Clients', 'accept', B], ['input', '9.2OG.3-RW9-Clients', 'drop', null],
    ]);
    assert.deepEqual(reihenfolgeFremd(), fremdVorher);
    // neue accept-Regel steht direkt vor dem drop (place-before), alte erst danach entfernt
    const w = schreibend(z).slice(-4);
    assert.equal(w[0].methode, 'PUT');
    assert.equal(w[0].body['src-mac-address'], `${B}/FF:FF:FF:FF:FF:FF`);
    assert.ok(w[0].body['place-before']);
    assert.ok(w.slice(2).every(l => l.methode === 'DELETE'));
  });
});

test('MAC-Sperre: ohne MACs, Netzwechsel und Freigeben entfernen eigene Regeln', async () => {
  await mitAttrappe(async (ros, z) => {
    await ros.portVlanSetzen('r9-wohnungen', P1, [99, 8], { macs: [A] });
    // Netz 8 weg: Regeln des alten Interfaces weg, bevor das Interface geht
    await ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [A] });
    assert.equal(z.filter.some(f => f['in-interface'] === '9.2OG.3-Rosenweg-Guest'), false);
    assert.equal(sperre(z, P1).length, 4);
    // ohne MACs: Port offen, drop zuerst entfernt
    const n = z.log.length;
    const r = await ros.portVlanSetzen('r9-wohnungen', P1, 99, {});
    assert.equal(r.mac_sperre.aktiv, false);
    assert.deepEqual(sperre(z, P1), []);
    const weg = z.log.slice(n).filter(l => l.methode === 'DELETE');
    assert.equal(weg.length, 4);
    assert.ok(vlanIf(z, '9.2OG.3-RW9-Clients'));
    assert.equal((await ros.portLesen('r9-wohnungen', P1)).mac_sperre, null);
    // Sperre wieder, dann freigeben (Portwechsel): alles weg
    await ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [A] });
    await ros.portVlanSetzen('r9-wohnungen', P1, null);
    assert.deepEqual(sperre(z, P1), []);
    assert.equal(z.filter.length, 1, 'nur die Juro-Regel bleibt');
  });
});

test('MAC-Sperre: falsch eingereihte, deaktivierte und fremd kommentierte Regeln', async () => {
  await mitAttrappe(async (ros, z) => {
    await ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [A] });
    const k = `rosenweg: MAC-Sperre ${P1}`;
    // forward: drop von Hand vor das accept geschoben; input: drop deaktiviert
    const fw = z.filter.filter(f => f.comment === k && f.chain === 'forward');
    z.filter.splice(z.filter.indexOf(fw[1]), 1);
    z.filter.splice(z.filter.indexOf(fw[0]), 0, fw[1]);
    z.filter.find(f => f.comment === k && f.chain === 'input' && f.action === 'drop').disabled = 'true';
    // Regel eines anderen Ports und eine juro:-Regel auf unserem Interface bleiben
    z.filter.push({ '.id': '*x1', chain: 'forward', 'in-interface': 'x', action: 'drop', comment: 'rosenweg: MAC-Sperre sfp-sfpplus7' });
    z.filter.push({ '.id': '*x2', chain: 'forward', 'in-interface': '9.2OG.3-RW9-Clients', action: 'drop', comment: 'juro: test' });
    await ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [A] });
    // wirksam ist danach je Kette genau: accept A, dann drop
    for (const kette of ['forward', 'input']) {
      const eigen = z.filter.filter(f => f.comment === k && f.chain === kette && f.disabled !== 'true');
      assert.deepEqual(eigen.map(f => f.action), ['accept', 'drop'], kette);
      assert.equal(eigen[0]['src-mac-address'].split('/')[0], A);
    }
    assert.equal(z.filter.some(f => f.comment === k && f.disabled === 'true'), false);
    assert.ok(z.filter.find(f => f['.id'] === '*x1'));
    assert.ok(z.filter.find(f => f['.id'] === '*x2'));
  });
});

test('MAC-Sperre fail-closed: ungültige MAC schreibt nichts, Fehler beim Filter lässt Interface ausserhalb der Bridge', async () => {
  await mitAttrappe(async (ros, z) => {
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: ['kaputt'] }), /MAC "kaputt" ungültig/);
    assert.equal(schreibend(z).length, 0);
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: ['EE:EE:EE:EE:EE:EE'] }), /failure: test/);
    assert.ok(vlanIf(z, '9.2OG.3-RW9-Clients'));
    assert.equal(bport(z, '9.2OG.3-RW9-Clients'), undefined, 'ohne Sperre nicht in der Bridge');
    // nächster Lauf mit gültiger MAC holt alles nach
    await ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [A] });
    assert.equal(bport(z, '9.2OG.3-RW9-Clients').bridge, 'RW9-Clients');
    assert.equal(sperre(z, P1).length, 4);
  });
});

test('MAC-Sperre: gleichzeitige Aufrufe laufen nacheinander', async () => {
  await mitAttrappe(async (ros, z) => {
    await Promise.all([
      ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [A] }),
      ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [A, B] }),
      ros.portVlanSetzen('r9-wohnungen', P1, 99, { macs: [B] }),
    ]);
    assert.deepEqual(sperre(z, P1), [
      ['forward', '9.2OG.3-RW9-Clients', 'accept', B], ['forward', '9.2OG.3-RW9-Clients', 'drop', null],
      ['input', '9.2OG.3-RW9-Clients', 'accept', B], ['input', '9.2OG.3-RW9-Clients', 'drop', null],
    ]);
    assert.equal(z.vlan.filter(v => v.interface === P1).length, 1);
  });
});
