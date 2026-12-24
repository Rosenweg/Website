#!/bin/bash
# Dienstwacht: schaut in jeden Container und meldet, was klemmt
#
# Auf einem Proxmox-Knoten als root, ueber rw-dienstwacht.timer.
# Installiert als /usr/local/bin/rw-dienstwacht.
#
# Warum es das braucht: Proxmox weiss nur, ob ein Container laeuft. Das
# ist zu wenig. Am 29. August 2026 standen drei Ausfaelle zwischen vier
# und siebzehn Tagen unbemerkt — leere VLAN-Tabellen im VPN, ein
# haengendes networking.service, ein toter Domaenencontroller. Alle drei
# Container liefen dabei tadellos. Kaputt war der Dienst darin, und
# dafuer schaute niemand hin.
#
# Gesucht wird zweierlei:
#
#   * Units im Zustand "failed" — der offensichtliche Fall.
#   * Units, die zu lange "activating" sagen. Das ist der heimtueckische:
#     systemd reiht Auftraege auf, und ein Dienst, der nie fertig wird,
#     blockiert alle nachfolgenden. Auf CT 100 wartete networking.service
#     vier Tage auf einen DHCP-Server, den es nicht gibt, und siebzehn
#     andere Auftraege standen dahinter. Nichts davon war "failed".
set -euo pipefail

KONF=${RW_SSH_KONF:-/etc/rosenweg-ssh.conf}
[ -r "$KONF" ] || { echo "rw-dienstwacht: $KONF fehlt" >&2; exit 1; }
# shellcheck disable=SC1090
. "$KONF"

: "${API_BASE:=}" "${HOST_TOKEN:=}" "${HOST_NAME:=$(hostname -s)}"
[ -n "$API_BASE" ] && [ -n "$HOST_TOKEN" ] || { echo "rw-dienstwacht: API_BASE/HOST_TOKEN fehlen" >&2; exit 1; }

# Ab wann gilt "activating" als haengend. Ein Dienst darf beim Start
# ruhig eine Weile brauchen; nach fuenf Minuten wartet er nicht mehr,
# sondern haengt.
: "${ACTIVATING_GRENZE_S:=300}"
# Wie lange wir einem Container Zeit geben. Er soll die Wacht nicht
# aufhalten — wer nicht antwortet, ist selbst ein Befund.
: "${CT_TIMEOUT_S:=20}"

BERICHT=$(mktemp /tmp/rw-wacht.XXXXXX)
trap 'rm -f "$BERICHT"' EXIT
: > "$BERICHT"

# Units, die in einem LXC praktisch immer scheitern, weil der Container
# den Kernel nicht anfassen darf. Sie zu melden hiesse, die Wacht mit
# Rauschen zu fuellen — beim ersten Lauf waren 32 von 74 Befunden von
# dieser Sorte, und eine Meldung, in der man suchen muss, liest bald
# niemand mehr. Das ist keine Bequemlichkeit, sondern die Bedingung
# dafuer, dass die uebrigen Befunde auffallen.
IGNORIEREN="tmp.mount run-lock.mount dev-mqueue.mount dev-hugepages.mount
sys-kernel-config.mount sys-kernel-debug.mount sys-kernel-tracing.mount
systemd-journald-audit.socket proc-sys-fs-binfmt_misc.mount"

uninteressant() {
  case " $(echo $IGNORIEREN) " in *" $1 "*) return 0 ;; esac
  return 1
}

# Eigenes Zeitlimit einer Unit (TimeoutStartSec) in Sekunden, 0 ohne Limit.
# Ein langer Lauf wie der Android-Dauertest (45 min) haengt nicht, solange sein
# Limit nicht erreicht ist; danach bricht systemd ihn ab und er ist "failed".
startlimit_s() {
  local unit="$1" txt us; shift
  txt=$("$@" systemctl show "$unit" -p TimeoutStartUSec --value 2>/dev/null || true)
  case "$txt" in ''|infinity) echo 0; return ;; esac
  us=$(systemd-analyze timespan "$txt" 2>/dev/null | awk '/s:/ && $NF ~ /^[0-9]+$/ {print $NF; exit}' || true)
  echo $(( ${us:-0} / 1000000 ))
}

# Sammelt Befunde eines Systems. $1 = Anzeigename, $2 = Praefix fuer den
# Aufruf (leer = hier, sonst "pct exec <id> --").
sammeln() {
  local name="$1"; shift
  local ausgabe

  # failed: der klare Fall.
  ausgabe=$("$@" systemctl list-units --state=failed --no-legend --plain 2>/dev/null | awk '{print $1}' || true)
  while IFS= read -r unit; do
    [ -n "$unit" ] || continue
    uninteressant "$unit" && continue
    printf '%s\t%s\t%s\n' "$name" "$unit" "failed" >> "$BERICHT"
  done <<< "$ausgabe"

  # activating: nur, wenn es zu lange dauert. systemd nennt die
  # Zeitmarke in Mikrosekunden seit dem Start des Vorgangs.
  ausgabe=$("$@" systemctl list-units --state=activating --no-legend --plain 2>/dev/null | awk '{print $1}' || true)
  while IFS= read -r unit; do
    [ -n "$unit" ] || continue
    uninteressant "$unit" && continue
    # Geraete-Units starten nichts: "activating (tentative)" heisst nur, dass
    # systemd das Geraet aus einem Mount kennt, udev es aber nicht meldet. So
    # steht dev-fuse.device auf jedem PVE-Knoten dauerhaft (etc-pve.mount ist
    # FUSE) – am 24.12.2026 drei von 19 Befunden, an denen nichts zu beheben ist.
    case "$unit" in *.device) continue ;; esac
    local seit_txt seit alter
    # Wanduhr statt Monotonic: im LXC liefert /proc/uptime (lxcfs) die Laufzeit
    # des Containers, InactiveExitTimestampMonotonic aber die des Hosts — das
    # Alter wurde negativ, und haengende Container-Dienste fielen nie auf.
    seit_txt=$("$@" systemctl show "$unit" -p InactiveExitTimestamp --value 2>/dev/null || true)
    # Leer/"n/a" abfangen: GNU date -d "" liefert sonst Mitternacht heute.
    case "$seit_txt" in ''|n/a) seit=0 ;; *) seit=$(date -d "$seit_txt" +%s 2>/dev/null || echo 0) ;; esac
    alter=$(( $(date +%s) - ${seit:-0} ))
    if [ "${seit:-0}" -gt 0 ] && [ "$alter" -ge "$ACTIVATING_GRENZE_S" ] \
       && [ "$alter" -ge "$(startlimit_s "$unit" "$@")" ]; then
      printf '%s\t%s\t%s\n' "$name" "$unit" "activating" >> "$BERICHT"
    fi
  done <<< "$ausgabe"
}

# ── Der Knoten selbst ───────────────────────────────────────────────
sammeln "$HOST_NAME" env

# ── Seine Container ─────────────────────────────────────────────────
if command -v pct >/dev/null 2>&1; then
  while read -r id ctname; do
    [ -n "$id" ] || continue
    # Ohne systemd (Exit 1) gibt es nichts zu holen — kein Befund. Haengt der
    # Container (Timeout 124) oder scheitert pct exec, ist genau das der Befund.
    rc=0; timeout "$CT_TIMEOUT_S" pct exec "$id" -- test -d /run/systemd/system 2>/dev/null || rc=$?
    if [ "$rc" -eq 1 ]; then
      continue
    elif [ "$rc" -ne 0 ]; then
      printf '%s\t%s\t%s\n' "ct$id-${ctname:-unbenannt}" "container-antwortet-nicht" "failed" >> "$BERICHT"
      continue
    fi
    sammeln "ct$id-${ctname:-unbenannt}" timeout "$CT_TIMEOUT_S" pct exec "$id" --
  done < <(pct list | awk 'NR>1 && $2=="running" {print $1, $NF}')
fi

# ── Melden ──────────────────────────────────────────────────────────
KOERPER=$(python3 -c '
import json, sys
befunde = []
for zeile in sys.stdin:
    teile = zeile.rstrip("\n").split("\t")
    if len(teile) != 3:
        continue
    host, unit, zustand = teile
    befunde.append({
        "host": host[:120],
        "unit": unit[:160],
        "zustand": zustand,
        "ebene": "knoten" if "-" not in host and not host.startswith("ct") else "container",
    })
print(json.dumps({"knoten": sys.argv[1], "befunde": befunde}))
' "$HOST_NAME" < "$BERICHT")

# Token nie als Programmargument: das ist fuer jeden lokalen Nutzer in
# ps / /proc/<pid>/cmdline lesbar. curl liest ihn per -K - von stdin, wget
# aus einer nur fuer root lesbaren Konfigdatei.
melden() {
  local tok="${HOST_TOKEN//\\/\\\\}"
  tok="${tok//\"/\\\"}"
  if command -v curl >/dev/null 2>&1; then
    printf 'header = "X-Host-Token: %s"\n' "$tok" \
    | curl -fsS --max-time 20 -X POST -K - \
      -H "X-Host-Name: $HOST_NAME" \
      -H "Content-Type: application/json" --data "$KOERPER" \
      "$API_BASE/api/ssh/dienste"
  elif command -v wget >/dev/null 2>&1; then
    local rc wgetrc
    wgetrc=$(umask 077; mktemp) || return 1
    printf 'header = X-Host-Token: %s\n' "$HOST_TOKEN" > "$wgetrc"
    wget --config="$wgetrc" -q -O - -T 20 --method=POST \
      --header="X-Host-Name: $HOST_NAME" \
      --header="Content-Type: application/json" --body-data="$KOERPER" \
      "$API_BASE/api/ssh/dienste"
    rc=$?
    rm -f "$wgetrc"
    return $rc
  else
    echo "rw-dienstwacht: weder curl noch wget" >&2; return 127
  fi
}

if ! ANTWORT=$(melden); then
  echo "rw-dienstwacht: Meldung an $API_BASE fehlgeschlagen" >&2
  exit 1
fi
echo "rw-dienstwacht: $(wc -l < "$BERICHT") Befunde gemeldet — $ANTWORT"
