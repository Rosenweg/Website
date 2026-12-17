#!/bin/bash
# Baut das eigene OpenWrt-Abbild des Testrouters (TL-WR902AC v3) mit dem OpenWrt-ImageBuilder.
#
#   ./abbild-bauen.sh <verzeichnis-des-imagebuilders>
#
# ImageBuilder: openwrt-imagebuilder-25.12.6-ramips-mt76x8.Linux-x86_64 von downloads.openwrt.org
# (Prüfsumme aus sha256sums vergleichen). Ergebnis: bin/targets/ramips/mt76x8/*-rosenweg-*-sysupgrade.bin
#
# Inhalt: die Pakete des bisherigen Abbilds ohne LuCI, USB und PPP, dazu kmod-vxlan, vxlan,
# ip-full und ip-bridge statt ip-tiny (Tunnelbetrieb über VXLAN, Entscheid Stefan 14.12.2026; die VXLAN
# legt rosenweg-notbetrieb selbst mit «ip» an). Die Rosenweg-Dateien aus diesem Ordner
# liegen fest im Abbild. Zusätzlich stehen sie in /etc/sysupgrade.conf, damit ein späteres
# sysupgrade neuere Fassungen auf dem Gerät behält.
#
# Nicht nachinstallieren: Das Abbild ist auf 8 MB Flash zugeschnitten (am 14.12.2026: 6.1 MB, im
# Overlay bleiben rund 1.9 MB frei).
set -euo pipefail
IB=${1:?Verzeichnis des ImageBuilders fehlt}
HIER=$(cd "$(dirname "$0")" && pwd)

# Seit 14.12.2026 ~20:12 UTC tragen die Paketlisten auf downloads.openwrt.org weitere Tags
# (openwrt:section=...). GetABISuffix im ImageBuilder 25.12.6 nimmt dann alles nach dem ersten «=»
# und baut Unsinn wie «openwrt:section» in die Paketliste ein («no such package ... world[openwrt:section]»).
# Nur die abiversion herausziehen. Greift nur, solange der ImageBuilder die alte Zeile enthält.
ALT="| grep openwrt:abiversion | awk -F= '{print \$\$2; exit}')"
NEU="| grep -o 'openwrt:abiversion=[^ ,]*' | head -n1 | cut -d= -f2)"
if grep -qF "$ALT" "$IB/Makefile"; then
  python3 - "$IB/Makefile" "$ALT" "$NEU" <<'EOF'
import sys
f, alt, neu = sys.argv[1:4]
h = open(f).read()
open(f, 'w').write(h.replace(alt, neu))
EOF
  echo "ImageBuilder: GetABISuffix für neue Paket-Tags angepasst"
fi
DATEIEN=$(mktemp -d)
trap 'rm -rf "$DATEIEN"' EXIT

lege() { install -D -m "$1" "$HIER/$2" "$DATEIEN/$3"; }
lege 0755 rosenweg-ap-einrichten usr/sbin/rosenweg-ap-einrichten
lege 0755 rosenweg-ap-anwenden  usr/sbin/rosenweg-ap-anwenden
lege 0755 rosenweg-stats         usr/sbin/rosenweg-stats
lege 0755 rosenweg-anmelden      usr/sbin/rosenweg-anmelden
lege 0755 rosenweg-stats.init    etc/init.d/rosenweg-stats
lege 0755 wlanschutz.init        etc/init.d/wlanschutz
lege 0755 rosenweg-notbetrieb    usr/sbin/rosenweg-notbetrieb
lege 0755 rosenweg-notbetrieb.init etc/init.d/rosenweg-notbetrieb
lege 0644 rosenweg-notbetrieb.hotplug etc/hotplug.d/iface/90-rosenweg-notbetrieb
lege 0644 rosenweg.uc            usr/share/rpcd/ucode/rosenweg
lege 0644 rosenweg-acl.json      usr/share/rpcd/acl.d/rosenweg.json
lege 0644 index.html             www/rosenweg/index.html
lege 0644 logo-technik.png       www/rosenweg/logo-technik.png
lege 0644 start.html             www/index.html
lege 0755 umleitung.cgi          www/cgi-bin/umleitung

# IP-Reassemblierung begrenzen: VXLAN (MTU 1500) im Tunnel (1380) kommt zerlegt an; der Kernel hielte
# dafür sonst bis 4 MB fest – bei rund 10 MB freiem Speicher zu viel.
install -d "$DATEIEN/etc/sysctl.d"
cat > "$DATEIEN/etc/sysctl.d/90-rosenweg.conf" <<'EOF'
net.ipv4.ipfrag_high_thresh = 524288
net.ipv4.ipfrag_low_thresh = 393216
net.ipv6.ip6frag_high_thresh = 524288
net.ipv6.ip6frag_low_thresh = 393216
EOF

# Beim ersten Start: Dienste einschalten und uhttpd wie einspielen.sh einstellen.
install -d "$DATEIEN/etc/uci-defaults"
cat > "$DATEIEN/etc/uci-defaults/90-rosenweg" <<'EOF'
/etc/init.d/rosenweg-stats enable
/etc/init.d/wlanschutz enable
/etc/init.d/rosenweg-notbetrieb enable
# Fernwartung durch Claude (Entscheid Stefan 15.12.2026): Schlüssel EINMAL ergänzen. Der Merker in
# /etc/rosenweg (keep.d) verhindert, dass ein später von Hand entfernter Schlüssel mit dem nächsten
# Abbild zurückkommt. Vorhandene Schlüssel bleiben unberührt.
[ -e /etc/rosenweg/claude-schluessel ] || grep -qF 'claude@rosenweg testrouter' /etc/dropbear/authorized_keys 2>/dev/null \
  || echo 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAACAQDKwn225VZpsSpkkjHfalLxIX3ol/lj3BXsal08d1Q85HsyYr3fnFPbXTR8m4F5jnks9NUP0KlvdQqNdPvIYj0K/VXDYG3T0hYGx7DLGbRoQg69swnI5Wr9ye8pBHgoINAp5LenCOAUfWP1IXImko8NS70QNWGsYr5vud+NL+p+7fNjdzjPV7bJEWGW4CzExOM+zjhIZ1G1iHTnA+m54ja6ya0jv7RZT9akWeSCcOEWAqKUDJs24u05oYRT5cxjY1L+HrxKcHSBAtJ3/CJD7SJiGq4yuHIUtAhOIpk82oZtdATuaOKcSINt8I8qZYJSDyeer0Ye7FLqXBwJfLhzoLFmphQ+igYohsZ2aE4wYJAVJmwQSnRXDERvaqPlfpRBsYbYKLUp3wwBC/PE6N+66yKj7b5tnBBcOCNV5gj7StqDA5NPucElhxA7At8HgO6ZIQsgZ6oVbE0qDL/JvcBY+XWiDIptDADg7lxMBEKqfdOxZOM9hXbnezvV7BUwMpK8+Aqve00aAoEQox55J3wlVlbodLpGv91jMuiXf21ylq4e+Lf/Pwk//ecFRWjYkgxkabAxML0Vi62Y1H3gb+bKIpeGBMUXUjXbkxegVOuJLSIZjWV3eZ95U+nACsYI3SxBGoWx88W1om7RybGOFmjkPq2HPt5uUjVWCrg/Q83RelAP9Q== claude@rosenweg testrouter' >> /etc/dropbear/authorized_keys
mkdir -p /etc/rosenweg && touch /etc/rosenweg/claude-schluessel
chmod 600 /etc/dropbear/authorized_keys 2>/dev/null
# Namensdienst über die Uplinks (siehe rosenweg-ap-einrichten): peerdns=0 aus dem alten Aufbau entfernen.
for u in wan wan6 wwan; do
  [ "$(uci -q get network.$u.peerdns)" = 0 ] && uci -q delete network.$u.peerdns
done
uci commit network
uci set uhttpd.main.error_page=/cgi-bin/umleitung
uci set uhttpd.main.redirect_https=0
uci commit uhttpd
exit 0
EOF

# Kennung des Abbilds (setzt der Workflow testrouter-abbild.yml): nach dem Einspielen auf dem Gerät nachlesbar.
echo "${ABBILD_KENNUNG:-von Hand gebaut $(date -u +%Y-%m-%d)}" > "$DATEIEN/etc/rosenweg-abbild"

# Was ein sysupgrade behalten soll: nur Daten (Vorgabe mit Passwörtern, Schlüssel, /root). Skripte
# und Seiten NICHT – sonst überdecken die alten Fassungen vom Gerät die neuen aus dem Release.
install -d "$DATEIEN/lib/upgrade/keep.d"
cat > "$DATEIEN/lib/upgrade/keep.d/rosenweg" <<'EOF'
/etc/rosenweg/
/etc/dropbear/authorized_keys
/root/
EOF

PAKETE="base-files busybox ca-bundle dnsmasq dropbear firewall4 fstools ip-full ip-bridge iw jsonfilter
kmod-gpio-button-hotplug kmod-leds-gpio kmod-mt7603 kmod-mt76x0e kmod-nft-offload kmod-wireguard wireguard-tools
logd mtd netifd nftables-json odhcp6c odhcpd-ipv6only procd procd-seccomp resolveip
rpcd rpcd-mod-file rpcd-mod-iwinfo rpcd-mod-rrdns rpcd-mod-ucode swconfig ubox ubus ubusd uci uclient-fetch
ucode ucode-mod-digest ucode-mod-fs ucode-mod-log ucode-mod-math ucode-mod-nl80211 ucode-mod-rtnl ucode-mod-ubus
ucode-mod-uci ucode-mod-uloop uhttpd uhttpd-mod-ubus urandom-seed urngd usign wifi-scripts wireless-regdb
wpad-mbedtls apk-mbedtls libustream-mbedtls kmod-vxlan vxlan
-wpad-basic-mbedtls -ppp -ppp-mod-pppoe -kmod-usb2 -kmod-usb-ohci -kmod-usb-ledtrig-usbport -nftables"

make -C "$IB" image PROFILE=tplink_tl-wr902ac-v3 EXTRA_IMAGE_NAME=rosenweg \
  PACKAGES="$(echo $PAKETE)" FILES="$DATEIEN"
ls -l "$IB"/bin/targets/ramips/mt76x8/*rosenweg*sysupgrade.bin
