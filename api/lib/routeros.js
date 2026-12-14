// MikroTik RouterOS (v7) über die REST-API (/rest/...) -- heute für die CRS309
// «r9-wohnungen» als Anschluss-Switch neben den UniFi-Switches, später auch für
// die Usernetze pro Einheit (VRF, VLAN, DHCP, NAT; docs/usernetze-r9-crs309.md).
//
// Konfiguration (Env):
//   ROUTEROS_SWITCHES = JSON-Liste
//     [{ "name": "r9-wohnungen", "host": "100.64.99.2", "user": "rosenweg-api",
//        "passwort_datei": "/run/secrets/routeros_r9_wohnungen",   // optional
//        "bridge": "bridge",                                       // optional, Default bridge
//        "tls_unsicher": true }]                                   // optional: selbstsigniertes Zertifikat
//   Passwort: aus passwort_datei, sonst /run/secrets/routeros_password, sonst
//   Env ROUTEROS_PASSWORD (gleich wie router_api_token in server.js).
//   ROUTEROS_TIMEOUT_MS = Zeitlimit pro Anfrage (Default 8000).
// Ohne ROUTEROS_SWITCHES ist alles still aus: leere Liste, kein Fehler.
//
// Alle Einträge, die die Kern-API anlegt, tragen den Kommentar «rosenweg: ...»,
// damit sie wiedergefunden werden und Handarbeit unterscheidbar bleibt.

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
      bridge: String(s.bridge || 'bridge'),
      tls_unsicher: s.tls_unsicher === true || s.tls_unsicher === 'true' || s.tls_unsicher === 1,
    }));
}

function basisUrl(host) {
  return /^https?:\/\//i.test(host) ? host.replace(/\/+$/, '') : `https://${host}`;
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
  const url = new URL(basisUrl(sw.host) + '/rest' + pfad);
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

// RouterOS-Listen (tagged/untagged/vlan-ids) kommen als "a,b,c".
function liste(wert) {
  if (Array.isArray(wert)) return wert.map(String).filter(Boolean);
  return String(wert || '').split(',').map(x => x.trim()).filter(Boolean);
}
function istWahr(v) { return v === true || v === 'true'; }

function erstelleRouteros({ switches, env = process.env, timeoutMs } = {}) {
  const konfig = () => (switches ? switches : konfigurationLesen(env));

  function switchFinden(name) {
    const sw = konfig().find(s => s.name === name);
    if (!sw) throw new RouterosFehler(`RouterOS-Switch "${name}" nicht konfiguriert`);
    return sw;
  }
  const api = (sw, methode, pfad, body) => anfrage(sw, methode, pfad, body, { timeoutMs, env });
  const get = (sw, pfad) => api(sw, 'GET', pfad);

  function istRouterosSwitch(name) {
    return !!name && konfig().some(s => s.name === name);
  }

  async function portsLesen(sw) {
    const eth = await get(sw, '/interface/ethernet');
    return (eth || []).map(p => ({
      idx: p.name, // Port-Kennung für isp-admin / isp_subscribers.switch_port
      name: p.name,
      comment: p.comment || '',
      running: istWahr(p.running),
      speed: p.speed || null,
    }));
  }

  async function einenSwitchLesen(sw) {
    const [res, rb, ports] = await Promise.all([
      get(sw, '/system/resource').catch(() => ({})),
      get(sw, '/system/routerboard').catch(() => ({})),
      portsLesen(sw),
    ]);
    return {
      name: sw.name,
      model: (rb && rb.model) || (res && res['board-name']) || 'RouterOS',
      version: (res && res.version) || null,
      typ: 'routeros',
      ports,
    };
  }

  // Alle konfigurierten Switches; ein nicht erreichbarer Switch erscheint mit
  // fehler und leerer Portliste, statt die ganze Liste zu verhindern.
  async function switchesAuflisten() {
    return Promise.all(konfig().map(sw => einenSwitchLesen(sw).catch(e => ({
      name: sw.name, model: 'RouterOS', typ: 'routeros', ports: [], fehler: e.message,
    }))));
  }

  async function bridgePortFinden(sw, port) {
    const bp = (await get(sw, '/interface/bridge/port')) || [];
    const eintrag = bp.find(x => x.interface === port && x.bridge === sw.bridge && !istWahr(x.dynamic));
    if (!eintrag) throw new RouterosFehler(`Port "${port}" ist auf ${sw.name} nicht in Bridge "${sw.bridge}"`);
    return eintrag;
  }

  async function portLesen(switchName, port) {
    const sw = switchFinden(switchName);
    const [eth, bp, vlans] = await Promise.all([
      get(sw, '/interface/ethernet'),
      bridgePortFinden(sw, port),
      get(sw, '/interface/bridge/vlan'),
    ]);
    const e = (eth || []).find(x => x.name === port) || {};
    const untaggedIn = (vlans || [])
      .filter(v => v.bridge === sw.bridge && !istWahr(v.dynamic) && liste(v.untagged).includes(port))
      .flatMap(v => liste(v['vlan-ids']).map(Number));
    return {
      switch: sw.name, port, comment: e.comment || '', running: istWahr(e.running), speed: e.speed || null,
      pvid: bp.pvid != null ? Number(bp.pvid) : null, untagged_vlans: untaggedIn,
    };
  }

  // Port als Access-Port in VLAN vlan setzen: pvid am Bridge-Port und
  // untagged-Mitgliedschaft in /interface/bridge/vlan. Aus anderen VLANs wird
  // der Port als untagged entfernt; von uns angelegte VLAN-Einträge, die danach
  // leer sind, werden gelöscht. vlan leer/null = Port freigeben (pvid 1).
  async function portVlanSetzen(switchName, port, vlan) {
    const sw = switchFinden(switchName);
    if (!port) throw new RouterosFehler('Port fehlt');
    const ziel = vlan == null || vlan === '' ? null : Number(vlan);
    if (ziel !== null && (!Number.isInteger(ziel) || ziel < 1 || ziel > 4094)) throw new RouterosFehler(`VLAN "${vlan}" ungültig`);
    const bp = await bridgePortFinden(sw, port);
    const vlans = ((await get(sw, '/interface/bridge/vlan')) || [])
      .filter(v => v.bridge === sw.bridge && !istWahr(v.dynamic));
    const schritte = [];

    // 1. aus alten VLANs entfernen
    for (const v of vlans) {
      const ids = liste(v['vlan-ids']).map(Number);
      const untagged = liste(v.untagged);
      if (!untagged.includes(port) || (ziel !== null && ids.includes(ziel))) continue;
      const rest = untagged.filter(x => x !== port);
      const unser = String(v.comment || '').startsWith(KOMMENTAR_PREFIX);
      if (unser && rest.length === 0 && liste(v.tagged).length === 0) {
        await api(sw, 'DELETE', `/interface/bridge/vlan/${encodeURIComponent(v['.id'])}`);
        schritte.push(`vlan_${ids.join(',')}_geloescht`);
      } else {
        await api(sw, 'PATCH', `/interface/bridge/vlan/${encodeURIComponent(v['.id'])}`, { untagged: rest.join(',') });
        schritte.push(`aus_vlan_${ids.join(',')}`);
      }
    }

    // 2. ins neue VLAN aufnehmen
    if (ziel !== null) {
      const vorhanden = vlans.find(v => liste(v['vlan-ids']).map(Number).includes(ziel));
      if (vorhanden) {
        const untagged = liste(vorhanden.untagged);
        if (!untagged.includes(port)) {
          await api(sw, 'PATCH', `/interface/bridge/vlan/${encodeURIComponent(vorhanden['.id'])}`,
            { untagged: [...untagged, port].join(',') });
          schritte.push(`in_vlan_${ziel}`);
        }
      } else {
        await api(sw, 'PUT', '/interface/bridge/vlan',
          { bridge: sw.bridge, 'vlan-ids': String(ziel), untagged: port, comment: `${KOMMENTAR_PREFIX} ${port}` });
        schritte.push(`vlan_${ziel}_angelegt`);
      }
    }

    // 3. pvid am Bridge-Port; Kommentar nur setzen, wenn leer oder schon unserer
    const pvid = ziel === null ? 1 : ziel;
    const aenderung = {};
    if (Number(bp.pvid) !== pvid) aenderung.pvid = String(pvid);
    if (!bp.comment) aenderung.comment = `${KOMMENTAR_PREFIX} ${port}`;
    if (Object.keys(aenderung).length) {
      await api(sw, 'PATCH', `/interface/bridge/port/${encodeURIComponent(bp['.id'])}`, aenderung);
      if (aenderung.pvid) schritte.push(`pvid_${pvid}`);
    }
    return { ok: true, switch: sw.name, port, vlan: ziel, schritte };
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
};
