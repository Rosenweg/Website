#!/bin/bash
# Runner-Freimeldung (10.12.2026): holt Freimeldungen der API ab (Webhook workflow_job completed,
# api/routes/actionswebhook.js) und startet fuer jede sofort den Ausgleich des Runner-Waechters
# (rw-runner-waechter --ausgleich). Long-Poll: nur ausgehende Verbindungen, kein offener Port.
#
# Auf pve2 als root, Dienst rw-runner-freimeldung.service (Restart=always), installiert als
# /usr/local/bin/rw-runner-freimeldung. Konfiguration wie der Waechter
# (/etc/rosenweg-runner-waechter.conf: BERICHT_BASE, BERICHT_TOKEN). Abstand zwischen zwei
# Ausgleichen mindestens FREIMELDUNG_ABSTAND_S (10) s; die Schutzregeln liegen im Waechter.
set -uo pipefail
KONF=${RW_WAECHTER_KONF:-/etc/rosenweg-runner-waechter.conf}
# shellcheck disable=SC1090
. "$KONF"
: "${BERICHT_BASE:?BERICHT_BASE fehlt}" "${BERICHT_TOKEN:?BERICHT_TOKEN fehlt}"
ABSTAND=${FREIMELDUNG_ABSTAND_S:-10}
seq=0
while true; do
  antwort=$(curl -fsS --max-time 60 -H "X-Runner-Token: $BERICHT_TOKEN" \
    "${BERICHT_BASE%/}/api/isp/noc/runner/freimeldung?nach=$seq") || { sleep 10; continue; }
  # Zeile 1: seq, Zeile 2: neueste Freimeldung als JSON (leer = keine); sie traegt den aktuellen Stand
  teile=$(python3 -I -c 'import json,sys
d=json.load(sys.stdin); f=d.get("freimeldungen") or []
print(int(d.get("seq") or 0)); print(json.dumps(f[-1]) if f else "")' <<<"$antwort") || { sleep 10; continue; }
  neu=$(sed -n 1p <<<"$teile"); fm=$(sed -n 2p <<<"$teile")
  # API neu gestartet: Zaehler beginnt bei 0
  [ "$neu" -lt "$seq" ] && seq=0
  if [ -n "$fm" ]; then
    sleep 3   # GitHub meldet den Runner erst kurz nach dem Job wieder frei
    FREIMELDUNG="$fm" timeout 120 /usr/local/bin/rw-runner-waechter --ausgleich
    sleep "$ABSTAND"
  fi
  seq=$neu
done
