// ═══════════════════════════════════════════════════════════════════
// SICHERUNGEN — reine Hilfen für Abbild-Stand, Vorbereitung, Wiederherstellen
// und Umstellen (ohne Netz und Datenbank; Tests: test/sicherungen-vm.test.js)
//
// Hintergrund: Rosenweg/os-stationen, sicherung/README.md, und die Lehren aus
// VM 9001 (r9-pc1, 26.11.2026): Abbild veraltet, machine pc-i440fx-11.1,
// Beschreibung „Netz bewusst aus“ obwohl net0 und eine EFI-Disk da waren.
// ═══════════════════════════════════════════════════════════════════

const MASCHINE = 'pc-q35-11.1';
const VMID_VON = 9001;
const VMID_BIS = 9999;

const kurz = (v, max = 200) => (v == null ? '' : String(v).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max));

// ─── Abbild-Stand ──────────────────────────────────────────────────

/** version.txt / /etc/rosenweg-sicherung-version (Schlüssel=Wert) -> Objekt oder null. */
function abbildVersionParsen(roh) {
  const o = {};
  for (const zeile of String(roh || '').split('\n')) {
    const i = zeile.indexOf('=');
    if (i <= 0) continue;
    const k = zeile.slice(0, i).trim();
    if (!['commit', 'sicherung_commit', 'sicherung_datum', 'bau', 'ungespeichert'].includes(k)) continue;
    o[k] = kurz(zeile.slice(i + 1).trim(), 60);
  }
  if (!o.commit && !o.bau && !o.sicherung_commit) return null;
  const hash = (h) => (/^[0-9a-f]{7,40}$/.test(h || '') ? h : null);
  const datum = (d) => { const t = Date.parse(d || ''); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
  return {
    commit: hash(o.commit),
    sicherung_commit: hash(o.sicherung_commit),
    sicherung_datum: datum(o.sicherung_datum),
    bau: datum(o.bau),
    ungespeichert: o.ungespeichert === '1',
  };
}

/** Das `abbild`-Objekt aus rosenweg-status --json (gleiche Felder). */
function abbildAusStatus(j) {
  if (!j || typeof j !== 'object') return null;
  const hash = (h) => (/^[0-9a-f]{7,40}$/.test(String(h || '')) ? String(h) : null);
  const datum = (d) => { const t = Date.parse(d || ''); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
  const a = { commit: hash(j.commit), sicherung_commit: hash(j.sicherung_commit), sicherung_datum: datum(j.sicherung_datum), bau: datum(j.bau), ungespeichert: j.ungespeichert === true };
  return a.commit || a.bau ? a : null;
}

/**
 * Ist dieser Stand veraltet? soll = {sha, datum, titel} des letzten Commits
 * unter sicherung/ auf main (oder null, wenn unbekannt).
 * Rückgabe {stufe: 'ok'|'warnung'|'info'|'unbekannt', text}.
 *   - Abbild ohne Stand (älter als dieses Feature): warnung
 *   - gleicher Commit: ok
 *   - anderer Commit und der von main ist neuer: warnung (veraltet)
 *   - anderer Commit, aber das Abbild ist nicht älter (Bau von einem Zweig): info
 *   - ungespeicherte Änderungen beim Bau: info (kommt zusätzlich)
 */
function abbildBewerten(version, soll) {
  if (!version) return { stufe: 'warnung', veraltet: true, text: 'Das Abbild auf dem Netzstart-Server trägt keinen Stand (älter als die Versionsanzeige) – neu bauen und ausrollen.' };
  const zusatz = version.ungespeichert ? ' (beim Bau waren Änderungen nicht committet)' : '';
  if (!soll || !soll.sha) {
    return { stufe: 'unbekannt', veraltet: null, text: `Stand ${(version.sicherung_commit || version.commit || '?').slice(0, 8)}; der aktuelle Stand auf main ist nicht abrufbar${zusatz}.` };
  }
  const gleich = version.sicherung_commit && (soll.sha.startsWith(version.sicherung_commit) || version.sicherung_commit.startsWith(soll.sha));
  if (gleich) return { stufe: version.ungespeichert ? 'info' : 'ok', veraltet: false, text: `Abbild entspricht dem letzten Stand von sicherung/ auf main${zusatz}.` };
  const sollZeit = Date.parse(soll.datum || '');
  const istZeit = Date.parse(version.sicherung_datum || version.bau || '');
  if (Number.isFinite(sollZeit) && Number.isFinite(istZeit) && istZeit >= sollZeit) {
    return { stufe: 'info', veraltet: false, text: `Abbild weicht von main ab, ist aber nicht älter (Bau von einem Zweig?)${zusatz}.` };
  }
  const titel = soll.titel ? `: „${kurz(soll.titel, 80)}“` : '';
  return { stufe: 'warnung', veraltet: true, text: `Abbild ist älter als der letzte Commit unter sicherung/ auf main${titel} – vor dem Sichern neu bauen und ausrollen.` };
}

// ─── Vorbereitung (Agent-Befehl sicherung_vorbereiten) ─────────────

/**
 * Ergebnistext des Agenten: „ROSENWEG-VORBEREITUNG {json}“ -> Objekt oder null.
 * Nur bekannte Felder, Werte begrenzt.
 */
function vorbereitungParsen(textRoh) {
  const t = String(textRoh || '');
  const i = t.indexOf('ROSENWEG-VORBEREITUNG ');
  if (i < 0) return null;
  let j;
  try { j = JSON.parse(t.slice(i + 'ROSENWEG-VORBEREITUNG '.length).split('\n')[0]); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const wahl = (v, erlaubt, vorgabe) => (erlaubt.includes(v) ? v : vorgabe);
  return {
    treiber: wahl(j.treiber, ['ok', 'fehler'], 'unbekannt'),
    treiber_fehler: kurz(j.treiber_fehler, 200),
    gastagent: wahl(j.gastagent, ['ok', 'fehlt'], 'unbekannt'),
    secure_boot: wahl(j.secure_boot, ['aus', 'an', 'bios'], 'unbekannt'),
    bitlocker: wahl(j.bitlocker, ['aus', 'an'], 'unbekannt'),
    bitlocker_laufwerke: Array.isArray(j.bitlocker_laufwerke) ? j.bitlocker_laufwerke.slice(0, 8).map((x) => kurz(x, 8)) : [],
    windows_build: Number.isFinite(Number(j.windows_build)) ? Number(j.windows_build) : null,
  };
}

/**
 * Was die Seite zum Schritt „Für Sicherung vorbereiten“ sagt.
 * b = letzter Befehl sicherung_vorbereiten (wie agentInfos ihn liefert) oder null.
 * Rückgabe { zustand: 'offen'|'wartet'|'ok'|'warnung'|'fehler', ... , hinweise: [] }
 */
function vorbereitungBewerten(b, jetzt = new Date()) {
  if (!b) return { zustand: 'offen', hinweise: [], text: 'Noch nicht vorbereitet.' };
  if (!b.erledigt_am) {
    const verfallen = b.gueltig_bis && new Date(b.gueltig_bis) < jetzt;
    return { zustand: verfallen ? 'fehler' : 'wartet', hinweise: [], text: verfallen ? 'Der Befehl ist verfallen, bevor der PC ihn abgeholt hat.' : (b.abgeholt_am ? 'Läuft auf dem PC (Treiber werden eingespielt) …' : 'Wartet darauf, dass der PC den Befehl abholt …') };
  }
  const v = vorbereitungParsen(b.text);
  const hinweise = [];
  if (b.ergebnis !== 'ok' || !v || v.treiber !== 'ok') {
    return { zustand: 'fehler', ergebnis: v, hinweise, text: kurz(v?.treiber_fehler || b.text || `Ergebnis: ${b.ergebnis}`, 300), erledigt_am: b.erledigt_am };
  }
  if (v.secure_boot === 'an') hinweise.push('Secure Boot ist an: der Netzstart wird von der Firmware abgewiesen. Erst im BIOS ausschalten.');
  if (v.secure_boot === 'bios') hinweise.push('Der PC startet im BIOS-Modus (kein UEFI): der einmalige Netzstart per Windows geht nicht, nur von Hand.');
  if (v.secure_boot === 'unbekannt') hinweise.push('Secure Boot ließ sich nicht feststellen.');
  if (v.bitlocker === 'an') hinweise.push(`BitLocker ist an${v.bitlocker_laufwerke.length ? ' (' + v.bitlocker_laufwerke.join(', ') + ')' : ''}: Wiederherstellungsschlüssel sichern (manage-bde -protectors -get C:), sonst ist das Abbild wertlos.`);
  if (v.gastagent !== 'ok') hinweise.push('Der QEMU-Gast-Agent fehlt: die Umstellung auf virtio und sauberes Herunterfahren der VM gehen nicht.');
  const warnung = hinweise.length > 0;
  return { zustand: warnung ? 'warnung' : 'ok', ergebnis: v, hinweise, text: warnung ? 'Vorbereitet, mit Hinweisen.' : 'Treiber und Gast-Agent installiert, Secure Boot aus, kein BitLocker.', erledigt_am: b.erledigt_am };
}

// ─── Wiederherstellen ──────────────────────────────────────────────

/** VM-Nummer im Bereich der PC-Abbilder? */
const vmidImBereich = (v) => Number.isInteger(Number(v)) && Number(v) >= VMID_VON && Number(v) <= VMID_BIS;

/** `qm config`-Antwort der PVE-API: key -> Wert, ohne digest und ohne Beschreibung. */
const konfigWert = (k, name) => (k && k[name] != null ? String(k[name]) : null);

/** Eine Zeile "key=value,key=value" einer net/drive-Angabe als Objekt (der erste Teil ohne = heisst `_`). */
function optionenParsen(zeile) {
  const o = {};
  String(zeile || '').split(',').forEach((t, i) => {
    const j = t.indexOf('=');
    if (j < 0) { if (i === 0) o._ = t; else o[t] = ''; } else o[t.slice(0, j)] = t.slice(j + 1);
  });
  return o;
}

/** net0 -> {modell, mac, bruecke, link_down, ...} */
function netParsen(zeile) {
  const o = optionenParsen(zeile);
  const modell = Object.keys(o).find((k) => /^(virtio|e1000|e1000e|rtl8139|vmxnet3)$/.test(k)) || null;
  return { modell, mac: modell ? String(o[modell]).toUpperCase() : null, bruecke: o.bridge || null, link_down: o.link_down === '1', roh: o };
}

/**
 * Nach dem Restore: was an der Konfiguration noch zu richten ist.
 *   konfig       GET /nodes/<n>/qemu/<id>/config
 *   secureBoot   'aus'|'an'|null (aus der Vorbereitung; null = unbekannt, wird wie „aus“ behandelt)
 *   pcMacs       MACs des echten PCs (aa:bb:… oder aa-bb-…), die NIE in der VM stehen dürfen
 *   speicher     Speicher der EFI-Disk
 * Rückgabe { set: {schlüssel: wert}, loeschen: [schlüssel], hinweise: [text] }
 */
function konfigKorrektur(konfig, { secureBoot = null, pcMacs = [], speicher = 'vms' } = {}) {
  const set = {};
  const loeschen = [];
  const hinweise = [];
  const k = konfig || {};

  // machine fest pc-q35-11.1 (VM 9001 stand auf pc-i440fx-11.1)
  if (konfigWert(k, 'machine') !== MASCHINE) {
    hinweise.push(`machine war ${konfigWert(k, 'machine') || '(keine)'}, jetzt ${MASCHINE}`);
    set.machine = MASCHINE;
  }

  // Netz: verbunden, eigene MAC, nie die des PCs
  const norm = (m) => String(m || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  const pc = new Set((pcMacs || []).map(norm).filter(Boolean));
  const net = konfigWert(k, 'net0');
  if (!net) {
    set.net0 = 'virtio,bridge=vmbr0';
    hinweise.push('keine Netzwerkkarte in der Sicherung: net0 an vmbr0 angelegt (neue MAC von Proxmox)');
  } else {
    const n = netParsen(net);
    let zeile = net;
    let geaendert = false;
    if (n.mac && pc.has(norm(n.mac))) {
      // Proxmox vergibt eine neue MAC, wenn keine dasteht.
      zeile = `${n.modell || 'virtio'},bridge=${n.bruecke || 'vmbr0'}`;
      hinweise.push('net0 hatte die MAC des echten PCs: ersetzt durch eine neue von Proxmox');
      geaendert = true;
    }
    if (n.link_down) {
      zeile = zeile.split(',').filter((t) => !t.startsWith('link_down=')).join(',');
      hinweise.push('net0 war getrennt (link_down): verbunden');
      geaendert = true;
    }
    if (geaendert) set.net0 = zeile;
  }

  // EFI-Disk bei UEFI: pre-enrolled-keys nach Secure Boot am PC
  if (konfigWert(k, 'bios') === 'ovmf') {
    const efi = konfigWert(k, 'efidisk0');
    const gewuenscht = secureBoot === 'an' ? 1 : 0;
    if (!efi) {
      set.efidisk0 = `${speicher}:1,efitype=4m,pre-enrolled-keys=${gewuenscht}`;
      hinweise.push(`EFI-Disk angelegt (pre-enrolled-keys=${gewuenscht}${secureBoot ? '' : ', Secure Boot am PC unbekannt, wie „aus“ behandelt'})`);
    } else if (optionenParsen(efi)['pre-enrolled-keys'] !== String(gewuenscht)) {
      hinweise.push(`EFI-Disk steht auf pre-enrolled-keys=${optionenParsen(efi)['pre-enrolled-keys'] ?? '(nicht gesetzt)'}, der PC hatte Secure Boot ${secureBoot || 'unbekannt'}: bitte von Hand prüfen`);
    }
  }
  return { set, loeschen, hinweise };
}

/**
 * Beschreibung der VM aus der ECHTEN Konfiguration (nach den Korrekturen),
 * nie aus Annahmen. konfig wie von der PVE-API.
 */
function beschreibungAusKonfig(konfig, { snapshot, ns, secureBoot, zeit = new Date() } = {}) {
  const k = konfig || {};
  const z = [];
  z.push(`Aus der Sicherung ${kurz(snapshot, 80) || '(unbekannt)'}${ns ? ' (' + kurz(ns, 60) + ')' : ''}, wiederhergestellt ${zeit.toISOString().replace(/\.\d+Z$/, 'Z')} über /sicherungen.`);
  z.push('');
  const disks = Object.keys(k).filter((x) => /^(sata|scsi|virtio|ide)\d+$/.test(x) && !/media=cdrom/.test(k[x])).sort();
  const bus = disks.length ? disks[0].replace(/\d+$/, '') : '?';
  z.push(`machine ${konfigWert(k, 'machine') || '?'}, bios ${konfigWert(k, 'bios') || 'seabios'}, ${konfigWert(k, 'memory') || '?'} MiB, ${konfigWert(k, 'cores') || '?'} Kerne, cpu ${konfigWert(k, 'cpu') || '(Standard)'}, Platten an ${bus}.`);
  const net = konfigWert(k, 'net0');
  if (!net) z.push('Netz: keine Netzwerkkarte.');
  else {
    const n = netParsen(net);
    z.push(`Netz: net0 an ${n.bruecke || '?'}, ${n.link_down ? 'GETRENNT (link_down)' : 'verbunden'}, eigene MAC ${n.mac || '?'} (von Proxmox erzeugt, nicht die des PCs).`);
  }
  const efi = konfigWert(k, 'efidisk0');
  if (konfigWert(k, 'bios') === 'ovmf') {
    z.push(efi ? `EFI-Disk: ${efi.split(',')[0]}, pre-enrolled-keys=${optionenParsen(efi)['pre-enrolled-keys'] ?? '?'} (Secure Boot am PC: ${secureBoot || 'unbekannt'}).` : 'EFI-Disk: keine.');
  }
  if (bus === 'sata') z.push('Startet an SATA; „Auf virtio umstellen“ auf /sicherungen macht es schneller.');
  return z.join('\n');
}

/** PBS-Snapshot-Zeit (Sekunden) -> "2026-11-26T19:57:12Z" wie im Proxmox-Volume-Namen. */
const snapshotZeit = (sek) => new Date(Number(sek) * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

module.exports = {
  MASCHINE, VMID_VON, VMID_BIS,
  abbildVersionParsen, abbildAusStatus, abbildBewerten,
  vorbereitungParsen, vorbereitungBewerten,
  vmidImBereich, konfigKorrektur, beschreibungAusKonfig, netParsen, optionenParsen, snapshotZeit,
};
