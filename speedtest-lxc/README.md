# Speedtest (CT 146, pve2, 100.64.2.64)

LibreSpeed (nginx + php-fpm) unter `https://speedtest.rosenweg4303.ch/`. Die Rosenweg-ISP-App
misst gegen `/backend/` (`empty.php`, `garbage.php`, `getIP.php`); die Seite selbst ist `index.html`
hier, im Rosenweg-Design (wie isp.*), ohne fremde Schriften oder Skripte.

Öffentlich seit 16.12.2026: Cloudflare-DNS **ohne Proxy** (A 37.17.232.133, AAAA
2a02:16a:1400:9::40 = Edge), damit die echte Leitung gemessen wird. Grenzen je IP in
`edge-traefik/extra-routes.yml` (`speedtest-grenzen`, `speedtest-gleichzeitig`).

## Ausrollen

```sh
# vom Repo aus, als stefan.mueller (sudo) auf pve2
scp speedtest-lxc/index.html logo-rosenweg-isp.png stefan.mueller@100.64.2.21:/tmp/
ssh stefan.mueller@100.64.2.21 'for f in index.html logo-rosenweg-isp.png; do
  sudo pct exec 146 -- sh -c "mkdir -p /root/speedtest-alt; cp /var/www/speedtest/$f /root/speedtest-alt/$f.alt 2>/dev/null"
  sudo pct push 146 /tmp/$f /var/www/speedtest/$f --perms 644 --group www-data; done'
```

`speedtest.js`, `speedtest_worker.js` und `backend/` bleiben die von LibreSpeed.

Die öffentliche Route lässt nur `/`, die Seite, `speedtest*.js`, das Logo und
`backend/{empty,garbage,getIP}.php` durch. Sicherungen (`.alt`) nie im Webroot ablegen:
sie liegen unter `/root/speedtest-alt/` im CT.

## Messdienst: Messung ins Internet (iperf3)

Die Web-Version von Rosenweg ISP kann im Browser kein iperf3. Darum misst dieser Container für sie
vom Rosenweg aus (höchstens 1 Gbit/s, Netzanschluss von pve2); die installierte App misst selbst.

    Browser → Kern-API /api/isp/internet-messung (angemeldet) → CT 146 :8098 (Token) → iperf3 → Ziel

| | |
|---|---|
| Code | `messdienst/internet_messung.py` (nur Python-Standardbibliothek), `messdienst.service` |
| Ziele | fest in `ORTE`: Frankfurt, Amsterdam, London, Paris, USA Ostküste, je zwei Server. Aus der Anfrage wird nie ein Ziel oder Port übernommen. Dieselbe Liste steht in der App (`lib/internet_messung.dart`) |
| Ablauf | Ort um Ort, Download dann Upload, je 5 s (1 s Anlauf zählt nicht), 4 Ströme. IPv6 vor IPv4 |
| Besetzt | nächster Port, dann Ziel 2, danach Stand `besetzt` ohne Zahl |
| Grenzen | nur eine Messung gleichzeitig; ein Ergebnis gilt 10 Minuten, auch nach einem Abbruch; ohne jeden Messwert 1 Minute Pause. Höchstens 20 Messungen in 24 Stunden für alle zusammen, abgebrochene zählen mit. Je iperf3 20 s, je Ort 60 s, danach wird der Prozess beendet |
| Neustart | Pause, Tagesgrenze und letztes Ergebnis stehen in `/var/lib/messdienst/stand.json` |
| Zugang | nur von der Kern-API (`NUR_VON` = `100.64.2.52`) und mit Token; höchstens 8 offene Verbindungen, 5 s Zeitlimit. Zieht die API um, `NUR_VON` nachführen |
| Protokoll | wer gestartet oder abgebrochen hat: `admin_protokoll`, Bereich `isp` |
| Datenmenge | bei vollem 1 Gbit/s rund 7,5 GB je Messung |

### Erstes Ausrollen

```sh
# vom Repo aus, als stefan.mueller (sudo) auf pve2
scp speedtest-lxc/messdienst/{internet_messung.py,messdienst.service} stefan.mueller@100.64.2.21:/tmp/
ssh stefan.mueller@100.64.2.21
sudo pct exec 146 -- sh -c 'apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends iperf3'
# Debian fragt sonst, ob iperf3 als Server laufen soll: nein, es wird nur als Client gebraucht
sudo pct exec 146 -- sh -c 'systemctl disable --now iperf3 2>/dev/null; mkdir -p /opt/messdienst'
sudo pct push 146 /tmp/internet_messung.py /opt/messdienst/internet_messung.py --perms 644
sudo pct push 146 /tmp/messdienst.service /etc/systemd/system/messdienst.service --perms 644
# Token entsteht im Container und erscheint nicht auf dem Bildschirm
sudo pct exec 146 -- sh -c 'umask 077; [ -e /etc/messdienst.env ] || printf "MESSDIENST_ADRESSE=100.64.2.64\nMESSDIENST_TOKEN=%s\n" "$(python3 -c "import secrets; print(secrets.token_hex(32))")" > /etc/messdienst.env'
sudo pct exec 146 -- sh -c 'systemctl daemon-reload && systemctl enable --now messdienst && systemctl is-active messdienst'
```

Danach dieselbe Zeile `MESSDIENST_TOKEN=…` in `/opt/rosenweg-core/.env` auf CT 128 eintragen
(0600, nicht über den Bildschirm kopieren), `compose.yml` mit `MESSDIENST_URL` nachführen und die API
neu starten. Ohne Token antwortet die API mit 503, der Rest läuft weiter.

Prüfen: im Browser angemeldet «Ins Internet messen» starten, währenddessen
`sudo pct exec 146 -- pgrep -c iperf3` → `1`, nach dem Ende → `0`.

Neue Fassung: `internet_messung.py` nochmals übertragen, `systemctl restart messdienst`.
Rückweg: `systemctl disable --now messdienst` und `MESSDIENST_TOKEN` aus der `.env` nehmen.
