// Automatische Firewall-Freigabe fuer die Technik (Entscheid Stefan 15.12.2026).
//
// Die Haeuser erreichen in der Kooperation nur noch die «Hausdienste» (Edge, Mail,
// CUPS, Asterisk, MQTT, Fileserver). Wer in der Authentik-Gruppe «technik» ist,
// bekommt dauerhaft Zugriff auf die ganze Kooperation, und zwar fuer ALLE Adressen
// seiner Anschluesse (auch Client-Router, also die ganze Wohnung dahinter).
//
// Kette: users.groups_json (technik) -> personen (E-Mail) -> wohnungen_kontakte ->
// isp_subscribers (aktiv) -> fixed_ip, isp_adress_reservierungen (IPv4 + MAC),
// isp_ipv6_praefixe (/60 der Client-Router). IPv6 der reservierten Geraete kommt
// zusaetzlich aus der UniFi-Sicht (SLAAC wechselt, deshalb regelmaessig).
//
// Der Job pflegt nur die beiden UDM-Gruppen «Technik IPv4» und «Technik IPv6»
// (rest/firewallgroup). Die Regeln «Rosenweg N → Kooperation (Technik)» je Haus-Zone
// verweisen darauf und werden nicht vom Job angefasst.
//
// Schutz: schrumpft die IPv4-Gruppe auf leer oder um mehr als die Haelfte, wird nichts
// geschrieben und die Technik bekommt eine Meldung. Sonst saegt ein Datenfehler
// (Authentik nicht erreichbar, Kontakt geloescht) allen den Ast ab.
'use strict';

const net = require('net');
const { wohntSql } = require('./isp-zugang');

const GRUPPE_V4 = 'Technik IPv4';
const GRUPPE_V6 = 'Technik IPv6';

// Nur aktive Konten mit genau der Gruppe «technik». Wohnen wie ueberall im ISP
// (lib/isp-zugang.js wohntSql): nicht archiviert, schon gueltig, Mieter/Bewohner oder
// Eigentuemer nur bei bewohnt_von = eigentuemer; Verwalter nie. Geloeschte Wohnungen
// und Kontakte (deleted_at) zaehlen nicht.
const SQL_TECHNIK = `
  SELECT DISTINCT host(s.fixed_ip) AS fix, host(a.ip) AS ip, LOWER(a.mac) AS mac, COALESCE(a.allgemein, FALSE) AS allgemein, s.vlan, x.praefix::text AS praefix6
    FROM users u
    JOIN personen p ON LOWER(p.email) = LOWER(u.email)
    JOIN wohnungen_kontakte k ON k.person_id = p.id AND k.deleted_at IS NULL
    JOIN wohnungen w ON w.id = k.wohnung_id AND w.deleted_at IS NULL
    JOIN isp_subscribers s ON s.wohnung_id = w.id AND s.status = 'aktiv'
    -- Geraete an ALLGEMEINEN Ports (Keller, Zivilschutz) zaehlen nie: an einer offenen Dose
    -- kann jeder die MAC nachahmen und erbte sonst den Technik-Zugriff.
    LEFT JOIN isp_adress_reservierungen a ON a.subscriber_id = s.id AND a.allgemein IS NOT TRUE
    LEFT JOIN isp_ipv6_praefixe x ON x.subscriber_id = s.id
   WHERE u.active IS TRUE
     AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(
                   CASE WHEN jsonb_typeof(u.groups_json::jsonb) = 'array' THEN u.groups_json::jsonb ELSE '[]'::jsonb END) g
                  WHERE LOWER(g) = 'technik')
     AND ${wohntSql('k', 'w')}
     -- strenger als wohntSql, weil es um Admin-Zugriff geht: Eigentuemer nur bei
     -- ausdruecklich bewohnt_von = 'eigentuemer' UND ohne aktuellen Mieter/Bewohner.
     AND (k.rolle <> 'eigentuemer'
          OR (w.bewohnt_von = 'eigentuemer'
              AND NOT EXISTS (SELECT 1 FROM wohnungen_kontakte m
                               WHERE m.wohnung_id = k.wohnung_id AND m.id <> k.id
                                 AND m.rolle IN ('mieter', 'bewohner')
                                 AND m.archiviert_am IS NULL AND m.deleted_at IS NULL)))`;

const istV4 = (a) => net.isIPv4(String(a || ''));
// Nur globale IPv6 (2000::/3): link-local und ULA haben in Firewall-Gruppen nichts verloren.
const istGlobalV6 = (a) => {
  const s = String(a || '').toLowerCase().split('/')[0];
  return net.isIPv6(s) && /^[23]/.test(s);
};
const sortiert = (liste) => [...new Set(liste)].sort();

// Zeilen aus SQL_TECHNIK + UniFi-Clients -> Soll-Inhalt der beiden Gruppen.
function sollAdressen(zeilen, clients = []) {
  const v4 = [];
  const v6 = [];
  const macVlan = new Map();   // reservierte MAC -> VLAN ihres Anschlusses
  for (const z of zeilen || []) {
    if (istV4(z.fix)) v4.push(z.fix);
    // Zweite Sicherung neben dem JOIN: eine Reservierung an einem allgemeinen Port bringt
    // weder ihre Adresse noch ihre MAC (IPv6 aus UniFi) in die Technik-Gruppen.
    const allgemein = z.allgemein === true;
    if (!allgemein && istV4(z.ip)) v4.push(z.ip);
    if (!allgemein && z.mac && Number.isInteger(Number(z.vlan)) && z.vlan !== null) macVlan.set(String(z.mac).toLowerCase(), Number(z.vlan));
    if (z.praefix6 && istGlobalV6(z.praefix6)) v6.push(z.praefix6);
  }
  for (const c of clients || []) {
    // Bewusst nur die MAC (Stefan 15.12.2026): eine Pflicht «auch die reservierte IPv4»
    // schuetzt nicht, denn die Reservierung vergibt die IPv4 selbst nach MAC (wer die
    // MAC faelscht, bekommt sie per DHCP mit). Sie sperrte nur IPv6-only-Geraete und
    // Geraete mit abweichender IPv4 aus. Hinter dem MikroTik r9-wohnungen sieht UniFi
    // keinen Anschluss-Port, eine Port-Bindung ist darum nicht pruefbar. Gebunden wird
    // stattdessen an das VLAN des Anschlusses: eine gefaelschte MAC in einem anderen
    // Haus/Netz zaehlt nicht. Anschluss ohne VLAN -> keine IPv6 aus der UniFi-Sicht.
    const vlan = c && macVlan.get(String(c.mac || '').toLowerCase());
    if (vlan === undefined || Number(c.vlan) !== vlan) continue;
    for (const a of c.ipv6_addresses || []) if (istGlobalV6(a)) v6.push(String(a).toLowerCase());
  }
  return { v4: sortiert(v4), v6: sortiert(v6) };
}

// Darf die neue IPv4-Liste geschrieben werden? Leer oder mehr als halbiert = nein.
function schrumpfOk(alt, neu) {
  if (!neu.length) return { ok: false, grund: 'keine einzige IPv4-Adresse mehr' };
  if (alt.length >= 2 && neu.length * 2 < alt.length) {
    return { ok: false, grund: `IPv4 würde von ${alt.length} auf ${neu.length} Adressen schrumpfen` };
  }
  return { ok: true };
}

const gleich = (a, b) => sortiert(a).join(',') === sortiert(b).join(',');

// deps: { pool, unifiGet(path), unifiCall(method, path, body), melden(text), log }
async function abgleichen(deps) {
  const { pool, unifiGet, unifiCall, melden = async () => {}, log = console } = deps;
  const zeilen = (await pool.query(SQL_TECHNIK)).rows;
  const clients = (await unifiGet('stat/sta')).data || [];
  const soll = sollAdressen(zeilen, clients);

  const gruppen = (await unifiGet('rest/firewallgroup')).data || [];
  const g4 = gruppen.find(g => g.name === GRUPPE_V4);
  const g6 = gruppen.find(g => g.name === GRUPPE_V6);
  const ergebnis = { soll, geaendert: [], angelegt: [] };

  if (g4) {
    const pruef = schrumpfOk(g4.group_members || [], soll.v4);
    if (!pruef.ok) {
      ergebnis.gestoppt = pruef.grund;
      log.warn(`[technik-freigabe] gestoppt: ${pruef.grund}`);
      await melden(`⚠️ Technik-Freigabe (UDM): nichts geändert, ${pruef.grund}. Bitte Gruppe Technik und Reservierungen prüfen.`);
      return ergebnis;
    }
  } else if (!soll.v4.length) {
    ergebnis.gestoppt = 'keine einzige IPv4-Adresse';
    return ergebnis;
  }

  for (const [name, typ, gruppe, mitglieder] of [
    [GRUPPE_V4, 'address-group', g4, soll.v4],
    [GRUPPE_V6, 'ipv6-address-group', g6, soll.v6],
  ]) {
    if (!gruppe) {
      await unifiCall('POST', 'rest/firewallgroup', { name, group_type: typ, group_members: mitglieder });
      ergebnis.angelegt.push(name);
    } else if (!gleich(gruppe.group_members || [], mitglieder)) {
      await unifiCall('PUT', `rest/firewallgroup/${gruppe._id}`, { ...gruppe, group_members: mitglieder });
      ergebnis.geaendert.push(name);
    }
  }
  if (ergebnis.geaendert.length || ergebnis.angelegt.length) {
    log.log(`[technik-freigabe] IPv4 ${soll.v4.join(' ')} | IPv6 ${soll.v6.length} Adressen`);
  }
  return ergebnis;
}

module.exports = { GRUPPE_V4, GRUPPE_V6, SQL_TECHNIK, sollAdressen, schrumpfOk, abgleichen };
