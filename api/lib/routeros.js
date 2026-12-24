// MikroTik RouterOS (v7) über die RouterOS-API auf api-ssl (Port 8729,
// lib/routeros-apissl.js) -- heute für die CRS309 «r9-wohnungen» als
// Anschluss-Switch neben den UniFi-Switches, später auch für die Usernetze pro
// Einheit (VRF, VLAN, DHCP, NAT; docs/usernetze-r9-crs309.md).
// Bis 20.12.2026 lief das über die REST-API (/rest/..., www-ssl). Entscheid
// Stefan 20.12.2026: auf den Rosenweg-MikroTiks bleiben nur Winbox, api-ssl und
// SSH offen. Die Aufrufer schreiben weiter REST-artig (GET/PUT/PATCH/DELETE auf
// /menu/...), anfrage() bildet das auf API-Befehle ab (print/add/set/remove)
// und liefert dieselbe Form zurück (Objekte mit String-Werten und .id).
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
//     [{ "name": "r9-wohnungen", "host": "100.64.9.126", "user": "rosenweg-api",
//        "port": 8729,                  // optional, api-ssl (Default 8729)
//        "fingerabdruck": "5c0f...e1",  // PFLICHT: SHA-256 des Gerätezertifikats,
//                                       //   Hex mit/ohne Doppelpunkte (/certificate print detail)
//        "passwort_datei": "/run/secrets/routeros_r9_wohnungen",   // optional
//        "uplink": "sfp-sfpplus8",      // optional: Interface mit den Netz-VLANs
//        "vlan_name": "{einheit}-{bridge}" }]  // optional: Namensschema, auch {port} {vlan}
//   Ohne gültigen fingerabdruck bleibt das Gerät in der Liste, wird aber nicht
//   angesprochen (jede Anfrage scheitert mit klarer Meldung, kein Fallback auf
//   ungeprüftes TLS). «protokoll» und «tls_unsicher» gibt es nicht mehr; sie
//   werden mit Warnung ignoriert. Anleitung für den Switch: docs/ssh-zugang.md,
//   Abschnitt «Kern-API über api-ssl».
//   Passwort: aus passwort_datei, sonst /run/secrets/routeros_password, sonst
//   Env ROUTEROS_PASSWORD (gleich wie router_api_token in server.js).
//   ROUTEROS_TIMEOUT_MS = Zeitlimit pro Anfrage (Default 8000).
// Ohne ROUTEROS_SWITCHES ist alles still aus: leere Liste, kein Fehler.
//
// MAC-Sperre (wie die UniFi-Port-Sperre): verlangt der Anschluss MACs, dürfen
// über die eigenen VLAN-Interfaces des Ports nur Frames mit diesen Quell-MACs
// in die Bridge. Umsetzung mit /interface/bridge/filter, je VLAN-Interface und
// Kette (forward = durch die Bridge, input = an den Switch selbst, z. B.
// 100.64.99.2 auf RW9-Clients):
//   in-interface=<vlan-if> src-mac-address=<mac> action=accept   (je MAC)
//   in-interface=<vlan-if> action=drop
// alle mit Kommentar «rosenweg: MAC-Sperre <port>». DHCP, ARP, IPv6-ND des
// Geräts laufen weiter, weil seine Frames die erlaubte Quell-MAC tragen.
// Warum Bridge-Filter greifen (geprüft auf der CRS309, RouterOS 7.22): die
// VLAN-Interfaces der Wohnungsports hängen als Bridge-Ports ohne HW-Offload
// in den Bridges (kein H-Flag, vlan-filtering=no), werden also von der CPU
// gebridged und laufen durch die Bridge-Firewall. Nebenwirkung: sobald es
// irgendeine Bridge-Filterregel gibt, schaltet RouterOS den Bridge-Fast-Path
// global ab (mehr CPU-Last). Deshalb gibt es Regeln nur, solange ein
// Anschluss wirklich MACs verlangt.
// Reihenfolge: neue accept-Regeln kommen per place-before direkt vor den
// eigenen drop des gleichen Interfaces/der gleichen Kette, sonst ans Ende;
// fremde Regeln (juro:, Handarbeit) werden nie verschoben oder geändert.
// Bei einem neuen VLAN-Interface stehen die Regeln, bevor es in die Bridge
// kommt; beim Entfernen gehen sie erst, wenn es nicht mehr in der Bridge ist.
//
// Alle Einträge, die die Kern-API anlegt, tragen den Kommentar «rosenweg: ...».
// Nur solche Einträge werden geändert oder gelöscht. Einträge mit «juro:»
// (Stefan/Juro) und Handarbeit ohne Präfix werden nie angefasst.

const fs = require('fs');
const apissl = require('./routeros-apissl');

const KOMMENTAR_PREFIX = 'rosenweg:';
const STANDARD_SECRET = '/run/secrets/routeros_password';

class RouterosFehler extends Error {
  constructor(message, { status, detail, pfad, kategorie, art } = {}) {
    super(message);
    this.name = 'RouterosFehler';
    this.status = status;
    this.detail = detail;
    this.pfad = pfad;
    this.kategorie = kategorie; // !trap-Kategorie der RouterOS-API, falls geliefert
    // Art aus routeros-apissl.js: 'trap' = das Gerät hat den Befehl abgelehnt (nichts geändert);
    // 'zeit'/'verbindung' = unklar, ob der Befehl noch ausgeführt wurde.
    this.art = art || null;
  }
}

function passwortLesen(sw, env = process.env) {
  for (const datei of [sw.passwort_datei, STANDARD_SECRET].filter(Boolean)) {
    try { const p = fs.readFileSync(datei, 'utf8').trim(); if (p) return p; } catch { /* nächste Quelle */ }
  }
  return env.ROUTEROS_PASSWORD || '';
}

// Warnungen zur Konfiguration nur einmal je Text (konfig() läuft bei jedem Aufruf)
const gewarnt = new Set();
function warnenEinmal(text) {
  if (gewarnt.has(text)) return;
  gewarnt.add(text);
  console.warn('[routeros]', text);
}

// «host:port» oder «[v6]:port» zerlegen; ein altes «https://» wird weggelassen.
function hostUndPort(host, port) {
  let h = String(host).trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
  let p = port != null && port !== '' ? Number(port) : null;
  const m = h.match(/^\[([^\]]+)\](?::(\d+))?$/) || h.match(/^([^:]+):(\d+)$/);
  if (m) { h = m[1]; if (m[2] && p == null) p = Number(m[2]); }
  if (!Number.isInteger(p) || p < 1 || p > 65535) p = apissl.STANDARD_PORT;
  return { host: h, port: p };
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
    .map(s => {
      const name = String(s.name);
      if (s.tls_unsicher !== undefined) warnenEinmal(`${name}: «tls_unsicher» wird nicht mehr unterstützt und ignoriert (TLS wird immer per fingerabdruck geprüft)`);
      if (s.protokoll !== undefined) warnenEinmal(`${name}: «protokoll» wird nicht mehr unterstützt und ignoriert (immer RouterOS-API über api-ssl)`);
      const fingerabdruck = apissl.fingerabdruckNorm(s.fingerabdruck);
      if (!fingerabdruck) {
        warnenEinmal(`${name}: ${s.fingerabdruck ? 'fingerabdruck ungültig (SHA-256, 64 Hex-Zeichen)' : 'kein fingerabdruck'} -- Gerät wird nicht angesprochen`);
      }
      return {
        name,
        ...hostUndPort(s.host, s.port),
        user: String(s.user || 'rosenweg-api'),
        fingerabdruck,
        passwort_datei: s.passwort_datei ? String(s.passwort_datei) : null,
        passwort: s.passwort != null ? String(s.passwort) : null, // nur für Tests, im Betrieb Secret-Datei
        uplink: String(s.uplink || 'sfp-sfpplus8'),
        vlan_name: String(s.vlan_name || '{einheit}-{bridge}'),
      };
    });
}

// REST-artiger Aufruf (GET/PUT/PATCH/DELETE/POST auf /menu/...) über api-ssl.
// Rückgabe wie früher die REST-API: Liste von Objekten, Objekt, {'.id'} nach
// PUT, null nach PATCH/DELETE. Fehler (auch !trap) als RouterosFehler.
async function anfrage(sw, methode, pfad, body, { timeoutMs, env = process.env, pool } = {}) {
  const zeit = timeoutMs || parseInt(env.ROUTEROS_TIMEOUT_MS, 10) || 8000;
  if (!sw.fingerabdruck) {
    throw new RouterosFehler(`RouterOS ${sw.name}: kein gültiger Zertifikats-Fingerabdruck (fingerabdruck) in ROUTEROS_SWITCHES, Gerät wird nicht angesprochen`, { pfad });
  }
  const passwort = sw.passwort != null ? sw.passwort : passwortLesen(sw, env);
  const ziel = { host: sw.host, port: sw.port, fingerabdruck: sw.fingerabdruck, user: sw.user, passwort };
  try {
    return await apissl.restAnfrage(ziel, methode, pfad, body, { timeoutMs: zeit, ...(pool ? { pool } : {}) });
  } catch (e) {
    throw new RouterosFehler(`RouterOS ${sw.name} ${methode} ${pfad}: ${e.message}`,
      { detail: e.detail || null, kategorie: e.kategorie, pfad, art: e.art });
  }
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

// MAC-Liste normalisieren (AA:BB:CC:DD:EE:FF); Ungültiges wirft (fail-closed).
function macListe(macs) {
  const roh = macs == null ? [] : (Array.isArray(macs) ? macs : [macs]);
  const out = [];
  for (const m of roh) {
    if (m == null || m === '') continue;
    const n = String(m).trim().toUpperCase().replace(/-/g, ':');
    if (!/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(n)) throw new RouterosFehler(`MAC "${m}" ungültig`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}
// src-mac-address einer Filterregel -> MAC oder null. RouterOS kann sie als
// «MAC/MASKE» liefern; nur die volle Maske gilt als genau diese MAC.
function regelMac(f) {
  const roh = String((f && f['src-mac-address']) || '').trim().toUpperCase();
  if (!roh) return null;
  const [mac, maske] = roh.split('/');
  if (maske && maske !== 'FF:FF:FF:FF:FF:FF') return '?';
  return mac;
}
const SPERR_KETTEN = ['forward', 'input'];
const sperrKommentar = port => `${KOMMENTAR_PREFIX} MAC-Sperre ${port}`;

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

  // Schreibende Abläufe pro Switch nacheinander: zwei gleichzeitige Aufrufe
  // (Anschluss speichern + Reservierung) würden sonst Soll/Ist gegen einen
  // veralteten Stand rechnen und Filterregeln doppelt oder falsch einreihen.
  const ketten = new Map();
  function seriell(name, fn) {
    const vorher = ketten.get(name) || Promise.resolve();
    const lauf = vorher.catch(() => {}).then(fn);
    const ende = lauf.catch(() => {});
    ketten.set(name, ende);
    ende.then(() => { if (ketten.get(name) === ende) ketten.delete(name); });
    return lauf;
  }

  function istRouterosSwitch(name) {
    return !!name && konfig().some(s => s.name === name);
  }

  // Momentaufnahme: Ethernet, VLAN-Interfaces, Bridges, Bridge-Ports,
  // Bridge-Filter (Reihenfolge wie auf dem Gerät)
  async function lesen(sw) {
    const [eth, vlan, bridges, bports, filter] = await Promise.all([
      get(sw, '/interface/ethernet'), get(sw, '/interface/vlan'),
      get(sw, '/interface/bridge'), get(sw, '/interface/bridge/port'),
      get(sw, '/interface/bridge/filter'),
    ]);
    const bport = name => bports.find(b => b.interface === name && !istWahr(b.dynamic));
    // Netz-Bridges: VLAN-Interface auf dem Uplink -> seine Bridge
    const netze = new Map();
    for (const v of vlan) {
      if (v.interface !== sw.uplink) continue;
      const bp = bport(v.name);
      if (bp) netze.set(Number(v['vlan-id']), bp.bridge);
    }
    return { eth, vlan, bridges, bports, bport, netze, filter };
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

  // Eigene Sperrregeln eines Ports (nur unser Kommentar, keine dynamischen)
  const eigeneSperre = (z, port) => z.filter.filter(f => f.comment === sperrKommentar(port) && !istWahr(f.dynamic));
  // Freigegebene MACs laut Gerät (nur wirksame accept-Regeln), sonst null
  function sperrMacs(z, port) {
    const eigen = eigeneSperre(z, port).filter(f => !istWahr(f.disabled));
    if (!eigen.some(f => f.action === 'drop')) return null;
    return [...new Set(eigen.filter(f => f.action === 'accept').map(regelMac).filter(m => m && m !== '?'))].sort();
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
      mac_sperre: sperrMacs(z, e.name),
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
  // macs (opts.macs): Freigabeliste des Ports (MAC-Sperre, s. oben). Leer =
  // Port offen, eigene Sperrregeln des Ports werden entfernt; ohne VLANs gibt
  // es ohnehin nichts zu sperren.
  async function portVlanSetzen(switchName, port, vlans, opts = {}) {
    const sw = switchFinden(switchName);
    return seriell(sw.name, () => portVlanSetzenJetzt(sw, port, vlans, opts));
  }
  async function portVlanSetzenJetzt(sw, port, vlans, { macs } = {}) {
    if (!port) throw new RouterosFehler('Port fehlt');
    const ziel = vlanListe(vlans);
    const verlangt = macListe(macs); // auch ohne VLANs prüfen (fail-closed)
    const freigabe = ziel.length ? verlangt : [];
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
    const kommentarSperre = sperrKommentar(port);
    const fliste = z.filter.slice(); // lokale Kopie, Reihenfolge wie Gerät
    const behalten = new Set();
    const filterNeu = async body => {
      const r = await api(sw, 'PUT', '/interface/bridge/filter', body);
      if (!r || !r['.id']) throw new RouterosFehler(`RouterOS ${sw.name}: Filterregel ohne .id zurück`);
      return r['.id'];
    };
    const filterWeg = async f => {
      await api(sw, 'DELETE', `/interface/bridge/filter/${id(f)}`);
      const i = fliste.indexOf(f); if (i >= 0) fliste.splice(i, 1);
    };
    // Sperrregeln für ein VLAN-Interface auf Soll bringen (nur hinzufügen;
    // Überzähliges räumt Schritt 3 weg, damit nie eine Lücke entsteht).
    const sperreSetzen = async iface => {
      for (const kette of SPERR_KETTEN) {
        const eigen = fliste.filter(f => f.comment === kommentarSperre && !istWahr(f.dynamic) && !istWahr(f.disabled)
          && f.chain === kette && f['in-interface'] === iface);
        const drop = eigen.find(f => f.action === 'drop' && !regelMac(f));
        const vorDrop = drop ? eigen.slice(0, eigen.indexOf(drop)) : eigen;
        for (const mac of freigabe) {
          const da = vorDrop.find(f => f.action === 'accept' && regelMac(f) === mac && !behalten.has(f['.id']));
          if (da) { behalten.add(da['.id']); continue; }
          // RouterOS 7.22 verlangt beim Anlegen die Maske (nackte MAC: "invalid value for argument src-mac-address")
          const neu = { chain: kette, 'in-interface': iface, 'src-mac-address': `${mac}/FF:FF:FF:FF:FF:FF`, action: 'accept', comment: kommentarSperre };
          const eintrag = { ...neu, '.id': await filterNeu(drop ? { ...neu, 'place-before': drop['.id'] } : neu) };
          fliste.splice(drop ? fliste.indexOf(drop) : fliste.length, 0, eintrag);
          behalten.add(eintrag['.id']);
          schritte.push(`sperre_${iface}_${kette}_${mac}`);
        }
        if (drop) { behalten.add(drop['.id']); continue; }
        const neu = { chain: kette, 'in-interface': iface, action: 'drop', comment: kommentarSperre };
        const dropId = await filterNeu(neu);
        fliste.push({ ...neu, '.id': dropId });
        behalten.add(dropId);
        schritte.push(`sperre_${iface}_${kette}_drop`);
      }
    };
    // Eigene Sperrregeln entfernen, die nicht behalten werden (nur für iface,
    // wenn angegeben). drop zuerst, damit erlaubte Geräte nie kurz gesperrt sind.
    const sperreAufraeumen = async iface => {
      const weg = fliste.filter(f => f.comment === kommentarSperre && !istWahr(f.dynamic) && !behalten.has(f['.id'])
        && (iface == null || f['in-interface'] === iface));
      weg.sort((a, b) => (a.action === 'drop' ? 0 : 1) - (b.action === 'drop' ? 0 : 1));
      for (const f of weg) await filterWeg(f);
      if (weg.length) schritte.push(`sperre_entfernt_${iface || port}_${weg.length}`);
    };

    // 1. eigene VLAN-Interfaces für nicht mehr verlangte Netze entfernen
    // (erst aus der Bridge, dann Sperrregeln, dann das Interface)
    for (const v of vorhanden) {
      if (!istUnser(v) || ziel.includes(Number(v['vlan-id']))) continue;
      for (const bp of z.bports.filter(b => b.interface === v.name && !istWahr(b.dynamic))) {
        await api(sw, 'DELETE', `/interface/bridge/port/${id(bp)}`);
      }
      await sperreAufraeumen(v.name);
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
      // Sperre steht, bevor das Interface (neu) in die Bridge kommt
      if (freigabe.length) await sperreSetzen(name);
      const bp = v && z.bport(name);
      if (!bp) {
        await api(sw, 'PUT', '/interface/bridge/port', { bridge: p.bridge, interface: name, comment: kommentar });
        schritte.push(`bridge_${name}_${p.bridge}`);
      } else if (bp.bridge !== p.bridge) {
        await api(sw, 'PATCH', `/interface/bridge/port/${id(bp)}`, { bridge: p.bridge });
        schritte.push(`bridge_${name}_${p.bridge}`);
      }
    }
    // 3. überzählige eigene Sperrregeln weg (alte MACs, alte Interfaces,
    // Doppelte, falsch eingereihte; ohne MACs alle des Ports)
    await sperreAufraeumen(null);

    const ifaces = plan.map(p => (vorhanden.find(x => Number(x['vlan-id']) === p.vlan) || p).name);
    return {
      ok: true, switch: sw.name, port, vlans: ziel, schritte,
      mac_sperre: { aktiv: freigabe.length > 0, macs: freigabe, interfaces: freigabe.length ? ifaces : [] },
    };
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
  macListe,
};
