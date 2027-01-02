// Konfiguration einer Station zusammenbauen.
//
// Ersetzt das frühere private Config-Repo `Rosenweg/stationen-config`. Die
// Vorlagen stehen hier im Klartext; alles Geheime (AD-Beitrittskonto,
// MQTT-Zugang, root-Hash, SSH-Keys) kommt aus der Umgebung der API und
// landet damit weder in einem Repo noch auf einem Installationsmedium.
const { HAEUSER, stwegVonHaus } = require('./haeuser');

const STATION_TYPES = [
  {
    id: 'desktop',
    label: 'Arbeitsplatz',
    description: 'Mit Anmeldung — Dateien, Scannen, Drucken, Telefonie.',
  },
  {
    id: 'display',
    label: 'Anzeige',
    description: 'Digital Signage, kein Login, 24/7.',
  },
  // Ein Laptop ist ein Arbeitsplatz, der das Haus verlässt — und das ändert
  // drei Dinge, die beim Aufstellen entschieden sein müssen. Deshalb eine
  // eigene Art und kein Häkchen, das jemand vergisst: der Einrichtungsdialog
  // fragt danach.
  //
  // Wer einen Laptop als Arbeitsplatz einrichtet, stünde ausser Haus ohne
  // seine Daten da — und niemand wüsste, warum.
  {
    id: 'laptop',
    label: 'Laptop',
    description: 'Arbeitsplatz zum Mitnehmen — mit Tunnel, Verschlüsselung und Passphrase.',
  },
];

// Arten, die NUR die Verwaltung kennt — von Hand angelegt, ohne Installer,
// ohne Agent, ohne Token.
//
// Absichtlich nicht in STATION_TYPES: diese Liste geht über GET /types an den
// Installer. Stünde 'windows' dort, böte der Einrichtungsdialog einer
// Linux-Station plötzlich „Windows-Rechner" an — und es entstünde eine
// Station, die sich für etwas hält, das sie nicht ist.
//
// Wozu dann überhaupt? Damit Einstellungen, die je Rechner gelten (heute:
// der Standarddrucker), für Windows-Rechner an derselben Stelle gepflegt
// werden wie für die Stationen — und nicht in einer zweiten Liste, die
// auseinanderläuft. Der Rechner liest sie über GET /api/stations/drucker/:rechner.
const VERWALTUNGS_TYPEN = [
  {
    id: 'windows',
    label: 'Windows-Rechner',
    description: 'Von Hand eingetragen, ohne Agent — nur für Einstellungen wie den Standarddrucker.',
    ohne_agent: true,
  },
  // Ein Chromecast ist eine Anzeige wie eine Station mit der Rolle display —
  // dieselbe Seite, dasselbe Haus, dieselben MQTT-Meldungen —, nur ohne
  // Betriebssystem von uns. Statt eines Agenten hält ihn der Cast-Wächter der
  // API auf der Anzeige (lib/castwaechter.js, docs/cast.md).
  {
    id: 'chromecast',
    label: 'Anzeige (Chromecast)',
    description: 'Chromecast ohne eigenes OS — der Cast-Wächter hält ihn auf display.rosenweg4303.ch.',
    ohne_agent: true,
  },
  // Ein Google-TV-Fernseher mit der App Rosenweg Kiosk (Rosenweg/rosenweg-tv-kiosk):
  // Diashow vorn, alles andere hinter einer PIN. Er hat einen eigenen Agenten
  // (die App) mit Token und Lebenszeichen, aber kein Stations-OS — gekoppelt
  // wird auf /stationen mit dem Code vom Bildschirm (lib/kiosk.js).
  {
    id: 'kiosk',
    label: 'Kiosk-Fernseher (Google TV)',
    description: 'Rosenweg Kiosk als Startseite: Diashow, PIN-Menü, gekoppelt über einen Code.',
  },
];

// Die Drucker, die als Standard je Station wählbar sind.
//
// Die Warteschlangen selbst kommen vom Druckserver (CT 111, printing.server
// unten) — die Stationen kennen dadurch JEDEN Drucker dort. Diese Liste
// bestimmt nur, was die Verwaltung als Standard anbietet, und zwar mit
// Klartextnamen: „DruckerR13" allein sagt nicht, dass er im Haus 13 steht und
// A3 kann.
//
// Bewusst NICHT als printing.printers in der Config: das Feld heisst in
// os-stationen „lege diese Warteschlangen an" (mit uri) und wird bei
// gesetztem printing.server übergangen — samt Warnung im Einrichtungslauf.
// Kommt auf CT 111 ein Drucker dazu, gehört er hier ergänzt; `name` muss genau
// der Name der Warteschlange sein (CUPS und Samba-Freigabe heissen gleich).
const DRUCKER = [
  { name: 'DruckerR9', label: 'DruckerR9 (Rosenweg 9, A4)', haus: 9 },
  { name: 'DruckerR13', label: 'DruckerR13 (Rosenweg 13, A3/A4)', haus: 13 },
];

const DEFAULTS = {
  system: {
    timezone: 'Europe/Zurich',
    locale: 'de_CH.UTF-8',
    keymap: 'ch',
    volatile_root: { enabled: true, persist_label: 'STATIONPERSIST' },
  },
  // Was auf der Platte einer Station liegen bleibt, wenn jemand sie mitnimmt.
  //
  // swap_verschluesseln: der Auslagerungsspeicher, mit einem Zufallsschlüssel
  //   je Start. Nichts zu verwalten — sein Inhalt ist nach dem Ausschalten
  //   ohnehin wertlos. Umso wichtiger, weil der flüchtige Root laut
  //   overlayroot 'tmpfs:swap=1' genau dorthin auslagern darf.
  //
  // persist_verschluesseln: die Datenpartition mit /var/log, /var/lib/station
  //   und vor allem dem sssd-Zwischenspeicher — dort liegen die
  //   Anmeldedaten aller, die je an dem Gerät standen. Der Schlüssel liegt
  //   nicht auf der Station: sie holt ihn bei jedem Start bei der Verwaltung,
  //   und die gibt ihn nur heraus, wenn die Station nicht gesperrt ist und
  //   die Anfrage aus dem Hausnetz kommt.
  //
  //   Die Umstellung legt die Partition neu an. /var/log und der
  //   sssd-Zwischenspeicher gehen dabei verloren (Protokolle liegen ohnehin
  //   auf dem Server, der Zwischenspeicher entsteht bei der nächsten
  //   Anmeldung neu); /var/lib/station wird gerettet. Deshalb steht der Wert
  //   je Station und nicht pauschal auf true.
  //
  // mobil: hebt die Ortsprüfung beim Schlüssel auf. Nur für Geräte, die das
  //   Haus verlassen dürfen — bei allen anderen ist "kommt von auswärts" ein
  //   Alarmzeichen und keine Betriebsart.
  //
  // max_stille_tage: hat sich eine Station so lange nicht gemeldet, gibt die
  //   Verwaltung den Schlüssel nicht mehr ohne Weiteres heraus. Damit kann ein
  //   Dieb nicht einfach abwarten, bis niemand mehr an das Gerät denkt. Eine
  //   Station, die nur aus war (Ferien, Reparatur), meldet sich beim nächsten
  //   Lauf und ist danach wieder normal — bei einem Laptop kostet es einmal
  //   die Passphrase.
  sicherheit: {
    swap_verschluesseln: true,
    persist_verschluesseln: false,
    mobil: false,
    max_stille_tage: 14,
  },
  domain: {
    enabled: true,
    realm: 'AD.ROSENWEG4303.CH',
    workgroup: 'ROSENWEG',
    // Ein NAME, keine IP — dieselbe Falle wie bei home.server. Kerberos kennt
    // Dienste nur unter ihrem Namen: zu '100.64.2.30' gibt es kein 'ldap/…',
    // und der KDC antwortet mit "Server not found in Kerberos database". Mit
    // der IP scheiterte am 3. August das Auslesen des Benutzerbilds aus dem AD.
    // Der Wert speist krb5.conf (kdc, admin_server), dort ist ein Name ebenso
    // richtig.
    controller: 'dc1.ad.rosenweg4303.ch',
    // Rechner, die zum Haus gehören, aber nicht unter der AD-Domäne stehen.
    // Zwei Dinge lesen diese Liste: die krb5.conf (sonst sucht Kerberos für
    // authentik.rosenweg4303.ch einen Realm ROSENWEG4303.CH, den es nicht
    // gibt) und die Chromium-Richtlinie (sonst reicht der Browser das Ticket
    // gar nicht erst weiter). Eine Liste statt zwei, damit ein Rechner nicht
    // in der einen steht und in der anderen fehlt.
    sso_hosts: ['authentik.rosenweg4303.ch'],
    // Rechnerkonten landen in einer eigenen OU. Das Beitrittskonto hat auch
    // nur dort Rechte — es ist ausdrücklich kein Domänenadministrator.
    computer_ou: 'OU=Stationen,DC=ad,DC=rosenweg4303,DC=ch',
    allow_groups: ['rosenweg'],
    admin_groups: ['technik'],
  },
  admin: { user: 'rwadmin', ssh_enabled: false, ssh_from: '100.64.0.0/16' },
  security: { block_usb_storage: true, lock_bootloader: true, desktop_lockdown: 'normal' },
  mqtt: { host: '100.64.2.51', port: 1883, tls: false, status_topic_prefix: 'stations' },
  agent: {
    status_enabled: true,
    status_interval_seconds: 300,
    // Logs schiebt die Station an POST /api/stations/:id/logs — mit ihrem
    // eigenen Token, ohne Deploy-Key. Der frühere Weg über git ins private
    // Config-Repo ist mit dem Repo entfallen.
    log_push_enabled: true,
    log_push_interval_minutes: 60,
    // Wie lange die API die Einsendungen aufhebt. Es geht ums Nachsehen, wenn
    // etwas schiefging, nicht um ein Archiv.
    log_keep_days: 14,
  },
  updates: {
    auto_update: true,
    channel: 'main',
    window: '03:30',
    unattended_upgrades: true,
    auto_reboot: true,
    reboot_time: '04:30',
  },
};

const ROLE_DEFAULTS = {
  desktop: {
    environment: 'auto',
    web_url: 'https://www.rosenweg4303.ch',
    // 15 Minuten (Entscheid Stefan, 26.11.2026): die Leerlaufanzeige kommt nach
    // 10 Minuten und muss vor der Sperre liegen (70-leerlauf.sh zieht sie sonst vor).
    screen_lock_seconds: 900,
    inactivity_timeout_seconds: 900,
    // Spaetestens nach einem Tag ohne jede Eingabe wird abgemeldet — auch am
    // Sperrbildschirm. Sonst bleibt eine Sitzung uebers Wochenende stehen:
    // Shares eingehaengt, Roaming-Profil in der Schwebe, und ein naechtlicher
    // Update-Neustart traefe sie offen an. 0 schaltet es ab.
    session_idle_logout_seconds: 86400,
    // Leerlaufanzeige: dieselbe Seite wie auf den Anzeigestationen als
    // Bildschirmschoner.
    //
    // Standardmässig AN (Entscheid vom 6. August 2026). Vorher war sie aus,
    // mit dem Gedanken, sie könnte im Büro stören — in der Praxis stand
    // dadurch überall ein schwarzer Schirm, auch am Anmeldebildschirm, wo eine
    // Aushangtafel gerade recht ist. Wer sie an einem Platz nicht will,
    // schaltet sie dort ab; das ist der seltenere Fall.
    //
    // Der Dienst läuft als Systemdienst und nicht in der Sitzung, damit er
    // auch am Anmeldebildschirm greift — also die meiste Zeit.
    //
    // Sie ersetzt die Sperre nicht, sondern kommt davor; deshalb muss
    // nach_sekunden kleiner sein als screen_lock_seconds (900), sonst zieht
    // die Station die Sperre vor und die Anzeige käme nie.
    // Stationsangaben im Hintergrundbild, oben rechts — wie BGInfo unter
    // Windows. Kein Fenster, sondern Text IM Bild: der Hintergrund ist per
    // dconf gesperrt, und ein Aufsatz darueber waere genau das, was am
    // Sperrbildschirm vermieden wird.
    //
    // Standardmaessig AN auf Arbeitsplaetzen und Laptops (der Laptop erbt
    // diese Vorgaben weiter unten). Wer an einer Station davorsitzt, soll
    // ohne Nachfrage sehen, an welchem Geraet er sitzt und wohin er eine
    // Stoerung meldet — das ist der haeufigere Fall; wer es an einem Platz
    // nicht will, schaltet es dort ab.
    //
    // Auf Anzeigestationen gibt es das nicht: sie sind eine eigene Rolle
    // (roles/display), und die Komponente liegt unter roles/desktop. Sie
    // laeuft dort also gar nicht erst — kein Login, 24/7 sichtbar, und die
    // Schirme haengen an oeffentlich einsehbaren Stellen.
    schreibtisch_info: {
      enabled: true,
      titel: 'Rosenweg Technik',
      kontakt: '061 551 01 52',
      intervall_minuten: 5,
    },
    leerlauf_anzeige: {
      enabled: true,
      url: 'https://display.rosenweg4303.ch',
      // Zehn Minuten (Entscheid Stefan, 26.11.2026; vorher eine Minute seit
      // 6. August). Eine Minute war an Arbeitsplaetzen zu kurz: wer liest,
      // telefoniert oder beim Anmelden zuschaut, hatte sofort die Anzeige vor
      // sich. Muss unter screen_lock_seconds liegen.
      nach_sekunden: 600,
    },
    // Programme. Die Positivliste selbst (apps.lokal, apps.schreibtisch,
    // apps.favoriten) steht bewusst NICHT hier, sondern in der Station:
    // roles/desktop/parts/60-programme.sh kennt ihre Vorgabe selbst, und
    // zweimal gepflegt liefen die beiden Listen frueher oder spaeter
    // auseinander. Ueber die overrides einer Station sind sie trotzdem
    // setzbar — sie ueberschreiben dann die Vorgabe des Geraets.
    //
    // apps.gruppen ist das, was es nur hier gibt: Programme, die daran
    // haengen, WER angemeldet ist. Schluessel ist der Name einer
    // AD-Gruppe, Wert die Liste der Programmkennungen. Die Eintraege
    // bleiben auf dem Geraet ausgeblendet und werden erst in der Sitzung
    // eines Mitglieds sichtbar (Station: files/programme-fuer-gruppen.sh).
    //
    //   apps: { gruppen: { technik: ['gnome-terminal.desktop'] } }
    //
    // Gruppennamen mit Leerzeichen werden auf der Station nicht erkannt.
    apps: {
      // Was auf dem Geraet vorhanden sein muss, damit eine Gruppe es bekommen
      // kann. Diese Programme stehen NICHT auf der Positivliste — fuer alle
      // anderen bleiben sie ausgeblendet.
      pakete: ['gnome-terminal'],
      // Die Technik bekommt an jeder Station ein Terminal. Fuer alle anderen
      // ist es nicht zu sehen; wer davor sitzt, merkt nichts davon.
      //
      // Das passt zu station-desktop-modus, das der Technik ohnehin den
      // vollen Desktop erlaubt — nur muss man dafuer nicht erst umschalten.
      gruppen: {
        technik: ['org.gnome.Terminal.desktop'],
      },
    },
    // Ton. Der Root der Station ist fluechtig, ein gespeicherter ALSA-Zustand
    // ueberlebt also keinen Neustart — deshalb wird die Lautstaerke bei jedem
    // Start gesetzt statt gemerkt. 'enabled: false' laesst die Station stumm,
    // etwa im Treppenhaus.
    ton: {
      enabled: true,
      startlautstaerke: 65,
    },
    look: {
      gtk_theme: 'Mint-Y-Blue',
      icon_theme: 'Mint-Y',
      // Keine feste Schrift: fonts-ubuntu gibt es in Trixie nicht mehr. Ohne
      // Angabe wählt die Station selbst, was tatsächlich installiert ist.
      mint_themes_version: '2.4.0',
      mint_icons_version: '1.9.2',
    },
    // Ein NAME, keine IP: die Freigaben werden mit sec=krb5 eingehaengt, und
    // Kerberos kennt Dienste nur unter ihrem Namen. Mit '100.64.2.28' quittierte
    // der KDC jede Anfrage mit KRB5KDC_ERR_S_PRINCIPAL_UNKNOWN — pam_mount
    // scheiterte beim Anmelden, und dokumente/scans blieben leere Ordner.
    //
    // 'files', nicht 'fileserver': der Clustername zeigt auf 100.64.2.29, die
    // keepalived zwischen CT 106 und CT 206 schwenkt, sobald smbd auf dem
    // aktiven Server ausfaellt. 'fileserver' zeigte fest auf CT 106 — faellt der
    // aus, half die ganze Redundanz niemandem, weil niemand sie benutzte.
    //
    // Damit das mit Kerberos traegt, brauchte es mehr als einen DNS-Eintrag:
    // beide Server muessen Tickets fuer denselben Dienstnamen entschluesseln
    // koennen. Dafuer gibt es das eigene AD-Konto FILES$ mit den SPNs cifs/ und
    // HOST/files.ad.rosenweg4303.ch, dessen Schluessel auf beiden Servern in
    // /etc/krb5.keytab liegt ('kerberos method = dedicated keytab'; die Datei
    // muss auch die eigenen Maschinenschluessel enthalten, 'net ads keytab
    // create'). Wichtig: das Konto braucht dNSHostName und
    // msDS-SupportedEncryptionTypes=24, sonst gibt AD nur einen
    // arcfour-Schluessel heraus — und den lehnen heutige Kerberos-Bibliotheken
    // ab. Am 12. August 2026 genau daran gescheitert: NT_STATUS_LOGON_FAILURE,
    // ohne eine einzige Zeile im Protokoll des Servers.
    //
    // server_ip ist nur die Rueckfallebene, solange der DNS-Eintrag fehlt —
    // hier die virtuelle Adresse, denn die aendert sich beim Schwenk nicht.
    home: {
      server: 'files.ad.rosenweg4303.ch',
      server_ip: '100.64.2.29',
      // 'home', nicht 'homes': so heisst die Freigabe auf dem Fileserver
      // (/mnt/cephfs-userdata/home, darunter je ein Ordner pro Benutzer). Mit
      // 'homes' zeigte die Einhaengung ins Leere und das Home blieb lokal.
      share: 'home',
      roaming_profile: true,
      roaming_interval_minutes: 10,
    },
    // 'scans' steht hier bewusst NICHT: die Freigabe auf CT 106 hat
    // 'valid users = ROSENWEG\scanner' und gehoert damit einem einzigen Konto.
    // Als Vorgabe scheiterte bei JEDER Anmeldung eine Einhaengung und
    // hinterliess einen Fehler im Protokoll, ohne dass jemand etwas davon hatte.
    shares: ['dokumente'],
    // Drucken: alles vom zentralen Druckserver (CT 111), nichts einzeln
    // eingetragen. Kommt dort ein Drucker dazu, hat ihn jede Station sofort.
    //
    // Der Weg dorthin hat am 3. August zwei Sperren gehabt, beide auf dem
    // Server, beide behoben — wer den Namen hier ändert, sollte sie kennen:
    // CUPS hörte nur auf IPv4 ('Listen 0.0.0.0:631'), der Name löst aber
    // zuerst auf IPv6 auf; und CUPS lehnte danach jede Anfrage mit 400 ab,
    // weil der Host-Kopf nicht zum eigenen Namen passte (der Rechner heisst
    // sich cups-server.rosenweg4303.ch, gefragt wird nach .ad.). Jetzt stehen
    // dort 'Listen [::]:631' und eine ServerAlias-Zeile.
    printing: { enabled: true, server: 'cups-server.ad.rosenweg4303.ch' },
    // Zielordner im Home, nicht auf der Scans-Freigabe. Das Home liegt ohnehin
    // auf dem Fileserver — die Scans landen also dort, wo die Person sie an
    // jeder Station wiederfindet.
    scanning: {
      enabled: true,
      target_dir: '~/scans',
      // Die Multifunktionsgeräte sind zugleich die Drucker. Eingetragen mit
      // Adresse und nicht gesucht: die automatische Suche läuft über mDNS und
      // endet an der Segmentgrenze — die Geräte stehen in den Hausnetzen, die
      // Stationen in ihrem eigenen.
      //
      // WSD und nicht eSCL: auf /eSCL/ScannerCapabilities antworten beide mit
      // 404, auf /WebServices/Device mit 405. Am 3. August so gemessen.
      scanners: [
        { name: 'HP Rosenweg 9', url: 'http://100.64.99.4/WebServices/Device', protocol: 'WSD' },
      ],
      // Der MFC-J6510DW von 2011 fehlt oben mit Absicht: über WSD wird er zwar
      // gefunden, lässt sich aber nicht öffnen. Sein Scan-Dienst existiert
      // nicht — /WebServices/ScannerService gibt es beim DCP-1612W (Antwort
      // 411), bei ihm nicht (404). Mit Brothers eigenem Treiber geht er
      // sofort, und besser: Vorlageneinzug und bis 4800 dpi.
      brother_scanners: [
        // `name` ist der ANZEIGENAME und darf Leerzeichen haben; die Station
        // verteilt ihn auf die zwei Felder, die der Treiber ausgibt (erstes
        // Wort in den Gerätenamen, Rest ins Modellfeld). Angezeigt wird damit
        // "Brother Rosenweg 13" — ohne Modellbezeichnung, weil sie den Platz
        // einnimmt. `model` bleibt das echte Modell: daraus holt sich der
        // Treiber die Geräte-ID, und die macht die Arbeit.
        { name: 'Rosenweg 13', model: 'MFC-J6510DW', ip: '100.64.139.4' },
      ],
      // Unfrei und von Brother, deshalb geholt statt mitgeliefert. Die
      // Prüfsumme ist die des Pakets, das am 3. August auf der Teststation
      // gemessen wurde — installiert wird genau dieses und nicht, was unter
      // der Adresse gerade liegt.
      brother_driver_url: 'https://download.brother.com/welcome/dlf105200/brscan4-0.4.11-1.amd64.deb',
      brother_driver_sha256: '027b73648722ac8c8eb1a9c419d284a6562cc763feac9740a2b75a683b092972',
    },
    // Die Bildschirme der virtuellen Maschinen. Ein Menüeintrag, angemeldet
    // wird über Authentik — denselben Weg wie überall im Haus. Der Cluster
    // hat dafür längst einen Realm, und die Rechte hängen dort an den Konten;
    // die Liste kommt aus /cluster/resources und wird von Proxmox selbst
    // gefiltert.
    //
    // Der Name und nicht die IP: das Zertifikat ist ein öffentliches (Let's
    // Encrypt, gültig für pve-cluster1 und pve1), damit genügt der
    // Systemvorrat und es braucht kein eigenes CA auf der Station. Über die IP
    // ginge das nicht — sie steht nicht im Zertifikat.
    //
    // pve-cluster1.rosenweg4303.ch ist seit 02.01.2027 die Cluster-IP
    // 100.64.2.19 (keepalived, #431; vorher zeigte der Name auf den Traefik).
    // Aus dem Stationsnetz nicht geprüft; pve1.rosenweg4303.ch zeigt dort auf
    // 100.64.9.20 und antwortet (am 3. August gemessen). Darum bleiben hier
    // die einzelnen Knoten.
    //
    // Alle drei Knoten, der Reihe nach: fällt einer aus, nimmt das Programm
    // den nächsten. Fragen muss man nur einen — /cluster/resources antwortet
    // für den ganzen Cluster. Jeder Knoten hat seinen eigenen Namen im
    // Zertifikat, am 3. August einzeln nachgesehen.
    remote_console: {
      enabled: true,
      servers: [
        'https://pve1.rosenweg4303.ch:8006',
        'https://pve2.rosenweg4303.ch:8006',
        'https://pve3.rosenweg4303.ch:8006',
      ],
      realm: 'authentik',
      ca_pem: '',
    },
    // OnlyOffice als Flatpak: rund 800 MB pro Station, dafür auf jeder
    // Station dieselbe Version — und die Dokumente auf den Shares lassen
    // sich ohne Umweg über den Browser öffnen.
    flatpaks: ['org.onlyoffice.desktopeditors'],
  },
  display: {
    url: 'https://display.rosenweg4303.ch',
    allowed_domains: ['display.rosenweg4303.ch'],
    reload_interval_minutes: 30,
    // Kein Software-Zeitplan (Entscheid vom 6. August 2026).
    //
    // Die Bildschirme haengen an Netzstromschaltern und Zeitschaltuhren — die
    // schalten sie ab, nicht die Station. Zwei Mechanismen fuer dieselbe Sache
    // koennen sich widersprechen: trennt die Zeitschaltuhr morgens frueher als
    // dieser Plan, steht der Schirm am Strom und bleibt trotzdem dunkel.
    //
    // Dazu kommt der dritte Weg in display-power.sh: schlagen wlopm und das
    // Backlight fehl, stoppt es die Sitzung. Der Kiosk startet dann jede Nacht
    // neu, ohne dass es jemand angeordnet haette.
    //
    // Leer heisst: roles/display/install.sh legt die Timer gar nicht erst an
    // und entfernt vorhandene wieder (else-Zweig).
    screen_schedule: { on: '', off: '' },
  },
};

// Ein Laptop ist ein Arbeitsplatz — dieselben Vorgaben, plus das, was ihn
// mobil macht. Kein zweiter Satz Werte, der auseinanderlaufen könnte.
ROLE_DEFAULTS.laptop = {
  ...ROLE_DEFAULTS.desktop,
  // Der Tunnel steht immer: er ist die Lebensader, über die der Laptop auch
  // von auswärts als Hausgerät hereinkommt und seinen Schlüssel bekommt.
  // Der zweite in VLAN 9 ist Werkzeug und wird von Hand eingeschaltet — zwei
  // gleichzeitige Standardrouten wären ohnehin Ärger.
  tunnel: {
    enabled: true,
    wohnung_autoconnect: true,
    vlan9_fuer_technik: true,
  },
};

// Was je Rolle von den Vorgaben abweicht.
const ROLE_OVERRIDES = {
  // Eine Anzeige hat keinen Anmeldebildschirm — sie braucht die Domäne
  // nicht. Der Beitritt wäre ein Rechnerkonto und ein Fehlerpunkt ohne
  // Gegenwert, und er würde die Einrichtung abbrechen, wenn der DC gerade
  // nicht erreichbar ist.
  display: { domain: { enabled: false } },
  // Beim Laptop ist die Verschlüsselung der Datenpartition von Anfang an an.
  //
  // Bei einem Arbeitsplatz steht sie auf false, weil die Umstellung eine
  // bestehende Partition neu anlegt. Ein frisch eingerichteter Laptop hat dort
  // nichts zu verlieren — und er ist das Gerät, das am ehesten wegkommt.
  //
  // 'mobil' hebt die Ortsprüfung beim Schlüssel auf: ein Laptop kommt über
  // seinen Tunnel herein, und ein Gerät, das nachweislich unterwegs sein darf,
  // an dieser Stelle abzuweisen hiesse, ihm die Daten zu sperren statt sie zu
  // schützen. Was bleibt, sind Sperre, Passphrase und die Frist ohne Kontakt.
  laptop: {
    sicherheit: {
      mobil: true,
      persist_verschluesseln: true,
    },
  },
};

// Tiefes Zusammenführen: spätere Objekte gewinnen, Arrays werden ersetzt.
function merge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch === undefined ? base : patch;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch)) out[k] = merge(out[k], v);
  return out;
}

function envList(name) {
  return (process.env[name] || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Die Geheimnisse, die eine Station braucht — ausschliesslich aus der Umgebung. */
function secrets() {
  return {
    system: { root_password_hash: process.env.STATION_ROOT_PASSWORD_HASH || '' },
    domain: {
      join_user: process.env.STATION_AD_JOIN_USER || '',
      join_password: process.env.STATION_AD_JOIN_PASSWORD || '',
    },
    admin: {
      ssh_enabled: envList('STATION_ADMIN_SSH_KEYS').length > 0,
      ssh_authorized_keys: envList('STATION_ADMIN_SSH_KEYS'),
    },
    mqtt: {
      username: process.env.STATION_MQTT_USER || '',
      password: process.env.STATION_MQTT_PASSWORD || '',
    },
    // Das Haus-WLAN, für Stationen ohne Netzwerkkabel.
    //
    // Hier steht ein NETZNAME, kein Passwort. Im Haus gibt es genau ein
    // Funknetz ('Rosenweg') mit privaten Schlüsseln; welchen ein Gerät
    // benutzt, entscheidet über sein VLAN. 'RK-Clients' ist der allgemeine
    // Client-Bereich; eine Station, die zu einem Haus gehören soll, bekommt
    // dessen Netz ('RW9-Clients' und so weiter) in ihre overrides.
    //
    // Den Schlüssel holt lib/stationwlan.js frisch aus UniFi. Wird er dort
    // gewechselt, ziehen die Stationen von selbst nach, und in der Verwaltung
    // tippt ihn niemand ab.
    //
    // Eine Station bei jemandem zu Hause trägt stattdessen ssid und password
    // von Hand ein; das gewinnt gegen den Netznamen.
    //
    // Hier steht NUR der Netzname. Stünde hier auch eine SSID, gewänne sie
    // gegen die Auflösung aus UniFi — das ist genau der Fall „von Hand
    // eingetragen", und der gehört den overrides einer einzelnen Station.
    // STATION_WIFI_SSID/PASSWORD gelten deshalb nur noch als Rückfallebene,
    // falls UniFi nicht antwortet (siehe lib/stationwlan.js).
    network: {
      wifi: {
        netz: process.env.STATION_WIFI_NETZ || 'RK-Clients',
      },
    },
  };
}

/** Fehlt etwas, das die Station zwingend braucht? Namen der Felder zurückgeben. */
function missingSecrets() {
  const need = {
    STATION_ROOT_PASSWORD_HASH: process.env.STATION_ROOT_PASSWORD_HASH,
    STATION_AD_JOIN_USER: process.env.STATION_AD_JOIN_USER,
    STATION_AD_JOIN_PASSWORD: process.env.STATION_AD_JOIN_PASSWORD,
  };
  return Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
}

/**
 * station.json für eine registrierte Station bauen.
 * @param {{id,role,hostname,standort,notiz,overrides}} station Zeile aus der DB
 */
function buildConfig(station) {
  const role = station.role;
  const cfg = merge(merge(merge(DEFAULTS, ROLE_OVERRIDES[role] || {}), secrets()), {
    station: {
      id: station.id,
      hostname: station.hostname || station.id,
      role,
      standort: station.standort || '',
      notiz: station.notiz || '',
      // Wer die Station aufgesetzt hat. Die Station braucht das selbst: nur
      // diese Person und die Technik dürfen dort auf den vollen Desktop
      // umschalten (station-desktop-modus).
      eingerichtet_von: station.registered_by || '',
    },
    roles: { [role]: ROLE_DEFAULTS[role] || {} },
  });
  const fertig = merge(cfg, station.overrides || {});

  // Die Anzeigeadresse bekommt das Haus mit, in dem die Station steht. Ohne
  // das zeigt jede Anzeige jede Ankuendigung — die Auswahl in der Verwaltung
  // waere da, haette aber keine Wirkung.
  //
  // Angehaengt wird hier und nicht von Hand in den overrides: sonst muesste
  // jemand die Adresse abtippen, und ein Tippfehler faellt erst auf, wenn im
  // Treppenhaus die falsche Meldung steht.
  const haus = Number(station.haus);
  if (HAEUSER.includes(haus)) {
    const mitHaus = (url) => {
      if (!url || typeof url !== 'string') return url;
      if (/[?&]haus=/.test(url)) return url;           // schon gesetzt: nicht anfassen
      return url + (url.includes('?') ? '&' : '?') + 'haus=' + haus;
    };
    if (fertig.roles?.display?.url) fertig.roles.display.url = mitHaus(fertig.roles.display.url);
    if (fertig.roles?.desktop?.leerlauf_anzeige?.url) {
      fertig.roles.desktop.leerlauf_anzeige.url = mitHaus(fertig.roles.desktop.leerlauf_anzeige.url);
    }
    fertig.station = { ...(fertig.station || {}), haus, stweg: stwegVonHaus(haus) };
  }
  return fertig;
}

/**
 * Was die Hausvorgabe beim WLAN sagt — für die Verwaltung, damit dort niemand
 * ein Netz einträgt, das ohnehin schon für alle gilt. Der Schlüssel selbst
 * bleibt hier, es geht nur um „ist einer gesetzt".
 */
function hausWlan() {
  return {
    netz: process.env.STATION_WIFI_NETZ || 'RK-Clients',
    ssid: process.env.STATION_WIFI_SSID || '',
    passwort_gesetzt: !!process.env.STATION_WIFI_PASSWORD,
  };
}

module.exports = {
  STATION_TYPES, VERWALTUNGS_TYPEN, DRUCKER, buildConfig, missingSecrets, merge, hausWlan,
};
