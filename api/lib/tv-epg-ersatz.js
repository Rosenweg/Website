// SPDX-License-Identifier: GPL-3.0-or-later
// XMLTV fuer /api/tv/epg.xml: Aufbau aus Zeilen, zweite Quelle als Ersatz und
// gespeicherter letzter Stand. Reine Funktionen; die Abrufe macht server.js.
//
// Eine Zeile hat die Form der Init7-EPG-API (schlank):
//   { channel: { canonical_name, name, logo }, timeslot: { lower, upper }, title, sub_title, desc }
// canonical_name = tvg-name der Playlist. Zeilen aus der Ersatzquelle werden auf
// diese Form und diese Sender-IDs gebracht, damit XMLTV und der JSON-Index
// (lib/tv-epg.js) denselben Weg gehen.
'use strict';

const zlib = require('zlib');
const { promisify } = require('util');
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/** Vergleichsschluessel: nur Kleinbuchstaben und Ziffern ("Das.Erste.de" = "DasErste.de"). */
const normal = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');

function xmlEsc(s) {
  return String(s == null ? '' : s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
}

function xmlText(s) {
  return String(s == null ? '' : s).replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|apos|quot);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'amp') return '&';
    if (k === 'apos') return "'";
    if (k === 'quot') return '"';
    const n = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });
}

function xmltvZeitAus(iso) {
  const d = new Date(iso); const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0000`;
}

/** XMLTV-Zeit "20261129030000 +0100" -> ISO (UTC); null, wenn unbrauchbar. */
function xmltvZeitEin(t) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-])?(\d{2})?(\d{2})?/.exec(String(t || '').trim());
  if (!m) return null;
  let ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  if (m[7] && m[8]) ms -= (m[7] === '-' ? -1 : 1) * ((+m[8]) * 60 + (+(m[9] || 0))) * 60000;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Sender der Playlist: [{ id: tvg-name, name, logo }]. */
function senderAusM3u(m3u) {
  const aus = [];
  for (const z of String(m3u || '').split(/\r?\n/)) {
    if (!z.startsWith('#EXTINF')) continue;
    const id = (/tvg-name="([^"]+)"/.exec(z) || [])[1];
    if (!id) continue;
    const logo = (/tvg-logo="([^"]*)"/.exec(z) || [])[1] || '';
    const komma = z.lastIndexOf(',');
    aus.push({ id, name: komma >= 0 ? z.slice(komma + 1).trim() : id, logo });
  }
  return aus;
}

/**
 * Ersatz-XMLTV -> Zeilen fuer die Sender der Playlist. Zuordnung zuerst ueber die
 * Sender-ID, sonst ueber den Anzeigenamen (je ohne Punkte, Gross/klein, Leerzeichen).
 * Liefert { zeilen, sender: Anzahl zugeordneter Sender }.
 */
function zeilenAusXmltv(xml, sender, ab = 0) {
  xml = String(xml || '');
  const proId = new Map(), proName = new Map();
  for (const s of sender) {
    if (!proId.has(normal(s.id))) proId.set(normal(s.id), s);
    if (s.name && !proName.has(normal(s.name))) proName.set(normal(s.name), s);
  }
  const ziel = new Map();   // Ersatz-ID -> Sender der Playlist
  const vergeben = new Set();
  const kanalRe = /<channel\s+id="([^"]*)"[^>]*>([\s\S]*?)<\/channel>/g;
  let m;
  const kandidaten = [];
  while ((m = kanalRe.exec(xml))) {
    const eid = xmlText(m[1]);
    const namen = [...m[2].matchAll(/<display-name[^>]*>([^<]*)</g)].map(x => xmlText(x[1]));
    kandidaten.push({ eid, namen });
  }
  // erst alle ID-Treffer, dann Namen, damit ein Name keinen ID-Treffer verdraengt
  for (const k of kandidaten) {
    const s = proId.get(normal(k.eid));
    if (s && !vergeben.has(s.id)) { ziel.set(k.eid, s); vergeben.add(s.id); }
  }
  for (const k of kandidaten) {
    if (ziel.has(k.eid)) continue;
    for (const n of k.namen) {
      const s = proName.get(normal(n));
      if (s && !vergeben.has(s.id)) { ziel.set(k.eid, s); vergeben.add(s.id); break; }
    }
  }
  const zeilen = [];
  if (!ziel.size) return { zeilen, sender: 0 };
  const progRe = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
  const attr = (a, n) => { const x = new RegExp(`\\b${n}="([^"]*)"`).exec(a); return x ? xmlText(x[1]) : ''; };
  const feld = (b, n) => { const x = new RegExp(`<${n}\\b[^>]*>([\\s\\S]*?)</${n}>`).exec(b); return x ? xmlText(x[1]).trim() : ''; };
  while ((m = progRe.exec(xml))) {
    const s = ziel.get(attr(m[1], 'channel'));
    if (!s) continue;
    const lower = xmltvZeitEin(attr(m[1], 'start'));
    const upper = xmltvZeitEin(attr(m[1], 'stop'));
    if (!lower || !upper || upper <= lower) continue;
    if (Date.parse(lower) < ab) continue;
    zeilen.push({
      channel: { canonical_name: s.id, name: s.name || s.id, logo: s.logo || '' },
      timeslot: { lower, upper },
      title: feld(m[2], 'title'), sub_title: feld(m[2], 'sub-title'), desc: feld(m[2], 'desc'),
    });
  }
  return { zeilen, sender: ziel.size };
}

/** Init7-Zeilen behalten; Ersatz nur fuer Sender, die bei Init7 ganz fehlen. */
function ergaenzen(haupt, ersatz) {
  const da = new Set();
  for (const r of haupt || []) { const id = r && r.channel && r.channel.canonical_name; if (id) da.add(id); }
  const zusatz = (ersatz || []).filter(r => r && r.channel && !da.has(r.channel.canonical_name));
  return { zeilen: (haupt || []).concat(zusatz), ergaenzt: new Set(zusatz.map(r => r.channel.canonical_name)).size };
}

/** XMLTV aus Zeilen. Zeilen mit Start vor `ab` fallen weg (wie bisher in server.js). */
function xmlBauen(zeilen, ab = 0) {
  const channels = new Map();
  const teile = [];
  let programmes = 0;
  for (const r of zeilen || []) {
    const ch = r && r.channel; const id = ch && ch.canonical_name;
    if (!id || !r.timeslot || new Date(r.timeslot.lower).getTime() < ab) continue;
    if (!channels.has(id)) channels.set(id, { name: ch.name || id, logo: ch.logo || '' });
    let p = `  <programme start="${xmltvZeitAus(r.timeslot.lower)}" stop="${xmltvZeitAus(r.timeslot.upper)}" channel="${xmlEsc(id)}">`;
    p += `<title>${xmlEsc(r.title)}</title>`;
    if (r.sub_title) p += `<sub-title>${xmlEsc(r.sub_title)}</sub-title>`;
    if (r.desc) p += `<desc>${xmlEsc(r.desc)}</desc>`;
    p += `</programme>\n`;
    teile.push(p);
    programmes++;
  }
  let kopf = '<?xml version="1.0" encoding="UTF-8"?>\n<tv generator-info-name="rosenweg-tv">\n';
  for (const [id, c] of channels) {
    kopf += `  <channel id="${xmlEsc(id)}"><display-name>${xmlEsc(c.name)}</display-name>${c.logo ? `<icon src="${xmlEsc(c.logo)}"/>` : ''}</channel>\n`;
  }
  return { xml: kopf + teile.join('') + '</tv>\n', channels: channels.size, programmes };
}

/**
 * Eigener Sender ohne Programm (z.B. Display-Kanal "Rosenweg Info"): eine durchgehende
 * Sendung in Bloecken zu `stunden`, ab dem ersten Blockbeginn nicht vor `ab`, fuer `tage`.
 * Bei `ab` = jetzt - 3 h und 1-h-Bloecken ist die laufende Sendung immer dabei
 * (xmlBauen laesst Sendungen mit Start vor `ab` weg).
 */
function dauerSendung({ id, name, logo, titel, text }, ab, tage = 8, stunden = 1) {
  const H = 3600 * 1000;
  const block = stunden * H;
  const zeilen = [];
  let s = Math.ceil(ab / block) * block;
  const ende = ab + tage * 24 * H;
  while (s < ende) {
    zeilen.push({
      channel: { canonical_name: id, name: name || id, logo: logo || '' },
      timeslot: { lower: new Date(s).toISOString(), upper: new Date(s + block).toISOString() },
      title: titel || name || id, sub_title: '', desc: text || '',
    });
    s += block;
  }
  return zeilen;
}

/** Nur die Felder, die XMLTV und Index brauchen (Init7 liefert mehr). */
function schlank(r) {
  const ch = r.channel || {};
  return {
    channel: { canonical_name: ch.canonical_name, name: ch.name || '', logo: ch.logo || '' },
    timeslot: { lower: r.timeslot.lower, upper: r.timeslot.upper },
    title: r.title || '', sub_title: r.sub_title || '', desc: r.desc || '',
  };
}

/** Rohdaten (gzip oder Klartext) -> Text. */
async function alsText(buf) {
  const b = Buffer.from(buf);
  return (b[0] === 0x1f && b[1] === 0x8b ? await gunzip(b) : b).toString('utf8');
}

/** Stand fuer die Datenbank: XMLTV und Index (Map) je gzip. */
async function standPacken(cache) {
  return {
    xml_gz: await gzip(Buffer.from(cache.xml, 'utf8')),
    index_gz: await gzip(Buffer.from(JSON.stringify([...cache.index]), 'utf8')),
  };
}

async function standEntpacken(zeile) {
  return {
    xml: (await gunzip(zeile.xml_gz)).toString('utf8'),
    index: new Map(JSON.parse((await gunzip(zeile.index_gz)).toString('utf8'))),
  };
}

module.exports = {
  normal, xmltvZeitEin, senderAusM3u, zeilenAusXmltv, ergaenzen, xmlBauen, schlank, dauerSendung,
  alsText, standPacken, standEntpacken,
};
