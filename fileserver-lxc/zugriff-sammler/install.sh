#!/bin/sh
# zugriff-sammler einrichten (Welle 3, Plan docs/plans/zugriffsprotokolle.md).
# Idempotent: kann beliebig oft laufen, überschreibt Code und Unit, aber nie
# eine bestehende Konfig und nie das Token.
#
#   sh install.sh samba        # CT 206 (zuerst, BACKUP), dann CT 106
#   sh install.sh nextcloud    # CT 104
#
# Schaltet NICHTS ein: weder full_audit in smb.conf noch admin_audit in
# Nextcloud noch den Dienst. Die Schritte danach gibt das Skript aus (README.md).
set -eu

MODUS="${1:-}"
case "$MODUS" in
  samba|nextcloud) ;;
  *) echo "Aufruf: sh install.sh samba|nextcloud" >&2; exit 2 ;;
esac
[ "$(id -u)" = 0 ] || { echo "Bitte als root ausführen" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 fehlt (apt install python3-minimal)" >&2; exit 1; }

HIER="$(cd "$(dirname "$0")" && pwd)"
BENUTZER=zugriff-sammler

# 1) Systembenutzer ohne Anmeldung und ohne Home
if ! getent passwd "$BENUTZER" >/dev/null; then
  useradd --system --user-group --no-create-home --home-dir /nonexistent \
          --shell /usr/sbin/nologin --comment "zugriff-sammler" "$BENUTZER"
fi

# 2) Code
install -d -m 0755 /opt/zugriff-sammler
install -m 0644 "$HIER/zugriff_sammler.py" /opt/zugriff-sammler/zugriff_sammler.py

# 3) Konfig (nur anlegen, nie überschreiben)
install -d -m 0750 -o root -g "$BENUTZER" /etc/zugriff-sammler
if [ ! -e /etc/zugriff-sammler/sammler.conf ]; then
  sed "s/^modus = .*/modus = $MODUS/" "$HIER/sammler.conf.beispiel" > /etc/zugriff-sammler/sammler.conf
  chown root:"$BENUTZER" /etc/zugriff-sammler/sammler.conf
  chmod 0640 /etc/zugriff-sammler/sammler.conf
  echo "Konfig angelegt: /etc/zugriff-sammler/sammler.conf (api_url prüfen)"
fi

# 4) Unit und Lesegruppe der Quelle
install -m 0644 "$HIER/zugriff-sammler.service" /etc/systemd/system/zugriff-sammler.service
install -d -m 0755 /etc/systemd/system/zugriff-sammler.service.d
if [ "$MODUS" = samba ]; then
  GRUPPE=systemd-journal
  install -m 0644 "$HIER/samba-audit.conf" /etc/samba/samba-audit.conf
else
  GRUPPE=nextcloud-audit
  getent group "$GRUPPE" >/dev/null || groupadd --system "$GRUPPE"
  # setgid: Dateien, die Nextcloud hier anlegt, gehören der Gruppe nextcloud-audit
  install -d -m 2750 -o www-data -g "$GRUPPE" /var/log/nextcloud
  if [ -e /var/log/nextcloud/audit.log ]; then
    chgrp "$GRUPPE" /var/log/nextcloud/audit.log
    chmod 0640 /var/log/nextcloud/audit.log
  fi
  install -m 0644 "$HIER/nextcloud-audit.logrotate" /etc/logrotate.d/nextcloud-audit
fi
printf '[Service]\nSupplementaryGroups=%s\n' "$GRUPPE" > /etc/systemd/system/zugriff-sammler.service.d/gruppe.conf
systemctl daemon-reload

# 5) Token: nur prüfen, nie anlegen (kommt von Hand/Ansible aus der API-.env auf CT 128)
T=/etc/zugriff-sammler/token
if [ ! -s "$T" ]; then
  echo "FEHLT: $T (nur das Token, dann: chown $BENUTZER:$BENUTZER $T; chmod 600 $T)"
elif [ "$(stat -c '%U %a' "$T")" != "$BENUTZER 600" ]; then
  echo "Rechte falsch: $T muss $BENUTZER und 600 sein"
fi

echo
echo "Eingerichtet ($MODUS), aber nicht eingeschaltet. Weiter laut README.md:"
if [ "$MODUS" = samba ]; then
  echo "  - vfs objects der Freigaben prüfen, samba-audit.conf anpassen, include ans Ende von smb.conf"
else
  echo "  - occ: admin_audit einschalten, logfile_audit und log.condition setzen"
fi
echo "  - systemctl enable --now zugriff-sammler && journalctl -fu zugriff-sammler"
