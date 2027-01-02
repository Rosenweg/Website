# Cluster-IP für pve1–pve3 (keepalived)

Plan, Befunde und Begründungen stehen in [`docs/pve-cluster-vip.md`](../docs/pve-cluster-vip.md) (#431).
Die Dateien hier sind genau das, was auf den Knoten liegt.

| Datei | Ziel auf dem Knoten | Rechte |
|---|---|---|
| `keepalived-pveN.conf` | `/etc/keepalived/keepalived.conf` (je Knoten die eigene) | root, 0644 |
| `pve-vip-pruefen` | `/usr/local/sbin/pve-vip-pruefen` | root, 0755 |
| `pve-vip-443` | `/usr/local/sbin/pve-vip-443` | root, 0755 |
| `pve-vip-443.service` | `/etc/systemd/system/pve-vip-443.service` | root, 0644 |

## Einen Knoten (neu) einrichten

```sh
apt-get install -y keepalived
install -o root -g root -m 0755 pve-vip-pruefen pve-vip-443 /usr/local/sbin/
install -o root -g root -m 0644 keepalived-pveN.conf /etc/keepalived/keepalived.conf
install -o root -g root -m 0644 pve-vip-443.service /etc/systemd/system/
keepalived -t -f /etc/keepalived/keepalived.conf
systemctl daemon-reload
systemctl enable --now keepalived pve-vip-443
```

Ein neuer Knoten kommt mit `nopreempt` als Backup dazu und nimmt die Adresse nicht weg.

## Prüfen

```sh
ip -br addr show vmbr2                      # wer hat 100.64.2.19 / ::19?
journalctl -u keepalived -n 20              # MASTER / BACKUP / FAULT
curl -s -o /dev/null -w '%{http_code}\n' https://pve-cluster1.rosenweg4303.ch/
```

## Zurück

```sh
systemctl disable --now pve-vip-443 keepalived    # auf allen Knoten
```

DNS `pve-cluster1` dann wieder auf die Knoten stellen (UDM Rosenweg, Cloudflare).
