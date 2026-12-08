// ═══════════════════════════════════════════════════════════════════
// SICHERUNGEN — reine Logik ohne Netz und Datenbank (routes/sicherungen.js)
//
// Zwei Dinge, die die Seite sicherungen.html zeigt:
//   1. was auf dem Proxmox Backup Server liegt (je Gruppe: letzte Sicherung,
//      Alter, Grösse, Prüfung) und ob etwas älter ist als erwartet;
//   2. den Stand eines PCs im Sicherungs-System (Rosenweg/os-stationen,
//      sicherung/), gelesen aus `rosenweg-status --json` bzw.
//      /run/sichern/status.
//
// Alles hier ist ohne Seiteneffekt und wird von api/test/sicherungen.test.js
// geprüft.
// ═══════════════════════════════════════════════════════════════════

const V = require('./sicherungen-vm');
const STUNDE = 60 * 60 * 1000;

// ─── MAC-Adressen ──────────────────────────────────────────────────

/**
 * MAC in die Schreibweise der Vormerkung: klein, mit Bindestrichen
 * (aa-bb-cc-dd-ee-ff) — so heisst die Datei auf CT 135
 * (/srv/pxe/sicherung/vorgemerkt/<mac>.ipxe, iPXE ${net0/mac:hexhyp}).
 * Nimmt auch Doppelpunkte, Punkte (Cisco) und nackte 12 Hexzeichen.
 * Gibt null zurück, wenn es keine MAC ist.
 */
function macNorm(roh) {
  if (roh == null) return null;
  const hex = String(roh).trim().toLowerCase().replace(/[:\-.\s]/g, '');
  if (!/^[0-9a-f]{12}$/.test(hex)) return null;
  // Multicast-Bit gesetzt oder alles Null: keine Netzkarte, sondern ein Tippfehler.
  if (hex === '000000000000' || (parseInt(hex.slice(0, 2), 16) & 1)) return null;
  return hex.match(/../g).join('-');
}

/** aa-bb-… -> aa:bb:… (so meldet UniFi die Clients). */
function macDoppelpunkt(mac) {
  const m = macNorm(mac);
  return m ? m.replace(/-/g, ':') : null;
}

// ─── Was sich sichern lässt ────────────────────────────────────────

/** Rollen aus der Stationen-Verwaltung, die keine Computer mit Platte und Netzstart sind. */
const KEINE_PCS = { chromecast: 'Ein Chromecast lässt sich nicht sichern', kiosk: 'Dieses Gerät lässt sich nicht als PC sichern' };
const PROXMOX_MAC = 'bc-24-11'; // Vorsatz der MACs, die Proxmox seinen VMs gibt

/**
 * Warum sich dieses Gerät hier nicht sichern lässt (Text für Menschen), sonst null.
 * Eigene VMs sichert Proxmox selbst; der Netzstart würde sie nur unnötig neu starten.
 * z = Zeile aus stationenLesen (role, hardware, p_mac).
 */
function nichtSicherbar(z) {
  if (KEINE_PCS[z.role]) return KEINE_PCS[z.role];
  const macs = [z.p_mac, ...Object.values(z.hardware?.macs || {})].map(macNorm).filter(Boolean);
  if (/qemu|proxmox/i.test(z.hardware?.hersteller || '') || macs.some((m) => m.startsWith(PROXMOX_MAC))) {
    return 'Das ist eine eigene VM – die sichert Proxmox selbst';
  }
  return null;
}

// ─── Kennung und VM-Nummer ─────────────────────────────────────────

/**
 * Kennung für `sichern --id` aus dem Rechnernamen: klein, nur das, was PBS
 * in einer Backup-ID erlaubt (sichern prüft ^[A-Za-z0-9_][A-Za-z0-9._-]*$).
 * „R9-PC1“ -> „r9-pc1“.
 */
function sicherungsId(name) {
  const s = String(name || '').trim().toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9_]+/, '').replace(/-+$/, '')
    .slice(0, 48);
  return /^[a-z0-9_][a-z0-9._-]*$/.test(s) ? s : null;
}

const VMID_AB = 9001;
const VMID_BIS = 9999;

/**
 * Die kleinste VM-Nummer ab 9001, die weder im Cluster noch als PC-Sicherung
 * noch als Zuordnung eines anderen PCs vergeben ist. Feste hohe Nummern je
 * PC (sicherung/README.md): gäbe es die Nummer als VM, stünde die Sicherung
 * in deren Reiter „Backup“.
 */
function naechsteVmid(belegt, ab = VMID_AB, bis = VMID_BIS) {
  const b = new Set([...belegt].map(Number));
  for (let n = ab; n <= bis; n++) if (!b.has(n)) return n;
  return null;
}

// ─── Status des Sicherungs-Systems ─────────────────────────────────

const ZUSTAENDE = ['wartet', 'laeuft', 'erfolg', 'nicht_in_ordnung', 'fehler'];
const ENDZUSTAENDE = ['erfolg', 'nicht_in_ordnung', 'fehler'];

/** /run/sichern/status (key=value je Zeile) -> Objekt. */
function statusKvParsen(text) {
  const o = {};
  for (const zeile of String(text || '').split('\n')) {
    const i = zeile.indexOf('=');
    if (i <= 0) continue;
    const k = zeile.slice(0, i).trim();
    if (!/^[a-z_][a-z0-9_]*$/.test(k)) continue;
    o[k] = zeile.slice(i + 1).trim();
  }
  return o;
}

const zahl = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const text = (v, max = 300) => (v == null ? '' : String(v).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max));

/**
 * Antwort der Statusabfrage über SSH vereinheitlichen. Die Abfrage gibt
 * entweder das JSON von `rosenweg-status --json` aus oder — auf einem älteren
 * Abbild ohne rosenweg-status — eine Zeile „#kv“ und danach den Inhalt von
 * /run/sichern/status. Fehlt die Datei, wartet das System auf den Start.
 *
 * Ergebnis (alles, was die Seite braucht, und nichts sonst):
 *   { zustand, rechner, ipv4[], platten[{name,groesse,modell,nur_gelesen}],
 *     id, snapshot, grund, schritt:{nr,zahl,name}, promille, rest_s, stand }
 */
function liveStatus(roh) {
  const s = String(roh || '').trim();
  let j = null;
  if (s.startsWith('{')) {
    try { j = JSON.parse(s); } catch { j = null; }
  }
  if (j && typeof j === 'object') {
    const zustand = ZUSTAENDE.includes(j.zustand) ? j.zustand : 'wartet';
    return {
      zustand,
      rechner: text(j.rechner, 80),
      ipv4: Array.isArray(j.ipv4) ? j.ipv4.slice(0, 4).map((x) => text(x, 64)) : [],
      platten: Array.isArray(j.platten) ? j.platten.slice(0, 16).map((p) => ({
        name: text(p.name, 40), groesse: zahl(p.groesse), modell: text(p.modell, 80), nur_gelesen: p.nur_gelesen === true,
      })) : [],
      id: text(j.id, 80),
      snapshot: text(j.snapshot, 120),
      grund: text(j.grund, 500),
      schritt: {
        nr: zahl(j.schritt?.nr), zahl: zahl(j.schritt?.zahl), name: text(j.schritt?.name, 120),
      },
      promille: zahl(j.gesamt?.promille),
      rest_s: zahl(j.gesamt?.rest),
      stand: zahl(j.stand),
      abbild: V.abbildAusStatus(j.abbild),
    };
  }
  const kv = statusKvParsen(s.replace(/^#kv\s*\n?/, ''));
  const zustand = ZUSTAENDE.includes(kv.zustand) ? kv.zustand : 'wartet';
  const nr = zahl(kv.schritt_nr);
  const anz = zahl(kv.schritt_zahl);
  // Ohne rosenweg-status gibt es keinen Lesezähler; gezählt werden dann nur
  // die abgeschlossenen Schritte.
  let promille = null;
  if (zustand === 'erfolg') promille = 1000;
  else if (nr && anz) promille = Math.round(((nr - 1) / anz) * 1000);
  return {
    zustand,
    rechner: '',
    ipv4: [],
    platten: (kv.platten || '').split(/\s+/).filter(Boolean).slice(0, 16)
      .map((n) => ({ name: text(n, 40), groesse: null, modell: '', nur_gelesen: null })),
    id: text(kv.id, 80),
    snapshot: text(kv.snapshot, 120),
    grund: text(kv.grund, 500),
    schritt: { nr, zahl: anz, name: text(kv.schritt_name, 120) },
    promille,
    rest_s: null,
    stand: zahl(kv.stand),
    abbild: null, // ältere Abbilder kennen ihren Stand nicht
  };
}

// ─── PBS: Erwartungen und Gruppen ──────────────────────────────────

/**
 * „Rosenweg9/pc=0,*=36“ -> [{ns:'Rosenweg9/pc', stunden:0}, {ns:'*', stunden:36}].
 * 0 heisst: keine Altersgrenze (PC-Abbilder entstehen einmalig).
 */
function erwartungenParsen(roh) {
  const liste = [];
  for (const teil of String(roh || '').split(',')) {
    const i = teil.indexOf('=');
    if (i <= 0) continue;
    const ns = teil.slice(0, i).trim();
    const stunden = Number(teil.slice(i + 1).trim());
    if (!ns || !Number.isFinite(stunden) || stunden < 0) continue;
    liste.push({ ns, stunden });
  }
  return liste;
}

/** Stunden für einen Namespace: genauer Eintrag vor „*“; ohne Eintrag null. */
function erwartungFuer(ns, liste) {
  const genau = liste.find((e) => e.ns === ns);
  if (genau) return genau.stunden;
  const stern = liste.find((e) => e.ns === '*');
  return stern ? stern.stunden : null;
}

/**
 * Startzeit aus einer PBS-UPID. Die Prüfung (verification.upid) sagt so, wann
 * zuletzt geprüft wurde.
 * UPID:<node>:<pid>:<pstart>:<task_id>:<starttime hex>:<typ>:<id>:<user>:
 */
function upidZeit(upid) {
  const t = String(upid || '').split(':');
  if (t[0] !== 'UPID' || t.length < 7 || !/^[0-9A-Fa-f]{8}$/.test(t[5])) return null;
  return new Date(parseInt(t[5], 16) * 1000);
}

/**
 * Snapshots eines Namespaces (GET /admin/datastore/<ds>/snapshots?ns=…) zu
 * Gruppen zusammenfassen: je backup-type/backup-id die neueste Sicherung.
 *
 * cluster: Map vmid -> {name, type, status} aus /cluster/resources; für vm-
 * und ct-Gruppen gibt es den Namen dazu, und eine Gruppe, deren VM es nicht
 * mehr gibt, bekommt keine Altersmeldung (sie wird nie wieder neu).
 */
function gruppenAusSnapshots(snapshots, { ns = '', stunden = null, cluster = null, jetzt = new Date() } = {}) {
  const gruppen = new Map();
  for (const s of snapshots || []) {
    const typ = s['backup-type'];
    const id = String(s['backup-id'] ?? '');
    const zeit = Number(s['backup-time']);
    if (!typ || !id || !Number.isFinite(zeit)) continue;
    const key = `${typ}/${id}`;
    let g = gruppen.get(key);
    if (!g) {
      g = { typ, id, anzahl: 0, letzte: null };
      gruppen.set(key, g);
    }
    g.anzahl++;
    if (!g.letzte || zeit > g.letzte['backup-time']) g.letzte = s;
  }

  const raus = [];
  for (const g of gruppen.values()) {
    const s = g.letzte;
    const zeit = new Date(s['backup-time'] * 1000);
    const alterStunden = (jetzt - zeit) / STUNDE;
    const ver = s.verification || null;
    const pruefung = ver?.state === 'ok' ? 'ok' : ver?.state === 'failed' ? 'fehler' : 'offen';
    const geprueftAm = ver ? upidZeit(ver.upid) : null;
    const vm = (g.typ === 'vm' || g.typ === 'ct') && cluster ? cluster.get(Number(g.id)) : null;
    const imCluster = (g.typ === 'vm' || g.typ === 'ct') && cluster ? Boolean(vm) : null;

    let warnung = null;
    if (pruefung === 'fehler') warnung = 'Prüfung fehlgeschlagen';
    else if (stunden && alterStunden > stunden && imCluster !== false) {
      warnung = `älter als ${stunden} h`;
    }
    raus.push({
      ns,
      typ: g.typ,
      id: g.id,
      name: vm?.name || null,
      im_cluster: imCluster,
      anzahl: g.anzahl,
      letzte: zeit.toISOString(),
      alter_stunden: Math.round(alterStunden * 10) / 10,
      groesse: Number.isFinite(Number(s.size)) ? Number(s.size) : null,
      pruefung,
      geprueft_am: geprueftAm ? geprueftAm.toISOString() : null,
      notiz: s.comment ? text(s.comment, 200) : null,
      geschuetzt: Boolean(s.protected),
      warnung,
    });
  }
  // Warnungen zuerst, dann nach Typ und Nummer/Name.
  raus.sort((a, b) => (Boolean(b.warnung) - Boolean(a.warnung))
    || a.typ.localeCompare(b.typ)
    || (Number(a.id) - Number(b.id)) || a.id.localeCompare(b.id));
  return raus;
}

/**
 * VMs und CTs des Clusters, die in keinem Namespace eine Sicherung haben.
 * Vorlagen zählen nicht; sie ändern sich nicht und werden oft bewusst nicht
 * gesichert.
 */
function ohneSicherung(cluster, gruppen) {
  const gesichert = new Set(gruppen.filter((g) => g.typ === 'vm' || g.typ === 'ct').map((g) => Number(g.id)));
  const raus = [];
  for (const [vmid, r] of cluster || []) {
    if (r.template) continue;
    if (!gesichert.has(vmid)) raus.push({ vmid, name: r.name || null, typ: r.type === 'lxc' ? 'ct' : 'vm', status: r.status || null });
  }
  return raus.sort((a, b) => a.vmid - b.vmid);
}


// ─── PCs, die keine Station sind ───────────────────────────────────

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/**
 * Eingabe des Formulars „PC eintragen/ändern“ prüfen (ohne Datenbank).
 * Rückgabe: { fehler } oder { wert: { name, sicherungs_id, mac, adresse, vmid } }.
 * MAC und Adresse dürfen leer sein (die Adresse holt die API sonst aus UniFi,
 * die MAC lässt sich nachtragen); der Name nicht, aus ihm entsteht die
 * Kennung der Sicherung.
 */
function eigenerPcPruefen(roh) {
  const name = String(roh?.name ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!name) return { fehler: 'Bitte einen Namen eintragen (z. B. „Büro-PC 3“)' };
  if (name.length > 60) return { fehler: 'Der Name ist zu lang (höchstens 60 Zeichen)' };
  const sicherungs_id = sicherungsId(name);
  if (!sicherungs_id) return { fehler: 'Aus dem Namen lässt sich keine Kennung bilden – bitte Buchstaben oder Ziffern verwenden' };
  const rohMac = String(roh?.mac ?? '').trim();
  const mac = rohMac ? macNorm(rohMac) : null;
  if (rohMac && !mac) return { fehler: 'Das ist keine MAC-Adresse (z. B. aa:bb:cc:dd:ee:ff)' };
  const adresse = String(roh?.adresse ?? '').trim();
  if (adresse && !IPV4_RE.test(adresse)) return { fehler: 'Adresse: bitte eine IPv4-Adresse wie 10.1.2.3' };
  let vmid = null;
  const rohVm = roh?.vmid == null ? '' : String(roh.vmid).trim();
  if (rohVm) {
    vmid = Number(rohVm);
    if (!Number.isInteger(vmid) || vmid < VMID_AB || vmid > VMID_BIS) {
      return { fehler: `VM-Nummer: eine ganze Zahl von ${VMID_AB} bis ${VMID_BIS} (oder leer lassen, dann wird eine freie vergeben)` };
    }
  }
  return { wert: { name, sicherungs_id, mac, adresse: adresse || null, vmid } };
}

/** Kennung der Datenbankzeile eines selbst eingetragenen PCs. */
const eigeneStationId = (sicherungs_id) => `manuell-${sicherungs_id}`;

// ─── PC neu starten / ausschalten ──────────────────────────────────

/**
 * Darf die Seite dem Sicherungs-System sagen „neu starten“ oder „ausschalten“?
 * Nur bei ERFOLG, und nur wenn dort die Sicherung dieses PCs steht. Die
 * Skripte im Live-System prüfen es ein zweites Mal selbst (massgeblich).
 * Rückgabe: null (ja) oder der Grund auf Deutsch.
 */
function fernbedienungVerweigert(live, sicherungs_id) {
  if (!live || !live.erreichbar) return 'Das Sicherungs-System antwortet nicht';
  const st = live.status;
  if (!st || st.zustand !== 'erfolg') return 'Das geht erst, wenn die Sicherung erfolgreich abgeschlossen ist';
  if (sicherungs_id && st.id && !st.id.startsWith(sicherungs_id)) return 'Dort steht die Sicherung eines anderen PCs';
  return null;
}

// ─── Was fehlt an der Einrichtung — für Menschen ───────────────────

/**
 * einrichtung() liefert Namen von Einstellungen. Hier wird daraus, was die
 * Seite jemandem ohne Technikwissen sagt: was geht nicht, was fehlt, wer
 * richtet es ein. Keine Werte, nie ein Geheimnis — nur, dass etwas fehlt.
 */
function einrichtungErklaeren(e, { vormerkFehler = null } = {}) {
  const raus = [];
  const wer = 'Der Administrator des Servers richtet das einmal ein; das lässt sich hier nicht anklicken.';
  if (e.vormerken?.length) {
    raus.push({
      id: 'vormerken', titel: 'Vormerken ist noch nicht eingerichtet',
      folge: 'Die Knöpfe „Sicherung vormerken“ und „Vormerkung entfernen“ gehen nicht, und nach der Sicherung wird nichts automatisch ausgetragen.',
      fehlt: e.vormerken, wer,
    });
  } else if (vormerkFehler) {
    raus.push({
      id: 'vormerken-ct135', titel: 'Der Netzstart-Server (CT 135) antwortet nicht',
      folge: 'Vormerkungen lassen sich im Moment weder sehen noch setzen oder entfernen.',
      fehlt: [vormerkFehler], wer: 'Die Technik prüft, ob der Container 135 auf Proxmox läuft.',
    });
  }
  if (e.sichern?.length) {
    raus.push({
      id: 'sichern', titel: 'Das Starten der Sicherung ist noch nicht eingerichtet',
      folge: 'Der Knopf „Sicherung starten“ geht nicht, ebenso „PC neu starten“ und „PC ausschalten“ nach der Sicherung.',
      fehlt: e.sichern, wer,
    });
  }
  if (e.wiederherstellen?.length) {
    raus.push({
      id: 'wiederherstellen', titel: 'Wiederherstellen als VM ist noch nicht eingerichtet',
      folge: 'Der Knopf „Als VM wiederherstellen“ geht nicht.',
      fehlt: e.wiederherstellen, wer,
    });
  }
  if (e.umstellen?.length) {
    raus.push({
      id: 'umstellen', titel: 'Umstellen auf virtio ist noch nicht eingerichtet',
      folge: 'Der Knopf „Auf virtio umstellen“ und das Häkchen „danach auf virtio umstellen“ gehen nicht; eine wiederhergestellte VM bleibt an SATA.',
      fehlt: e.umstellen, wer,
    });
  }
  if (e.abbild_soll?.length) {
    raus.push({
      id: 'abbild-soll', titel: 'Ob das Abbild veraltet ist, lässt sich nicht prüfen',
      folge: 'Die Warnung „Abbild älter als der letzte Stand auf main“ fehlt; der Stand des Abbilds selbst wird trotzdem angezeigt.',
      fehlt: e.abbild_soll, wer,
    });
  }
  if (e.pbs?.length) {
    raus.push({
      id: 'pbs', titel: 'Der Backup-Server (PBS) ist noch nicht angebunden',
      folge: 'Die Übersicht zeigt nicht, was auf dem Backup-Server liegt.',
      fehlt: e.pbs, wer,
    });
  }
  if (e.adressen?.length) {
    raus.push({
      id: 'adressen', titel: 'Adressen der PCs werden nicht automatisch gefunden',
      folge: 'Die IP-Adresse jedes PCs muss von Hand eingetragen werden (Zahnrad-Knopf beim PC).',
      fehlt: e.adressen, wer,
    });
  }
  return raus;
}

// ─── Shell ─────────────────────────────────────────────────────────

/** Ein Wort für die Gegenseite einer SSH-Verbindung (POSIX-sh). */
function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * Reicht der Platz fuer einen Restore? (07.12.2026: der Test-Restore von r9-pc1 fuellte Ceph
 * bis full_ratio 0.95; danach war jeder Schreibzugriff im Cluster gesperrt und alles stand.)
 * Gerechnet wird mit der vollen Disk-Groesse der Sicherung: ein PC-Abbild ist kaum duenn
 * (r9-pc1: 96 % ohne Nullen). Bei Ceph zaehlt der Rohplatz mal Kopien; [grenze] 0.90 ist
 * backfillfull, ab dort verteilt Ceph nicht mehr um. Ohne Ceph: freier Platz mit 10 % Reserve.
 * Liefert null, wenn es passt, sonst den Satz fuer die Person.
 */
function platzFuerRestore({ groesse, ceph = null, kopien = 3, frei = null, grenze = 0.90 }) {
  const gib = (b) => `${Math.round(b / 2 ** 30)} GiB`;
  if (!(groesse > 0)) return null; // Groesse unbekannt: nicht blockieren, der Backup-Server meldet sie sonst immer
  if (ceph && ceph.total > 0) {
    const vorher = ceph.used / ceph.total;
    const nachher = (ceph.used + groesse * kopien) / ceph.total;
    if (nachher <= grenze) return null;
    return `Zu wenig Platz: Die Sicherung braucht ${gib(groesse)} (${kopien}-fach ${gib(groesse * kopien)}). `
      + `Ceph wäre danach bei ${Math.round(nachher * 100)} % (jetzt ${Math.round(vorher * 100)} %, Grenze ${Math.round(grenze * 100)} %). `
      + 'Erst Platz schaffen, z. B. eine alte VM dieses PCs löschen.';
  }
  if (frei != null && groesse > frei * 0.9) {
    return `Zu wenig Platz: Die Sicherung braucht ${gib(groesse)}, frei sind ${gib(frei)}.`;
  }
  return null;
}

module.exports = {
  nichtSicherbar,
  macNorm, macDoppelpunkt, sicherungsId, naechsteVmid, VMID_AB, VMID_BIS,
  ZUSTAENDE, ENDZUSTAENDE, statusKvParsen, liveStatus,
  erwartungenParsen, erwartungFuer, upidZeit, gruppenAusSnapshots, ohneSicherung,
  shQuote, eigenerPcPruefen, eigeneStationId, fernbedienungVerweigert, einrichtungErklaeren,
  platzFuerRestore,
};
