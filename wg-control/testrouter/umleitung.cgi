#!/bin/sh
# Antwort auf jede unbekannte Adresse (error_page von uhttpd).
# - Aufruf über eine EIGENE Adresse des Routers (IP aus dem Uplink- oder internen Netz,
#   router.rosenweg, Hostname): auf derselben Adresse bleiben, nur auf https wechseln.
#   Sonst landet man aus dem internen Netz auf router.rosenweg, das dort niemand auflöst.
# - Jede fremde Adresse (Anmeldetest der Telefone ohne Uplink): weiter zum öffentlichen Namen des Routers
#   (<name>.ap.rosenweg4303.ch, mit gültigem Zertifikat; seit 17.12.2026), ohne ihn zu router.rosenweg,
#   damit Telefone «Im Netzwerk anmelden» zeigen.
name=$(cat /etc/rosenweg/oeffentlicher-name 2>/dev/null | tr -cd 'a-z0-9.-')
ziel=${name:-router.rosenweg}
h=$HTTP_HOST
case "$h" in
  \[*\]*) h=${h#\[}; h=${h%%\]*}; klammer=1 ;;   # [IPv6]:port
  *:*:*) klammer=1 ;;                           # IPv6 ohne Klammern
  *) h=${h%%:*} ;;                              # Name/IPv4 mit :port
esac
h=$(printf '%s' "$h" | tr 'A-Z' 'a-z')
# Nur harmlose Zeichen in den Location-Header
case "$h" in ''|*[!0-9a-z.:-]*) h= ;; esac
if [ -n "$h" ]; then
  eigen=
  # router.rosenweg nur ohne öffentlichen Namen: sonst auch von dort zum Namen mit Zertifikat.
  [ "$h" = router.rosenweg ] && [ -z "$name" ] && eigen=1
  [ -n "$name" ] && [ "$h" = "$name" ] && eigen=1
  [ "$h" = "$(cat /proc/sys/kernel/hostname 2>/dev/null | tr 'A-Z' 'a-z')" ] && eigen=1
  [ -z "$eigen" ] && ip addr 2>/dev/null | grep -qE "inet6? $(printf '%s' "$h" | sed 's/\./\\./g')/" && eigen=1
  if [ -n "$eigen" ]; then
    if [ -n "$klammer" ]; then ziel="[$h]"; else ziel=$h; fi
  fi
fi
printf "Status: 302 Found\r\nLocation: https://%s/\r\nCache-Control: no-store\r\nContent-Type: text/plain\r\n\r\nWeiter zu https://%s/\n" "$ziel" "$ziel"
