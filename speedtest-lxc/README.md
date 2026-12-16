# Speedtest (CT 146, pve2, 100.64.2.64)

LibreSpeed (nginx + php-fpm) unter `https://speedtest.rosenweg4303.ch/`. Die Rosenweg-Internet-App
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
