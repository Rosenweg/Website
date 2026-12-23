'use strict';
// Was von einem Netz-Antrag (Zeile aus isp_vlan_requests) oder vom Ergebnis einer
// Provisionierung in den Antworten der SCHREIBENDEN Wege den Server verlaesst
// (POST/PUT /api/isp/vlan-requests, POST …/provision): nie das WLAN-Passwort.
// Stattdessen sagt has_wlan_password, ob eines hinterlegt ist (wie in der Liste).
// Lesen kann es der Antragsteller/Mitnutzer ueber die Liste, die Technik ueber
// GET …/wlan-passwort (wird protokolliert) – und nur dort.
const GEHEIM = ['wlan_password'];

function netzAnsicht(zeile) {
  if (!zeile || typeof zeile !== 'object' || Array.isArray(zeile)) return zeile;
  const aus = { ...zeile };
  for (const feld of GEHEIM) delete aus[feld];
  if ('wlan_password' in zeile) aus.has_wlan_password = !!zeile.wlan_password;
  if (aus.provisioning) aus.provisioning = netzAnsicht(aus.provisioning);
  return aus;
}

// Ergebnis einer Provisionierung, eines Abbaus oder eines UniFi-Abgleichs für Bewohner
// (VRF-Wechsel am eigenen Netz, eigenes Netz löschen, MAC am eigenen Anschluss ändern):
// nur, ob es geklappt hat und welcher Schritt nicht. Rohe Fehlertexte von UniFi, Router oder
// Proxmox, Knoten- und Container-Nummern und das Einrichte-Skript sind Sache der Technik –
// die Fehler stehen im Server-Protokoll.
const FEHLER_BEWOHNER = 'Das Einrichten ist fehlgeschlagen — bitte bei der Technik melden';

function provisioningFuerBewohner(p, protokoll = console.error, text = FEHLER_BEWOHNER) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return p;
  const fehler = Array.isArray(p.errors) ? p.errors : [];
  for (const e of fehler) protokoll('[isp-provision]', e && e.step, e && e.error);
  return {
    // der Abbau meldet kein «ok»: dann gilt «ohne Fehler»
    ok: p.ok === undefined ? fehler.length === 0 : p.ok === true,
    // Schritte sind Objekte ({step, ok, …}) oder – beim UniFi-Abgleich – nur Namen
    steps: (Array.isArray(p.steps) ? p.steps : []).map(s => (typeof s === 'string' ? { step: s, ok: true } : { step: s && s.step, ok: !!(s && s.ok) })),
    errors: fehler.map(e => ({ step: e && e.step, error: text })),
  };
}

module.exports = { netzAnsicht, provisioningFuerBewohner, GEHEIM, FEHLER_BEWOHNER };
