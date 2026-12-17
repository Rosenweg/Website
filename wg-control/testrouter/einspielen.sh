#!/bin/bash
# Spielt die Rosenweg-Oberfläche auf den Testrouter (TL-WR902AC v3, OpenWrt 25.12).
# Aufruf: ./einspielen.sh <adresse>     – braucht einen RSA-Schlüssel (dropbear dort kann kein ed25519).
set -euo pipefail
ZIEL=${1:?Adresse des Routers fehlt}
# SSH_ZUSATZ: weitere ssh-Optionen, z. B. wenn der Router die Adresse gewechselt hat und sein Schlüssel noch nicht bekannt ist.
# shellcheck disable=SC2206
SSH=(ssh -o IdentitiesOnly=yes -i "$HOME/.ssh/id_rsa" -o BatchMode=yes -o ConnectTimeout=8 ${SSH_ZUSATZ:-} "root@$ZIEL")
cd "$(dirname "$0")"
"${SSH[@]}" 'mkdir -p /www/rosenweg; cat > /www/rosenweg/index.html' < index.html
"${SSH[@]}" 'cat > /www/index.html' < start.html
"${SSH[@]}" 'mkdir -p /www/cgi-bin; cat > /www/cgi-bin/umleitung; chmod +x /www/cgi-bin/umleitung' < umleitung.cgi
"${SSH[@]}" 'uci set uhttpd.main.error_page=/cgi-bin/umleitung; uci set uhttpd.main.redirect_https=0; uci commit uhttpd; /etc/init.d/uhttpd restart'
"${SSH[@]}" 'cat > /www/rosenweg/logo-technik.png' < logo-technik.png
"${SSH[@]}" 'cat > /usr/sbin/rosenweg-stats; chmod +x /usr/sbin/rosenweg-stats' < rosenweg-stats
"${SSH[@]}" 'cat > /etc/init.d/rosenweg-stats; chmod +x /etc/init.d/rosenweg-stats; /etc/init.d/rosenweg-stats enable; /etc/init.d/rosenweg-stats restart' < rosenweg-stats.init
"${SSH[@]}" 'cat > /usr/sbin/rosenweg-ap-einrichten; chmod +x /usr/sbin/rosenweg-ap-einrichten' < rosenweg-ap-einrichten
"${SSH[@]}" 'cat > /usr/sbin/rosenweg-ap-anwenden; chmod +x /usr/sbin/rosenweg-ap-anwenden' < rosenweg-ap-anwenden
"${SSH[@]}" 'cat > /usr/sbin/rosenweg-anmelden; chmod +x /usr/sbin/rosenweg-anmelden' < rosenweg-anmelden
"${SSH[@]}" 'cat > /etc/init.d/wlanschutz; chmod +x /etc/init.d/wlanschutz; /etc/init.d/wlanschutz enable' < wlanschutz.init
"${SSH[@]}" 'cat > /usr/share/rpcd/ucode/rosenweg' < rosenweg.uc
"${SSH[@]}" 'cat > /usr/share/rpcd/acl.d/rosenweg.json' < rosenweg-acl.json
"${SSH[@]}" 'ucode -c /usr/share/rpcd/ucode/rosenweg >/dev/null && /etc/init.d/rpcd restart && echo eingespielt'
