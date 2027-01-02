# Rosenweg-Testrouter

Kleiner Reiserouter (TP-Link TL-WR902AC v3, OpenWrt 25.12), der ausserhalb der Siedlung das WLAN «Rosenweg»
mit denselben Passwörtern und VLANs ausstrahlt. Er hängt als «Sondergerät» am wg-control (siehe `../README.md`)
und hat in jedem Client-VLAN eine Tunnel-Adresse. Gedacht zum Testen der geteilten Telefone.

## Weboberfläche

`https://<name>.ap.rosenweg4303.ch/` mit gültigem Let's-Encrypt-Zertifikat (seit 17.12.2026), Anmeldung mit dem
root-Passwort des Routers. Das Zertifikat holt die Kern-API je Access Point (eigener Schlüssel, DNS-01 über Cloudflare,
`api/lib/ap-zertifikat.js`) und liefert es beim Abgleich im Feld `https` neben der Vorgabe aus. `rosenweg-anmelden` legt
es unter `/etc/rosenweg/https.crt|key` ab und startet nur uhttpd neu. Alle Umleitungen gehen auf diesen Namen
(`/etc/rosenweg/oeffentlicher-name`), im Notbetrieb beantwortet der Router ihn selbst. `router.rosenweg` gilt nur noch,
solange der Router seinen Namen nicht kennt.
Von wo sie erreichbar ist (Entscheid Stefan 02.01.2027):

- **Normalbetrieb mit Tunnel:** aus dem Uplink-Netz und für die Technik über die Verwaltungsadresse in VLAN 9. Im
  eigenen WLAN «Rosenweg» brückt der Router nur und hat dort sonst keine Adresse; Bewohner sehen die Seite nicht.
- **Notbetrieb ohne Tunnel:** aus jedem VLAN des WLANs «Rosenweg» über die Notadressen `100.65.<vlan>.1` und `fd10:501c:3a58:<vlan>::1`.
- **Notfall-WLAN «Rosenweg-Setup»:** unter `100.65.255.1` und `fd10:501c:3a58:255::1`, so lässt sich der Uplink auch ohne Kabel einrichten.

Die Firewall lässt die Oberfläche nur auf genau diesen Adressen zu, die Verwaltungsadresse nur aus VLAN 9. Ohne
Zieladresse in den Regeln wäre sie aus jedem WLAN-VLAN erreichbar, wenn jemand eine Adresse des Routers von Hand ansteuert.

Die Anmeldung von rpcd kennt keine Sperre nach Fehlversuchen – das root-Passwort muss lang sein.

- `index.html` – die Seite (`/www/rosenweg/`)
- `rosenweg.uc` – Hintergrundmodul für rpcd (`/usr/share/rpcd/ucode/rosenweg`), ubus-Objekt `rosenweg`
- `rosenweg-acl.json` – Rechte (`/usr/share/rpcd/acl.d/rosenweg.json`)
- `rosenweg-stats`, `rosenweg-stats.init` – Hintergrunddienst: Kennzahlen für die Grafiken (jede Minute eine Zeile nach
  `/tmp/rosenweg-verlauf`, nur im Arbeitsspeicher, 12 Stunden) und die Umleitung ohne Uplink
  Dazu jede Minute: wer sich 15 Minuten am Stück mit falschem WLAN-Passwort versucht, wird für eine Stunde gesperrt
  (Zähler `/tmp/rosenweg-fehlversuche`). Und alle fünf Minuten: ist der WLAN-Uplink schwächer als −67 dBm und sendet
  dasselbe Netz mindestens 10 dB stärker, wechselt der Access Point zu diesem Sender. Beides steht im Log (`logread -e rosenweg:`).
- `start.html`, `umleitung.cgi` – Startseite (`/www/index.html`) und Umleitung für unbekannte Adressen
- `logo-technik.png` – verkleinertes Logo (das Original ist für 8 MB Flash zu gross)
- `einspielen.sh <adresse>` – kopiert alles auf den Router

Funktionen: Kennzahlen und Verlaufsgrafiken, Stand von Tunnel, Uplink und WLAN, verbundene Geräte mit VLAN, Haus-Erkennung prüfen,
Uplink über ein fremdes WLAN einrichten oder entfernen, WLAN ein/aus, Neustart.

## Ohne Uplink und Passwort

- **Ohne Uplink** (kein Kabel, kein WLAN-Uplink) beantwortet der Access Point im Notbetrieb jede Namensanfrage mit seiner
  eigenen Adresse, und der unverschlüsselte Port leitet jede fremde Adresse auf `https://router.rosenweg/` um (`umleitung.cgi`).
  Ruft man den Router über eine eigene Adresse auf (IP im Uplink- oder internen Netz, Hostname), bleibt die Umleitung
  auf dieser Adresse und wechselt nur auf https – aus dem internen Netz löst niemand `router.rosenweg` auf.
  Telefone im WLAN «Rosenweg» zeigen dann «Im Netzwerk anmelden» und landen auf der Oberfläche. Den Zustand schaltet
  `rosenweg-stats` alle 15 Sekunden (Merker `/tmp/rosenweg-portal`).
- **Passwort:** Hat root noch keines, verlangt die Seite zuerst eines (mindestens 12 Zeichen). Ändern geht unter «Router».

## Einrichten aus einer Vorgabe

`rosenweg-ap-einrichten` baut Netze und Funk aus `/etc/rosenweg/vorgabe.json` (nur für root lesbar, enthält die
WLAN-Passwörter) und kann zwei Betriebsarten:

- `"modus": "tunnel"` – ausserhalb der Siedlung: alle VLANs laufen getaggt in **einem** VXLAN (`vxrw`, VNI = 100000 +
  letzte Stelle der Tunneladresse) durch den WireGuard-Tunnel zum wg-control (CT 113) und enden dort im echten VLAN
  (seit 15.12.2026; vorher je VLAN ein VXLAN). Auf dem Router hängen VXLAN und WLAN-VLANs an der VLAN-Brücke `br-rw`,
  VLAN `<n>` ist `br-rw.<n>`. Der Access Point brückt nur, kein DHCP, kein NAT.
  Aus dem Tunnel nimmt er nur VXLAN und SSH von 192.168.2.1 an. Braucht das eigene Abbild mit `kmod-vxlan`, `ip-full`
  und `ip-bridge`. Das VXLAN legt nicht netifd an, sondern `rosenweg-notbetrieb vxlan` nach jedem `ifup rw` (Liste
  `/etc/rosenweg/vxlan` von `rosenweg-ap-einrichten`); netifd-VXLAN mit je einem `vxlan.sh` liessen den TL-WR902AC
  (64 MB) beim Tunnelstart abstürzen (Messung 15.12.2026). Fällt der Tunnel weg (`ifdown rw`), löscht der Hotplug es;
  die Firewall-Regel `VXLAN-nie-ueber-Uplink` hält VXLAN vom Uplink fern.
- `"modus": "siedlung"` – in der Siedlung: reine Brücken zwischen Funk und dem getaggten Anschluss (`siedlung.anschluss`,
  z. B. `eth0` → `eth0.<vlan>`), kein DHCP, kein NAT, kein Tunnel. **Noch auf keinem Gerät im Betrieb geprüft**; auf Geräten
  mit DSA-Switch braucht es statt `eth0.<vlan>` eine Brücke mit VLAN-Filter.

Mit `--nach <verzeichnis>` schreibt das Skript in eine Kopie von `/etc/config` statt ins laufende System (zum Prüfen).

Ändert sich das WLAN (neue oder entfernte VLANs, Passwörter), gilt die **Funk-Pause** (Entscheid Stefan 17.12.2026).
`rosenweg-ap-einrichten` legt die neuen Einstellungen unter `/etc/rosenweg/umbau` ab (nur root). `rosenweg-ap-anwenden` macht dann:

1. Es schaltet WLAN «Rosenweg» im alten Stand aus. Der Uplink bleibt an.
2. Es spielt die neuen Einstellungen ein, weiterhin mit «Rosenweg» aus.
3. Es schaltet den Funk gestaffelt ein: erst 5 GHz, mit mindestens 6 MB frei dann 2,4 GHz.

Merker `/etc/rosenweg/funk-umbau`: Bricht der Ablauf ab, macht der nächste Abgleich weiter. Ein ausgeschaltetes WLAN (`funk-aus`) bleibt aus.
Jeder Schritt schreibt ins Log (`logread -e rosenweg-anwenden`).
Messung 17.12.2026 am Testrouter (20 VLANs): rund 4 Minuten bei Last unter 4.
Ohne Pause waren es 18 Minuten bei Last 14, ein Stufenversuch (#416) endete im Absturz.
Woher die Vorgabe kommt, steht unter «Anmeldung über die Rosenweg-API».

Felder: `name`, `modus`, `ssid`, `land`, `netze` (`vlan`, im Tunnelbetrieb `tunnel_ip`), `ppsk` (`vlan`, `passwort`),
`tunnel` (`schluessel_datei`, `server_schluessel`, `vorab_schluessel`, `endpunkt`, `port`, `erlaubt`, `dns`, `mtu`),
`siedlung` (`anschluss`).

## Anmeldung über die Rosenweg-API

Die Vorgabe soll nicht von Hand entstehen: Die Technik legt den Access Point unter `https://isp.rosenweg4303.ch/accesspoints.html` an und bekommt einen
Einmal-Code (30 Minuten gültig). Das Gerät meldet sich damit an (`POST /api/accesspoints/anmelden`), im Tunnelbetrieb mit
seinem öffentlichen WireGuard-Schlüssel – der private entsteht auf dem Gerät und verlässt es nie. Es bekommt ein
Geräte-Token und die Vorgabe und holt sie danach regelmässig neu (`GET /api/accesspoints/vorgabe`), damit geänderte
WLAN-Passwörter von selbst ankommen. Sperren und Entfernen gehen auf derselben Seite. Details: `api/lib/accesspoints.js`.

**Auf dem Gerät** macht das `rosenweg-anmelden` (`/usr/sbin`):

- Oberfläche, Abschnitt «Anmeldung am Rosenweg»: Code eingeben. Das Gerät erzeugt sein Schlüsselpaar
  (`/etc/rosenweg/tunnel.key`), löst den Code ein, legt Token (`/etc/rosenweg/token`) und Vorgabe ab und ruft
  `rosenweg-ap-einrichten`. Die Vorgabe wird zuerst in einer Kopie der Einstellungen probiert; scheitert das,
  bleiben die bisherigen Einstellungen. Ohne Oberfläche: `echo <code> | rosenweg-anmelden anmelden`.
- Abgleich: `rosenweg-stats` ruft stündlich `rosenweg-anmelden abgleich`, nach einem Fehlschlag (Anlage nicht
  erreichbar) alle 5 Minuten, bis er gelingt. Neu eingerichtet wird nur, wenn sich die
  Vorgabe geändert hat. Den Vorab-Schlüssel des Tunnels gibt die API nur beim Anmelden heraus; beim Abgleich bleibt
  der vom Gerät. Antwortet die API mit 401 (gesperrt oder entfernt), zeigt die Oberfläche das an; die
  Einstellungen bleiben, wie sie sind – der Tunnel ist dann ohnehin an der Anlage entfernt.
- Stand für die Oberfläche: `/tmp/rosenweg-anmeldung`, letzter Abgleich: `/tmp/rosenweg-abgleich`. Ohne Token
  (von Hand eingerichtet) tut der Abgleich nichts.
- Kopfzeilen bei jeder Anfrage: `X-Rosenweg-Abbild` (Kennung aus `/etc/rosenweg-abbild`), `X-Rosenweg-Board`
  (Gerätetyp) und `X-Rosenweg-Bssid` (eigene BSSIDs, kommagetrennt).
- Autoupdate: Nennt die API beim Abgleich neben `vorgabe` ein `abbild` (`kennung`, `url`, `sha256`, `groesse`,
  `nachts`) und läuft dieses nicht schon, holt das Gerät die Datei, prüft Grösse, SHA-256 und `sysupgrade -T` und
  spielt sie ein. Angenommen wird nur eine Datei aus den Releases dieses Repos, deren Name zur Kennung passt.
  Ohne `nachts: false` nur zwischen 03 und 05 Uhr; nie im selben Abgleich wie eine geänderte Vorgabe; höchstens
  drei Versuche je Kennung (`/etc/rosenweg/abbild-versuch`).

## Eigenheiten

- LuCI ist im Abbild nicht enthalten (`abbild-bauen.sh`); die einzige Oberfläche ist diese hier.
- Das Modul darf keine ubus-Aufrufe machen: im rpcd blockieren sie bis zum Zeitlimit. Alles läuft über Befehle und Dateien.
- WLAN-Uplink: Ein Funkmodul kann nur einen Kanal. «Rosenweg» zieht auf dem gewählten Band auf den Kanal des Uplinks um.
- `/etc/init.d/wlanschutz`: Liegt beim Start `/etc/wlan-probe` oder ist es der dritte Start in Folge ohne
  10 Minuten Laufzeit (`/etc/rosenweg/starts`, setzt `rosenweg-stats` zurück), wird das WLAN «Rosenweg»
  ausgeschaltet – nur die AP-Schnittstellen `rw2`/`rw5`, nie die Funkmodule (der WLAN-Uplink hängt daran).
  Merker `/etc/rosenweg/funk-aus`; ein Abgleich schaltet dann nicht still wieder ein. Einschalten in der
  Oberfläche gestaffelt: erst 5 GHz, nach 40 s und mit genug Speicher 2,4 GHz.
- Absturzspur: Während `/etc/wlan-probe` (oder unter 4 MB frei) schreibt `rosenweg-stats` alle 15 s Speicher,
  grösste Prozesse und Logende nach `/etc/rosenweg/spur`; beim Start wandert sie nach `spur.vorher`.
- DNS: Der Router löst Namen über die Uplinks auf (Tunnel-Endpunkt, API). `peerdns=0` auf `wan`/`wwan` (alter
  Aufbau) liess ihn am 15.12.2026 ohne DNS; Einrichtung und erster Start des Abbilds entfernen es. Im
  Notbetrieb mit Uplink versucht `rosenweg-notbetrieb` alle 3 Minuten `ifup rw` (Endpunkt neu auflösen).
- Beim Wechsel in den Notbetrieb trennt `rosenweg-notbetrieb` die Geräte im WLAN «Rosenweg» einmal kurz, damit sie sofort eine
  Notadresse holen und nicht an ihrer alten Adresse aus dem Siedlungsnetz festhalten.
- IPv6 im Notbetrieb und im Notfall-WLAN (Entscheid Stefan 02.01.2027): feste private Netze `fd10:501c:3a58:<vlan>::/64`
  (255 = Notfall-WLAN), Adressen 2 Minuten gültig, kein Weg ins Internet. Im Notfall-WLAN kündigt der odhcpd des Systems
  an, im Notbetrieb ein eigener (`odhcpd -u -c /var/run/rosenweg-nb-ra`), den `rosenweg-notbetrieb` nur dann laufen lässt.
  Ausserhalb des Notbetriebs verwirft die Tabelle `inet rosenweg_nb` eigene Router-Anzeigen auf `br-rw.*`.
- DHCP-Sperre: Ausserhalb des Notbetriebs verwirft der Router DHCP-Anfragen auf `br-rw.*`.
  Dafür hat er eine eigene nft-Tabelle `inet rosenweg_nb`, die ein Neuladen der Firewall übersteht.
  `rosenweg-notbetrieb` öffnet sie nur im Notbetrieb und schliesst sie vor dem Entfernen der Notadressen.
  Am 16.12.2026 bestätigte dnsmasq nach dem Notbetrieb noch knapp 2 Minuten lang Notadressen.
- Stufenweises Einspielen mit Funk an (PR #416) ist zurückgenommen: Am 17.12.2026 stürzte der Testrouter schon
  in der ersten Stufe ab. netifd baut auch bei reinen Netzänderungen die AP-VLAN-Schnittstellen beider Funkmodule
  neu auf (Last 13, 5,8 MB frei). Deshalb Funk-Pause.
- Notfall-WLAN: «Rosenweg-Setup» **ohne Passwort, aber verschlüsselt** (OWE) auf 2,4 GHz, ohne VLANs, Netz `100.65.255.0/24` (Router `100.65.255.1`,
  `router.rosenweg`). Erreichbar ist nur die Oberfläche (DHCP, DNS, Web auf 80 und 443, Ping), nichts wird weitergeleitet.
  Es sendet, wenn eine Minute kein Uplink da ist, im Notbetrieb ohne Tunnel (dort zusätzlich zu «Rosenweg»)
  oder wenn das WLAN «Rosenweg» aus ist (`funk-aus`, auch nach wlanschutz), und geht aus, wenn Uplink und
  Tunnel fünf Minuten stehen (`rosenweg-stats`, Stand `/tmp/rosenweg-notfall`).
- Es werden nur VLANs mit WLAN-Passwort (plus VLAN 9 Verwaltung) angelegt; jedes weitere kostete Speicher.
- Die WLAN-Passwörter (PPSK) stehen nur auf dem Router in `/etc/config/wireless`, nicht in diesem Verzeichnis.
- 8 MB Flash: keine weiteren Pakete nachinstallieren, das Abbild wurde eigens zusammengestellt.

## Abbild aus dem Release einspielen

Das Abbild baut der Workflow `.github/workflows/testrouter-abbild.yml` bei jeder Änderung an diesem Ordner auf
`main` und legt es als Release `testrouter-<datum>-<commit>` ab (Datei `…-sysupgrade.bin`, dazu `.sha256` und
`.manifest`). Von Hand gebaut wird nicht mehr; `abbild-bauen.sh` bleibt die eine Bauanleitung, die der Workflow ruft.

1. Release-Datei und `.sha256` holen, Prüfsumme vergleichen (`sha256sum -c`).
2. Einstellungen sichern: `sysupgrade -b` auf dem Gerät, Datei wegkopieren.
3. **Nur beim ersten Mal** (das alte Abbild kennt die Behalten-Liste noch nicht): die Zeilen aus
   `/lib/upgrade/keep.d/rosenweg` (siehe `abbild-bauen.sh`) vorher in `/etc/sysupgrade.conf` eintragen, sonst
   gehen `/etc/rosenweg/vorgabe.json` und `/root/sicherung` verloren.
4. **Vorher die WLAN-Sender aus** (`uci set wireless.rw2.disabled=1; uci set wireless.rw5.disabled=1; uci commit wireless;
   wifi reload`, der Uplink bleibt), sonst reicht der Arbeitsspeicher für die Datei in `/tmp` nicht und das Gerät hängt
   (15.12.2026 so geschehen). Dann Datei nach `/tmp` kopieren, dort noch einmal `sha256sum`, `sysupgrade -T` (Probe),
   die beiden `disabled` wieder auf `0` setzen und `uci commit wireless` **ohne** `wifi reload`, dann `sysupgrade`.
   Das Autoupdate macht es genauso (`funk_pause` in `rosenweg-anmelden`).
5. Nach dem Neustart 3–5 Minuten warten; `cat /etc/rosenweg-abbild` nennt die Kennung des Release.

Startet das Gerät danach nicht mehr, bleibt nur eine Wiederherstellung von Hand über das Kabel (bei TP-Link üblicherweise
TFTP mit gedrückter Reset-Taste beim Einschalten; an diesem Gerät nicht ausprobiert).
