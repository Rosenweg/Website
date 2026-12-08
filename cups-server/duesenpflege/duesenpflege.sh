#!/bin/bash
# Düsenpflege für Tintenstrahldrucker (Stand 02.12.2026, Stefan: DruckerR13 trocknet ein).
#
# Läuft täglich auf dem Druckserver (CT 111, cups-server). Für jeden Drucker in
# DRUCKER: Wurde in den letzten TAGE Tagen nichts gedruckt, kommt eine kleine
# Testseite mit je einem Feld Cyan, Magenta, Gelb und Schwarz. So laufen alle
# Düsen regelmässig, und der Verbrauch bleibt klein (vier Felder, 15 x 15 mm).
#
# Aufruf: duesenpflege.sh [--trocken]   (--trocken: nur sagen, was passieren würde)
set -euo pipefail

DRUCKER="${DUESENPFLEGE_DRUCKER:-DruckerR13}"
TAGE="${DUESENPFLEGE_TAGE:-5}"
TROCKEN=0
[ "${1:-}" = "--trocken" ] && TROCKEN=1

log() { echo "duesenpflege: $*"; }

letzter_druck() {
    # Zeitpunkt des letzten abgeschlossenen Auftrags (Sekunden), 0 wenn keiner.
    # lpstat sortiert nicht nach Zeit; deshalb jedes Datum umrechnen und das
    # jüngste nehmen. Zeile: "DruckerR13-544  benutzer  477184  Wed Dec  2 13:06:37 2026"
    local zeile datum t max=0
    while IFS= read -r zeile; do
        datum="$(awk '{ $1=$2=$3=""; sub(/^ +/, ""); print }' <<<"$zeile")"
        t="$(date -d "$datum" +%s 2>/dev/null || echo 0)"
        [ "$t" -gt "$max" ] && max="$t"
    done < <(lpstat -W completed -o "$1" 2>/dev/null || true)
    echo "$max"
}

testseite() {
    # PostScript ohne weitere Abhängigkeiten. A3 hochkant, Felder oben links.
    local name="$1" jetzt
    jetzt="$(date '+%d.%m.%Y %H:%M')"
    cat <<PS
%!PS-Adobe-3.0
%%Title: Duesenpflege $name
%%DocumentMedia: A3 842 1191 0 () ()
%%Pages: 1
%%EndComments
%%Page: 1 1
<< /PageSize [842 1191] >> setpagedevice
/f 42.5 def
/feld { /k exch def /y exch def /m exch def /c exch def /x exch def
        c m y k setcmykcolor x 1080 f f rectfill } def
60  1 0 0 0 feld
120 0 1 0 0 feld
180 0 0 1 0 feld
240 0 0 0 1 feld
0 0 0 1 setcmykcolor
/Helvetica findfont 9 scalefont setfont
60 1062 moveto (Duesenpflege $name  $jetzt  - automatisch, damit die Tinte nicht eintrocknet) show
showpage
%%EOF
PS
}

for d in $DRUCKER; do
    if ! lpstat -p "$d" >/dev/null 2>&1; then
        log "$d: unbekannt, übersprungen"
        continue
    fi
    letzt="$(letzter_druck "$d")"
    alter_tage=$(( ( $(date +%s) - letzt ) / 86400 ))
    if [ "$letzt" -gt 0 ] && [ "$alter_tage" -lt "$TAGE" ]; then
        log "$d: zuletzt vor $alter_tage Tagen gedruckt, nichts zu tun"
        continue
    fi
    if [ "$TROCKEN" = 1 ]; then
        log "$d: würde Testseite drucken (letzter Druck vor $alter_tage Tagen)"
        continue
    fi
    testseite "$d" | lp -d "$d" -t "Duesenpflege $d" -o media=A3 -o sides=one-sided >/dev/null
    log "$d: Testseite gesendet (letzter Druck vor $alter_tage Tagen)"
done
