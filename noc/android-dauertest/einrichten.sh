#!/bin/bash
# Richtet den CT des Test-Telefons ein (im CT als root): Pakete, Benutzer android, Android-SDK,
# Maestro, AVD "telefon", Dienste fuer Schirm/VNC/noVNC und die Firewall. Feste Versionen mit
# Pruefsumme (wie rosenweg-basis .github/workflows/beispiel.yml). Mehrfach ausfuehrbar.
# Danach von Hand: Rosenweg Geraet installieren und als Geraeteverwalter einrichten, Nebenstelle
# vergeben (telefon/README.md "Einrichtung"), Edge-Route, Authentik, DNS.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl unzip jq python3 \
  openjdk-21-jre-headless libgl1 libegl1 libnss3 libxcomposite1 libxcursor1 libxi6 libxtst6 \
  libxdamage1 libxrandr2 libxkbfile1 libxkbcommon0 libdbus-1-3 libasound2t64 libpulse0 \
  libx11-xcb1 libxcb-cursor0 libfontconfig1 libbsd0 \
  xvfb x11vnc novnc websockify xdotool x11-apps nftables >/dev/null
id android >/dev/null 2>&1 || useradd -m -s /bin/bash -G kvm android

HIER=$(cd "$(dirname "$0")" && pwd)
install -d -o android -g android /home/android/dauertest /home/android/telefon
cp -r "$HIER"/. /home/android/dauertest/ && rm -rf /home/android/dauertest/telefon
cp -r "$HIER"/telefon/. /home/android/telefon/
# noVNC: Dateien des Pakets verlinken, nur die Startseite ist eigen (verbindet gleich, passt die Groesse an)
for f in /usr/share/novnc/*; do
  [ "$(basename "$f")" = index.html ] || ln -sfn "$f" "/home/android/telefon/web/$(basename "$f")"
done
chown -R android:android /home/android/dauertest /home/android/telefon
chmod 755 /home/android/dauertest/lauf.sh /home/android/telefon/telefon.sh
install -m 755 "$HIER/telefon/nftables.conf" /etc/nftables.conf
cp "$HIER"/telefon/systemd/*.service "$HIER"/systemd/android-dauertest.* /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q nftables telefon-schirm telefon telefon-vnc telefon-web android-dauertest.timer

su - android -c 'bash -s' <<'EOF'
set -euo pipefail
export ANDROID_HOME=$HOME/android-sdk LC_ALL=C
CT=13114758; CT_SHA=7ec965280a073311c339e571cd5de778b9975026cfcbe79f2b1cdcb1e15317ee
MAESTRO=2.12.1; MAESTRO_SHA=54dbb0716425626604973cbb374c585ca30272375d9ce15177a1152765ddd9d7
BILD="system-images;android-35;google_apis;x86_64"

if [ ! -x "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" ]; then
  curl -fsSL -o /tmp/ct.zip "https://dl.google.com/android/repository/commandlinetools-linux-${CT}_latest.zip"
  echo "$CT_SHA  /tmp/ct.zip" | sha256sum -c -
  rm -rf /tmp/ct && unzip -q /tmp/ct.zip -d /tmp/ct
  mkdir -p "$ANDROID_HOME/cmdline-tools" && mv /tmp/ct/cmdline-tools "$ANDROID_HOME/cmdline-tools/latest"
  rm -rf /tmp/ct /tmp/ct.zip
fi
S="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
(yes || true) | "$S" --licenses >/dev/null
"$S" "platform-tools" "emulator" "build-tools;35.0.0" "$BILD" >/dev/null
"$ANDROID_HOME/emulator/emulator" -accel-check | grep -q "is installed and usable" \
  || { echo "KVM im CT nicht nutzbar (dev0 /dev/kvm, gid kvm?)"; exit 1; }

if [ ! -x "$HOME/maestro/bin/maestro" ]; then
  curl -fsSL -o /tmp/m.zip "https://github.com/mobile-dev-inc/maestro/releases/download/cli-$MAESTRO/maestro.zip"
  echo "$MAESTRO_SHA  /tmp/m.zip" | sha256sum -c -
  rm -rf "$HOME/maestro" && unzip -q /tmp/m.zip -d "$HOME" && rm /tmp/m.zip
fi

if [ ! -d "$HOME/.android/avd/telefon.avd" ]; then
  echo no | "$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager" create avd -n telefon -k "$BILD" -d pixel_6 >/dev/null
  C=$HOME/.android/avd/telefon.avd/config.ini
  for kv in hw.ramSize=4096 disk.dataPartition.size=12G hw.lcd.width=720 hw.lcd.height=1600 hw.lcd.density=320 hw.keyboard=yes; do
    k=${kv%%=*}
    if grep -q "^$k=" "$C"; then sed -i "s|^$k=.*|$kv|" "$C"; else echo "$kv" >> "$C"; fi
  done
fi
echo "eingerichtet"
EOF
systemctl restart nftables
systemctl start telefon-schirm telefon telefon-vnc telefon-web android-dauertest.timer
