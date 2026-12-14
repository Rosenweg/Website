// MikroTik RouterOS (v7) über die REST-API (/rest/...) -- heute für die CRS309
// «r9-wohnungen» als Anschluss-Switch neben den UniFi-Switches, später auch für
// die Usernetze pro Einheit (VRF, VLAN, DHCP, NAT; docs/usernetze-r9-crs309.md).
//
// Aufbau auf dem Gerät: eine Bridge pro Netz (kein vlan-filtering). Jedes Netz
// kommt als VLAN-Interface auf dem Uplink an und hängt dort in seiner Bridge,
// z. B. SFP8-RW9-Clients (vlan-id 99) in RW9-Clients. Ein Wohnungsport bekommt
// pro verlangtem Netz ein eigenes VLAN-Interface (getaggt), das in dieselbe
// Bridge gehängt wird: 9.2OG.3-RW9-Clients (vlan 99) -> RW9-Clients.
// Welche VLANs ein Port bekommt, sagt allein der Anschluss; die Bridge wird
// über das Uplink-VLAN-Interface mit dieser vlan-id gefunden. Gibt es keine,
// ist das ein Fehler (fail-closed), es wird nichts angelegt.
//
// Konfiguration (Env):
//   ROUTEROS_SWITCHES = JSON-Liste
//     [{ "name": "r9-wohnungen", "host": "100.64.99.2", "user": "rosenweg-api",
//        "passwort_datei": "/run/secrets/routeros_r9_wohnungen",   // optional
//        "protokoll": "https",          // optional, https (Default) oder http
//        "tls_unsicher": true,          // optional: selbstsigniertes Zertifikat
//        "uplink": "sfp-sfpplus8",      // optional: Interface mit den Netz-VLANs
//        "vlan_name": "{einheit}-{bridge}" }]  // optional: Namensschema, auch {port} {vlan}
//   Passwort: aus passwort_datei, sonst /run/secrets/routeros_password, sonst
//   Env ROUTEROS_PASSWORD (gleich wie router_api_token in server.js).
//   ROUTEROS_TIMEOUT_MS = Zeitlimit pro Anfrage (Default 8000).
// Ohne ROUTEROS_SWITCHES ist alles still aus: leere Liste, kein Fehler.
//
// Alle Einträge, die die Kern-API anlegt, tragen den Kommentar «rosenweg: ...».
// Nur solche Einträge werden geändert oder gelöscht. Einträge mit «juro:»
// (Stefan/Juro) und Handarbeit ohne Präfix werden nie angefasst.

const fs = require('fs');
const http = require('http');
const https = require('https');

const KOMMENTAR_PREFIX = 'rosenweg:';
const STANDARD_SECRET = '/run/secrets/routeros_password';

class RouterosFehler extends Error {
  constructor(message, { status, detail, pfad } = {}) {
    super(message);
    this.name = 'RouterosFehler';
    this.status = status;
    this.detail = detail;
    this.pfad = pfad;
  }
}

function passwortLesen(sw, env = process.env) {
  for (const datei of [sw.passwort_datei, STANDARD_SECRET].filter(Boolean)) {
    try { const p = fs.readFileSync(datei, 'utf8').trim(); if (p) return p; } catch { /* nächste Quelle */ }
  }
  return env.ROUTEROS_PASSWORD || '';
}

// Liest ROUTEROS_SWITCHES. Kaputtes JSON oder Einträge ohne name/host werden
// übergangen (mit Warnung), damit die Kern-API trotzdem startet.
function konfigurationLesen(env = process.env) {
  const roh = String(env.ROUTEROS_SWITCHES || '').trim();
  if (!roh) return [];
  let liste;
  try { liste = JSON.parse(roh); } catch (e) {
    console.warn('[routeros] ROUTEROS_SWITCHES ist kein gültiges JSON:', e.message);
    return [];
  }
  if (!Array.isArray(liste)) liste = [liste];
  return liste
    .filter(s => s && typeof s === 'object' && s.name && s.host)
    .map(s => ({
      name: String(s.name),
      host: String(s.host),
      user: String(s.user || 'rosenweg-api'),
      passwort_datei: s.passwort_datei ? String(s.passwort_datei) : null,
      passwort: s.passwort != null ? String(s.passwort) : null, // nur für Tests, im Betrieb Secret-Datei
      protokoll: String(s.protokoll || 'https').toLowerCase() === 'http' ? 'http' : 'https',
      uplink: String(s.uplink || 'sfp-sfpplus8'),
      vlan_name: String(s.vlan_name || '{einheit}-{bridge}'),
      tls_unsicher: s.tls_unsicher === true || s.tls_unsicher === 'true' || s.tls_unsicher === 1,
    }));
}

function basisUrl(host, protokoll = 'https') {
  return /^https?:\/\//i.test(host) ? host.replace(/\/+$/, '') : `${protokoll}://${host}`;
}

// Fehlermeldung von RouterOS: {"error":400,"message":"Bad Request","detail":"..."}
function fehlerText(status, body) {
  try {
    const j = JSON.parse(body);
    const teile = [j.message, j.detail].filter(Boolean);
    if (teile.length) return { text: teile.join(': '), detail: j.detail || null };
  } catch { /* kein JSON */ }
  return { text: String(body || '').slice(0, 200) || `HTTP ${status}`, detail: null };
}

function anfrage(sw, methode, pfad, body, { timeoutMs, env = process.env } = {}) {
  const url = new URL(basisUrl(sw.host, sw.protokoll) + '/rest' + pfad);
  const lib = url.protocol === 'https:' ? https : http;
  const passwort = sw.passwort != null ? sw.passwort : passwortLesen(sw, env);
  const daten = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  const headers = {
    Authorization: 'Basic ' + Buffer.from(`${sw.user}:${passwort}`).toString('base64'),
    Accept: 'application/json',
    Connection: 'close',
  };
  if (daten) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = daten.length; }
  const zeit = timeoutMs || parseInt(env.ROUTEROS_TIMEOUT_MS, 10) || 8000;
  return new Promise((resolve, reject) => {
    const req = lib.request({
      method: methode,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      headers,
      ...(url.protocol === 'https:' ? { rejectUnauthorized: !sw.tls_unsicher } : {}),
    }, res => {
      const teile = [];
      res.on('data', c => teile.push(c));
      res.on('end', () => {
        const text = Buffer.concat(teile).toString('utf8');
        if (res.statusCode >= 400) {
          const f = fehlerText(res.statusCode, text);
          return reject(new RouterosFehler(`RouterOS ${sw.name} ${methode} ${pfad}: ${f.text}`,
            { status: res.statusCode, detail: f.detail, pfad }));
        }
        if (!text) return resolve(null);
        try { resolve(JSON.parse(text)); } catch { resolve(text); }
      });
    });
    req.setTimeout(zeit, () => req.destroy(new RouterosFehler(`RouterOS ${sw.name}: Zeitlimit ${zeit} ms überschritten (${methode} ${pfad})`, { pfad })));
    req.on('error', e => reject(e instanceof RouterosFehler ? e
      : new RouterosFehler(`RouterOS ${sw.name} ${methode} ${pfad}: ${e.message}`, { pfad })));
    if (daten) req.write(daten);
    req.end();
  });
}

function istWahr(v) { return v === true || v === 'true'; }
const istUnser = x => String((x && x.comment) || '').startsWith(KOMMENTAR_PREFIX);
const istJuro = x => String((x && x.comment) || '').startsWith('juro:');

// Einheit aus dem Portnamen: «sfp6-9.EG.3» -> «9.EG.3»; ohne Umbenennung bleibt
// der Portname («sfp-sfpplus1»).
function einheitAusPort(port) {
  const rest = String(port).replace(/^(sfp-sfpplus|sfp|ether)\d+-/i, '');
  return rest || String(port);
}
function vlanName(sw, port, bridge, vlan) {
  return sw.vlan_name
    .replace(/\{einheit\}/g, einheitAusPort(port))
    .replace(/\{port\}/g, port)
    .replace(/\{bridge\}/g, bridge)
    .replace(/\{vlan\}/g, String(vlan));
}
// Zahl, Liste oder leer -> eindeutige Liste gültiger VLAN-IDs; Ungültiges wirft.
function vlanListe(vlans) {
  if (vlans == null || vlans === '') return [];
  const roh = Array.isArray(vlans) ? vlans : [vlans];
  const out = [];
  for (const v of roh) {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 4094) throw new RouterosFehler(`VLAN "${v}" ungültig`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function erstelleRouteros({ switches, env = process.env, timeoutMs } = {}) {
  const konfig = () => (switches ? switches : konfigurationLesen(env));

  function switchFinden(name) {
    const sw = konfig().find(s => s.name === name);
    if (!sw) throw new RouterosFehler(`RouterOS-Switch "${name}" nicht konfiguriert`);
    return sw;
  }
  const api = (sw, methode, pfad, body) => anfrage(sw, methode, pfad, body, { timeoutMs, env });
  const get = async (sw, pfad) => (await api(sw, 'GET', pfad)) || [];
  const id = x => encodeURIComponent(x['.id']);

  function istRouterosSwitch(name) {
    return !!name && konfig().some(s => s.name === name);
  }

  // Momentaufnahme: Ethernet, VLAN-Interfaces, Bridges, Bridge-Ports
  async function lesen(sw) {
    const [eth, vlan, bridges, bports] = await Promise.all([
      get(sw, '/interface/ethernet'), get(sw, '/interface/vlan'),
      get(sw, '/interface/bridge'), get(sw, '/interface/bridge/port'),
    ]);
    const bport = name => bports.find(b => b.interface === name && !istWahr(b.dynamic));
    // Netz-Bridges: VLAN-Interface auf dem Uplink -> seine Bridge
    const netze = new Map();
    for (const v of vlan) {
      if (v.interface !== sw.uplink) continue;
      const bp = bport(v.name);
      if (bp) netze.set(Number(v['vlan-id']), bp.bridge);
    }
    return { eth, vlan, bridges, bports, bport, netze };
  }

  function portVlans(z, port) {
    return z.vlan.filter(v => v.interface === port).map(v => {
      const bp = z.bport(v.name);
      return {
        name: v.name, vlan: Number(v['vlan-id']), bridge: bp ? bp.bridge : null,
        comment: v.comment || '', eigen: istUnser(v), juro: istJuro(v),
      };
    });
  }

  function portInfo(z, sw, e) {
    return {
      idx: e.name, // Port-Kennung für isp-admin / isp_subscribers.switch_port
      name: e.name,
      comment: e.comment || '',
      running: istWahr(e.running),
      speed: e.speed || null,
      uplink: e.name === sw.uplink,
      vlans: portVlans(z, e.name),
    };
  }

  async function einenSwitchLesen(sw) {
    const [res, rb, z] = await Promise.all([
      get(sw, '/system/resource').catch(() => ({})),
      get(sw, '/system/routerboard').catch(() => ({})),
      lesen(sw),
    ]);
    return {
      name: sw.name,
      model: (rb && rb.model) || (res && res['board-name']) || 'RouterOS',
      version: (res && res.version) || null,
      typ: 'routeros',
      netze: [...z.netze].map(([vlan, bridge]) => ({ vlan, bridge })).sort((a, b) => a.vlan - b.vlan),
      ports: z.eth.map(e => portInfo(z, sw, e)),
    };
  }

  // Alle konfigurierten Switches; ein nicht erreichbarer Switch erscheint mit
  // fehler und leerer Portliste, statt die ganze Liste zu verhindern.
  async function switchesAuflisten() {
    return Promise.all(konfig().map(sw => einenSwitchLesen(sw).catch(e => ({
      name: sw.name, model: 'RouterOS', typ: 'routeros', ports: [], netze: [], fehler: e.message,
    }))));
  }

  async function portLesen(switchName, port) {
    const sw = switchFinden(switchName);
    const z = await lesen(sw);
    const e = z.eth.find(x => x.name === port);
    if (!e) throw new RouterosFehler(`Port "${port}" auf ${sw.name} nicht gefunden`);
    return { switch: sw.name, ...portInfo(z, sw, e) };
  }

  // Port auf genau diese Netze setzen (vlans: Zahl oder Liste; leer/null = Port
  // freigeben). Pro Netz ein VLAN-Interface auf dem Port in der Bridge des
  // Netzes; eigene (rosenweg:) VLAN-Interfaces anderer Netze werden entfernt.
  // Freigeben entfernt alle eigenen -- der Port ist dann tot, nicht offen.
  // Fremde Einträge (juro:, Handarbeit) bleiben; kollidieren sie mit einem
  // verlangten Netz, ist das ein Fehler. Alles wird vor der ersten Änderung
  // geprüft (fail-closed).
  async function portVlanSetzen(switchName, port, vlans) {
    const sw = switchFinden(switchName);
    if (!port) throw new RouterosFehler('Port fehlt');
    const ziel = vlanListe(vlans);
    if (port === sw.uplink) throw new RouterosFehler(`Port "${port}" ist der Uplink von ${sw.name}`);
    const z = await lesen(sw);
    if (!z.eth.some(e => e.name === port)) throw new RouterosFehler(`Port "${port}" auf ${sw.name} nicht gefunden`);

    const plan = ziel.map(v => {
      const bridge = z.netze.get(v);
      if (!bridge) throw new RouterosFehler(`VLAN ${v} hat auf ${sw.name} keine Bridge (kein VLAN-Interface auf ${sw.uplink} in einer Bridge)`);
      if (istJuro(z.bridges.find(x => x.name === bridge))) throw new RouterosFehler(`Bridge "${bridge}" gehört Juro, wird nicht angefasst`);
      return { vlan: v, bridge };
    });
    const vorhanden = z.vlan.filter(v => v.interface === port);
    const namen = new Set();
    for (const p of plan) {
      const v = vorhanden.find(x => Number(x['vlan-id']) === p.vlan);
      if (v && !istUnser(v)) throw new RouterosFehler(`VLAN ${p.vlan} auf ${port} ist ein fremder Eintrag (${v.name}${v.comment ? ', ' + v.comment : ''})`);
      const bp = v && z.bport(v.name);
      if (bp && bp.bridge !== p.bridge && istJuro(bp)) throw new RouterosFehler(`Bridge-Port ${v.name} gehört Juro`);
      if (!v) {
        p.name = vlanName(sw, port, p.bridge, p.vlan);
        const belegt = z.vlan.some(x => x.name === p.name) || z.eth.some(x => x.name === p.name) || z.bridges.some(x => x.name === p.name);
        if (belegt || namen.has(p.name)) throw new RouterosFehler(`Interface-Name "${p.name}" ist auf ${sw.name} schon vergeben`);
        namen.add(p.name);
      }
    }

    const schritte = [];
    // 1. eigene VLAN-Interfaces für nicht mehr verlangte Netze entfernen
    for (const v of vorhanden) {
      if (!istUnser(v) || ziel.includes(Number(v['vlan-id']))) continue;
      for (const bp of z.bports.filter(b => b.interface === v.name && !istWahr(b.dynamic))) {
        await api(sw, 'DELETE', `/interface/bridge/port/${id(bp)}`);
      }
      await api(sw, 'DELETE', `/interface/vlan/${id(v)}`);
      schritte.push(`entfernt_${v.name}`);
    }

    // 2. verlangte Netze anlegen bzw. in die richtige Bridge hängen
    for (const p of plan) {
      const kommentar = `${KOMMENTAR_PREFIX} VLAN ${p.vlan}`;
      const v = vorhanden.find(x => Number(x['vlan-id']) === p.vlan);
      const name = v ? v.name : p.name;
      if (!v) {
        await api(sw, 'PUT', '/interface/vlan', { name, interface: port, 'vlan-id': String(p.vlan), comment: kommentar });
        schritte.push(`angelegt_${name}`);
      }
      const bp = v && z.bport(name);
      if (!bp) {
        await api(sw, 'PUT', '/interface/bridge/port', { bridge: p.bridge, interface: name, comment: kommentar });
        schritte.push(`bridge_${name}_${p.bridge}`);
      } else if (bp.bridge !== p.bridge) {
        await api(sw, 'PATCH', `/interface/bridge/port/${id(bp)}`, { bridge: p.bridge });
        schritte.push(`bridge_${name}_${p.bridge}`);
      }
    }
    return { ok: true, switch: sw.name, port, vlans: ziel, schritte };
  }

  return {
    konfig, istRouterosSwitch, switchesAuflisten, portLesen, portVlanSetzen,
    // für spätere Teile (Usernetze/VRF) und Tests
    anfrage: (switchName, methode, pfad, body) => api(switchFinden(switchName), methode, pfad, body),
  };
}

const standard = erstelleRouteros();

module.exports = {
  ...standard,
  erstelleRouteros,
  konfigurationLesen,
  passwortLesen,
  RouterosFehler,
  KOMMENTAR_PREFIX,
  einheitAusPort,
  vlanListe,
};
