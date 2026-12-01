// node --test api/test/sicherungen-vm.test.js — lib/sicherungen-vm.js
const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../lib/sicherungen-vm');

test('Abbild-Stand lesen', () => {
  const v = V.abbildVersionParsen('commit=abcdef1234567890abcdef1234567890abcdef12\nsicherung_commit=1234abcd\nsicherung_datum=2026-12-01T10:00:00+01:00\nbau=2026-12-01T10:05:00Z\nungespeichert=1\nquatsch=x\n');
  assert.equal(v.sicherung_commit, '1234abcd');
  assert.equal(v.sicherung_datum, '2026-12-01T09:00:00.000Z');
  assert.equal(v.ungespeichert, true);
  assert.equal(V.abbildVersionParsen(''), null);
  assert.equal(V.abbildVersionParsen('commit=; rm -rf /\n').commit, null);
  assert.equal(V.abbildAusStatus({ commit: 'abc1234', bau: '2026-12-01T10:00:00Z', ungespeichert: false }).commit, 'abc1234');
  assert.equal(V.abbildAusStatus({ commit: '', bau: '' }), null);
});

test('Abbild veraltet? Warnung gegenüber main', () => {
  const soll = { sha: 'bbbbbbbb1111', datum: '2026-12-01T12:00:00Z', titel: 'Sicherung: SATA zuerst' };
  const alt = { commit: 'aaaaaaa', sicherung_commit: 'aaaaaaa', sicherung_datum: '2026-11-26T13:49:00Z', bau: '2026-11-26T13:49:00Z', ungespeichert: false };
  let b = V.abbildBewerten(alt, soll);
  assert.equal(b.stufe, 'warnung'); assert.equal(b.veraltet, true);
  assert.match(b.text, /älter als der letzte Commit/);
  assert.match(b.text, /SATA zuerst/);
  // gleicher Stand (auch mit gekürztem Hash)
  b = V.abbildBewerten({ ...alt, sicherung_commit: 'bbbbbbbb' }, soll);
  assert.equal(b.stufe, 'ok'); assert.equal(b.veraltet, false);
  // Bau von einem Zweig, neuer als main: keine Warnung
  b = V.abbildBewerten({ ...alt, sicherung_commit: 'cccccccc', sicherung_datum: '2026-12-02T08:00:00Z' }, soll);
  assert.equal(b.stufe, 'info'); assert.equal(b.veraltet, false);
  // ohne Stand im Abbild: warnen
  assert.equal(V.abbildBewerten(null, soll).stufe, 'warnung');
  // main unbekannt: weder ok noch Warnung
  b = V.abbildBewerten(alt, null);
  assert.equal(b.stufe, 'unbekannt'); assert.equal(b.veraltet, null);
  // ungespeichert wird erwähnt
  assert.match(V.abbildBewerten({ ...alt, sicherung_commit: 'bbbbbbbb', ungespeichert: true }, soll).text, /nicht committet/);
});

const ergebnis = (o) => 'ROSENWEG-VORBEREITUNG ' + JSON.stringify({ treiber: 'ok', treiber_fehler: '', gastagent: 'ok', secure_boot: 'aus', bitlocker: 'aus', bitlocker_laufwerke: [], windows_build: 28000, ...o });

test('Vorbereitung: Ergebnis lesen und bewerten', () => {
  assert.equal(V.vorbereitungParsen('irgendwas'), null);
  assert.equal(V.vorbereitungParsen('ROSENWEG-VORBEREITUNG {kaputt'), null);
  const p = V.vorbereitungParsen(ergebnis({ secure_boot: 'quatsch' }));
  assert.equal(p.secure_boot, 'unbekannt');

  assert.equal(V.vorbereitungBewerten(null).zustand, 'offen');
  const jetzt = new Date('2026-12-01T12:00:00Z');
  const offen = { angelegt_am: '2026-12-01T11:55:00Z', gueltig_bis: '2026-12-01T12:10:00Z', abgeholt_am: null, erledigt_am: null };
  assert.equal(V.vorbereitungBewerten(offen, jetzt).zustand, 'wartet');
  assert.equal(V.vorbereitungBewerten({ ...offen, abgeholt_am: '2026-12-01T11:56:00Z' }, jetzt).zustand, 'wartet');
  assert.equal(V.vorbereitungBewerten({ ...offen, gueltig_bis: '2026-12-01T11:59:00Z' }, jetzt).zustand, 'fehler');
  const fertig = { ...offen, abgeholt_am: 'x', erledigt_am: '2026-12-01T11:58:00Z', ergebnis: 'ok' };
  let r = V.vorbereitungBewerten({ ...fertig, text: ergebnis({}) }, jetzt);
  assert.equal(r.zustand, 'ok'); assert.equal(r.ergebnis.secure_boot, 'aus');
  r = V.vorbereitungBewerten({ ...fertig, text: ergebnis({ secure_boot: 'an', bitlocker: 'an', bitlocker_laufwerke: ['C:'] }) }, jetzt);
  assert.equal(r.zustand, 'warnung');
  assert.equal(r.hinweise.length, 2);
  assert.match(r.hinweise.join(' '), /Secure Boot ist an/);
  assert.match(r.hinweise.join(' '), /BitLocker ist an \(C:\)/);
  r = V.vorbereitungBewerten({ ...fertig, text: ergebnis({ gastagent: 'fehlt' }) }, jetzt);
  assert.equal(r.zustand, 'warnung');
  r = V.vorbereitungBewerten({ ...fertig, ergebnis: 'fehler', text: ergebnis({ treiber: 'fehler', treiber_fehler: 'viostor' }) }, jetzt);
  assert.equal(r.zustand, 'fehler'); assert.match(r.text, /viostor/);
  r = V.vorbereitungBewerten({ ...fertig, ergebnis: 'abgelehnt', text: 'unbekannter Befehl' }, jetzt);
  assert.equal(r.zustand, 'fehler');
});

test('Wiederherstellen: machine fest, EFI nach Secure Boot, Netz verbunden mit eigener MAC', () => {
  // Befund 9001: machine i440fx, kein Netz-Problem, aber efidisk fehlt nach Restore
  const befund = { machine: 'pc-i440fx-11.1', bios: 'ovmf', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0', sata0: 'vms:vm-9001-disk-1' };
  let k = V.konfigKorrektur(befund, { secureBoot: 'aus' });
  assert.equal(k.set.machine, 'pc-q35-11.1');
  assert.equal(k.set.efidisk0, 'vms:1,efitype=4m,pre-enrolled-keys=0');
  assert.equal(k.set.net0, undefined); // eigene MAC, verbunden: nichts zu tun
  k = V.konfigKorrektur(befund, { secureBoot: 'an' });
  assert.match(k.set.efidisk0, /pre-enrolled-keys=1/);
  k = V.konfigKorrektur(befund, { secureBoot: null });
  assert.match(k.set.efidisk0, /pre-enrolled-keys=0/);
  assert.match(k.hinweise.join(' '), /unbekannt/);

  // alles in Ordnung: keine Änderung
  const gut = { machine: 'pc-q35-11.1', bios: 'ovmf', efidisk0: 'vms:vm-9001-disk-0,efitype=4m,pre-enrolled-keys=0,size=4M', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0' };
  k = V.konfigKorrektur(gut, { secureBoot: 'aus' });
  assert.deepEqual(k.set, {});
  assert.equal(k.hinweise.length, 0);
  // EFI-Disk mit falschen Schlüsseln: Hinweis, keine stille Änderung
  k = V.konfigKorrektur({ ...gut, efidisk0: 'vms:vm-9001-disk-0,efitype=4m,pre-enrolled-keys=1,size=4M' }, { secureBoot: 'aus' });
  assert.deepEqual(k.set, {});
  assert.match(k.hinweise[0], /pre-enrolled-keys=1/);
  // SeaBIOS: keine EFI-Disk
  assert.equal(V.konfigKorrektur({ machine: 'pc-q35-11.1', bios: 'seabios', net0: gut.net0 }, {}).set.efidisk0, undefined);

  // Netz: fehlt -> neu ohne feste MAC
  k = V.konfigKorrektur({ ...gut, net0: undefined }, {});
  assert.equal(k.set.net0, 'virtio,bridge=vmbr0');
  // link_down wird entfernt, MAC bleibt
  k = V.konfigKorrektur({ ...gut, net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,link_down=1' }, {});
  assert.equal(k.set.net0, 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0');
  // MAC des echten PCs (in jeder Schreibweise): ersetzt, damit Proxmox eine neue vergibt
  k = V.konfigKorrektur({ ...gut, net0: 'virtio=A8:BB:CC:DD:EE:01,bridge=vmbr0,tag=9,link_down=1' }, { pcMacs: ['a8-bb-cc-dd-ee-01'] });
  assert.equal(k.set.net0, 'virtio,bridge=vmbr0');
  assert.match(k.hinweise.join(' '), /MAC des echten PCs/);
});

test('Beschreibung aus der echten Konfiguration', () => {
  const zeit = new Date('2026-12-01T12:00:00.123Z');
  const k = { machine: 'pc-q35-11.1', bios: 'ovmf', memory: 8192, cores: 4, cpu: 'host', sata0: 'vms:vm-9001-disk-1,discard=on',
    net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0', efidisk0: 'vms:vm-9001-disk-0,efitype=4m,pre-enrolled-keys=0,size=4M' };
  const b = V.beschreibungAusKonfig(k, { snapshot: 'vm/9001/2026-12-01T10:00:00Z', ns: 'Rosenweg9/pc', secureBoot: 'aus', zeit });
  assert.match(b, /machine pc-q35-11\.1, bios ovmf, 8192 MiB, 4 Kerne, cpu host, Platten an sata/);
  assert.match(b, /Netz: net0 an vmbr0, verbunden, eigene MAC BC:24:11:AA:BB:CC \(von Proxmox erzeugt, nicht die des PCs\)/);
  assert.match(b, /EFI-Disk: vms:vm-9001-disk-0, pre-enrolled-keys=0 \(Secure Boot am PC: aus\)/);
  assert.match(b, /Startet an SATA/);
  assert.doesNotMatch(b, /Netz bewusst aus|Keine EFI-Disk/);
  // Wahrheit statt Annahme: ohne Netz und ohne EFI steht das auch so da
  const c = V.beschreibungAusKonfig({ machine: 'pc-q35-11.1', bios: 'ovmf', scsi0: 'vms:vm-9001-disk-1' }, { snapshot: 's' });
  assert.match(c, /Netz: keine Netzwerkkarte/);
  assert.match(c, /EFI-Disk: keine/);
  assert.doesNotMatch(c, /Startet an SATA/);
  // getrennte Karte wird als solche genannt
  assert.match(V.beschreibungAusKonfig({ net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0,link_down=1' }, {}), /GETRENNT/);
});

test('VM-Nummer und Snapshot-Zeit', () => {
  assert.equal(V.vmidImBereich(9001), true);
  assert.equal(V.vmidImBereich('9999'), true);
  assert.equal(V.vmidImBereich(9000), false);
  assert.equal(V.vmidImBereich(100), false);
  assert.equal(V.vmidImBereich('9001; id'), false);
  assert.equal(V.snapshotZeit(1764590400), '2025-12-01T12:00:00Z');
});
