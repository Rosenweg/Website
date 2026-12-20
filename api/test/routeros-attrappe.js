// Attrappe eines RouterOS-Geräts mit API über TLS (api-ssl) für die Tests von
// lib/routeros-apissl.js, lib/routeros.js und lib/routeros-konten.js.
// Spricht das RouterOS-API-Protokoll (Wortlängen, Sätze, Tags, /login,
// print/add/set/remove, !re/!done/!trap/!empty/!fatal) und hält die Menüs im
// Speicher. Keine echten Geräte.
//
// Das TLS-Zertifikat wird zur Laufzeit mit openssl erzeugt (nur Test, liegt
// nur im Temp-Ordner). Ohne openssl werden die Tests übersprungen.
'use strict';

const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { satzKodieren, SatzLeser, antwortLesen } = require('../lib/routeros-apissl');

let zertCache;
// { key, cert, fingerabdruck (wie Node: AB:CD:...) } oder null ohne openssl
function testZertifikat() {
  if (zertCache !== undefined) return zertCache;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ros-attrappe-'));
    const key = path.join(dir, 'nur-test.key');
    const cert = path.join(dir, 'nur-test.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=routeros-attrappe-nur-test',
      '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
    const c = fs.readFileSync(cert);
    zertCache = { key: fs.readFileSync(key), cert: c, fingerabdruck: new crypto.X509Certificate(c).fingerprint256 };
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    zertCache = null;
  }
  return zertCache;
}
const ohneOpenssl = () => (testZertifikat() ? false : 'openssl fehlt, kein Test-Zertifikat');

// menues: { '/interface/vlan': [ {...} ] }, einzel: { '/system/resource': {...} }
// konten: { name: passwort }; hakenAdd(menue, attr) -> Fehlermeldung oder null
// stumm: Menüs, deren print nie beantwortet wird (Zeitlimit-Test)
function starteAttrappe({ menues = {}, einzel = {}, konten = { 'rosenweg-api': 'geheim' }, hakenAdd = null, stumm = ['/langsam'], leerAntwort = true } = {}) {
  const z = { menues, einzel, log: [], logins: [], bytes: 0, verbindungen: 0, naechsteId: 100 };
  const sockets = new Set();
  const zert = testZertifikat();
  const server = tls.createServer({ key: zert.key, cert: zert.cert }, socket => {
    z.verbindungen++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let angemeldet = false;
    const leser = new SatzLeser();
    const senden = (woerter, tag) => socket.write(satzKodieren(tag != null ? [...woerter, `.tag=${tag}`] : woerter));
    const trap = (tag, message, category) => {
      senden(['!trap', ...(category != null ? [`=category=${category}`] : []), `=message=${message}`], tag);
      senden(['!done'], tag);
    };
    socket.on('data', chunk => {
      z.bytes += chunk.length;
      for (const s of leser.futtern(chunk)) {
        const [befehl] = s;
        const { attr, tag } = antwortLesen(s);
        const abfragen = s.filter(w => w.startsWith('?')).map(w => { const i = w.indexOf('=', 1); return [w.slice(1, i), w.slice(i + 1)]; });
        if (befehl === '/login') {
          z.logins.push({ ...attr });
          if (konten[attr.name] !== undefined && konten[attr.name] === attr.password) { angemeldet = true; senden(['!done'], tag); }
          else trap(tag, 'invalid user name or password (6)');
          continue;
        }
        if (!angemeldet) { senden(['!fatal', 'not logged in']); socket.end(); return; }
        z.log.push({ befehl, attr: { ...attr }, abfragen, tag });
        const i = befehl.lastIndexOf('/');
        const menue = befehl.slice(0, i);
        const art = befehl.slice(i + 1);
        if (art === 'print' && stumm.includes(menue)) continue; // nie antworten
        if (art === 'print' && einzel[menue]) { senden(['!re', ...Object.entries(einzel[menue]).map(([k, v]) => `=${k}=${v}`)], tag); senden(['!done'], tag); continue; }
        const arr = menues[menue];
        if (!arr) { trap(tag, `no such command or directory (${menue.split('/').pop()})`, 0); continue; }
        if (art === 'print') {
          const props = attr['.proplist'] ? attr['.proplist'].split(',') : null;
          const treffer = arr.filter(x => abfragen.every(([k, v]) => String(x[k]) === v));
          for (const x of treffer) {
            const felder = Object.entries(x).filter(([k]) => !props || props.includes(k));
            senden(['!re', ...felder.map(([k, v]) => `=${k}=${v}`)], tag);
          }
          if (!treffer.length && leerAntwort) senden(['!empty'], tag);
          senden(['!done'], tag);
        } else if (art === 'add') {
          const fehler = hakenAdd && hakenAdd(menue, attr);
          if (fehler) { trap(tag, fehler); continue; }
          const { 'place-before': vor, ...rest } = attr;
          const neu = { '.id': '*' + (z.naechsteId++).toString(16).toUpperCase(), ...rest };
          if (vor != null) {
            const j = arr.findIndex(x => x['.id'] === vor);
            if (j < 0) { trap(tag, 'no such item'); continue; }
            arr.splice(j, 0, neu);
          } else arr.push(neu);
          senden(['!done', `=ret=${neu['.id']}`], tag);
        } else if (art === 'set' || art === 'remove') {
          const j = arr.findIndex(x => x['.id'] === attr['.id']);
          if (j < 0) { trap(tag, 'no such item', 1); continue; }
          if (art === 'set') { const { '.id': _weg, ...rest } = attr; Object.assign(arr[j], rest); } else arr.splice(j, 1);
          senden(['!done'], tag);
        } else trap(tag, `no such command (${art})`, 0);
      }
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    server, z, port: server.address().port, fingerabdruck: zert.fingerabdruck,
    schliessenVerbindungen: () => { for (const s of sockets) s.destroy(); },
    schliessen: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  })));
}

module.exports = { testZertifikat, ohneOpenssl, starteAttrappe };
