// node --test api/test/tv-epg-ersatz.test.js — XMLTV-Aufbau, Ersatzquelle, gespeicherter Stand (lib/tv-epg-ersatz.js)
const test = require('node:test');
const assert = require('node:assert/strict');
const e = require('../lib/tv-epg-ersatz');
const tvEpg = require('../lib/tv-epg');

const M3U = `#EXTM3U
#EXTINF:0 tvg-logo="https://logo/srf1.png" tvg-name="SRF1.ch" group-title="de", SRF 1
udp://@233.50.230.80:5000
#EXTINF:0 tvg-name="DasErste.de" group-title="de", Das Erste
udp://@233.50.230.81:5000
#EXTINF:0 tvg-name="ProSiebenSchweiz.ch" group-title="de", ProSieben Schweiz
udp://@233.50.230.82:5000
#EXTINF:0 tvg-name="Arte.fr" group-title="fr", ARTE
udp://@233.50.230.83:5000
`;

const XMLTV = `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <channel id="Das.Erste.de"><display-name lang="de">Das Erste</display-name></channel>
  <channel id="SRF.1.ch"><display-name>SRF 1</display-name></channel>
  <channel id="P7.CH"><display-name>ProSieben Schweiz</display-name></channel>
  <channel id="Fremd.xx"><display-name>Fremd</display-name></channel>
  <programme start="20261129180000 +0100" stop="20261129190000 +0100" channel="Das.Erste.de">
    <title lang="de">Tagesschau &amp; Wetter</title>
    <sub-title lang="de">Ausgabe &#252;ber 20 Uhr</sub-title>
    <desc lang="de">Nachrichten</desc>
  </programme>
  <programme start="20261129010000 +0000" stop="20261129020000 +0000" channel="Das.Erste.de">
    <title>Alt</title>
  </programme>
  <programme start="20261129200000 +0000" stop="20261129210000 +0000" channel="P7.CH">
    <title>Film</title>
  </programme>
  <programme start="20261129200000 +0000" stop="20261129210000 +0000" channel="Fremd.xx">
    <title>Nicht in der Playlist</title>
  </programme>
  <programme start="20261129200000 +0000" stop="20261129200000 +0000" channel="SRF.1.ch">
    <title>Ohne Dauer</title>
  </programme>
</tv>`;

const AB = Date.parse('2026-11-29T12:00:00Z');

test('xmltvZeitEin rechnet Zeitzonen nach UTC um', () => {
  assert.equal(e.xmltvZeitEin('20261129180000 +0100'), '2026-11-29T17:00:00.000Z');
  assert.equal(e.xmltvZeitEin('20261129180000 -0230'), '2026-11-29T20:30:00.000Z');
  assert.equal(e.xmltvZeitEin('202611291800'), '2026-11-29T18:00:00.000Z');
  assert.equal(e.xmltvZeitEin('kaputt'), null);
});

test('senderAusM3u liest tvg-name, Anzeigename und Logo', () => {
  const s = e.senderAusM3u(M3U);
  assert.equal(s.length, 4);
  assert.deepEqual(s[0], { id: 'SRF1.ch', name: 'SRF 1', logo: 'https://logo/srf1.png' });
  assert.equal(s[1].name, 'Das Erste');
});

test('zeilenAusXmltv ordnet ueber ID oder Anzeigenamen zu und wandelt Text um', () => {
  const { zeilen, sender } = e.zeilenAusXmltv(XMLTV, e.senderAusM3u(M3U), AB);
  assert.equal(sender, 3);   // Das Erste (ID), SRF 1 (ID), ProSieben Schweiz (Name); Fremd nicht
  const titel = zeilen.map(z => `${z.channel.canonical_name}:${z.title}`);
  assert.deepEqual(titel, ['DasErste.de:Tagesschau & Wetter', 'ProSiebenSchweiz.ch:Film']);
  assert.equal(zeilen[0].sub_title, 'Ausgabe über 20 Uhr');
  assert.equal(zeilen[0].timeslot.lower, '2026-11-29T17:00:00.000Z');
  assert.equal(zeilen[0].channel.name, 'Das Erste');
});

test('zeilenAusXmltv ohne passende Sender liefert nichts', () => {
  assert.deepEqual(e.zeilenAusXmltv(XMLTV, [{ id: 'Nix.ch', name: 'Nix' }], AB), { zeilen: [], sender: 0 });
});

test('ergaenzen nimmt Ersatz nur fuer Sender, die bei Init7 fehlen', () => {
  const z = (id, t) => ({ channel: { canonical_name: id }, timeslot: { lower: '2026-11-29T20:00:00Z', upper: '2026-11-29T21:00:00Z' }, title: t });
  const { zeilen, ergaenzt } = e.ergaenzen([z('SRF1.ch', 'Init7')], [z('SRF1.ch', 'Ersatz'), z('DasErste.de', 'Ersatz')]);
  assert.deepEqual(zeilen.map(x => `${x.channel.canonical_name}:${x.title}`), ['SRF1.ch:Init7', 'DasErste.de:Ersatz']);
  assert.equal(ergaenzt, 1);
  assert.equal(e.ergaenzen(null, []).zeilen.length, 0);
});

test('xmlBauen erzeugt XMLTV mit Kanaelen, Escaping und ohne alte Sendungen', () => {
  const zeilen = [
    { channel: { canonical_name: 'A&B.ch', name: 'A & B', logo: 'https://l/a.png' }, timeslot: { lower: '2026-11-29T20:00:00Z', upper: '2026-11-29T21:00:00Z' }, title: '<Krimi>', sub_title: 'Teil "1"', desc: '' },
    { channel: { canonical_name: 'A&B.ch' }, timeslot: { lower: '2026-11-29T01:00:00Z', upper: '2026-11-29T02:00:00Z' }, title: 'Alt' },
  ];
  const { xml, channels, programmes } = e.xmlBauen(zeilen, AB);
  assert.equal(channels, 1);
  assert.equal(programmes, 1);
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<tv generator-info-name="rosenweg-tv">\n/);
  assert.match(xml, /<channel id="A&amp;B.ch"><display-name>A &amp; B<\/display-name><icon src="https:\/\/l\/a.png"\/><\/channel>/);
  assert.match(xml, /<programme start="20261129200000 \+0000" stop="20261129210000 \+0000" channel="A&amp;B.ch"><title>&lt;Krimi&gt;<\/title><sub-title>Teil &quot;1&quot;<\/sub-title><\/programme>/);
  assert.doesNotMatch(xml, /Alt/);
  assert.match(xml, /<\/tv>\n$/);
});

test('schlank behaelt nur die noetigen Felder', () => {
  const r = e.schlank({ id: 9, channel: { canonical_name: 'X', name: 'X', logo: 'l', extra: 1 }, timeslot: { lower: 'a', upper: 'b', bounds: '[)' }, title: 'T', rating: 'x' });
  assert.deepEqual(r, { channel: { canonical_name: 'X', name: 'X', logo: 'l' }, timeslot: { lower: 'a', upper: 'b' }, title: 'T', sub_title: '', desc: '' });
});

test('Stand packen und entpacken ergibt dasselbe XML und denselben Index', async () => {
  const zeilen = e.zeilenAusXmltv(XMLTV, e.senderAusM3u(M3U), AB).zeilen;
  const cache = { xml: e.xmlBauen(zeilen, AB).xml, index: tvEpg.indexBauen(zeilen, AB) };
  const gepackt = await e.standPacken(cache);
  assert.ok(Buffer.isBuffer(gepackt.xml_gz) && Buffer.isBuffer(gepackt.index_gz));
  const zurueck = await e.standEntpacken(gepackt);
  assert.equal(zurueck.xml, cache.xml);
  assert.ok(zurueck.index instanceof Map);
  assert.deepEqual([...zurueck.index], [...cache.index]);
  assert.ok(tvEpg.programm(zurueck.index, 'DasErste.de', AB, AB + 24 * 3600e3).sendungen.length === 1);
});

test('alsText erkennt gzip', async () => {
  const zlib = require('zlib');
  assert.equal(await e.alsText(zlib.gzipSync(Buffer.from('<tv/>'))), '<tv/>');
  assert.equal(await e.alsText(Buffer.from('<tv/>')), '<tv/>');
});

test('dauerSendung fuellt 8 Tage in Stundenbloecken, die laufende Sendung ist im XMLTV', () => {
  const jetzt = Date.parse('2026-11-29T13:30:00Z');
  const ab = jetzt - 3 * 3600e3;
  const z = e.dauerSendung({ id: 'RosenwegInfo.ch', name: 'Rosenweg Info', titel: 'Rosenweg Info', text: 'Hinweise' }, ab);
  assert.equal(z[0].timeslot.lower, '2026-11-29T11:00:00.000Z');
  assert.equal(z[0].timeslot.upper, '2026-11-29T12:00:00.000Z');
  assert.equal(z.length, 8 * 24);
  assert.ok(z.every((x, i) => i === 0 || x.timeslot.lower === z[i - 1].timeslot.upper));
  assert.equal(e.xmlBauen(z, ab).programmes, z.length);
  assert.match(e.xmlBauen(z, ab).xml, /start="20261129130000 \+0000"/);
  const jn = tvEpg.jetztUndDanach(tvEpg.indexBauen(z, ab), jetzt);
  assert.equal(jn['RosenwegInfo.ch'].jetzt.start, '2026-11-29T13:00:00.000Z');
  assert.equal(jn['RosenwegInfo.ch'].danach.titel, 'Rosenweg Info');
});
