#!/bin/bash
# Ein Dauertest-Lauf (als android im CT) auf dem geteilten Test-Telefon: Emulator "telefon",
# Rosenweg Gerät als Geräteverwalter, Nebenstelle 2103 (telefon/README.md). Das Telefon läuft
# dauernd und gehört auch Menschen (https://testtelefon.rosenweg4303.ch) - darum:
#   0. nur wenn niemand angemeldet ist (Sperrbildschirm); sonst warten, höchstens WARTEN_BELEGT_S
#   1. am Sperrbildschirm mit dem Konto apptest anmelden (flows/telefon-anmelden.yaml)
#   2. je aktive App aus apps.json:
#        quelle index   Datei von /apps holen, Prüfsumme und Signaturzertifikat prüfen; auf dem
#                       Telefon muss genau diese Datei installiert sein (das macht der Katalog von
#                       Rosenweg Gerät, nicht dieses Skript) und für apptest sichtbar
#        quelle github  neuestes Release holen, prüfen, für den Lauf installieren, danach entfernen
#        quelle katalog nur im Katalog der Telefone (nicht oeffentlich, kein Download): installiert + sichtbar
#        --apk          Test-APK (z. B. aus der CI eines Branches) statt der Quelle, siehe unten
#      dann Rollen (apps.json "rollen"), Maestro-Ablauf, Schirmbild, und im Log des Pakets:
#      Absturz (crash), ANR (events am_anr) und jede Zeile der Stufe E (ausser "log_ignorieren")
#   3. abmelden (Rosenweg Gerät löscht dabei die Daten der Apps), Installationsverbot wieder setzen
#   4. ergebnis/<kennung>.json + .png, ergebnis/stand.json, an die Haupt-API melden
#
#   lauf.sh              alle aktiven Apps
#   lauf.sh --nur-neu    nur wenn sich im /apps-Index oder bei den GitHub-Releases etwas geändert
#                        hat; ist das Telefon belegt, sofort still beenden
#   lauf.sh bausteine    nur diese App
#   lauf.sh --apk telefon=/pfad/app.apk [telefon]
#                        Test einer Fassung vor dem Release: diese APK statt der Quelle installieren
#                        (die Katalog-Fassung wird dafuer entfernt), danach wieder entfernen und den
#                        Katalog von Rosenweg Geraet nachziehen lassen. Signatur wird nur protokolliert.
#                        Meldet NIE ans NOC (sonst stuende ein Branch als Stand der App da).
#   OHNE_MELDEN=1 lauf.sh …   Ergebnis nur in ~/ergebnis, nichts ans NOC
#
# adb während der Sitzung: Rosenweg Gerät (ab .87) lässt adb in Sitzungen ohne Technik an,
# wenn der Fernwartungs-Tunnel des Telefons bestätigt ist (/smartphones, für 2103 ist er es).
#
# Melden: in /etc/android-dauertest.env (640 root:android) - direkt an die Haupt-API, nicht
# ueber den Proxy (die API prueft die Absender-Adresse 100.64.2.69):
#   MELDE_URL=http://100.64.2.52:3000/api/isp/noc/android-dauertest  MELDE_TOKEN=...
#   (= ANDROID_DAUERTEST_TOKEN in /opt/rosenweg-core/.env auf CT 128)
set -uo pipefail
HIER=$(cd "$(dirname "$0")" && pwd)
export ANDROID_HOME=$HOME/android-sdk MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
# Maestros Treiber startet unter Last auf pve2 langsam (Vorgabe 15 s)
export MAESTRO_DRIVER_STARTUP_TIMEOUT=120000
PATH=$ANDROID_HOME/platform-tools:$ANDROID_HOME/build-tools/35.0.0:$HOME/maestro/bin:$PATH
INDEX_URL=${INDEX_URL:-https://pbx.rosenweg4303.ch/api/apps/index.json}
BASIS=${INDEX_URL%/api/apps/index.json}
ERG=$HOME/ergebnis; mkdir -p "$ERG" "$HOME/apks"
GERAET=ch.rosenweg4303.telefon
FREIGABE="-n $GERAET/org.sipdroid.sipua.rosenweg.AdbFreigabe"
WARTEN_BELEGT_S=${WARTEN_BELEGT_S:-10800}   # so lange auf ein freies Telefon warten (3 h)
WARTEN_KATALOG_S=${WARTEN_KATALOG_S:-300}   # so lange darf der Katalog eine neue Fassung nachziehen
VERGESSEN_S=${VERGESSEN_S:-86400}           # angemeldet und so lange keine Eingabe: vergessen, abmelden (24 h)
# Fehlerzeilen von Android/Emulator, die jede App betreffen (Lauf 12.12.2026): kein Befund ueber die App.
#   jdwp agent       ART beim Start jeder App (Emulator-Abbild ohne Debugger-Agent)
#   SurfaceSyncGroup Grafiksystem, wenn der Emulator unter Last langsam zeichnet
#   FrameTracker     Android misst Animationen (z. B. Tastatur einblenden), Zeitueberschreitung unter Last
LOG_IGNORIEREN_ALLE='Not starting debugger since process cannot load the jdwp agent|E/SurfaceSyncGroup\(|E/FrameTracker\('
[ -r /etc/android-dauertest.env ] && . /etc/android-dauertest.env
[ -n "${OHNE_MELDEN:-}" ] && MELDE_URL=   # Ausprobieren von Hand: nichts ans NOC schicken

exec 9>"$HOME/.lauf.sperre"; flock -n 9 || { echo "Lauf laeuft schon"; exit 0; }

NUR_NEU=0; NUR=""; declare -A TEST_APK=()
while [ $# -gt 0 ]; do
  case "$1" in
    --nur-neu) NUR_NEU=1 ;;
    --apk) shift; [ -f "${1#*=}" ] || { echo "Test-APK fehlt: ${1#*=}"; exit 1; }
           TEST_APK[${1%%=*}]=$(readlink -f "${1#*=}") ;;
    *) NUR="${NUR:+$NUR }$1" ;;
  esac
  shift
done
[ ${#TEST_APK[@]} -gt 0 ] && MELDE_URL=   # Test-Fassungen nie ans NOC

curl -fsS --max-time 120 --retry 2 -o "$ERG/index.json.neu" "$INDEX_URL" || { echo "Index nicht lesbar: $INDEX_URL"; exit 1; }
# Stand der Quellen: /apps-Index (Paket, Version, Pruefsumme) und je GitHub-Quelle das
# neueste Release-Tag. --nur-neu testet nur, wenn sich daran etwas geaendert hat.
{
  jq -c '[.apps[] | {paket, version_code, sha256}] | sort_by(.paket)' "$ERG/index.json.neu"
  jq -r '.apps[] | select(.aktiv and .quelle == "github") | "\(.repo) \(.tag_praefix)"' "$HIER/apps.json" | sort -u |
    while read -r repo praefix; do
      curl -fsS --max-time 30 "https://api.github.com/repos/$repo/releases?per_page=20" \
        | jq -r --arg p "$praefix" '[.[] | select(.draft | not) | .tag_name | select(startswith($p))][0] // ""' | sed "s|^|$repo |"
    done
} >"$ERG/quellen.neu" 2>/dev/null
if [ $NUR_NEU = 1 ] && [ -f "$ERG/quellen" ] && cmp -s "$ERG/quellen" "$ERG/quellen.neu"; then
  rm -f "$ERG/index.json.neu" "$ERG/quellen.neu"; exit 0
fi

# ─── Telefon ────────────────────────────────────────────────────────────────
adb_da() { [ "$(adb get-state 2>/dev/null </dev/null)" = device ]; }
warte_adb() {   # $1 = Versuche zu 2 s
  local i
  for i in $(seq 1 "${1:-30}"); do adb_da && return 0; sleep 2; done
  return 1
}
oben() {   # Komponente der Activity im Vordergrund, z. B. ch.rosenweg4303.telefon/org...SperrActivity
  adb shell dumpsys activity activities 2>/dev/null </dev/null \
    | sed -n 's/.*topResumedActivity=ActivityRecord{[^ ]* [^ ]* \([^ }]*\).*/\1/p' | sed -n 1p | tr -d '\r'
}
gesperrt() {   # niemand angemeldet: Sperrbildschirm von Rosenweg Gerät
  case "$(oben)" in "$GERAET"/*.SperrActivity | "$GERAET"/*.SperrHome) return 0 ;; esac
  return 1
}
sitzung() {   # jemand ist angemeldet (Merker von Rosenweg Gerät; im Emulator liest ihn root)
  adb shell "su 0 grep -q 'name=\"rosenweg_angemeldet\" value=\"true\"' /data/data/$GERAET/shared_prefs/${GERAET}_preferences.xml" \
    >/dev/null 2>&1 </dev/null
}
leerlauf_s() {   # Sekunden seit der letzten Eingabe am Telefon (dumpsys power: "lastUserActivityTime=… (N ms ago)")
  local ms
  ms=$(adb shell dumpsys power 2>/dev/null </dev/null | sed -n 's/.*lastUserActivityTime=[0-9]* (\([0-9]*\) ms ago).*/\1/p' | sed -n 1p)
  echo $(( ${ms:-0} / 1000 ))
}
wecken() {   # Bildschirm an, Android-Sperre (Wischen) weg: sonst sieht Maestro den Sperrbildschirm nicht
  adb shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 </dev/null
  adb shell wm dismiss-keyguard >/dev/null 2>&1 </dev/null
  sleep 2
}
pin_spaeter() {   # PIN-Seite von Rosenweg Gerät nach der Anmeldung: "Später" tippen. apptest hat keine
  # PIN; bis jemand wählt, wartet die Anmeldung und der Sperrbildschirm bleibt vorne (13.12.2026: alle Apps
  # rot, "Deine PIN für die geteilten Telefone" auf jedem Schirmbild). @return 0, wenn getippt
  local xml xy
  xml=$(adb shell 'uiautomator dump /sdcard/pin.xml >/dev/null 2>&1; cat /sdcard/pin.xml' </dev/null 2>/dev/null)
  grep -q 'text="PIN festlegen"' <<<"$xml" || return 1
  # Tastatur zu (sie kann "Später" verdecken), dann neu lesen: die Lage des Knopfs ändert sich
  if adb shell dumpsys input_method 2>/dev/null </dev/null | grep -q 'mInputShown=true'; then
    adb shell input keyevent KEYCODE_BACK >/dev/null 2>&1 </dev/null; sleep 1
    xml=$(adb shell 'uiautomator dump /sdcard/pin.xml >/dev/null 2>&1; cat /sdcard/pin.xml' </dev/null 2>/dev/null)
  fi
  xy=$(python3 -c '
import re, sys
for n in re.findall(r"<node [^>]*>", sys.stdin.read()):
    if re.search(r"text=\"Sp(ä|&#228;)ter\"", n):
        b = list(map(int, re.findall(r"\d+", re.search(r"bounds=\"([^\"]*)\"", n).group(1))))
        print((b[0] + b[2]) // 2, (b[1] + b[3]) // 2); break
' <<<"$xml")
  [ -n "$xy" ] || return 1
  echo "PIN-Seite nach der Anmeldung: Später"
  adb shell input tap $xy >/dev/null 2>&1 </dev/null
  sleep 3
}
freigabe() {   # Installationsverbot fuer 10 Minuten aufheben (Maestro installiert seinen Treiber je Aufruf)
  adb shell am broadcast -a "$GERAET.ADB_INSTALLATION" $FREIGABE >/dev/null 2>&1 </dev/null; sleep 1
}
maestro_lauf() {   # $1 = Ablauf, $2 = Log, Rest = weitere Argumente; Protokolle mit -e-Werten gleich weg
  local flow=$1 log=$2 rc; shift 2
  # Nach einem Neustart liegt die Android-Sperre (Wischen) unter dem Sperrbildschirm von Rosenweg
  # Gerät und kommt mit der Anmeldung hervor: vor jedem Ablauf wegnehmen (5.12.2026, alle Apps rot).
  wecken
  freigabe
  timeout 600 maestro test "$flow" -e BENUTZER="${APPTEST_BENUTZER:-}" -e PASSWORT="${APPTEST_PASSWORT:-}" \
    --no-ansi "$@" >"$log" 2>&1 </dev/null; rc=$?
  rm -rf "$HOME/.maestro/tests"
  return $rc
}

ANGEMELDET=0
anmelden() {
  local i o versuch
  # Zwei Versuche: kurz nach einem Abmelden räumt Rosenweg Gerät noch auf, die Anmeldeseite
  # lädt dann manchmal nicht (5.12.2026).
  for versuch in 1 2; do
    maestro_lauf "$HIER/flows/telefon-anmelden.yaml" "$ERG/telefon-anmelden.log"
    # Beim Entsperren kann adbd kurz neu starten: erst wieder auf adb warten, dann schauen, was oben ist
    warte_adb 30 || return 1
    for i in $(seq 1 30); do
      o=$(oben)
      case "$o" in
        "") sleep 3 ;;
        "$GERAET"/*) pin_spaeter || sleep 3 ;;
        *) ANGEMELDET=1; return 0 ;;
      esac
    done
    # Die Anmeldung kann durchgehen, obwohl der Ablauf scheiterte (5.12.2026: Bildschirm war aus).
    # Dann aber nur weiter, wenn der Sperrbildschirm auch weg ist - sonst sind alle Apps rot.
    if sitzung; then
      ANGEMELDET=1
      for i in $(seq 1 10); do gesperrt || return 0; pin_spaeter || sleep 3; done
      echo "angemeldet, aber der Sperrbildschirm bleibt vorne ($(oben))"
      return 1
    fi
    # Spur behalten (Maestro-Ordner wird gelöscht): Bildschirmtexte und Schirmbild des Fehlversuchs
    adb exec-out screencap -p >"$ERG/telefon-anmelden-$versuch.png" 2>/dev/null </dev/null || true
    cp "$ERG/telefon-anmelden.log" "$ERG/telefon-anmelden-$versuch.log" 2>/dev/null || true
    { echo "--- Bildschirm nach Versuch $versuch ($(oben)):"
      adb shell 'uiautomator dump /sdcard/anmelden.xml >/dev/null 2>&1; cat /sdcard/anmelden.xml' </dev/null 2>/dev/null |
        grep -o 'text="[^"]\+"' | head -20; } >"$ERG/telefon-anmelden-$versuch.txt" || true
    # zurück auf den Sperrbildschirm (Anmeldeseite schliessen) und nochmals
    adb shell input keyevent KEYCODE_HOME >/dev/null 2>&1 </dev/null; sleep 20
  done
  return 1
}
abmelden() {
  local i
  [ $ANGEMELDET = 1 ] || return 0
  warte_adb 15
  # Der Abmelde-Dienst ist nicht exportiert; im Emulator (userdebug) startet ihn root.
  adb shell su 0 am start-foreground-service -n "$GERAET/org.sipdroid.sipua.rosenweg.AnmeldeDienst" \
    -a "$GERAET.ABMELDEN" >/dev/null 2>&1 </dev/null
  for i in $(seq 1 40); do
    adb_da && gesperrt && { ANGEMELDET=0; return 0; }
    sleep 3
  done
  # Rückfall: über die Benachrichtigung "Angemeldet: …" abmelden
  maestro_lauf "$HIER/flows/telefon-abmelden.yaml" "$ERG/telefon-abmelden.log"
  for i in $(seq 1 20); do
    adb_da && gesperrt && { ANGEMELDET=0; return 0; }
    sleep 3
  done
  echo "Abmelden fehlgeschlagen - apptest ist noch am Telefon angemeldet"
  return 1
}
ENTFERNEN=()   # fuer den Lauf installierte Apps (quelle github/datei und Test-APKs)
KATALOG_NACHZIEHEN=0   # eine Katalog-App wurde fuer eine Test-APK entfernt
aufraeumen() {
  local p
  if adb_da; then
    for p in "${ENTFERNEN[@]:-}"; do [ -n "$p" ] && adb uninstall "$p" >/dev/null 2>&1 </dev/null; done
    # Rosenweg Geraet installiert die Katalog-Fassung wieder (sein Abgleich)
    [ $KATALOG_NACHZIEHEN = 1 ] && adb shell am broadcast -a "$GERAET.ADB_ABGLEICH" $FREIGABE >/dev/null 2>&1 </dev/null
    # Der Lauf beginnt nur am Sperrbildschirm: Eine Sitzung, die jetzt besteht, ist die von apptest,
    # auch wenn die Anmeldung als gescheitert galt. Nie angemeldet zurücklassen.
    [ $ANGEMELDET = 0 ] && sitzung && ANGEMELDET=1
    abmelden
    # gescheiterte Anmeldung: die Anmeldeseite nicht offen lassen (sonst gilt das Telefon als belegt)
    [ $ANGEMELDET = 0 ] && ! gesperrt && adb shell input keyevent KEYCODE_HOME >/dev/null 2>&1 </dev/null
    adb shell am broadcast -a "$GERAET.ADB_INSTALLATION_ENDE" $FREIGABE >/dev/null 2>&1 </dev/null
  fi
  rm -rf "$HOME/.maestro/tests"
}

AKTIV=$(jq -c '.apps[] | select(.aktiv)' "$HIER/apps.json")
[ -n "$NUR" ] && AKTIV=$(jq -c --arg k "$NUR" 'select(.kennung as $x | $k | split(" ") | index($x))' <<<"$AKTIV")

ergebnis() {   # $1 Eintrag, $2 Version, $3 Grund ("" = gruen), $4 Dauer
  jq -n --arg k "$(jq -r .kennung <<<"$1")" --arg name "$(jq -r .name <<<"$1")" --arg paket "$(jq -r .paket <<<"$1")" \
        --arg version "$2" --arg grund "$3" --argjson dauer "$4" --arg zeit "$(date -Iseconds)" \
        '{kennung:$k, name:$name, paket:$paket, version:$version, ok:($grund == ""), grund:(if $grund == "" then null else $grund end), dauer_s:$dauer, zeit:$zeit}' \
        >"$ERG/$(jq -r .kennung <<<"$1").json"
}
melden() {
  local k STAND=()
  for k in $(jq -r '.apps[] | select(.aktiv) | .kennung' "$HIER/apps.json"); do
    [ -f "$ERG/$k.json" ] && STAND+=("$ERG/$k.json")
  done
  [ ${#STAND[@]} -gt 0 ] || return 0
  jq -s '{zeit: (now | todate), apps: .}' "${STAND[@]}" >"$ERG/stand.json"
  # Ein POST je Lauf mit Ergebnissen und Schirmbildern (base64). Die API zeigt es im NOC.
  if [ -n "${MELDE_URL:-}" ] && [ -n "${MELDE_TOKEN:-}" ]; then
    python3 - "$ERG" <<'PY' | curl -fsS --max-time 60 -H "X-Dauertest-Token: $MELDE_TOKEN" -H 'Content-Type: application/json' --data-binary @- "$MELDE_URL" >/dev/null \
      || echo "Melden fehlgeschlagen"
import base64, json, os, sys
erg = sys.argv[1]
stand = json.load(open(os.path.join(erg, 'stand.json')))
for a in stand['apps']:
    p = os.path.join(erg, a['kennung'] + '.png')
    b = open(p, 'rb').read() if os.path.exists(p) else b''
    a['schirmbild_png'] = base64.b64encode(b).decode() if b.startswith(b'\x89PNG\r\n\x1a\n') else None
print(json.dumps(stand))
PY
  fi
}
alle_rot() {   # der Lauf kam gar nicht zu den Apps: jede aktive App rot mit demselben Grund
  local e
  echo "$1"
  while read -r e; do [ -n "$e" ] && { rm -f "$ERG/$(jq -r .kennung <<<"$e").png"; ergebnis "$e" "" "$1" 0; }; done <<<"$AKTIV"
  melden
}

if ! warte_adb 30; then
  mv "$ERG/index.json.neu" "$ERG/index.json"; mv "$ERG/quellen.neu" "$ERG/quellen"
  alle_rot "Test-Telefon nicht erreichbar (adb im CT 149: $(adb get-state 2>&1 </dev/null | tail -1))"
  exit 1
fi
# Vergessene Sitzung (Entscheid Stefan 12.12.2026, nach einer Woche ohne Lauf): angemeldet und seit
# VERGESSEN_S keine Eingabe -> abmelden wie am Ende eines Laufs. Vor wecken() messen: das Wecken
# zaehlt selbst als Eingabe. Kuerzere Pausen bleiben geschuetzt.
if sitzung; then
  LEER=$(leerlauf_s)
  if [ "$LEER" -ge "$VERGESSEN_S" ]; then
    echo "Sitzung am Test-Telefon seit $((LEER / 3600)) h ohne Eingabe - vergessen, wird abgemeldet"
    ANGEMELDET=1; abmelden || true; ANGEMELDET=0
  fi
fi
# Belegt? Menschen gehen vor. --nur-neu kommt in 5 Minuten wieder (quellen bleibt alt).
T_BELEGT=$SECONDS
wecken
until gesperrt && ! sitzung; do
  if [ $NUR_NEU = 1 ] || [ $((SECONDS - T_BELEGT)) -ge "$WARTEN_BELEGT_S" ]; then
    echo "Test-Telefon ist belegt ($(oben)) - Lauf entfaellt"
    rm -f "$ERG/index.json.neu" "$ERG/quellen.neu"; exit 0
  fi
  sleep 300
  warte_adb 5 || true
done
mv "$ERG/index.json.neu" "$ERG/index.json"; mv "$ERG/quellen.neu" "$ERG/quellen"
SIG_INDEX=$(jq -r '.signatur_sha256 // empty' "$ERG/index.json")

trap aufraeumen EXIT
if ! anmelden; then
  alle_rot "Anmeldung am Test-Telefon fehlgeschlagen ($(grep -m1 -E 'FAILED|Assertion is false|Element not found' "$ERG/telefon-anmelden.log" | cut -c1-160))"
  exit 1
fi

installiert_sha() {   # Pruefsumme der auf dem Telefon installierten APK, leer wenn nicht installiert
  local p
  p=$(adb shell pm path "$1" 2>/dev/null </dev/null | tr -d '\r' | sed -n 's/^package://p' | grep '/base\.apk$' | sed -n 1p)
  [ -n "$p" ] && adb shell sha256sum "$p" 2>/dev/null </dev/null | cut -c1-64
}
sichtbar() { adb shell pm list packages "$1" 2>/dev/null </dev/null | tr -d '\r' | grep -qx "package:$1"; }

pruefe_app() {   # $1 = JSON-Eintrag aus apps.json; schreibt $ERG/<kennung>.json
  local e=$1 k paket quelle flow sig apk soll_sha="" ist_sha ist_sig version="" grund="" t0=$SECONDS
  k=$(jq -r .kennung <<<"$e"); paket=$(jq -r .paket <<<"$e"); quelle=$(jq -r .quelle <<<"$e")
  flow=$(jq -r '.flow // ""' <<<"$e"); [ -n "$flow" ] && flow="$HIER/$flow"; sig=$(jq -r .signatur <<<"$e")
  [ "$sig" = index ] && sig=$SIG_INDEX
  apk="$HOME/apks/$k.apk"
  local test_apk=${TEST_APK[$k]:-} katalog=$quelle
  [ -n "$test_apk" ] && { quelle="test"; apk=$test_apk; }

  if [ "$quelle" = test ]; then
    version="$(aapt2 dump badging "$apk" 2>/dev/null | sed -n "s/.*versionName='\([^']*\)'.*/\1/p") (Test-APK)"
  elif [ "$quelle" = index ]; then
    local z; z=$(jq -c --arg p "$paket" '.apps[] | select(.paket == $p)' "$ERG/index.json")
    if [ -z "$z" ]; then grund="nicht im /apps-Index"; else
      soll_sha=$(jq -r .sha256 <<<"$z"); version=$(jq -r .version_name <<<"$z")
      if ! curl -fsS --max-time 300 -o "$apk.neu" "$BASIS$(jq -r .url <<<"$z")"; then grund="Download fehlgeschlagen"
      else
        ist_sha=$(sha256sum "$apk.neu" | cut -c1-64)
        if [ "$ist_sha" != "$soll_sha" ]; then
          # Erschien gerade ein Release (Index am Laufanfang geholt)? Einmal neu fragen.
          z=$(curl -fsS --max-time 120 "$INDEX_URL" | jq -c --arg p "$paket" '.apps[] | select(.paket == $p)')
          soll_sha=$(jq -r '.sha256 // empty' <<<"$z"); version=$(jq -r '.version_name // empty' <<<"$z")
          [ "$ist_sha" != "$soll_sha" ] && curl -fsS --max-time 300 -o "$apk.neu" "$BASIS$(jq -r .url <<<"$z")" \
            && ist_sha=$(sha256sum "$apk.neu" | cut -c1-64)
        fi
        if [ "$ist_sha" != "$soll_sha" ]; then grund="Pruefsumme passt nicht zum Index"; rm -f "$apk.neu"
        else mv "$apk.neu" "$apk"; fi
      fi
    fi
  elif [ "$quelle" = github ]; then
    # Neuestes Release mit Tag-Praefix (z. B. beispiel-v) aus einem oeffentlichen Repo:
    # APK und .sha256 daneben; Signatur wie bei index gegen das Rosenweg-Zertifikat.
    local repo praefix rel url
    repo=$(jq -r .repo <<<"$e"); praefix=$(jq -r .tag_praefix <<<"$e")
    rel=$(curl -fsS --max-time 30 "https://api.github.com/repos/$repo/releases?per_page=20" \
      | jq -c --arg p "$praefix" '[.[] | select(.draft | not) | select(.tag_name | startswith($p))][0] // empty')
    if [ -z "$rel" ]; then grund="kein Release $praefix* in $repo"; else
      version=$(jq -r --arg p "$praefix" '.tag_name | ltrimstr($p)' <<<"$rel")
      url=$(jq -r '[.assets[] | select(.name | endswith(".apk"))][0].browser_download_url // empty' <<<"$rel")
      if [ -z "$url" ] || ! curl -fsSL --max-time 300 -o "$apk.neu" "$url" \
         || ! soll_sha=$(curl -fsSL --max-time 30 "$url.sha256" | cut -c1-64); then
        grund="Download fehlgeschlagen"; rm -f "$apk.neu"
      else
        ist_sha=$(sha256sum "$apk.neu" | cut -c1-64)
        if [ "$ist_sha" != "$soll_sha" ]; then grund="Pruefsumme passt nicht zum Release"; rm -f "$apk.neu"
        else mv "$apk.neu" "$apk"; fi
      fi
    fi
  elif [ "$quelle" = katalog ]; then
    # Nur im Katalog der geteilten Telefone, ohne Download auf /apps (Register nicht_oeffentlich,
    # z. B. Rosenweg Browser): keine Datei zum Vergleichen - geprueft wird unten, dass Rosenweg
    # Geraet die App installiert hat und sie fuer apptest sichtbar ist.
    :
  else
    apk="$HOME/$(jq -r .datei <<<"$e")"
    [ -f "$apk" ] || grund="APK fehlt: $apk"
  fi

  if [ -z "$grund" ] && [ "$quelle" != katalog ]; then
    ist_sig=$(apksigner verify --print-certs "$apk" 2>/dev/null | sed -n 's/^Signer #1 certificate SHA-256 digest: //p')
    if [ "$quelle" = test ]; then
      echo "$k: Test-APK $apk, Signatur ${ist_sig:-ungueltig}$([ "$ist_sig" = "$sig" ] && echo ' (Rosenweg)')"
    elif [ -z "$ist_sig" ]; then grund="Signatur ungueltig"
    elif [ "$ist_sig" != "$sig" ]; then grund="fremdes Signaturzertifikat ($ist_sig)"; fi
    [ -z "$version" ] && version=$(aapt2 dump badging "$apk" 2>/dev/null | sed -n "s/.*versionName='\([^']*\)'.*/\1/p")
  fi

  if [ -z "$grund" ] && [ "$quelle" = katalog ]; then
    # Ohne Index keine Soll-Fassung: Abgleich immer anstossen und warten, bis die installierte
    # Datei eine Minute lang gleich bleibt (frisches Release: Gerät laedt und installiert erst).
    local tk=$SECONDS inst alt=""
    adb shell am broadcast -a "$GERAET.ADB_ABGLEICH" $FREIGABE >/dev/null 2>&1 </dev/null
    sleep 30; inst=$(installiert_sha "$paket")
    while { [ -z "$inst" ] || [ "$inst" != "$alt" ]; } && [ $((SECONDS - tk)) -lt "$WARTEN_KATALOG_S" ]; do
      alt=$inst; sleep 60; inst=$(installiert_sha "$paket")
    done
    version=$(adb shell dumpsys package "$paket" 2>/dev/null </dev/null | tr -d '\r' | sed -n 's/^ *versionName=//p' | sed -n 1p)
    if [ -z "$inst" ]; then grund="auf dem Test-Telefon nicht installiert (Katalog von Rosenweg Gerät)"
    elif ! sichtbar "$paket"; then grund="für apptest am Telefon nicht freigegeben (Gruppen im Katalog)"
    fi
  elif [ -z "$grund" ] && [ "$quelle" = index ]; then
    # Katalog-App: Rosenweg Gerät installiert sie selbst. Auf dem Telefon muss dieselbe Datei
    # liegen wie auf /apps; nach einem frischen Release den Abgleich anstossen und kurz warten.
    local tk=$SECONDS inst
    inst=$(installiert_sha "$paket")
    if [ "$inst" != "$soll_sha" ]; then
      adb shell am broadcast -a "$GERAET.ADB_ABGLEICH" $FREIGABE >/dev/null 2>&1 </dev/null
      while [ "$inst" != "$soll_sha" ] && [ $((SECONDS - tk)) -lt "$WARTEN_KATALOG_S" ]; do
        sleep 20; inst=$(installiert_sha "$paket")
      done
    fi
    if [ -z "$inst" ]; then grund="auf dem Test-Telefon nicht installiert (Katalog von Rosenweg Gerät)"
    elif [ "$inst" != "$soll_sha" ]; then
      grund="auf dem Test-Telefon liegt nicht die Fassung von /apps ($(adb shell dumpsys package "$paket" 2>/dev/null </dev/null | tr -d '\r' | sed -n 's/^ *versionName=//p' | sed -n 1p) statt $version)"
    elif ! sichtbar "$paket"; then grund="für apptest am Telefon nicht freigegeben (Gruppen im Katalog)"
    fi
  elif [ -z "$grund" ]; then
    # Nicht im Katalog oder Test-APK: für den Lauf installieren, aufraeumen() entfernt sie wieder
    # (eine Katalog-App zieht Rosenweg Gerät danach selbst nach).
    freigabe
    [ "$quelle" = test ] && [ "$katalog" = index ] && KATALOG_NACHZIEHEN=1
    adb uninstall "$paket" >/dev/null 2>&1 </dev/null
    if adb install -r "$apk" >"$ERG/$k.install.log" 2>&1 </dev/null; then ENTFERNEN+=("$paket")
    else grund="Installation fehlgeschlagen: $(tail -1 "$ERG/$k.install.log")"; fi
  fi

  if [ -z "$grund" ]; then
    # Rollen auf dem geteilten Telefon (z. B. Standard-Telefon-App): Integration noch da?
    local r
    for r in $(jq -r '.rollen // [] | .[]' <<<"$e"); do
      adb shell cmd role get-role-holders "$r" 2>/dev/null </dev/null | tr -d '\r' | grep -qw "$paket" \
        || { grund="haelt die Rolle $r nicht (Integration ins Telefon fehlt)"; break; }
    done
  fi

  if [ -z "$grund" ]; then
    adb logcat -b all -c >/dev/null 2>&1 </dev/null
    # Einmal wiederholen, bevor rot gilt: echte Fehler kommen zweimal. Stirbt dagegen Maestros
    # Treiber gleich beim Start ("Device server died", "Unknown error" - unter Last auf pve2, wenn
    # die GitHub-Runner bauen), ist das kein Befund über die App: bis zu vier Versuche mit wachsender Pause.
    local versuch
    # flow null (z. B. Kiosk, Tastatur): nicht starten, nur Katalog, Signatur, Installation und Log
    [ -z "$flow" ] && { sleep 5; echo "(kein Ablauf: nicht gestartet)" >"$ERG/$k.maestro.log"; }
    for versuch in 1 2 3 4; do
      [ -z "$flow" ] && break
      if maestro_lauf "$flow" "$ERG/$k.maestro.log" -e APP="$paket" --format junit --output "$ERG/$k.junit.xml"; then
        grund=""
        [ "$versuch" != 1 ] && echo "(im $versuch. Versuch gruen)" >>"$ERG/$k.maestro.log"
        break
      fi
      grund="Ablauf: $(grep -m1 -E 'FAILED|Assertion is false|Element not found' "$ERG/$k.maestro.log" | cut -c1-200)"
      [ "$grund" = "Ablauf: " ] && grund="Ablauf: $(grep -m1 -oE '<failure>[^<]*' "$ERG/$k.junit.xml" 2>/dev/null | sed 's/<failure>//' | cut -c1-200)"
      [ "$grund" = "Ablauf: " ] && grund="Ablauf fehlgeschlagen (Log $ERG/$k.maestro.log)"
      warte_adb 15 || true
      if grep -q -E 'DeviceServerDied|Device server died|Unknown error|UNAVAILABLE' "$ERG/$k.maestro.log" "$ERG/$k.junit.xml" 2>/dev/null; then
        sleep $((versuch * 20))
      elif [ "$versuch" -ge 2 ]; then
        break
      fi
    done
    # Rollen-Abfrage der App ablehnen (rollenabfrage_ablehnen): Der Launcher fragt beim Start, ob er
    # Standard-Startbildschirm werden soll; auf dem geteilten Telefon hält Rosenweg Telefon die Rolle HOME.
    # Die Abfrage kommt teils erst nach dem Ablauf (19.12.2026, 01.01.2027: rot, "oben: …RequestRoleActivity").
    # Zurück = "Cancel"; Android lässt die Rolle dann unverändert.
    if [ -z "$grund" ] && [ -n "$flow" ] && [ "$(jq -r '.rollenabfrage_ablehnen // false' <<<"$e")" = true ]; then
      local j
      sleep 3
      for j in 1 2 3; do
        case "$(oben)" in
          */*.RequestRoleActivity)
            echo "(Rollen-Abfrage abgelehnt: $(oben))" >>"$ERG/$k.maestro.log"
            adb shell input keyevent KEYCODE_BACK >/dev/null 2>&1 </dev/null; sleep 2 ;;
          *) break ;;
        esac
      done
    fi
    # Nach dem Ablauf muss die App noch vorne sein (nicht still beendet oder hinter einer Fehlerseite)
    if [ -z "$grund" ] && [ -n "$flow" ] && [ "$(jq -r '.vorne // false' <<<"$e")" = true ]; then
      case "$(oben)" in "$paket"/*) ;; *) grund="nach dem Start nicht mehr im Vordergrund (oben: $(oben))" ;; esac
    fi
    local _
    for _ in 1 2 3; do
      adb exec-out screencap -p >"$ERG/$k.png" 2>/dev/null </dev/null
      [ "$(head -c 4 "$ERG/$k.png" | od -An -tx1 | tr -d ' ')" = 89504e47 ] && break
      sleep 2
    done
    # Bildschirmtexte zum Schirmbild: zum Nachsehen ohne Bild (und für spätere Prüfungen)
    adb shell 'uiautomator dump /sdcard/texte.xml >/dev/null 2>&1; cat /sdcard/texte.xml' </dev/null 2>/dev/null |
      grep -o 'text="[^"]\+"' | sed 's/^text="//; s/"$//' >"$ERG/$k.texte.txt" || true
    if adb logcat -b crash -d 2>/dev/null </dev/null | grep -q "Process: $paket"; then
      [ -z "$grund" ] && grund="Absturz im Hintergrund (logcat crash)"
    fi
    if adb logcat -b events -d 2>/dev/null </dev/null | grep -q "am_anr.*$paket"; then
      [ -z "$grund" ] && grund="ANR: App reagierte nicht (logcat events am_anr)"
    fi
    # Fehlerzeilen des Pakets (Stufe E, nach UID): Fehler, die der Schirm nicht zeigt
    local uid ign n
    uid=$(adb shell pm list packages -U "$paket" 2>/dev/null </dev/null | tr -d '\r' | sed -n "s/^package:$paket uid:\([0-9,]*\).*/\1/p" | cut -d, -f1)
    ign=$(jq -r '.log_ignorieren // ""' <<<"$e"); ign="$LOG_IGNORIEREN_ALLE${ign:+|$ign}"
    if [ -n "$uid" ]; then
      adb logcat -b main,system -d -v brief --uid="$uid" '*:E' 2>/dev/null </dev/null | tr -d '\r' \
        | grep -v '^-----' | grep -Ev "$ign" >"$ERG/$k.fehler.log"
      n=$(grep -c . "$ERG/$k.fehler.log")
      [ "$n" -gt 0 ] && [ -z "$grund" ] && grund="$n Fehlerzeile(n) im Log, z. B.: $(head -1 "$ERG/$k.fehler.log" | cut -c1-160)"
    fi
  else
    rm -f "$ERG/$k.png" "$ERG/$k.texte.txt"
  fi

  ergebnis "$e" "$version" "$grund" $((SECONDS - t0))
  echo "$k: $([ -z "$grund" ] && echo gruen || echo "rot - $grund") ($((SECONDS - t0)) s)"
}

# adb und maestro lesen stdin - darum die Liste auf fd 3 und die App ohne stdin
while read -r e <&3; do
  [ -n "$e" ] && pruefe_app "$e" </dev/null
done 3<<<"$AKTIV"

aufraeumen; trap - EXIT
melden
