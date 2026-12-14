# Geteiltes Test-Telefon (CT 149)

Android-Emulator `telefon` (Android 15, Google-APIs, x86_64 mit ARM-Übersetzung, 720×1600) als
**geteiltes Rosenweg-Telefon**: Rosenweg Gerät ist Device Owner, Nebenstelle **2103**
(„Rosenweg Test-Telefon“, Kontext `geteilt`), Apps kommen aus dem Katalog der Anlage. Der Emulator
läuft dauernd; Menschen bedienen ihn im Browser, der Android-Dauertest ([../README.md](../README.md))
benutzt ihn nachts mit. Eingerichtet 5.12.2026. Im CT liegt dieser Ordner unter `/home/android/telefon`.

## Bedienen

`https://testtelefon.rosenweg4303.ch/` – nur im Hausnetz (Name nur im internen DNS, `ipAllowList`
am Edge) und nur nach der Rosenweg-Anmeldung (Authentik-Anwendung `testtelefon`, Richtlinie
`testtelefon-access`: nur `technik` und `Präsident`, Entscheid Stefan 13.12.2026). Alle Zuschauer sehen und bedienen
**denselben** Schirm. Am Telefon selbst: „Mit Rosenweg-Konto anmelden“ (Karte und QR gehen am
Emulator nicht). Nach dem Testen am Telefon wieder abmelden.

## Aufbau

```
Browser ─https─► Edge-Traefik (CT 245): testtelefon-nur-intern + authentik-fwd
                   └─► CT 149 100.64.2.69:6080  websockify + noVNC   (nftables: nur von 100.64.2.40)
                         └─► 127.0.0.1:5900     x11vnc, Ausschnitt 720x1600+0+0 (ohne Werkzeugleiste)
                               └─► Xvfb :1      Fenster des Emulators
```

| Datei | Zweck |
|---|---|
| `telefon.sh` | `start` / `stopp` / `fenster` / `bereit` (als `android`); kein Schnappschuss, der Stand liegt in userdata |
| `systemd/telefon-schirm.service` | Xvfb :1 |
| `systemd/telefon.service` | Emulator |
| `systemd/telefon-vnc.service` | x11vnc, nur lokal |
| `systemd/telefon-web.service` | websockify + noVNC auf 100.64.2.69:6080 |
| `nftables.conf` | Port 6080 nur für den Edge-Traefik |
| `web/` | noVNC (Verweise auf `/usr/share/novnc`) mit eigener Startseite |

Ausserhalb des CT: Authentik (CT 114) Provider `testtelefon-forward`; Edge (CT 245)
`/etc/traefik/dynamic/extra-routes.yml` Router `testtelefon-outpost`, `testtelefon-rw4303`
(im Repo: `edge-traefik/extra-routes.yml`);
UDM static-dns `testtelefon.rosenweg4303.ch` → `100.64.2.40`.

## Einrichtung (so gemacht)

AVD `telefon` anlegen (`pixel_6`, RAM 4096, Daten 12G, 720×1600, 320 dpi), Rosenweg Gerät aus dem
Katalog der Anlage installieren (Signatur geprüft), dann
`scripts/geteiltes-telefon-einrichten.sh emulator-5554 --device-owner --nebenstelle 2103`.

## Grenzen

- **adb nimmt jeden Schlüssel an** (`ro.adb.secure=0`, Emulator-Abbild). adb ist nur im CT
  (127.0.0.1) und über den Fernwartungs-Tunnel von adb-zentrale aus erreichbar. Der Tunnel für
  2103 ist seit 5.12.2026 bestätigt (Entscheid Stefan): Technik kommt mit `rw-adb 2103` jederzeit
  auf das Gerät, auch wenn jemand angemeldet ist (Band auf dem Bildschirm).
- **Notruf-Knopf:** nie drücken, nie testen.
- **WLAN muss das Standardnetz sein:** Die Telefon-App meldet sich nur im WLAN an der Anlage an. Im
  Emulator bekommt das simulierte WLAN nach dem Booten oft keine IPv4-Route, Android nimmt dann das
  simulierte Mobilfunknetz und 2103 bleibt „Unavailable“. `telefon.sh start` schaltet das WLAN deshalb
  bei Bedarf einmal aus und ein; von Hand: `telefon.sh wlan`. Mobile Daten nicht ausschalten – ohne
  sie ist das Telefon bis zum WLAN-Neustart ganz offline.
- Kein Ton (`-no-audio`), keine Kamera, kein NFC.
- Zurück auf Anfang: `systemctl stop telefon`, Emulator einmal mit `-wipe-data` starten, Einrichtung wiederholen.

## Dauertest

Einmal pro Nacht (03:00) meldet sich `../lauf.sh` als `apptest` an, prüft die Apps und meldet
sich wieder ab – nur wenn niemand angemeldet ist. Wer nachts testet, wird also nicht gestört;
wer das Telefon angemeldet stehen lässt, verhindert den Lauf. Einzelheiten: [../README.md](../README.md).

Der Tunnel muss bestätigt bleiben: Rosenweg Gerät (ab .87) lässt adb in der Sitzung von `apptest`
nur dann an. Nach einem Zurücksetzen des Emulators meldet er einen neuen Schlüssel, der auf
/smartphones neu zu bestätigen ist.
