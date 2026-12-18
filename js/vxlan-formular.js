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
  const json = (methode, body) => ({ method: methode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  async function antwort(r) { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`); return d; }
  function abgleichText(d) {
    const a = d && d.abgleich;
    if (!a || a.ok !== false) return '';
    return 'Gespeichert, aber der Router meldet: ' + (a.errors || []).map(e => e.error).join('; ');
  }

  let zustand = { el: null, admin: false, wohnungen: [], vxlans: [] };

  async function liste(el, { admin = false, wohnungen = [] } = {}) {
    zustand = { ...zustand, el, admin, wohnungen };
    el.innerHTML = '<p class="text-gray-400 italic text-sm">Lade…</p>';
    try {
      const d = await antwort(await api('/api/isp/vxlans' + (admin ? '' : '?nur=meine')));
      zustand.vxlans = d.vxlans || [];
    } catch (e) { el.innerHTML = `<p class="text-red-600 text-sm">${esc(e.message)}</p>`; return; }
    if (!zustand.vxlans.length) { el.innerHTML = '<p class="text-gray-400 italic text-sm">Keine VXLANs.</p>'; return; }
    el.innerHTML = zustand.vxlans.map(karte).join('');
  }

  function karte(x) {
    const besitz = x.ist_besitzer;
    const offen = x.wohnungen.filter(w => !w.angenommen_am && x.meine_wohnungen.includes(Number(w.wohnung_id)));
    const dabei = x.meine_wohnungen.filter(w => Number(w) !== Number(x.besitzer_wohnung_id) && x.wohnungen.some(v => Number(v.wohnung_id) === Number(w) && v.angenommen_am));
    const netze = x.netze.map(n => n.eigen
      ? `<li><strong>${esc(n.name || 'Netz #' + n.id)}</strong> · VLAN ${esc(n.vlan_id || '—')} · innen <code>${esc(n.innen === 'untagged' ? 'ungetaggt' : 'tag ' + n.innen)}</code> <span class="text-gray-400">${esc(n.wohnung_bezeichnung || '')} · ${esc(n.status)}</span></li>`
      : `<li class="text-gray-500">innen <code>${esc(n.innen === 'untagged' ? 'ungetaggt' : 'tag ' + n.innen)}</code> · ${esc(n.wohnung_bezeichnung || 'andere Wohnung')}</li>`).join('');
    return `<div class="border rounded p-3 bg-gray-50 text-sm space-y-1">
      <div class="flex items-start justify-between flex-wrap gap-2">
        <div><strong>${esc(x.name || 'VXLAN')}</strong> <span class="font-mono text-xs bg-white border rounded px-1">VNI ${esc(x.vni)}</span>
          <span class="text-xs text-gray-500">Besitzerin ${esc(x.besitzer_bezeichnung || '—')} · ${esc(x.router.bezeichnung || 'Router')}</span></div>
        <div class="flex flex-wrap gap-3 text-xs">
          ${x.meine_wohnungen.filter(w => Number(w) === Number(x.besitzer_wohnung_id) || dabei.includes(w)).map(w =>
            `<button onclick="RosenwegVxlan.dialog({ wohnungId: ${Number(w)}, vxlanId: ${Number(x.id)} })" class="text-blue-600 hover:underline">bearbeiten${x.meine_wohnungen.length > 1 ? ' (' + esc(wohnungName(x, w)) + ')' : ''}</button>`).join('')}
          ${offen.map(w => `<button onclick="RosenwegVxlan.annehmen(${Number(x.id)}, ${Number(w.wohnung_id)})" class="text-green-700 hover:underline">Einladung für ${esc(w.bezeichnung)} annehmen</button>`).join('')}
          ${dabei.map(w => `<button onclick="RosenwegVxlan.austreten(${Number(x.id)}, ${Number(w)})" class="text-red-600 hover:underline">${esc(wohnungName(x, w))} austreten</button>`).join('')}
          ${besitz ? `<button onclick="RosenwegVxlan.loeschen(${Number(x.id)})" class="text-red-600 hover:underline">löschen</button>` : ''}
          ${zustand.admin ? `<button onclick="RosenwegVxlan.abgleich(${Number(x.id)})" class="text-gray-600 hover:underline">neu abgleichen</button>` : ''}
        </div>
      </div>
      <div class="text-xs text-gray-600 font-mono">Quelle ${esc(x.quelle)}:${esc(x.port)} · MTU ${esc(x.mtu)} · Lernen ${x.lernen ? 'an' : 'aus'}</div>
      <div class="text-xs text-gray-600">Gegenstellen: ${x.gegenstellen.length ? x.gegenstellen.map(g => `<span class="font-mono">${esc(g.adresse)}</span>${g.bezeichnung ? ' (' + esc(g.bezeichnung) + ')' : ''}`).join(', ') : '<em>keine</em>'}</div>
      <ul class="text-xs list-disc ml-5">${netze || '<li class="text-gray-400">noch keine Netze</li>'}</ul>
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
  const austreten = (id, w) => confirm('Aus dem VXLAN austreten? Deine Netze fallen heraus.') && aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/wohnungen/${w}`, { method: 'DELETE' })));
  const zurueckziehen = (id, w) => confirm('Einladung zurückziehen? Die Netze dieser Wohnung fallen aus dem VXLAN.') && aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/wohnungen/${w}`, { method: 'DELETE' })));
  const loeschen = id => confirm('VXLAN löschen? Alle Netze fallen heraus.') && aktion(async () => antwort(await api(`/api/isp/vxlans/${id}`, { method: 'DELETE' })));
  const abgleich = id => aktion(async () => ({ abgleich: await antwort(await api(`/api/isp/vxlans/${id}/abgleich`, { method: 'POST' })) }));
  function einladen(id) {
    const el = document.querySelector(`[data-vx-einladen="${Number(id)}"]`);
    const w = (el && el.value || '').trim();
    if (!w) return;
    aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/einladungen`, json('POST', { wohnung: w }))));
  }
  function besitzUebergeben(id, w) {
    const q = prompt('Neue Quelle aus dem Hausblock der neuen Besitzerin (leer = ihre .n0):', '');
    if (q === null) return;
    aktion(async () => antwort(await api(`/api/isp/vxlans/${id}/besitz`, json('PUT', { wohnung_id: w, quelle: q.trim() || undefined }))));
  }

  // ---------------- Formular ----------------
  let f = null;   // { wohnungId, x, daten, admin, nachher }

  async function dialog({ wohnungId, vxlanId = null, admin = zustand.admin, nachher = null }) {
    document.querySelectorAll('[data-modal="vxlan"]').forEach(e => e.remove());
    let daten, x = null;
    try {
      daten = await antwort(await api(`/api/isp/vxlans/formular?wohnung_id=${Number(wohnungId)}${vxlanId ? '&vxlan_id=' + Number(vxlanId) : ''}`));
      if (vxlanId) x = zustand.vxlans.find(v => v.id === vxlanId) || (await antwort(await api('/api/isp/vxlans' + (admin ? '' : '?nur=meine')))).vxlans.find(v => v.id === vxlanId);
    } catch (e) { alert('Fehler: ' + e.message); return; }
    const besitz = !x || x.ist_besitzer;
    f = { wohnungId: Number(wohnungId), x, daten, admin, nachher, besitz };
    const eigeneImVx = new Map((x ? x.netze.filter(n => n.eigen && Number(n.wohnung_id) === Number(wohnungId)) : []).map(n => [n.id, n]));
    const zeilen = daten.netze.map(n => {
      const im = eigeneImVx.get(n.id);
      const anders = n.anderes_vxlan;
      const portwl = n.with_wlan ? 'Port + WLAN' : 'Port';
      const innen = im ? im.innen : String(n.vlan_id || '');
      return `<tr data-netz="${Number(n.id)}" class="${anders ? 'text-gray-400' : ''}">
        <td class="p-1"><input type="checkbox" data-im ${im ? 'checked' : ''} ${anders || n.portfreigaben ? 'disabled' : ''} onchange="RosenwegVxlan.pruefen()"></td>
        <td class="p-1">${esc(n.name || 'Netz #' + n.id)}${anders ? `<div class="text-[11px]">hängt an «${esc(anders.name || 'VXLAN')}» (VNI ${esc(anders.vni)})</div>` : ''}${n.portfreigaben ? '<div class="text-[11px] text-amber-700">hat Portweiterleitungen</div>' : ''}</td>
        <td class="p-1 font-mono">${n.vlan_id ? esc(n.vlan_id) : '<span class="text-gray-400">beantragt</span>'}</td>
        <td class="p-1">${portwl}</td>
        <td class="p-1 whitespace-nowrap"><label class="mr-2"><input type="radio" name="vx-untagged" data-untagged ${innen === 'untagged' ? 'checked' : ''} ${anders ? 'disabled' : ''} onchange="RosenwegVxlan.pruefen()" onclick="RosenwegVxlan.radioUmschalten(this)"> ungetaggt</label>
          <input type="number" min="1" max="4094" data-tag value="${innen === 'untagged' ? esc(n.vlan_id || '') : esc(innen)}" ${anders ? 'disabled' : ''} class="border rounded px-1 w-20" title="Tag innen" oninput="RosenwegVxlan.pruefen()"></td>
      </tr>`;
    }).join('');
    const g = x ? x.gegenstellen : [];
    const quellen = daten.quellen.map(q => `<option value="${esc(q.ip)}" ${(x ? x.quelle === q.ip : q.vorgabe) ? 'selected' : ''}>${esc(q.ip)}${q.hinweis ? ' — ' + esc(q.hinweis) : ''}</option>`).join('')
      + (x && !daten.quellen.some(q => q.ip === x.quelle) ? `<option value="${esc(x.quelle)}" selected>${esc(x.quelle)}</option>` : '');
    const ro = besitz ? '' : 'disabled';
    const html = `<div data-modal="vxlan" class="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onclick="this.remove()">
      <div onclick="event.stopPropagation()" class="bg-white rounded-lg shadow-xl max-w-2xl w-full p-5 max-h-[92vh] overflow-y-auto text-sm space-y-3">
        <h2 class="font-bold">${x ? `VXLAN «${esc(x.name || 'VXLAN')}» (VNI ${esc(x.vni)})` : 'Neues VXLAN'}</h2>
        <p class="text-xs text-gray-500">Der Usernetz-Router legt eine Brücke zwischen den gewählten Netzen und dem VXLAN an. Adressen, Routing und Sicherheit im Netz gehören dir: der Router macht kein Gateway, kein DHCP und kein NAT.${daten.router ? ` Router: ${esc(daten.router.bezeichnung || '')}.` : ''}</p>
        ${daten.hinweis ? `<p class="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">${esc(daten.hinweis)}</p>` : ''}
        ${besitz ? '' : '<p class="text-xs text-gray-600 bg-gray-50 border rounded p-2">Die Einstellungen des VXLANs bestimmt die Besitzer-Wohnung. Du wählst hier nur, welche deiner Netze im VXLAN sind.</p>'}
        <div><label class="block text-xs font-medium text-gray-700">Name</label>
          <input id="vx-name" maxlength="32" value="${esc(x ? x.name || '' : '')}" ${ro} placeholder="z. B. Juro" class="w-full border rounded px-2 py-1"></div>
        <div>
          <label class="block text-xs font-medium text-gray-700">Netze im VXLAN</label>
          <table class="w-full text-xs border mt-1"><thead class="bg-gray-50 text-left"><tr><th class="p-1">im VXLAN</th><th class="p-1">Name</th><th class="p-1">Rosenweg-VLAN</th><th class="p-1">Port/WLAN</th><th class="p-1">Lage innen</th></tr></thead>
            <tbody>${zeilen || '<tr><td colspan="5" class="p-2 text-gray-400 italic">Diese Wohnung hat noch keine Netze — zuerst ein Netz beantragen.</td></tr>'}</tbody></table>
          ${daten.belegte_innen.length ? `<p class="text-[11px] text-gray-500 mt-1">Schon belegt durch andere Wohnungen: ${daten.belegte_innen.map(b => esc(b.innen === 'untagged' ? 'ungetaggt' : 'tag ' + b.innen) + ' (' + esc(b.wohnung_bezeichnung || '') + ')').join(', ')}</p>` : ''}
          <p id="vx-netze-fehler" class="text-xs text-red-600 mt-1"></p>
        </div>
        <div><label class="block text-xs font-medium text-gray-700">Quelle (eigene Adresse des VXLANs im Hausnetz)</label>
          <select id="vx-quelle" ${ro} class="w-full border rounded px-2 py-1 font-mono">${quellen}</select></div>
        <div><label class="block text-xs font-medium text-gray-700">Gegenstellen</label>
          <p class="text-[11px] text-gray-500">Die Liste ist zugleich die Freigabe: der Router nimmt VXLAN nur von diesen Adressen an. Gegenstellen sollten per Kabel am Hausnetz hängen.</p>
          <div id="vx-gegenstellen" class="space-y-1 mt-1"></div>
          ${besitz ? `<button onclick="RosenwegVxlan.gegenstelleDazu()" class="text-xs text-blue-600 hover:underline mt-1">+ Gegenstelle</button>
          <datalist id="vx-vorschlaege">${daten.vorschlaege.map(v => `<option value="${esc(v.adresse)}">${esc(v.bezeichnung || '')}</option>`).join('')}</datalist>
          ${daten.vorschlaege.length ? `<div class="text-[11px] text-gray-500 mt-1">Vorschläge: ${daten.vorschlaege.map((v, i) => `<button onclick="RosenwegVxlan.vorschlag(${i})" class="underline">${esc(v.adresse)}${v.bezeichnung ? ' ' + esc(v.bezeichnung) : ''}</button>`).join(' · ')}</div>` : ''}` : ''}
        </div>
        <details ${x ? '' : ''} class="border rounded p-2"><summary class="cursor-pointer text-xs font-medium text-gray-700">Erweitert (VNI, Port, MTU, Lernen)</summary>
          <div class="grid grid-cols-2 gap-2 mt-2">
            <div><label class="block text-xs text-gray-600">VNI (1–16777215)</label><input id="vx-vni" type="number" min="1" max="16777215" ${ro} value="${esc(x ? x.vni : (daten.vni_vorschlag || ''))}" class="w-full border rounded px-2 py-1"></div>
            <div><label class="block text-xs text-gray-600">UDP-Port</label><input id="vx-port" type="number" min="1" max="65535" ${ro} value="${esc(x ? x.port : daten.vorgaben.port)}" class="w-full border rounded px-2 py-1"></div>
            <div><label class="block text-xs text-gray-600">MTU (1280–1500)</label><input id="vx-mtu" type="number" min="1280" max="1500" ${ro} value="${esc(x ? x.mtu : daten.vorgaben.mtu)}" class="w-full border rounded px-2 py-1">
              <p class="text-[11px] text-gray-500">Bei 1500 fragmentiert das äussere Paket; tiefer (z. B. 1450) vermeidet das, dann im eigenen Netz MTU/MSS anpassen.</p></div>
            <div><label class="flex items-center gap-2 text-xs mt-5"><input id="vx-lernen" type="checkbox" ${ro} ${(x ? x.lernen : daten.vorgaben.lernen) ? 'checked' : ''}> MAC-Lernen (sonst Flut-Kopie an jede Gegenstelle)</label></div>
          </div>
        </details>
        ${besitz && !admin ? `<label class="flex items-start gap-2 text-xs bg-amber-50 border border-amber-200 rounded p-2"><input id="vx-schleife" type="checkbox" class="mt-0.5"> <span>${esc(daten.schleife_hinweis)} Ich habe das geprüft.</span></label>` : ''}
        <p id="vx-fehler" class="text-xs text-red-600"></p>
        <div class="flex justify-end gap-2">
          <button onclick="this.closest('[data-modal]').remove()" class="px-3 py-1.5 bg-gray-100 rounded">Abbrechen</button>
          <button id="vx-speichern" onclick="RosenwegVxlan.speichern()" class="px-3 py-1.5 bg-blue-600 text-white rounded">Speichern</button>
        </div>
      </div></div>`;
    document.body.insertAdjacentHTML('beforeend', html);
    for (const e of g) gegenstelleDazu(e.adresse, e.bezeichnung || '');
    if (!g.length && besitz) gegenstelleDazu();
    pruefen();
  }

  function gegenstelleDazu(adresse = '', bezeichnung = '') {
    const box = document.getElementById('vx-gegenstellen');
    if (!box) return;
    const leer = [...box.querySelectorAll('[data-g-adresse]')].find(i => !i.value);
    if (adresse && leer) { leer.value = adresse; leer.parentElement.querySelector('[data-g-name]').value = bezeichnung; return; }
    if (adresse && [...box.querySelectorAll('[data-g-adresse]')].some(i => i.value === adresse)) return;
    const ro = f && f.besitz ? '' : 'disabled';
    box.insertAdjacentHTML('beforeend', `<div class="flex gap-1">
      <input data-g-adresse list="vx-vorschlaege" ${ro} value="${esc(adresse)}" placeholder="100.64.99.92" class="border rounded px-2 py-1 font-mono w-40">
      <input data-g-name ${ro} value="${esc(bezeichnung)}" maxlength="80" placeholder="Bezeichnung (optional)" class="border rounded px-2 py-1 flex-1">
      ${ro ? '' : '<button onclick="this.parentElement.remove()" class="text-red-600 px-1" title="entfernen">✕</button>'}</div>`);
  }

  function vorschlag(i) { const v = f && f.daten.vorschlaege[i]; if (v) gegenstelleDazu(v.adresse, v.bezeichnung || ''); }

  // Ein gewaehltes «ungetaggt» laesst sich durch nochmaliges Klicken loesen
  function radioUmschalten(el) {
    if (el.dataset.war === '1') { el.checked = false; el.dataset.war = ''; }
    else { document.querySelectorAll('[data-modal="vxlan"] [data-untagged]').forEach(r => { r.dataset.war = ''; }); el.dataset.war = '1'; }
    pruefen();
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
    return !fehler;
  }

  async function speichern() {
    const fe = document.getElementById('vx-fehler'), knopf = document.getElementById('vx-speichern');
    fe.textContent = '';
    if (!pruefen()) { fe.textContent = 'Bitte die markierten Netze korrigieren.'; return; }
    const netze = zuordnung().map(({ antrag_id, innen }) => ({ antrag_id, innen: innen === 'untagged' ? 'untagged' : Number(innen) }));
    const gegenstellen = [...document.querySelectorAll('#vx-gegenstellen > div')].map(d => ({
      adresse: d.querySelector('[data-g-adresse]').value.trim(), bezeichnung: d.querySelector('[data-g-name]').value.trim() || null,
    })).filter(g => g.adresse);
    const felder = {
      name: document.getElementById('vx-name').value.trim() || null,
      quelle: document.getElementById('vx-quelle').value,
      vni: Number(document.getElementById('vx-vni').value),
      port: Number(document.getElementById('vx-port').value),
      mtu: Number(document.getElementById('vx-mtu').value),
      lernen: document.getElementById('vx-lernen').checked,
      gegenstellen,
      schleife_bestaetigt: !!document.getElementById('vx-schleife')?.checked || f.admin,
    };
    if (f.besitz && !f.admin && !felder.schleife_bestaetigt) { fe.textContent = 'Bitte den Hinweis zu Schleifen bestätigen.'; return; }
    knopf.disabled = true;
    try {
      let d;
      if (!f.x) d = await antwort(await api('/api/isp/vxlans', json('POST', { ...felder, wohnung_id: f.wohnungId, netze })));
      else {
        if (f.besitz) d = await antwort(await api(`/api/isp/vxlans/${f.x.id}`, json('PUT', felder)));
        const t0 = abgleichText(d);
        d = await antwort(await api(`/api/isp/vxlans/${f.x.id}/netze`, json('PUT', { wohnung_id: f.wohnungId, netze })));
        if (t0 && !abgleichText(d)) d = { abgleich: { ok: false, errors: [{ error: t0 }] } };
      }
      const t = abgleichText(d);
      document.querySelector('[data-modal="vxlan"]')?.remove();
      if (t) alert(t);
      await neuLaden();
      if (f.nachher) f.nachher();
    } catch (e) { fe.textContent = e.message; knopf.disabled = false; }
  }

  // Auswahl der Wohnung fuer ein neues VXLAN (Bewohner: eigene; Technik: Nummer)
  function neu({ admin = zustand.admin, wohnungen = zustand.wohnungen } = {}) {
    if (admin && !wohnungen.length) {
      const w = prompt('Besitzer-Wohnung (ID):');
      if (w && /^\d+$/.test(w.trim())) dialog({ wohnungId: Number(w.trim()), admin });
      return;
    }
    if (wohnungen.length === 1) return dialog({ wohnungId: wohnungen[0].wohnung_id, admin });
    document.querySelectorAll('[data-modal="vxlan-wohnung"]').forEach(e => e.remove());
    document.body.insertAdjacentHTML('beforeend', `<div data-modal="vxlan-wohnung" class="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onclick="this.remove()">
      <div onclick="event.stopPropagation()" class="bg-white rounded-lg shadow-xl max-w-sm w-full p-5 text-sm">
        <h2 class="font-bold mb-2">Besitzer-Wohnung des VXLANs</h2>
        <select id="vx-wohnung-wahl" class="w-full border rounded px-2 py-1">${wohnungen.map(w => `<option value="${Number(w.wohnung_id)}">${esc(w.bezeichnung)}</option>`).join('')}</select>
        <p class="text-xs text-gray-500 mt-1">Die Quelle kommt aus dem Hausblock dieser Wohnung.</p>
        <div class="flex justify-end gap-2 mt-3">
          <button onclick="this.closest('[data-modal]').remove()" class="px-3 py-1.5 bg-gray-100 rounded">Abbrechen</button>
          <button onclick="const w = Number(document.getElementById('vx-wohnung-wahl').value); this.closest('[data-modal]').remove(); RosenwegVxlan.dialog({ wohnungId: w })" class="px-3 py-1.5 bg-blue-600 text-white rounded">Weiter</button>
        </div></div></div>`);
  }

  window.RosenwegVxlan = { liste, dialog, neu, speichern, pruefen, radioUmschalten, gegenstelleDazu, vorschlag, annehmen, austreten, zurueckziehen, loeschen, einladen, besitzUebergeben, abgleich };
})();
