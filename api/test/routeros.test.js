// node --test api/test/routeros.test.js
// RouterOS-REST-Client (lib/routeros.js) gegen eine Attrappe der CRS309:
// lokaler http-Server mit /rest/... im Speicher. Keine echten Geräte.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { erstelleRouteros, konfigurationLesen, passwortLesen, RouterosFehler } = require('../lib/routeros');

function attrappe() {
  const zustand = {
    resource: { 'board-name': 'CRS309-1G-8S+', version: '7.22 (stable)' },
    routerboard: { model: 'CRS309-1G-8S+' },
    ethernet: [
      { '.id': '*1', name: 'sfp-sfpplus1', comment: '9.EG.3', running: 'true', speed: '10G-baseSR-LR' },
      { '.id': '*2', name: 'sfp-sfpplus2', comment: '9.2OG.3', running: 'false' },
      { '.id': '*8', name: 'sfp-sfpplus8', comment: 'GBT', running: 'true', speed: '10G-baseSR-LR' },
    ],
    bridgePorts: [
      { '.id': '*a1', bridge: 'bridge', interface: 'sfp-sfpplus1', pvid: '1' },
      { '.id': '*a2', bridge: 'bridge', interface: 'sfp-sfpplus2', pvid: '1', comment: 'Hand' },
      { '.id': '*a8', bridge: 'bridge', interface: 'sfp-sfpplus8', pvid: '1' },
    ],
    vlans: [
      { '.id': '*v99', bridge: 'bridge', 'vlan-ids': '99', tagged: 'sfp-sfpplus8,bridge', untagged: '' },
      { '.id': '*v8', bridge: 'bridge', 'vlan-ids': '8', tagged: 'sfp-sfpplus8', untagged: '' },
    ],
    log: [],
    naechsteId: 100,
  };
  const listen = { '/rest/interface/bridge/port': 'bridgePorts', '/rest/interface/bridge/vlan': 'vlans', '/rest/interface/ethernet': 'ethernet' };
  const server = http.createServer((req, res) => {
    let roh = '';
    req.on('data', c => { roh += c; });
    req.on('end', () => {
      const antwort = (status, daten) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(daten)); };
      zustand.log.push({ methode: req.method, pfad: req.url, body: roh ? JSON.parse(roh) : undefined, auth: req.headers.authorization });
      if (req.headers.authorization !== 'Basic ' + Buffer.from('rosenweg-api:geheim').toString('base64')) {
        return antwort(401, { error: 401, message: 'Unauthorized' });
      }
      if (req.url === '/rest/system/resource') return antwort(200, zustand.resource);
      if (req.url === '/rest/system/routerboard') return antwort(200, zustand.routerboard);
      if (req.url === '/rest/langsam') return; // nie antworten -> Zeitlimit
      const basis = Object.keys(listen).find(k => req.url === k || req.url.startsWith(k + '/'));
      if (!basis) return antwort(400, { error: 400, message: 'Bad Request', detail: 'no such command' });
      const arr = zustand[listen[basis]];
      const id = req.url.length > basis.length ? decodeURIComponent(req.url.slice(basis.length + 1)) : null;
      if (req.method === 'GET' && !id) return antwort(200, arr);
      if (req.method === 'PUT' && !id) {
        const body = JSON.parse(roh);
        if (body['vlan-ids'] === '4000') return antwort(400, { error: 400, message: 'Bad Request', detail: 'failure: vlan already exists' });
        const neu = { '.id': '*' + (zustand.naechsteId++).toString(16), tagged: '', ...body };
        arr.push(neu);
        return antwort(201, neu);
      }
      const i = arr.findIndex(x => x['.id'] === id);
      if (i < 0) return antwort(404, { error: 404, message: 'Not Found' });
      if (req.method === 'PATCH') { Object.assign(arr[i], JSON.parse(roh)); return antwort(200, arr[i]); }
      if (req.method === 'DELETE') { arr.splice(i, 1); res.writeHead(204); return res.end(); }
      return antwort(400, { error: 400, message: 'Bad Request' });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, zustand, url: `http://127.0.0.1:${server.address().port}` })));
}

async function mitAttrappe(fn, { passwort = 'geheim', timeoutMs } = {}) {
  const a = await attrappe();
  try {
    const ros = erstelleRouteros({ switches: [{ name: 'r9-wohnungen', host: a.url, user: 'rosenweg-api', passwort, bridge: 'bridge' }], timeoutMs });
    await fn(ros, a.zustand);
  } finally { a.server.closeAllConnections?.(); a.server.close(); }
}

test('ohne Konfiguration: leere Liste, nichts bricht', async () => {
  assert.deepEqual(konfigurationLesen({}), []);
  assert.deepEqual(konfigurationLesen({ ROUTEROS_SWITCHES: '' }), []);
  const ros = erstelleRouteros({ env: {} });
  assert.deepEqual(await ros.switchesAuflisten(), []);
  assert.equal(ros.istRouterosSwitch('USW-24'), false);
  assert.equal(ros.istRouterosSwitch(null), false);
  await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus1', 901), RouterosFehler);
});

test('Konfiguration: kaputtes JSON still aus, Defaults für bridge/user', () => {
  const warn = console.warn; console.warn = () => {};
  try { assert.deepEqual(konfigurationLesen({ ROUTEROS_SWITCHES: '[{' }), []); } finally { console.warn = warn; }
  const k = konfigurationLesen({ ROUTEROS_SWITCHES: JSON.stringify([{ name: 'r9-wohnungen', host: '100.64.99.2', tls_unsicher: true }, { name: 'ohne-host' }]) });
  assert.equal(k.length, 1);
  assert.equal(k[0].bridge, 'bridge');
  assert.equal(k[0].user, 'rosenweg-api');
  assert.equal(k[0].tls_unsicher, true);
});

test('Passwort aus Secret-Datei, sonst Env', () => {
  const datei = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ros-')), 'pw');
  fs.writeFileSync(datei, 'aus-datei\n');
  assert.equal(passwortLesen({ passwort_datei: datei }, {}), 'aus-datei');
  assert.equal(passwortLesen({ passwort_datei: '/gibt/es/nicht' }, { ROUTEROS_PASSWORD: 'aus-env' }), 'aus-env');
});

test('switchesAuflisten: Modell, typ routeros und Ports', async () => {
  await mitAttrappe(async (ros, z) => {
    const [sw] = await ros.switchesAuflisten();
    assert.equal(sw.name, 'r9-wohnungen');
    assert.equal(sw.typ, 'routeros');
    assert.equal(sw.model, 'CRS309-1G-8S+');
    assert.equal(sw.ports.length, 3);
    assert.deepEqual(sw.ports[0], { idx: 'sfp-sfpplus1', name: 'sfp-sfpplus1', comment: '9.EG.3', running: true, speed: '10G-baseSR-LR' });
    assert.equal(sw.ports[1].running, false);
    assert.ok(z.log.every(l => l.methode === 'GET'));
  });
});

test('portVlanSetzen: legt VLAN an, setzt pvid, markiert mit Kommentar', async () => {
  await mitAttrappe(async (ros, z) => {
    const r = await ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus1', 901);
    assert.equal(r.ok, true);
    const v = z.vlans.find(x => x['vlan-ids'] === '901');
    assert.equal(v.untagged, 'sfp-sfpplus1');
    assert.equal(v.bridge, 'bridge');
    assert.equal(v.comment, 'rosenweg: sfp-sfpplus1');
    const bp = z.bridgePorts.find(x => x.interface === 'sfp-sfpplus1');
    assert.equal(bp.pvid, '901');
    assert.equal(bp.comment, 'rosenweg: sfp-sfpplus1');

    const p = await ros.portLesen('r9-wohnungen', 'sfp-sfpplus1');
    assert.equal(p.pvid, 901);
    assert.deepEqual(p.untagged_vlans, [901]);
    assert.equal(p.comment, '9.EG.3');
  });
});

test('portVlanSetzen: Wechsel entfernt aus altem VLAN, löscht nur eigene leere Einträge', async () => {
  await mitAttrappe(async (ros, z) => {
    z.vlans.push({ '.id': '*vh', bridge: 'bridge', 'vlan-ids': '50', tagged: '', untagged: 'sfp-sfpplus2', comment: 'Hand' });
    await ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus1', 901);
    await ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus2', 901);
    // 2 hängt am bestehenden 901-Eintrag, aus 50 (Handarbeit) nur herausgenommen
    assert.equal(z.vlans.find(x => x['vlan-ids'] === '901').untagged, 'sfp-sfpplus1,sfp-sfpplus2');
    assert.equal(z.vlans.find(x => x['vlan-ids'] === '50').untagged, '');
    // Hand-Kommentar am Bridge-Port bleibt
    assert.equal(z.bridgePorts.find(x => x.interface === 'sfp-sfpplus2').comment, 'Hand');

    await ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus1', 902);
    await ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus2', null); // freigeben
    assert.equal(z.vlans.find(x => x['vlan-ids'] === '901'), undefined, 'eigener leerer Eintrag gelöscht');
    assert.ok(z.vlans.find(x => x['vlan-ids'] === '50'), 'fremder Eintrag bleibt');
    assert.equal(z.vlans.find(x => x['vlan-ids'] === '902').untagged, 'sfp-sfpplus1');
    assert.equal(z.bridgePorts.find(x => x.interface === 'sfp-sfpplus2').pvid, '1');
    // GBT-VLANs unberührt
    assert.equal(z.vlans.find(x => x['vlan-ids'] === '99').tagged, 'sfp-sfpplus8,bridge');
  });
});

test('portVlanSetzen: idempotent, zweiter Aufruf schreibt nichts', async () => {
  await mitAttrappe(async (ros, z) => {
    await ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus1', 901);
    const vorher = z.log.length;
    const r = await ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus1', 901);
    assert.deepEqual(r.schritte, []);
    assert.ok(z.log.slice(vorher).every(l => l.methode === 'GET'));
  });
});

test('Fehler: RouterOS-Meldung detail/message, Port ausserhalb der Bridge, VLAN ungültig', async () => {
  await mitAttrappe(async (ros) => {
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus1', 4000),
      e => e instanceof RouterosFehler && e.status === 400 && e.detail === 'failure: vlan already exists'
        && /Bad Request: failure: vlan already exists/.test(e.message));
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'ether1', 901), /nicht in Bridge "bridge"/);
    await assert.rejects(ros.portVlanSetzen('r9-wohnungen', 'sfp-sfpplus1', 5000), /VLAN "5000" ungültig/);
    await assert.rejects(ros.anfrage('r9-wohnungen', 'GET', '/gibts/nicht'), /no such command/);
  });
});

test('Fehler: falsches Passwort und nicht erreichbarer Switch in der Liste', async () => {
  await mitAttrappe(async (ros) => {
    await assert.rejects(ros.portLesen('r9-wohnungen', 'sfp-sfpplus1'), e => e.status === 401 && /Unauthorized/.test(e.message));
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
