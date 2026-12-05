#!/bin/bash
# Geteiltes Test-Telefon (CT 149): Emulator "telefon" dauerhaft, mit Fenster auf dem
# virtuellen Schirm :1 (Xvfb), damit x11vnc/noVNC ihn in den Browser bringen.
#   telefon.sh start   Emulator starten, bis boot_completed warten, Fenster auf 720x1600+0+0
#   telefon.sh stopp   sauber herunterfahren (Stand bleibt in userdata, kein Schnappschuss)
#   telefon.sh fenster nur das Fenster zurechtruecken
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
    adb shell svc power stayon true
    fenster
    echo "bereit nach $((SECONDS - t0)) s" ;;
  stopp)
    laeuft || exit 0
    adb emu kill >/dev/null 2>&1 || true
    for _ in $(seq 60); do laeuft || exit 0; sleep 1; done
    pkill -u "$(id -u)" -f 'qemu-system-x86_64.*-avd telefon' || true ;;
  fenster) fenster ;;
  bereit) laeuft && gebootet ;;
  *) echo "telefon.sh start|stopp|fenster|bereit"; exit 2 ;;
esac
