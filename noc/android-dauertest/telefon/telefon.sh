#!/bin/bash
# Geteiltes Test-Telefon (CT 149): Emulator "telefon" dauerhaft, mit Fenster auf dem
# virtuellen Schirm :1 (Xvfb), damit x11vnc/noVNC ihn in den Browser bringen.
#   telefon.sh start   Emulator starten, bis boot_completed warten, Fenster auf 720x1600+0+0
#   telefon.sh stopp   sauber herunterfahren (Stand bleibt in userdata, kein Schnappschuss)
#   telefon.sh fenster nur das Fenster zurechtruecken
#   telefon.sh wlan    WLAN zum Standardnetz machen (noetig, damit sich 2103 an der Anlage anmeldet)
#   telefon.sh bereit  0, wenn der Emulator laeuft und gebootet ist
set -uo pipefail
exec </dev/null
export ANDROID_HOME=$HOME/android-sdk DISPLAY=:1 LC_ALL=C
PATH=$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH
LOG=$HOME/emulator.log
BREITE=720; HOEHE=1600

laeuft() { pgrep -u "$(id -u)" -f 'qemu-system-x86_64.*-avd telefon' >/dev/null; }
gebootet() { [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; }

fenster() {
  local w
  for _ in $(seq 30); do
    w=$(xdotool search --name 'Android Emulator - telefon' 2>/dev/null | head -1)
    [ -n "$w" ] && break; sleep 1
  done
  [ -n "${w:-}" ] || { echo "Emulator-Fenster nicht gefunden"; return 1; }
  xdotool windowmove "$w" 0 0 windowsize "$w" $BREITE $HOEHE
}

# Der Emulator hat ein simuliertes Mobilfunknetz (eth0) und ein simuliertes WLAN (wlan0). Nach
# dem Booten bekommt das WLAN oft keine IPv4-Route und gilt als "ohne Internet"; Android nimmt
# dann Mobilfunk als Standardnetz. Darueber registriert sich die Telefon-App nicht (sie tut es
# wie auf den echten Telefonen nur im WLAN), 2103 bleibt an der Anlage "Unavailable".
# WLAN einmal aus und ein behebt es.
wlan_standard() {
  local aus id
  aus=$(adb shell dumpsys connectivity 2>/dev/null) || return 1
  id=$(sed -n 's/.*Active default network: \([0-9][0-9]*\).*/\1/p' <<<"$aus" | head -1)
  [ -n "$id" ] && grep -q "NetworkAgentInfo{network{$id} .*ni{WIFI" <<<"$aus"
}
wlan() {
  local n
  for n in 1 2 3; do
    for _ in $(seq 10); do wlan_standard && return 0; sleep 3; done
    echo "WLAN ist nicht das Standardnetz, schalte es aus und ein (Versuch $n)"
    adb shell su 0 svc wifi disable; sleep 4; adb shell su 0 svc wifi enable
  done
  for _ in $(seq 10); do wlan_standard && return 0; sleep 3; done
  echo "WLAN wird nicht zum Standardnetz - 2103 meldet sich so nicht an der Anlage an"; return 1
}

case "${1:-start}" in
  start)
    if ! laeuft; then
      nohup emulator -avd telefon -no-audio -no-boot-anim -gpu swiftshader_indirect -accel on -cores 3 \
        -no-snapshot >"$LOG" 2>&1 &
    fi
    t0=$SECONDS
    timeout 180 adb wait-for-device
    until gebootet; do
      [ $((SECONDS - t0)) -gt 400 ] && { echo "Emulator bootet nicht (Log: $LOG)"; exit 1; }
      sleep 2
    done
    # "wach bleiben" gilt nur am Netzstrom; der Emulator meldet nach dem Start teils "AC offline",
    # dann schlaeft das Telefon ein und zeigt die Android-Sperre (5.12.2026).
    adb emu power ac on >/dev/null; adb emu power status charging >/dev/null
    adb shell svc power stayon true
    adb shell input keyevent KEYCODE_WAKEUP; adb shell wm dismiss-keyguard
    # Der Emulator schaltet zum Geraeteprofil pixel_6 dessen Kamera-Aussparung ein: ein schwarzer
    # Kreis ueber der Statusleiste, der bei 720x1600 an der falschen Stelle sitzt. Weg damit.
    adb shell cmd overlay disable com.android.internal.emulation.pixel_6 >/dev/null 2>&1
    adb shell cmd overlay disable com.android.systemui.emulation.pixel_6 >/dev/null 2>&1
    # Drei Tasten (Zurueck, Home, Uebersicht) statt Wischgesten: Android 15 startet mit Gesten,
    # und die sind ueber noVNC mit der Maus kaum zu treffen (Wunsch Stefan 6.12.2026). Der Stand
    # liegt in userdata; hier gesetzt, damit er auch ein neu angelegtes AVD trifft.
    adb shell cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.threebutton >/dev/null 2>&1
    fenster
    wlan || true
    echo "bereit nach $((SECONDS - t0)) s" ;;
  stopp)
    laeuft || exit 0
    adb emu kill >/dev/null 2>&1 || true
    for _ in $(seq 60); do laeuft || exit 0; sleep 1; done
    pkill -u "$(id -u)" -f 'qemu-system-x86_64.*-avd telefon' || true ;;
  fenster) fenster ;;
  wlan) wlan ;;
  bereit) laeuft && gebootet ;;
  *) echo "telefon.sh start|stopp|fenster|wlan|bereit"; exit 2 ;;
esac
