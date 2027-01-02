// Usernetze mit VXLAN (docs/usernetze-vxlan.md): Liste und Formular, gemeinsam
// fuer «Mein Zugang» (Bewohner) und den ISP-Admin (Technik, direkte Eintraege).
// Keine freie Eingabe von VLAN-Nummern (Stefan 18.12.): Netze nur per Haekchen
// aus der Tabelle der eigenen Netze. Die Regeln prueft der Server
// (api/lib/usernetz-vxlan.js); hier nur Hilfen beim Ausfuellen.
//   RosenwegVxlan.liste(el, { admin, wohnungen })   wohnungen: [{ wohnung_id, bezeichnung }]
//   RosenwegVxlan.dialog({ wohnungId, vxlanId?, admin, nachher })
(function () {
  'use strict';
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const api = (pfad, opt) => AuthentikAuth.apiFetch(pfad, opt);
  // Die Technik handelt nur ausdrücklich im ISP-Admin (als_technik); in «Mein Zugang»
  // handelt auch ein Admin als Bewohner.
  const alsTechnik = () => !!((f && f.admin) || zustand.admin);
  const json = (methode, body = {}) => ({ method: methode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, ...(alsTechnik() ? { als_technik: true } : {}) }) });
  async function antwort(r) { const d = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(d.error || `HTTP ${r.status}`), { daten: d }); return d; }
  const lage = i => (i === 'untagged' ? 'ungetaggt' : 'tag ' + i);
  const FREIGABE = { frei: ['frei', 'text-green-700'], wartet: ['wartet auf Zustimmung', 'text-amber-700'], abgelehnt: ['nicht freigegeben', 'text-red-700'] };
  function abgleichText(d) {
    const a = d && d.abgleich;
    if (!a || a.ok !== false) return '';
    return 'Gespeichert, aber der Router meldet: ' + (a.errors || []).map(e => e.error).join('; ');
  }

  let zustand = { el: null, admin: false, wohnungen: [], vxlans: [] };

  async function liste(el, { admin = false, wohnungen = [] } = {}) {
    zustand = { ...zustand, el, admin, wohnungen };
    el.innerHTML = '<p class="text-gray-400 italic text-sm">Lade…</p>';
    let z = null;
    try {
      const q = admin ? '' : '?nur=meine';
      const [d, zz] = await Promise.all([antwort(await api('/api/isp/vxlans' + q)), api('/api/isp/vxlans/zustimmungen' + q).then(antwort).catch(() => null)]);
      zustand.vxlans = d.vxlans || [];
      z = zz;
    } catch (e) { el.innerHTML = `<p class="text-red-600 text-sm">${esc(e.message)}</p>`; return; }
    const oben = zustimmungen(z);
    if (!zustand.vxlans.length) { el.innerHTML = oben + '<p class="text-gray-400 italic text-sm">Keine VXLANs.</p>'; return; }
    el.innerHTML = oben + zustand.vxlans.map(karte).join('');
  }

  // Was auf meine Entscheidung wartet (und erteilte Zustimmungen zum Zurückziehen)
  function zustimmungen(z) {
    if (!z) return '';
    const g = (z.gegenstellen || []).map(e => `<li>VXLAN «${esc(e.vxlan_name || 'VXLAN')}» (VNI ${esc(e.vni)}) von ${esc(e.besitzer_bezeichnung || '—')}:
        Gegenstelle <span class="font-mono">${esc(e.adresse)}</span>${e.bezeichnung ? ' (' + esc(e.bezeichnung) + ')' : ''} ${e.zustimmung_wohnung_id ? 'im Block von ' + esc(e.fuer) : 'ausserhalb der Wohnungsblöcke, Freigabe durch die Technik'}
        <span class="${(FREIGABE[e.freigabe] || [])[1] || ''}">${esc((FREIGABE[e.freigabe] || [e.freigabe])[0])}</span>
        ${e.durch_technik && e.freigabe === 'frei' ? `<span class="text-amber-700">(von der Technik für die Wohnung freigegeben${e.vermerk && e.vermerk.am ? ' am ' + esc(new Date(e.vermerk.am).toLocaleString('de-CH')) : ''})</span>` : ''}
        ${e.freigabe !== 'frei' ? `<button onclick="RosenwegVxlan.gegenstelleEntscheid(${Number(e.vxlan_id)}, '${esc(e.adresse)}', 'ja')" class="text-green-700 hover:underline">zustimmen</button>` : ''}
        ${e.freigabe === 'wartet' ? `<button onclick="RosenwegVxlan.gegenstelleEntscheid(${Number(e.vxlan_id)}, '${esc(e.adresse)}', 'nein')" class="text-red-600 hover:underline">ablehnen</button>` : ''}
        ${e.freigabe === 'frei' ? `<button onclick="RosenwegVxlan.gegenstelleEntscheid(${Number(e.vxlan_id)}, '${esc(e.adresse)}', 'nein')" class="text-red-600 hover:underline">Zustimmung zurückziehen</button>` : ''}
        ${e.besitz === 'wohnung' && !e.zustimmung_wohnung_id ? '<span class="text-gray-500">(zustimmen macht die Technik zur Besitzerin)</span>' : ''}</li>`);
    const u = (z.uebergaben || []).map(e => `<li>${esc(e.besitzer_bezeichnung || '—')} übergibt VXLAN «${esc(e.vxlan_name || 'VXLAN')}» (VNI ${esc(e.vni)}) an ${esc(e.bezeichnung)}:
        <button onclick="RosenwegVxlan.besitzAnnehmen(${Number(e.vxlan_id)}, ${Number(e.wohnung_id)})" class="text-green-700 hover:underline">annehmen</button>
        <button onclick="RosenwegVxlan.besitzAblehnen(${Number(e.vxlan_id)})" class="text-red-600 hover:underline">ablehnen</button></li>`);
    const a = (z.aenderungen || []).map(e => `<li>${esc(e.bezeichnung)} beantragt für «${esc(e.vxlan_name || 'VXLAN')}» (VNI ${esc(e.vni)}): <span class="font-mono">${esc(aenderungText(e.daten))}</span>
        <button onclick="RosenwegVxlan.aenderungEntscheid(${Number(e.vxlan_id)}, ${Number(e.id)}, 'ja')" class="text-green-700 hover:underline">bewilligen</button>
        <button onclick="RosenwegVxlan.aenderungEntscheid(${Number(e.vxlan_id)}, ${Number(e.id)}, 'nein')" class="text-red-600 hover:underline">ablehnen</button></li>`);
    if (!g.length && !u.length && !a.length) return '';
    return `<div class="border border-amber-300 bg-amber-50 rounded p-3 text-xs space-y-1"><strong>Zustimmungen</strong>
      <ul class="list-disc ml-5 space-y-1">${[...u, ...a, ...g].join('')}</ul></div>`;
  }
  function aenderungText(d) {
    return Object.entries(d || {}).map(([k, v]) => k === 'gegenstellen' ? `gegenstellen=${(v || []).map(g => (typeof g === 'object' ? g.adresse : g)).join(',')}` : `${k}=${v}`).join(' · ');
  }

  function karte(x) {
    const besitz = x.ist_besitzer;
    const offen = x.wohnungen.filter(w => !w.angenommen_am && x.meine_wohnungen.includes(Number(w.wohnung_id)));
    const dabei = x.meine_wohnungen.filter(w => Number(w) !== Number(x.besitzer_wohnung_id) && x.wohnungen.some(v => Number(v.wohnung_id) === Number(w) && v.angenommen_am));
    const netze = x.netze.map(n => n.eigen
      ? `<li><strong>${esc(n.name || 'Netz #' + n.id)}</strong> · VLAN ${esc(n.vlan_id || '—')} · innen <code>${esc(lage(n.innen))}</code> <span class="text-gray-400">${esc(n.wohnung_bezeichnung || '')} · ${esc(n.status)}</span>${n.vermerk ? ` <span class="text-amber-700">(${esc(n.vermerk)})</span>` : ''}</li>`
      : `<li class="text-gray-500">innen <code>${esc(lage(n.innen))}</code> · ${esc(n.wohnung_bezeichnung || 'andere Wohnung')}</li>`).join('');
    return `<div class="border rounded p-3 bg-gray-50 text-sm space-y-1">
      <div class="flex items-start justify-between flex-wrap gap-2">
        <div><strong>${esc(x.name || 'VXLAN')}</strong> <span class="font-mono text-xs bg-white border rounded px-1">VNI ${esc(x.vni)}</span>
          <span class="text-xs text-gray-500">Besitzerin ${esc(x.verwaist ? '— (gekündigt)' : (x.besitzer_bezeichnung || '—'))} · ${esc(x.router.bezeichnung || 'Router')}</span></div>
        <div class="flex flex-wrap gap-3 text-xs">
          ${x.meine_wohnungen.filter(w => Number(w) === Number(x.besitzer_wohnung_id) || dabei.includes(w)).map(w =>
            `<button onclick="RosenwegVxlan.dialog({ wohnungId: ${Number(w)}, vxlanId: ${Number(x.id)} })" class="text-blue-600 hover:underline">bearbeiten${x.meine_wohnungen.length > 1 ? ' (' + esc(wohnungName(x, w)) + ')' : ''}</button>`).join('')}
          ${zustand.admin && x.besitz === 'technik' && !dabei.length ? `<button onclick="RosenwegVxlan.dialog({ wohnungId: null, vxlanId: ${Number(x.id)} })" class="text-blue-600 hover:underline" title="Noch keine Wohnung dabei: die Technik ändert die Einstellungen im eigenen Namen (steht im Protokoll)">bearbeiten (Technik)</button>` : ''}
          ${offen.map(w => `<button onclick="RosenwegVxlan.annehmen(${Number(x.id)}, ${Number(w.wohnung_id)})" class="text-green-700 hover:underline">Einladung für ${esc(w.bezeichnung)} annehmen</button>`).join('')}
          ${dabei.map(w => `<button onclick="RosenwegVxlan.austreten(${Number(x.id)}, ${Number(w)})" class="text-red-600 hover:underline">${esc(wohnungName(x, w))} austreten</button>`).join('')}
          ${besitz ? `<button onclick="RosenwegVxlan.loeschen(${Number(x.id)})" class="text-red-600 hover:underline">löschen</button>` : ''}
          ${zustand.admin && x.besitz !== 'technik' ? `<button onclick="RosenwegVxlan.technikUebernimmt(${Number(x.id)})" class="text-gray-600 hover:underline">Technik übernimmt</button>` : ''}
          ${zustand.admin ? `<button onclick="RosenwegVxlan.abgleich(${Number(x.id)})" class="text-gray-600 hover:underline">neu abgleichen</button>` : ''}
        </div>
      </div>
      <div class="text-xs text-gray-600 font-mono">${x.unterlage === 'wireguard' ? 'WireGuard' : '<span class="text-amber-700">klar (unverschlüsselt)</span>'} · Quelle ${esc(x.quelle)}:${esc(x.port)} · MTU ${esc(x.mtu)} · Lernen ${x.lernen ? 'an' : 'aus'}</div>
      ${x.unterlage === 'wireguard' ? `<div class="text-xs text-gray-600">Router: Schlüssel <span class="font-mono select-all">${esc(x.wg_schluessel || 'noch nicht eingerichtet')}</span> · Transfernetz <span class="font-mono">${esc(x.transfernetz || '—')}</span> (Router ${esc(String(x.transfernetz || '').replace(/\.0\/24$/, '.1'))}) · VXLAN im Tunnel auf Port ${esc(x.tunnel_port)}</div>` : ''}
      <div class="text-xs text-gray-600">Gegenstellen: ${x.gegenstellen.length ? x.gegenstellen.map(g => `<span class="font-mono">${esc(g.adresse)}</span>${g.transfer_ip && x.unterlage === 'wireguard' ? ` <span class="font-mono text-gray-400">→ ${esc(g.transfer_ip)}</span>` : ''}${g.bezeichnung ? ' (' + esc(g.bezeichnung) + ')' : ''}${g.freigabe !== 'frei' ? ` <span class="${FREIGABE[g.freigabe][1]}">${esc(g.freigabe === 'wartet' ? (g.wartet_auf === 'technik' ? 'wartet auf die Technik' : 'wartet auf die Wohnung dieses Adressblocks') : FREIGABE[g.freigabe][0])}</span>${g.freigabe === 'abgelehnt' && besitz ? ` <button onclick="RosenwegVxlan.gegenstelleEntscheid(${Number(x.id)}, '${esc(g.adresse)}', 'erneut')" class="text-blue-600 hover:underline">erneut anfragen</button>` : ''}` : ''}`).join(', ') : '<em>keine</em>'}</div>
      ${x.angehalten ? `<div class="text-xs text-red-700">Angehalten: ${esc(x.angehalten)}${besitz ? ' — bitte unter «bearbeiten» eine neue Quelle wählen' : ''}</div>` : ''}
      ${x.uebergabe ? `<div class="text-xs text-amber-700">Übergabe an ${esc(x.uebergabe.bezeichnung)} wartet auf Annahme ${besitz ? `<button onclick="RosenwegVxlan.besitzAblehnen(${Number(x.id)})" class="text-red-600 hover:underline">zurückziehen</button>` : ''}</div>` : ''}
      ${x.verwaist ? `<div class="text-xs text-amber-700">Die Besitzer-Wohnung ist weg. ${x.meine_wohnungen.filter(w => x.wohnungen.some(v => Number(v.wohnung_id) === Number(w) && v.angenommen_am)).map(w => `<button onclick="RosenwegVxlan.besitzAnnehmen(${Number(x.id)}, ${Number(w)})" class="text-blue-600 hover:underline">Besitz übernehmen (${esc(wohnungName(x, w))})</button>`).join(' ')}</div>` : ''}
      ${(x.aenderungen || []).map(a => `<div class="text-xs text-amber-700">Änderungsantrag von ${esc(a.bezeichnung)}: <span class="font-mono">${esc(aenderungText(a.daten))}</span>
        ${besitz ? `<button onclick="RosenwegVxlan.aenderungEntscheid(${Number(x.id)}, ${Number(a.id)}, 'ja')" class="text-green-700 hover:underline">bewilligen</button> <button onclick="RosenwegVxlan.aenderungEntscheid(${Number(x.id)}, ${Number(a.id)}, 'nein')" class="text-red-600 hover:underline">ablehnen</button>`
          : `<button onclick="RosenwegVxlan.aenderungZurueck(${Number(x.id)}, ${Number(a.id)})" class="text-red-600 hover:underline">zurückziehen</button>`}</div>`).join('')}
      <ul class="text-xs list-disc ml-5">${netze || '<li class="text-gray-400">noch keine Netze</li>'}</ul>
      ${(x.vermerke || []).length ? `<details class="text-xs text-gray-700"><summary class="cursor-pointer">Von der Technik für ${x.vermerke.length === 1 ? 'eine Wohnung' : 'Wohnungen'} geändert (${x.vermerke.length})</summary>
        <ul class="list-disc ml-5">${x.vermerke.map(v => `<li>${esc(new Date(v.am).toLocaleString('de-CH'))}: ${esc(v.was)}${v.wohnung_bezeichnung ? ' · ' + esc(v.wohnung_bezeichnung) : ''}</li>`).join('')}</ul>
        <div class="text-gray-500">Netze herausnehmen und Zustimmungen zurückziehen geht jederzeit selbst.</div></details>` : ''}
      ${x.wohnungen.length || besitz ? `<div class="text-xs text-gray-600">Wohnungen: ${x.wohnungen.map(w => `${esc(w.bezeichnung)} <span class="${w.angenommen_am ? 'text-green-700' : 'text-amber-700'}">(${w.angenommen_am ? 'dabei' : 'eingeladen'})</span>${besitz ? ` <button onclick="RosenwegVxlan.zurueckziehen(${Number(x.id)}, ${Number(w.wohnung_id)})" class="text-red-600 hover:underline">${w.angenommen_am ? 'entfernen' : 'zurückziehen'}</button>${w.angenommen_am ? ` <button onclick="RosenwegVxlan.besitzUebergeben(${Number(x.id)}, ${Number(w.wohnung_id)})" class="text-blue-600 hover:underline">Besitz übergeben</button>` : ''}` : ''}`).join(' · ') || '—'}
        ${besitz ? `<span class="ml-2"><input data-vx-einladen="${Number(x.id)}" placeholder="z. B. 9.EG.3" class="border rounded px-1 py-0.5 w-28"> <button onclick="RosenwegVxlan.einladen(${Number(x.id)})" class="text-blue-600 hover:underline">einladen</button></span>` : ''}</div>` : ''}
    </div>`;
  }
  function wohnungName(x, w) {
    if (Number(w) === Number(x.besitzer_wohnung_id)) return x.besitzer_bezeichnung || ('Wohnung ' + w);
    const e = x.wohnungen.find(v => Number(v.wohnung_id) === Number(w));
    return e ? e.bezeichnung : ('Wohnung ' + w);
  }
  async function neuLaden() { if (zustand.el) await liste(zustand.el, zustand); }
  async function aktion(fn) { try { const d = await fn(); const t = abgleichText(d); if (t) alert(t); } catch (e) { alert('Fehler: ' + e.message); } await neuLaden(); }

  const annehmen = (id, w) => aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/annehmen`, json('POST', { wohnung_id: w }))));
  const austreten = (id, w) => confirm('Aus dem VXLAN austreten? Ihre Netze fallen heraus.') && aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/wohnungen/${w}`, json('DELETE'))));
  const zurueckziehen = (id, w) => confirm('Einladung zurückziehen? Die Netze dieser Wohnung fallen aus dem VXLAN.') && aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/wohnungen/${w}`, json('DELETE'))));
  const loeschen = id => confirm('VXLAN löschen? Alle Netze fallen heraus.') && aktion(async () => antwort(await api(`/api/isp/vxlans/${id}`, json('DELETE'))));
  const abgleich = id => aktion(async () => ({ abgleich: await antwort(await api(`/api/isp/vxlans/${id}/abgleich`, json('POST'))) }));
  function einladen(id) {
    const el = document.querySelector(`[data-vx-einladen="${Number(id)}"]`);
    const w = (el && el.value || '').trim();
    if (!w) return;
    aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/einladungen`, json('POST', { wohnung: w }))));
  }
  // Übergabe anbieten; die neue Besitzerin nimmt an und wählt dabei ihre Quelle
  const besitzUebergeben = (id, w) => confirm('Besitz übergeben? Die Wohnung muss die Übergabe annehmen.') && aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/besitz`, json('PUT', { wohnung_id: w }))));
  function besitzAnnehmen(id, w) {
    const q = prompt('Quelle aus Ihrem Hausblock (leer = Ihre .n0):', '');
    if (q === null) return;
    aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/besitz/annehmen`, json('POST', { wohnung_id: w, quelle: q.trim() || undefined }))));
  }
  const besitzAblehnen = id => aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/besitz/ablehnen`, json('POST'))));
  const technikUebernimmt = id => confirm('Die Technik übernimmt den Besitz (die Wohnung bleibt Teilnehmerin)?') && aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/besitz`, json('PUT', { technik: true }))));
  const gegenstelleEntscheid = (id, adresse, entscheid) => (entscheid !== 'nein' || confirm('Gegenstelle nicht (mehr) freigeben? Sie fällt aus dem VXLAN.'))
    && aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/gegenstellen/entscheid`, json('POST', { adresse, entscheid }))));
  const aenderungEntscheid = (id, aid, entscheid) => aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/aenderungen/${aid}`, json('POST', { entscheid }))));
  const aenderungZurueck = (id, aid) => aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/aenderungen/${aid}`, json('DELETE'))));

  // ---------------- Formular ----------------
  let f = null;   // { wohnungId, x, daten, admin, nachher }
  // Geroutetes Usernetz (kind subnet): im VXLAN ohne Gateway/DHCP/NAT (docs «Weitere VLANs»)
  const GEROUTET_HINWEIS = 'verliert Gateway, DHCP und NAT, bekommt sie beim Herausnehmen zurück';
  const geroutet = n => n.kind === 'subnet' && n.art !== 'vxlan';

  async function dialog({ wohnungId, vxlanId = null, admin = zustand.admin, nachher = null }) {
    document.querySelectorAll('[data-modal="vxlan"]').forEach(e => e.remove());
    let daten, x = null;
    try {
      // ohne Wohnung: nur die Technik für ein VXLAN der Technik (im eigenen Namen)
      const wen = wohnungId == null ? 'als_technik=1' : `wohnung_id=${Number(wohnungId)}`;
      daten = await antwort(await api(`/api/isp/vxlans/formular?${wen}${vxlanId ? '&vxlan_id=' + Number(vxlanId) : ''}`));
      if (vxlanId) x = zustand.vxlans.find(v => v.id === vxlanId) || (await antwort(await api('/api/isp/vxlans' + (admin ? '' : '?nur=meine')))).vxlans.find(v => v.id === vxlanId);
    } catch (e) { alert('Fehler: ' + e.message); return; }
    const besitz = !x || x.ist_besitzer;
    f = { wohnungId: wohnungId == null ? null : Number(wohnungId), x, daten, admin, nachher, besitz };
    const eigeneImVx = new Map((x ? x.netze.filter(n => wohnungId != null && n.eigen && Number(n.wohnung_id) === Number(wohnungId)) : []).map(n => [n.id, n]));
    const zeilen = daten.netze.map(n => {
      const im = eigeneImVx.get(n.id);
      const anders = n.anderes_vxlan;
      const portwl = n.with_wlan ? 'Port + WLAN' : 'Port';
      const innen = im ? im.innen : String(n.vlan_id || '');
      return `<tr data-netz="${Number(n.id)}" class="${anders ? 'text-gray-400' : ''}">
        <td class="p-1"><input type="checkbox" data-im ${im ? 'checked' : ''} ${anders || n.portfreigaben ? 'disabled' : ''} onchange="RosenwegVxlan.pruefen()"></td>
        <td class="p-1">${esc(n.name || 'Netz #' + n.id)}${anders ? `<div class="text-[11px]">hängt an «${esc(anders.name || 'VXLAN')}» (VNI ${esc(anders.vni)})</div>` : ''}${n.portfreigaben ? '<div class="text-[11px] text-amber-700">hat Portweiterleitungen</div>' : ''}${geroutet(n) ? `<div class="text-[11px] text-amber-700">${GEROUTET_HINWEIS}</div>` : ''}</td>
        <td class="p-1 font-mono">${n.vlan_id ? esc(n.vlan_id) : '<span class="text-gray-400">beantragt</span>'}</td>
        <td class="p-1">${portwl}</td>
        <td class="p-1 whitespace-nowrap"><label class="mr-2"><input type="radio" name="vx-untagged" data-untagged ${innen === 'untagged' ? 'checked' : ''} ${anders ? 'disabled' : ''} onchange="RosenwegVxlan.pruefen()" onclick="RosenwegVxlan.radioUmschalten(this)"> ungetaggt</label>
          <input type="number" min="1" max="4094" data-tag value="${innen === 'untagged' ? esc(n.vlan_id || '') : esc(innen)}" ${anders ? 'disabled' : ''} class="border rounded px-1 w-20" title="Tag innen" oninput="RosenwegVxlan.imSetzen(this); RosenwegVxlan.pruefen()"></td>
      </tr>`;
    }).join('');
    const g = x ? x.gegenstellen : [];
    const quellen = daten.quellen.map(q => `<option value="${esc(q.ip)}" ${(x ? x.quelle === q.ip : q.vorgabe) ? 'selected' : ''}>${esc(q.ip)}${q.hinweis ? ' — ' + esc(q.hinweis) : ''}</option>`).join('')
      + (x && !daten.quellen.some(q => q.ip === x.quelle) ? `<option value="${esc(x.quelle)}" selected>${esc(x.quelle)}</option>` : '');
    const ro = '';   // Teilnehmerinnen beantragen Änderungen, die Besitzerin bewilligt
    const unterlage = x ? x.unterlage : daten.vorgaben.unterlage;
    const html = `<div data-modal="vxlan" class="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div onclick="event.stopPropagation()" class="bg-white rounded-lg shadow-xl max-w-2xl w-full p-5 max-h-[92vh] overflow-y-auto text-sm space-y-3">
        <h2 class="font-bold">${x ? `VXLAN «${esc(x.name || 'VXLAN')}» (VNI ${esc(x.vni)})` : 'Neues VXLAN'}</h2>
        <p class="text-xs text-gray-500">Der Usernetz-Router legt eine Brücke zwischen den gewählten Netzen und dem VXLAN an. Adressen, Routing und Sicherheit im Netz gehören dir: der Router macht kein Gateway, kein DHCP und kein NAT.${daten.router ? ` Router: ${esc(daten.router.bezeichnung || '')}.` : ''}</p>
        ${daten.hinweis ? `<p class="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">${esc(daten.hinweis)}</p>` : ''}
        ${besitz ? '' : '<p class="text-xs text-gray-600 bg-gray-50 border rounded p-2">Die Einstellungen des VXLANs bestimmt die Besitzerin. Ändern Sie sie hier, geht ein Antrag an sie; Ihre Netze setzen Sie direkt.</p>'}
        ${!x && admin ? '<label class="flex items-center gap-2 text-xs"><input id="vx-technik" type="checkbox"> Besitz: Technik (die Wohnung wird eingeladen und hängt nach der Annahme ihre Netze an)</label>' : ''}
        <div><label class="block text-xs font-medium text-gray-700">Name</label>
          <input id="vx-name" maxlength="32" value="${esc(x ? x.name || '' : '')}" ${ro} placeholder="z. B. Juro" class="w-full border rounded px-2 py-1"></div>
        <div>
          <label class="block text-xs font-medium text-gray-700">Netze im VXLAN</label>
          <table class="w-full text-xs border mt-1"><thead class="bg-gray-50 text-left"><tr><th class="p-1">im VXLAN</th><th class="p-1">Name</th><th class="p-1">Rosenweg-VLAN</th><th class="p-1">Port/WLAN</th><th class="p-1">Lage innen</th></tr></thead>
            <tbody>${zeilen || `<tr><td colspan="5" class="p-2 text-gray-400 italic">${wohnungId == null ? 'Ohne Wohnung: Netze hängt jede eingeladene Wohnung nach der Annahme selbst an.' : 'Diese Wohnung hat noch keine Netze — zuerst ein Netz beantragen.'}</td></tr>`}</tbody></table>
          ${daten.belegte_innen.length ? `<p class="text-[11px] text-gray-500 mt-1">Schon belegt durch andere Wohnungen: ${daten.belegte_innen.map(b => esc(b.innen === 'untagged' ? 'ungetaggt' : 'tag ' + b.innen) + ' (' + esc(b.wohnung_bezeichnung || '') + ')').join(', ')}</p>` : ''}
          <p id="vx-netze-fehler" class="text-xs text-red-600 mt-1"></p>
        </div>
        <div><label class="block text-xs font-medium text-gray-700">Unterlage</label>
          <select id="vx-unterlage" ${ro} onchange="RosenwegVxlan.unterlageWechsel()" class="w-full border rounded px-2 py-1">
            <option value="wireguard" ${unterlage === 'wireguard' ? 'selected' : ''}>WireGuard (verschlüsselt, Vorgabe)</option>
            <option value="klar" ${unterlage === 'klar' ? 'selected' : ''}>klar (ohne Verschlüsselung)</option></select>
          <p id="vx-unterlage-hinweis" class="text-[11px] mt-1"></p></div>
        <div><label class="block text-xs font-medium text-gray-700">Quelle (eigene Adresse des VXLANs im Hausnetz)</label>
          <select id="vx-quelle" ${ro} class="w-full border rounded px-2 py-1 font-mono">${quellen}</select></div>
        <div><label class="block text-xs font-medium text-gray-700">Gegenstellen</label>
          <p class="text-[11px] text-gray-500">Die Liste ist zugleich die Freigabe: der Router nimmt VXLAN nur von diesen Adressen an. Gegenstellen sollten per Kabel am Hausnetz hängen. Adressen im Block einer anderen Wohnung brauchen deren Zustimmung, Adressen ausserhalb aller Wohnungsblöcke die der Technik (sie wird dann Besitzerin); bis dahin gibt der Router sie nicht frei.</p>
          <div id="vx-gegenstellen" class="space-y-1 mt-1"></div>
          <button onclick="RosenwegVxlan.gegenstelleDazu()" class="text-xs text-blue-600 hover:underline mt-1">+ Gegenstelle</button>
          <datalist id="vx-vorschlaege">${daten.vorschlaege.map(v => `<option value="${esc(v.adresse)}">${esc(v.bezeichnung || '')}</option>`).join('')}</datalist>
          ${daten.vorschlaege.length ? `<div class="text-[11px] text-gray-500 mt-1">Vorschläge: ${daten.vorschlaege.map((v, i) => `<button onclick="RosenwegVxlan.vorschlag(${i})" class="underline">${esc(v.adresse)}${v.bezeichnung ? ' ' + esc(v.bezeichnung) : ''}</button>`).join(' · ')}</div>` : ''}
        </div>
        <details ${x ? '' : ''} class="border rounded p-2"><summary class="cursor-pointer text-xs font-medium text-gray-700">Erweitert (VNI, Port, MTU, Lernen)</summary>
          <div class="grid grid-cols-2 gap-2 mt-2">
            <div><label class="block text-xs text-gray-600">VNI (1–16777215)</label><input id="vx-vni" type="number" min="1" max="16777215" ${ro} value="${esc(x ? x.vni : (daten.vni_vorschlag || ''))}" class="w-full border rounded px-2 py-1"></div>
            <div><label class="block text-xs text-gray-600">UDP-Port (bei WireGuard der von WireGuard)</label><input id="vx-port" type="number" min="1" max="65535" ${ro} value="${esc(x ? x.port : (daten.port_vorschlag || {})[unterlage] || daten.vorgaben.port)}" class="w-full border rounded px-2 py-1"></div>
            <div><label class="block text-xs text-gray-600">MTU (1280–1500)</label><input id="vx-mtu" type="number" min="1280" max="1500" ${ro} value="${esc(x ? x.mtu : ((daten.mtu_vorschlag || {})[unterlage] || (unterlage === 'wireguard' ? daten.vorgaben.mtu_wireguard : daten.vorgaben.mtu)))}" class="w-full border rounded px-2 py-1">
              <p class="text-[11px] text-gray-500">Klar: bei 1500 fragmentiert das äussere Paket; tiefer (z. B. 1450) vermeidet das. Auf einem RouterOS-Router ist 1450 die Vorgabe: dort gehen grössere Pakete mit DF verloren. WireGuard: Vorgabe 1370. Dann im eigenen Netz MTU/MSS anpassen.</p></div>
            <div><label class="flex items-center gap-2 text-xs mt-5"><input id="vx-lernen" type="checkbox" ${ro} ${(x ? x.lernen : daten.vorgaben.lernen) ? 'checked' : ''}> MAC-Lernen (sonst Flut-Kopie an jede Gegenstelle)</label></div>
          </div>
        </details>
        ${!admin ? `<label class="flex items-start gap-2 text-xs bg-amber-50 border border-amber-200 rounded p-2"><input id="vx-schleife" type="checkbox" class="mt-0.5"> <span>${esc(daten.schleife_hinweis)} Ich habe das geprüft.</span></label>` : ''}
        <p id="vx-fehler" class="text-xs text-red-600"></p>
        <div class="flex justify-end gap-2">
          <button onclick="this.closest('[data-modal]').remove()" class="px-3 py-1.5 bg-gray-100 rounded">Abbrechen</button>
          <button id="vx-speichern" onclick="RosenwegVxlan.speichern()" class="px-3 py-1.5 bg-blue-600 text-white rounded">Speichern</button>
        </div>
      </div></div>`;
    document.body.insertAdjacentHTML('beforeend', html);
    for (const e of g) gegenstelleDazu(e.adresse, e.bezeichnung || '', e.schluessel || '');
    if (!g.length) gegenstelleDazu();
    unterlageWechsel(true);
    pruefen();
  }

  // Unterlage umschalten: Schlüsselfelder, Hinweis, Port/MTU auf der Vorgabe mitziehen
  function unterlageWechsel(start = false) {
    const u = document.getElementById('vx-unterlage');
    if (!u || !f) return;
    const wg = u.value === 'wireguard';
    document.querySelectorAll('#vx-gegenstellen [data-g-schluessel]').forEach(i => { i.classList.toggle('hidden', !wg); });
    const h = document.getElementById('vx-unterlage-hinweis');
    h.className = 'text-[11px] mt-1 ' + (wg ? 'text-gray-500' : 'text-amber-800');
    h.textContent = wg ? 'Je Gegenstelle ihren öffentlichen WireGuard-Schlüssel eintragen. Den Schlüssel des Routers erzeugt der Router selbst; das Portal zeigt nur den öffentlichen.'
      : 'Ohne Verschlüsselung prüft der Router nur die Absenderadresse — wer im Hausnetz hängt, kann sie fälschen und Rahmen ins VXLAN einspielen.';
    if (start) return;
    const v = f.daten.vorgaben, port = document.getElementById('vx-port'), mtu = document.getElementById('vx-mtu');
    const pv = f.daten.port_vorschlag || {};
    if ([String(v.port), String(v.port_wireguard), String(pv.wireguard)].includes(port.value)) port.value = wg ? (pv.wireguard || v.port_wireguard) : v.port;
    const mv = f.daten.mtu_vorschlag || {};
    if ([String(v.mtu), String(v.mtu_wireguard), String(v.mtu_klar_routeros), String(mv.klar), String(mv.wireguard)].includes(mtu.value)) mtu.value = wg ? (mv.wireguard || v.mtu_wireguard) : (mv.klar || v.mtu);
    pruefen();
  }

  // Wer muss einer Gegenstelle zustimmen? Nur ein Hinweis; die Kern-API entscheidet.
  function zustimmungHinweis(adresse) {
    const m = /^100\.64\.(\d+)\.(\d+)$/.exec(String(adresse || '').trim());
    if (!m) return '';
    const [o3, o4] = [Number(m[1]), Number(m[2])];
    const b = (f.daten.bloecke || []).find(k => k.praefix === `100.64.${o3}` && o4 >= k.von && o4 <= k.bis);
    if (b) return b.besitzerin ? '' : `braucht die Zustimmung von ${b.bezeichnung || 'dieser Wohnung'}`;
    const [von, bis] = f.daten.einheit_bereich || [10, 149];
    if ((o3 - 9) % 10 === 0 && o4 >= von && o4 <= bis) return 'braucht die Zustimmung der Wohnung dieses Adressblocks';
    return 'ausserhalb der Wohnungsblöcke: Antrag an die Technik (sie wird Besitzerin)';
  }

  function gegenstelleDazu(adresse = '', bezeichnung = '', schluessel = '') {
    const box = document.getElementById('vx-gegenstellen');
    if (!box) return;
    const leer = [...box.querySelectorAll('[data-g-adresse]')].find(i => !i.value);
    if (adresse && leer) { leer.value = adresse; leer.closest('[data-g]').querySelector('[data-g-name]').value = bezeichnung; pruefen(); return; }
    if (adresse && [...box.querySelectorAll('[data-g-adresse]')].some(i => i.value === adresse)) return;
    const wg = (document.getElementById('vx-unterlage') || {}).value !== 'klar';
    box.insertAdjacentHTML('beforeend', `<div data-g><div class="flex flex-wrap gap-1">
      <input data-g-adresse list="vx-vorschlaege" value="${esc(adresse)}" placeholder="100.64.99.92" oninput="RosenwegVxlan.pruefen()" class="border rounded px-2 py-1 font-mono w-36">
      <input data-g-schluessel value="${esc(schluessel)}" maxlength="44" placeholder="öffentlicher WireGuard-Schlüssel" oninput="RosenwegVxlan.pruefen()" class="${wg ? '' : 'hidden '}border rounded px-2 py-1 font-mono text-[11px] w-80">
      <input data-g-name value="${esc(bezeichnung)}" maxlength="80" placeholder="Bezeichnung (optional)" class="border rounded px-2 py-1 flex-1 min-w-[8rem]">
      <button onclick="this.closest('[data-g]').remove(); RosenwegVxlan.pruefen()" class="text-red-600 px-1" title="entfernen">✕</button></div>
      <p data-g-hinweis class="text-[11px] text-amber-700"></p></div>`);
  }

  function vorschlag(i) { const v = f && f.daten.vorschlaege[i]; if (v) gegenstelleDazu(v.adresse, v.bezeichnung || ''); }

  // Ein gewaehltes «ungetaggt» laesst sich durch nochmaliges Klicken loesen
  function radioUmschalten(el) {
    if (el.dataset.war === '1') { el.checked = false; el.dataset.war = ''; }
    else { document.querySelectorAll('[data-modal="vxlan"] [data-untagged]').forEach(r => { r.dataset.war = ''; }); el.dataset.war = '1'; imSetzen(el); }
    pruefen();
  }
  // Wer «ungetaggt» oder einen Tag wählt, will das Netz im VXLAN: Häkchen der Zeile setzen
  // (sonst speichert das Formular die Zeile stillschweigend nicht)
  function imSetzen(el) {
    if (el.type === 'number' && !String(el.value).trim()) return;
    const c = el.closest('tr') && el.closest('tr').querySelector('[data-im]');
    if (c && !c.disabled) c.checked = true;
  }

  // Doppelte innere IDs und mehr als ein «ungetaggt» sofort markieren
  function zuordnung() {
    return [...document.querySelectorAll('[data-modal="vxlan"] tr[data-netz]')].filter(tr => tr.querySelector('[data-im]').checked).map(tr => ({
      tr, antrag_id: Number(tr.dataset.netz),
      innen: tr.querySelector('[data-untagged]').checked ? 'untagged' : tr.querySelector('[data-tag]').value.trim(),
    }));
  }
  function pruefen() {
    if (!f) return true;
    const z = zuordnung();
    const fremd = new Set(f.daten.belegte_innen.map(b => String(b.innen)));
    const zaehl = {};
    for (const e of z) zaehl[e.innen] = (zaehl[e.innen] || 0) + 1;
    let fehler = '';
    document.querySelectorAll('[data-modal="vxlan"] [data-tag]').forEach(i => i.classList.remove('border-red-500', 'bg-red-50'));
    for (const e of z) {
      const tag = e.tr.querySelector('[data-tag]');
      const n = Number(e.innen);
      const falsch = e.innen !== 'untagged' && !(Number.isInteger(n) && n >= 1 && n <= 4094);
      if (falsch || zaehl[e.innen] > 1 || fremd.has(String(e.innen))) {
        if (e.innen !== 'untagged') tag.classList.add('border-red-500', 'bg-red-50');
        fehler = falsch ? 'Tag innen: 1–4094' : e.innen === 'untagged' ? 'Ungetaggt nur einmal je VXLAN' : `Innere ID ${e.innen} doppelt`;
      }
    }
    const el = document.getElementById('vx-netze-fehler');
    if (el) el.textContent = fehler;
    // Gegenstellen: Zustimmung nötig? Schlüssel im richtigen Format?
    const wg = (document.getElementById('vx-unterlage') || {}).value !== 'klar';
    let gFehler = '';
    document.querySelectorAll('#vx-gegenstellen [data-g]').forEach(d => {
      const a = d.querySelector('[data-g-adresse]').value.trim(), s = d.querySelector('[data-g-schluessel]');
      d.querySelector('[data-g-hinweis]').textContent = a ? zustimmungHinweis(a) : '';
      const schlecht = wg && a && !/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(s.value.trim());
      s.classList.toggle('border-red-500', schlecht);
      if (schlecht) gFehler = `Gegenstelle ${a}: öffentlicher WireGuard-Schlüssel fehlt oder ist ungültig (44 Zeichen)`;
    });
    const fe = document.getElementById('vx-fehler');
    if (fe && (gFehler || fe.dataset.g)) { fe.textContent = gFehler; fe.dataset.g = gFehler ? '1' : ''; }
    return !fehler && !gFehler;
  }

  async function speichern() {
    const fe = document.getElementById('vx-fehler'), knopf = document.getElementById('vx-speichern');
    fe.textContent = '';
    if (!pruefen()) { if (!fe.textContent) fe.textContent = 'Bitte die markierten Netze korrigieren.'; return; }
    const netze = zuordnung().map(({ antrag_id, innen }) => ({ antrag_id, innen: innen === 'untagged' ? 'untagged' : Number(innen) }));
    const gegenstellen = [...document.querySelectorAll('#vx-gegenstellen [data-g]')].map(d => ({
      adresse: d.querySelector('[data-g-adresse]').value.trim(), bezeichnung: d.querySelector('[data-g-name]').value.trim() || null,
      schluessel: d.querySelector('[data-g-schluessel]').value.trim() || null,
    })).filter(g => g.adresse);
    const felder = {
      name: document.getElementById('vx-name').value.trim() || null,
      quelle: document.getElementById('vx-quelle').value,
      vni: Number(document.getElementById('vx-vni').value),
      port: Number(document.getElementById('vx-port').value),
      mtu: Number(document.getElementById('vx-mtu').value),
      lernen: document.getElementById('vx-lernen').checked,
      unterlage: document.getElementById('vx-unterlage').value,
      gegenstellen,
      schleife_bestaetigt: !!document.getElementById('vx-schleife')?.checked || f.admin,
    };
    if (!f.admin && !felder.schleife_bestaetigt) { fe.textContent = 'Bitte den Hinweis zu Schleifen bestätigen.'; return; }
    knopf.disabled = true;
    let hinweis = '';
    try {
      let d;
      if (!f.x) d = await antwort(await api('/api/isp/vxlans', json('POST', { ...felder, wohnung_id: f.wohnungId, netze, ...(document.getElementById('vx-technik')?.checked ? { besitz: 'technik' } : {}) })));
      else {
        // Besitzerin: sofort; Teilnehmerin: nur wenn sie an den Einstellungen etwas ändert, als Antrag
        if (f.besitz || felderGeaendert(felder)) d = await antwort(await api(`/api/isp/vxlans/${f.x.id}`, json('PUT', { ...felder, ...(f.wohnungId == null ? {} : { wohnung_id: f.wohnungId }) })));
        if (d && d.wartet) hinweis = 'Die Änderung der Einstellungen ist als Antrag an die Besitzerin gegangen.';
        const t0 = abgleichText(d);
        // ohne Wohnung (Technik im eigenen Namen) gibt es keine Netze zu setzen
        if (f.wohnungId != null) {
          d = await antwort(await api(`/api/isp/vxlans/${f.x.id}/netze`, json('PUT', { wohnung_id: f.wohnungId, netze })));
          if (t0 && !abgleichText(d)) d = { abgleich: { ok: false, errors: [{ error: t0 }] } };
        }
      }
      const t = [abgleichText(d), hinweis, d && d.technik_uebernommen ? 'Die Technik hat eine Gegenstelle ausserhalb der Wohnungsblöcke bewilligt und ist jetzt Besitzerin.' : ''].filter(Boolean).join('\n');
      document.querySelector('[data-modal="vxlan"]')?.remove();
      if (t) alert(t);
      await neuLaden();
      if (f.nachher) f.nachher();
      // die Seite lädt z. B. ihre Netz-Anträge neu (Netze hängen jetzt am VXLAN)
      window.dispatchEvent(new CustomEvent('rosenweg:vxlan-gespeichert'));
    } catch (e) {
      // VNI belegt: die nächste freie vorschlagen (wer sie hat, sagt die Kern-API nicht)
      const v = e.daten || {};
      if (v.vni_vorschlag) { document.getElementById('vx-vni').value = v.vni_vorschlag; fe.textContent = `${e.message} — die nächste freie (${v.vni_vorschlag}) ist eingetragen.`; }
      else if (v.port_vorschlag) { document.getElementById('vx-port').value = v.port_vorschlag; fe.textContent = `${e.message} — Port ${v.port_vorschlag} ist frei und eingetragen.`; }
      else fe.textContent = e.message;
      document.querySelector('[data-modal="vxlan"] details')?.setAttribute('open', '');
      knopf.disabled = false;
    }
  }
  // Hat eine Teilnehmerin an den Einstellungen etwas geändert?
  function felderGeaendert(felder) {
    const x = f.x;
    const gAlt = x.gegenstellen.map(g => `${g.adresse}|${g.schluessel || ''}|${g.bezeichnung || ''}`).sort().join(',');
    const gNeu = felder.gegenstellen.map(g => `${g.adresse}|${g.schluessel || ''}|${g.bezeichnung || ''}`).sort().join(',');
    return gAlt !== gNeu || ['name', 'quelle', 'vni', 'port', 'mtu', 'lernen', 'unterlage'].some(k => String(felder[k] ?? '') !== String(x[k] ?? ''));
  }

  // Auswahl der Wohnung fuer ein neues VXLAN (Bewohner: eigene; Technik: alle Wohnungen)
  function neu({ admin = zustand.admin, wohnungen = zustand.wohnungen } = {}) {
    if (!wohnungen.length) { alert(admin ? 'Die Liste der Wohnungen liess sich nicht laden.' : 'Keine Wohnung gefunden.'); return; }
    if (wohnungen.length === 1 && !admin) return dialog({ wohnungId: wohnungen[0].wohnung_id, admin });
    document.querySelectorAll('[data-modal="vxlan-wohnung"]').forEach(e => e.remove());
    document.body.insertAdjacentHTML('beforeend', `<div data-modal="vxlan-wohnung" class="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div onclick="event.stopPropagation()" class="bg-white rounded-lg shadow-xl max-w-sm w-full p-5 text-sm">
        <h2 class="font-bold mb-2">${admin ? 'Wohnung für das VXLAN' : 'Besitzer-Wohnung des VXLANs'}</h2>
        ${admin ? '<p class="text-xs text-gray-500 mb-2">Besitzerin, bzw. bei «Besitz: Technik» die Wohnung für Router und Quelle.</p>' : ''}
        <select id="vx-wohnung-wahl" class="w-full border rounded px-2 py-1">${wohnungen.map(w => `<option value="${Number(w.wohnung_id)}">${esc(w.bezeichnung)}</option>`).join('')}</select>
        <p class="text-xs text-gray-500 mt-1">Die Quelle kommt aus dem Hausblock dieser Wohnung.</p>
        <div class="flex justify-end gap-2 mt-3">
          <button onclick="this.closest('[data-modal]').remove()" class="px-3 py-1.5 bg-gray-100 rounded">Abbrechen</button>
          <button onclick="const w = Number(document.getElementById('vx-wohnung-wahl').value); this.closest('[data-modal]').remove(); RosenwegVxlan.dialog({ wohnungId: w, admin: ${admin ? 'true' : 'false'} })" class="px-3 py-1.5 bg-blue-600 text-white rounded">Weiter</button>
        </div></div></div>`);
  }

  window.RosenwegVxlan = { liste, dialog, neu, speichern, pruefen, radioUmschalten, imSetzen, gegenstelleDazu, vorschlag, annehmen, austreten, zurueckziehen, loeschen, einladen,
    besitzUebergeben, besitzAnnehmen, besitzAblehnen, technikUebernimmt, gegenstelleEntscheid, aenderungEntscheid, aenderungZurueck, unterlageWechsel, abgleich, GEROUTET_HINWEIS };
})();
