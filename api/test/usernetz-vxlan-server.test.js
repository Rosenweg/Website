// node --test api/test/usernetz-vxlan-server.test.js
// Usernetze mit VXLAN in der Kern-API (api/server.js) und im Formular
// (js/vxlan-formular.js): Rechte, Zustimmungen, Schema. Am Quelltext geprüft,
// weil die Wege eine Datenbank brauchen (Postgres ist hier nicht verfügbar).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const lies = rel => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
const server = lies('api/server.js');
const formular = lies('js/vxlan-formular.js');
const route = (methode, pfad) => {
  const i = server.indexOf(`app.${methode}('${pfad}'`);
  assert.ok(i >= 0, `${methode} ${pfad} fehlt`);
  const j = server.indexOf('\napp.', i + 10);
  return server.slice(i, j < 0 ? undefined : j);
};
const funktion = name => {
  const i = server.indexOf(`async function ${name}(`);
  assert.ok(i >= 0, `${name} fehlt`);
  const j = server.indexOf('\n}\n', i);
  return server.slice(i, j + 2);
};

test('Eine Wohnung ist eine Partei: nur Bewohner (wohntSql) handeln für sie, kein Eigentümer von aussen', () => {
  // getUserVlanOptions ohne alleKontakte = ispZugang.wohntSql
  assert.match(funktion('vxlanMeineWohnungen'), /getUserVlanOptions\(req\.user\.email\)\)/);
  assert.doesNotMatch(funktion('vxlanMeineWohnungen'), /alleKontakte/);
  assert.match(funktion('getUserVlanOptions'), /alleKontakte \? 'wk\.archiviert_am IS NULL' : ispZugang\.wohntSql\('wk', 'w'\)/);
  // Netze setzen: Bewohner der Wohnung (vxlanRolle) oder Technik; alle Netze der Wohnung
  assert.match(route('put', '/api/isp/vxlans/:id/netze'), /!rolle\.admin && !rolle\.wohnungen\.includes\(wid\)/);
  assert.match(funktion('vxlanEigeneNetze'), /WHERE v\.wohnung_id = \$1/);
  // Besitz annehmen nur als Bewohner; eine Einladung nimmt auch die Technik im ISP-Admin
  // fuer die Wohnung an, dann mit Vermerk (Entscheid Stefan 01.01.2027)
  for (const [m, p] of [['post', '/api/isp/vxlans/:id/annehmen'], ['post', '/api/isp/vxlans/:id/besitz/annehmen']]) {
    assert.match(route(m, p), /\(await vxlanMeineWohnungen\(req\)\)\.includes\(wid\)/, p);
    assert.doesNotMatch(route(m, p), /vrfWohnungErlaubt/, p);
  }
  const einl = route('post', '/api/isp/vxlans/:id/annehmen');
  assert.match(einl, /const technik = vxlanAlsTechnik\(req\)/);
  assert.match(einl, /if \(!technik && !\(await vxlanMeineWohnungen\(req\)\)\.includes\(wid\)\)/);
  assert.match(einl, /if \(technik\) await vxlanVermerk\(c, \{ vxlanId: id, wohnungId: wid/);
  assert.doesNotMatch(route('post', '/api/isp/vxlans/:id/besitz/annehmen'), /vxlanAlsTechnik/);
  const ent = route('post', '/api/isp/vxlans/:id/gegenstellen/entscheid');
  assert.match(ent, /const meine = technik \? \[\] : await vxlanMeineWohnungen\(req\)/);
  assert.match(ent, /usernetzVxlan\.entscheidFehler\(g, \{ meine, admin: ispIsAdmin\(req\), alsTechnik: technik \}\)/);
});

test('Punkt 3: Technik nur ausdrücklich im ISP-Admin (als_technik), nie still aus «Mein Zugang»', () => {
  assert.match(server, /function vxlanAlsTechnik\(req\) \{ return usernetzVxlan\.alsTechnik\(ispIsAdmin\(req\), req\.body, req\.query\); \}/);
  // vxlanRolle: Technik nur mit diesem Weg (Vorgabe), nicht mit ispIsAdmin allein
  const rolle = funktion('vxlanRolle');
  assert.match(rolle, /technik = vxlanAlsTechnik\(req\)/);
  assert.doesNotMatch(rolle, /if \(ispIsAdmin\(req\)\)/);
  // Planen: technik nur durchgereicht, nie aus ispIsAdmin
  assert.doesNotMatch(funktion('vxlanPlanen'), /technik: ispIsAdmin/);
  // Ändernde Wege lesen den Technik-Weg ausdrücklich
  for (const [m, p] of [['post', '/api/isp/vxlans'], ['put', '/api/isp/vxlans/:id'], ['post', '/api/isp/vxlans/:id/gegenstellen/entscheid'],
    ['put', '/api/isp/vxlans/:id/netze'], ['post', '/api/isp/vxlans/:id/einladungen'], ['delete', '/api/isp/vxlans/:id/wohnungen/:wid'],
    ['put', '/api/isp/vxlans/:id/besitz'], ['delete', '/api/isp/vxlans/:id']]) {
    assert.match(route(m, p), /const technik = vxlanAlsTechnik\(req\)/, `${m} ${p}`);
  }
  // Formular: als_technik nur im ISP-Admin (admin: true), «Mein Zugang» ohne
  assert.match(formular, /const alsTechnik = \(\) => !!\(\(f && f\.admin\) \|\| zustand\.admin\)/);
  assert.match(formular, /\.\.\.\(alsTechnik\(\) \? \{ als_technik: true \} : \{\}\)/);
  assert.doesNotMatch(formular, /method: 'DELETE' \}|method: 'POST' \}/, 'alle Aufrufe über json()');
  assert.match(lies('isp-mein-zugang.html'), /RosenwegVxlan\.liste\(document\.getElementById\('vx-liste'\), \{ wohnungen: vxWohnungen \}\)/);
});

test('Punkt 3: Technik handelt für eine Wohnung mit Vermerk, den die Wohnung sieht', () => {
  assert.match(server, /CREATE TABLE IF NOT EXISTS isp_vxlan_vermerke \(/);
  assert.match(funktion('vxlanLaden'), /FROM isp_vxlan_vermerke m/);
  assert.match(server, /vermerke: \(x\.vermerke \|\| \[\]\)\.filter\(v => rolle\.admin \|\| rolle\.wohnungen\.includes\(Number\(v\.wohnung_id\)\)\)/);
  assert.match(funktion('vxlanZuordnungSetzen'), /technik && vxlanVermerk\(db, \{ vxlanId: x\.id, wohnungId, antragId: n\.id/);
  assert.match(funktion('vxlanAendern'), /vxlanFreigabeVermerke\(client, x\.id, plan\.gegenstellen/);
  assert.match(route('post', '/api/isp/vxlans/:id/gegenstellen/entscheid'), /if \(technik && g\.zustimmung_wohnung_id\) \{\n\s+await vxlanVermerk/);
  assert.match(route('post', '/api/isp/vxlans'), /if \(technik && !besitzTechnik\) await vxlanVermerk/);
  assert.match(formular, /Von der Technik für/);
  assert.match(formular, /Netze herausnehmen und Zustimmungen zurückziehen geht jederzeit selbst/);
});

test('Punkt 1: ändernde Wege sperren das VXLAN und lesen in der Transaktion neu', () => {
  assert.match(server, /function vxlanSperren\(id, fn\) \{ return usernetzVxlan\.sperren\(pool, id, vxlanLaden, fn\); \}/);
  for (const [m, p] of [['put', '/api/isp/vxlans/:id/netze'], ['post', '/api/isp/vxlans/:id/gegenstellen/entscheid'], ['post', '/api/isp/vxlans/:id/einladungen'],
    ['post', '/api/isp/vxlans/:id/annehmen'], ['delete', '/api/isp/vxlans/:id/wohnungen/:wid'], ['put', '/api/isp/vxlans/:id/besitz'],
    ['post', '/api/isp/vxlans/:id/besitz/annehmen'], ['post', '/api/isp/vxlans/:id/besitz/ablehnen'], ['delete', '/api/isp/vxlans/:id'],
    ['post', '/api/isp/vxlans/:id/aenderungen/:aid'], ['delete', '/api/isp/vxlans/:id/aenderungen/:aid']]) {
    assert.match(route(m, p), /vxlanSperren\(id,|vxlanAendern\(id,/, `${m} ${p}`);
  }
  assert.match(funktion('vxlanAendern'), /const r = await vxlanSperren\(id, async \(client, x\) => \{/);
  // Netze: in der Transaktion des gesperrten VXLANs, nicht in einer eigenen
  assert.doesNotMatch(funktion('vxlanZuordnungSetzen'), /pool\.connect|BEGIN/);
});

test('Punkt 2: Besitzwechsel und Austritt setzen Zustimmungen der Gegenstellen', () => {
  assert.match(funktion('vxlanTechnikUebernimmt'), /usernetzVxlan\.besitzwechselGegenstellen\(gegenstellen, \{ alteWohnungId: alte \}\)/);
  assert.match(route('post', '/api/isp/vxlans/:id/besitz/annehmen'), /usernetzVxlan\.besitzwechselGegenstellen\(x\.gegenstellen, \{ alteWohnungId: alte, neueWohnungId: wid \}\)/);
  assert.match(route('delete', '/api/isp/vxlans/:id/wohnungen/:wid'), /usernetzVxlan\.austrittGegenstellen\(x\.gegenstellen, wid\)/);
});

test('Punkt 4: Löschen oder neuer Hausblock einer Wohnung löst den Abgleich ihrer VXLANs aus', () => {
  const del = route('delete', '/api/wohnungen/:stweg/:id');
  assert.ok(del.indexOf('vxlanVonWohnung(') < del.indexOf('DELETE FROM wohnungen'), 'betroffene VXLANs vor dem Löschen sammeln');
  assert.ok(del.indexOf('vxlanAbgleichNachWohnung(vxlans') > del.indexOf('DELETE FROM wohnungen'));
  assert.match(route('put', '/api/wohnungen/:stweg/:id'), /\.then\(\(\[a, b\]\) => vxlanAbgleichNachWohnung/);
  const v = funktion('vxlanVonWohnung');
  for (const t of ['besitzer_wohnung_id = $1', 'isp_vxlan_wohnungen WHERE wohnung_id = $1', 'zustimmung_wohnung_id = $1', 'isp_vlan_requests WHERE wohnung_id = $1']) assert.ok(v.includes(t), t);
});

test('Router-Meldungen nur für die Technik; 23505 mit passender Meldung; vxlan_id nur Zahl', () => {
  for (const [m, p] of [['put', '/api/isp/vxlans/:id/netze'], ['post', '/api/isp/vxlans/:id/gegenstellen/entscheid'], ['delete', '/api/isp/vxlans/:id/wohnungen/:wid'], ['post', '/api/isp/vxlans/:id/besitz/annehmen']]) {
    assert.match(route(m, p), /abgleich: vxlanAbgleichFuer\(/, `${m} ${p}`);
  }
  assert.match(server, /res\.status\(409\)\.json\(\{ error: usernetzVxlan\.eindeutigMeldung\(e\.constraint\) \}\)/);
  assert.match(route('post', '/api/isp/vlan-requests'), /err\.constraint === 'idx_isp_vlanreq_vxlan_innen'\) return res\.status\(409\)/);
  assert.match(funktion('vxlanAntragFehler'), /vxlan_id muss eine Zahl sein/);
});

test('VNI je Router eindeutig: neuer Index, alter weg, Meldung ohne Besitzer, Vorschlag', () => {
  assert.match(server, /DROP INDEX IF EXISTS idx_isp_vxlans_vni;/);
  assert.match(server, /CREATE UNIQUE INDEX IF NOT EXISTS idx_isp_vxlans_router_vni ON isp_vxlans\(router_id, vni\);/);
  assert.doesNotMatch(server, /idx_isp_vxlans_vni ON/);
  const plan = funktion('vxlanPlanen');
  assert.match(plan, /vxlanAblehnung\('VNI auf diesem Router belegt', 409, \{ vni_vorschlag: usernetzVxlan\.naechsteFreieVni/);
  assert.doesNotMatch(plan, /VNI \$\{[^}]*\} ist auf diesem Router mit Quelle/);
  assert.match(formular, /v\.vni_vorschlag/);
});

test('Quelle und Port je Router eindeutig (Index und Prüfung in POST, PUT, Besitz)', () => {
  assert.match(server, /CREATE UNIQUE INDEX IF NOT EXISTS idx_isp_vxlans_router_quelle_port ON isp_vxlans\(router_id, quelle, port\);/);
  assert.match(funktion('vxlanPlanen'), /usernetzVxlan\.portKonflikt\(/);
  assert.match(route('post', '/api/isp/vxlans'), /vxlanPlanen\(/);
  assert.match(funktion('vxlanAendern'), /vxlanPlanen\(/);
  assert.match(route('put', '/api/isp/vxlans/:id'), /vxlanAendern\(|vxlanPlanen\(/);
  assert.match(route('post', '/api/isp/vxlans/:id/besitz/annehmen'), /usernetzVxlan\.portKonflikt\(/);
});

test('Besitz ausdrücklich (wohnung|technik), Übergabe braucht Annahme', () => {
  assert.match(server, /ADD COLUMN IF NOT EXISTS besitz VARCHAR\(10\) NOT NULL DEFAULT 'wohnung'/);
  assert.match(server, /besitz IN \('wohnung','technik'\) AND \(besitz = 'wohnung' OR besitzer_wohnung_id IS NULL\)/);
  const put = route('put', '/api/isp/vxlans/:id/besitz');
  assert.match(put, /SET uebergabe_an = \$1/);
  assert.doesNotMatch(put, /SET besitzer_wohnung_id/, 'Übergabe an eine Wohnung wirkt erst mit der Annahme');
  assert.match(route('post', '/api/isp/vxlans/:id/besitz/annehmen'), /besitz = 'wohnung', besitzer_wohnung_id = \$1/);
  // Technik-VXLAN: löschen/ändern nur die Technik (vxlanRolle: besitzer nur bei besitz 'wohnung')
  assert.match(funktion('vxlanRolle'), /besitzer: x\.besitz === 'wohnung' && meine\.includes/);
});

test('Teilnehmerinnen beantragen Änderungen, die Besitzerin bewilligt', () => {
  const put = route('put', '/api/isp/vxlans/:id');
  assert.match(put, /INSERT INTO isp_vxlan_aenderungen/);
  assert.match(put, /status\(202\)/);
  const ent = route('post', '/api/isp/vxlans/:id/aenderungen/:aid');
  assert.match(ent, /\.besitzer\) throw vxlanAblehnung\('Nur die Besitzerin entscheidet', 403\)/);
  assert.match(ent, /mitFuer: \[Number\(a0\.wohnung_id\)\]/);
  assert.match(ent, /DELETE FROM isp_vxlan_aenderungen WHERE id = \$1 AND vxlan_id = \$2 RETURNING/);
});

test('Formular-Vorschläge nur aus Besitzerin und angenommenen Wohnungen', () => {
  const f = route('get', '/api/isp/vxlans/formular');
  assert.match(f, /usernetzVxlan\.beteiligteWohnungen\(x\)/);
  assert.doesNotMatch(f, /x\.wohnungen\.map\(w => w\.wohnung_id\)/);
  assert.match(f, /!vxlanIstDabei\(x, wid\)/, 'offene Einladung sieht keine fremden Reservierungen');
});

test('Technik bearbeitet ein VXLAN der Technik ohne Wohnung: im eigenen Namen, mit Protokoll', () => {
  const f = route('get', '/api/isp/vxlans/formular');
  // ohne wohnung_id nur im ausdrücklichen Technik-Weg, sonst wie bisher 400
  assert.match(f, /const ohneWohnung = \(req\.query\.wohnung_id === undefined \|\| req\.query\.wohnung_id === ''\) && vxlanAlsTechnik\(req\)/);
  assert.match(f, /if \(!ohneWohnung && !Number\.isInteger\(wid\)\) return res\.status\(400\)/);
  assert.match(f, /if \(!ohneWohnung && !\(await vrfWohnungErlaubt\(req, wid\)\)\) return res\.status\(403\)/);
  assert.match(f, /if \(ohneWohnung && !usernetzVxlan\.ohneWohnungErlaubt\(true, x\)\) return res\.status\(400\)/);
  assert.match(f, /ohneWohnung \? \[\] : await vxlanEigeneNetze\(wid\)/, 'ohne Wohnung keine Netze');
  // Protokoll nennt die Person (adminProtokoll schreibt E-Mail und Name aus der Sitzung)
  const put = route('put', '/api/isp/vxlans/:id');
  assert.match(put, /if \(technik && x\.besitz === 'technik'\) \{\s+try \{\s+await adminProtokoll\.eintragen\(pool, null, req, \{ bereich: 'isp', aktion: 'vxlan-geaendert'/);
  // Netze setzt weiterhin nur eine Wohnung
  assert.match(route('put', '/api/isp/vxlans/:id/netze'), /const wid = parseInt\(b\.wohnung_id, 10\)/);
  // Web: Knopf nur im ISP-Admin, nur Besitz Technik, nur solange keine Wohnung dabei ist
  assert.match(formular, /zustand\.admin && x\.besitz === 'technik' && !dabei\.length \? `<button onclick="RosenwegVxlan\.dialog\(\{ wohnungId: null, vxlanId:/);
  assert.match(formular, /const wen = wohnungId == null \? 'als_technik=1' : `wohnung_id=\$\{Number\(wohnungId\)\}`/);
  assert.match(formular, /if \(f\.wohnungId != null\) \{\s+d = await antwort\(await api\(`\/api\/isp\/vxlans\/\$\{f\.x\.id\}\/netze`/);
});

test('Einladung: Bewohner nur per Bezeichnung, knappe Antwort', () => {
  const e = route('post', '/api/isp/vxlans/:id/einladungen');
  assert.match(e, /rolle\.admin && \/\^\\d\+\$\/\.test\(roh\)/);
  assert.match(e, /res\.json\(\{ ok: true \}\)/);
  assert.doesNotMatch(e, /bezeichnung: w\[0\]/);
});

test('Router-CT: Abgleich nimmt überzählige VLANs (laut /health) heraus', () => {
  const a = funktion('vxlanAbgleichenGesperrt');
  assert.match(a, /routerApiCall\(router\.lxc_id, 'GET', '\/health'\)/);
  assert.match(a, /usernetzVxlan\.ueberzaehligeVlans\(weg, soll, zurueck\)/);
  assert.match(a, /routerVlanEntfernen\(router, vlan, ergebnis\)/);
});

test('Gegenstellen: nur freigegebene auf den Router, Zustimmung gespeichert, Schlüssel nur öffentlich', () => {
  assert.match(server, /ADD COLUMN IF NOT EXISTS freigabe VARCHAR\(10\) NOT NULL DEFAULT 'frei'/);
  // Transfernetz: nur WireGuard, je Router eindeutig (eigener Index statt UNIQUE an der Spalte)
  assert.match(server, /ADD COLUMN IF NOT EXISTS transfernetz CIDR;/);
  assert.match(server, /CREATE UNIQUE INDEX IF NOT EXISTS idx_isp_vxlans_router_transfer ON isp_vxlans\(router_id, transfernetz\) WHERE transfernetz IS NOT NULL;/);
  assert.match(funktion('vxlanPlanen'), /p\.unterlage !== 'wireguard' \? null/);
  assert.match(funktion('vxlanPlanen'), /transfernetzVergeben\(aufRouter\.map/);
  assert.match(server, /ADD COLUMN IF NOT EXISTS unterlage VARCHAR\(10\) NOT NULL DEFAULT 'klar';\n\s+ALTER TABLE isp_vxlans ALTER COLUMN unterlage SET DEFAULT 'wireguard'/);
  assert.match(funktion('vxlanPlanen'), /usernetzVxlan\.zustimmungenBestimmen\(/);
  const abschnitt = server.slice(server.indexOf('// ---------------- Usernetze mit VXLAN'), server.indexOf('// Netz-Antrag der Art vxlan'));
  assert.ok(abschnitt.length > 1000);
  assert.doesNotMatch(abschnitt, /private[-_]key/i);
  // die Ansicht verrät nicht, welche Wohnung einer wartenden Gegenstelle zustimmen muss
  assert.match(server, /wartet_auf: e\.freigabe !== 'wartet' \? null : \(e\.zustimmung_wohnung_id \? 'wohnung' : 'technik'\)/);
});

test('Quelle eines VXLANs lässt sich später nicht als Gerät reservieren', () => {
  assert.match(funktion('reservierungAnlegen'), /SELECT 1 FROM isp_vxlans WHERE quelle = \$1::inet/);
});

test('Formular: geroutete Netze mit Hinweis, Unterlage, Schlüssel je Gegenstelle', () => {
  assert.match(formular, /GEROUTET_HINWEIS = 'verliert Gateway, DHCP und NAT, bekommt sie beim Herausnehmen zurück'/);
  assert.match(formular, /const geroutet = n => n\.kind === 'subnet' && n\.art !== 'vxlan'/);
  assert.match(formular, /\$\{geroutet\(n\) \? `<div class="text-\[11px\] text-amber-700">\$\{GEROUTET_HINWEIS\}<\/div>` : ''\}/);
  assert.match(formular, /id="vx-unterlage"/);
  assert.match(formular, /data-g-schluessel/);
});

test('N3: Abgleich je VXLAN serialisiert, Stand erst unter der Sperre gelesen', () => {
  assert.match(server, /function vxlanAbgleichen\(vxlanId, opt = \{\}\) \{\n\s+return usernetzVxlan\.serialisiert\(pool, Number\(vxlanId\), db => vxlanAbgleichenGesperrt\(Number\(vxlanId\), opt, db\)\);/);
  const g = funktion('vxlanAbgleichenGesperrt');
  assert.match(g, /const x = await vxlanLaden\(vxlanId, db\)/);
  assert.match(g, /await vxlanNetze\(vxlanId, db\)/);
  // auch der Hintergrund-Abgleich nach dem Löschen einer Wohnung läuft über vxlanAbgleichen
  assert.match(server, /function vxlanAbgleichNachWohnung\(ids, grund\) \{\n\s+for \(const id of ids \|\| \[\]\) \{\n\s+vxlanAbgleichen\(id\)/);
});

test('N4: Zustimmungen nennen Freigaben der Technik (mit Vermerk); die Wohnung kann zurückziehen', () => {
  assert.match(server, /ADD COLUMN IF NOT EXISTS durch_technik BOOLEAN NOT NULL DEFAULT false/);
  const z = route('get', '/api/isp/vxlans/zustimmungen');
  assert.match(z, /g\.durch_technik,/);
  assert.match(z, /FROM isp_vxlan_vermerke m/);
  assert.match(route('post', '/api/isp/vxlans/:id/gegenstellen/entscheid'), /durch_technik = \$5/);
  assert.match(formular, /von der Technik für die Wohnung freigegeben/);
  assert.match(formular, /e\.freigabe === 'frei' \? `<button onclick="RosenwegVxlan\.gegenstelleEntscheid\([^`]*'nein'\)[^`]*Zustimmung zurückziehen/);
});

test('Rest 2: gelöschte Wohnung - Gegenstellen in ihrem Block warten, in derselben Transaktion', () => {
  const del = route('delete', '/api/wohnungen/:stweg/:id');
  assert.ok(del.indexOf('vxlanWohnungWeg(client') > 0 && del.indexOf('vxlanWohnungWeg(client') < del.indexOf('DELETE FROM wohnungen'));
  assert.match(del, /await client\.query\('BEGIN'\)/);
  assert.match(funktion('vxlanWohnungWeg'), /usernetzVxlan\.wohnungWegGegenstellen\(g, w\.haus, w\.einheit_nr\)/);
});

test('Hausblock geändert: Zustimmungen wirklich neu bewerten, Quelle prüfen', () => {
  assert.match(route('put', '/api/wohnungen/:stweg/:id'), /Promise\.all\(\[vxlanVonWohnung\(wid\), vxlanNeuBewerten\(\)\]\)/);
  const n = funktion('vxlanNeuBewerten');
  assert.match(n, /usernetzVxlan\.zustimmungenNeuBewerten\(/);
  assert.match(n, /vxlanSperren\(id,/);
  assert.match(n, /Hausblock geändert: Quelle/);
});

test('Leck: Netz-Antrag löschen gibt Router-Meldungen nur der Technik', () => {
  assert.match(route('delete', '/api/isp/vlan-requests/:id'), /vxlan: usernetzVxlan\.abgleichSicht\(vxlanAbbau, ispIsAdmin\(req\)\)/);
});

test('Offene Änderungsanträge je VXLAN und Wohnung begrenzt', () => {
  assert.match(route('put', '/api/isp/vxlans/:id'), /offen >= usernetzVxlan\.AENDERUNGEN_MAX\) throw vxlanAblehnung\(/);
});

test('Nachtrag 2: Wohnung löschen sperrt zuerst alle betroffenen VXLANs, dann Gegenstellen', () => {
  const f = funktion('vxlanWohnungWeg');
  const sperre = f.indexOf('usernetzVxlan.mehrereSperren(db,');
  assert.ok(sperre > 0);
  assert.ok(sperre < f.indexOf('vxlan_id = ANY($1::int[]) AND zustimmung_wohnung_id IS NULL'), 'Gegenstellen erst unter der Sperre lesen');
  assert.ok(sperre < f.indexOf('vxlanGegenstellenAktualisieren('));
  const del = route('delete', '/api/wohnungen/:stweg/:id');
  assert.ok(del.indexOf('vxlanWohnungWeg(client') < del.indexOf('DELETE FROM wohnungen'));
  // Neubewertung: je VXLAN eine Sperre, aufsteigend
  const n = funktion('vxlanNeuBewerten');
  assert.match(n, /SELECT id FROM isp_vxlans ORDER BY id/);
  assert.match(n, /await vxlanSperren\(id,/);
});

test('Nachtrag 3: Blockwechsel setzt die Quelle auf die .n0 oder hält das VXLAN an', () => {
  const n = funktion('vxlanNeuBewerten');
  assert.match(n, /usernetzVxlan\.quelleNachBlockwechsel\(x, blk\.block/);
  assert.match(n, /UPDATE isp_vxlans SET quelle = \$1::inet, angehalten = NULL/);
  assert.match(n, /UPDATE isp_vxlans SET angehalten = \$1/);
  assert.match(server, /ADD COLUMN IF NOT EXISTS angehalten VARCHAR\(200\)/);
  assert.match(funktion('vxlanAendern'), /angehalten = NULL/);
  assert.match(formular, /Angehalten: /);
});

test('Nachtrag 5: Grenze offener Änderungsanträge atomar unter der Sperre', () => {
  const put = route('put', '/api/isp/vxlans/:id');
  const i = put.indexOf('const aid = await vxlanSperren(id, async c => {');
  assert.ok(i > 0);
  assert.ok(i < put.indexOf('SELECT COUNT(*)::int AS n FROM isp_vxlan_aenderungen') && put.indexOf('SELECT COUNT(*)::int AS n FROM isp_vxlan_aenderungen') < put.indexOf('INSERT INTO isp_vxlan_aenderungen'));
  assert.doesNotMatch(put, /pool\.query\('INSERT INTO isp_vxlan_aenderungen/);
});

test('Nachtrag 3b: Anhalten fällt weg bei neuer Besitzerin, Übernahme durch die Technik und Quelle wieder im Block', () => {
  const an = route('post', '/api/isp/vxlans/:id/besitz/annehmen');
  assert.match(an, /quelle = \$2::inet, angehalten = NULL/);
  assert.match(an, /if \(x\.angehalten\) await vxlanVermerk\(c, \{ vxlanId: id, wohnungId: wid, was: `Anhalten aufgehoben/);
  const t = funktion('vxlanTechnikUebernimmt');
  assert.match(t, /usernetzVxlan\.anhaltenNachUebernahme\(x, \{/);
  assert.match(t, /angehalten = CASE WHEN \$2 THEN NULL ELSE angehalten END/);
  assert.match(t, /neue Quelle nötig/);
  const n = funktion('vxlanNeuBewerten');
  assert.match(n, /\} else if \(q === null && x\.angehalten\) \{\n\s+\/\/ Quelle liegt wieder im Block der Besitzerin: Anhalten aufheben\n\s+await c\.query\('UPDATE isp_vxlans SET angehalten = NULL/);
});

test('Nachtrag 2b: nach dem Löschen nur beteiligte oder geänderte VXLANs abgleichen', () => {
  const f = funktion('vxlanWohnungWeg');
  assert.match(f, /return \[\.\.\.new Set\(\[\.\.\.beteiligt, \.\.\.wartet\.map\(e => Number\(e\.vxlan_id\)\)\]\)\]/);
  assert.doesNotMatch(f, /\n  return ids;\n/);
});
