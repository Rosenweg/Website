# ioBroker-Artefakte (CT901, 100.64.90.50)

## heizung-operator.html — Operator-Ansicht Heizungsraum (DeltaV-Stil)
Eigene HMI-Seite (SVG-Anlagenschema), ausgeliefert vom ioBroker **web**-Adapter (Port 8082),
**live via socket.io** (web.0, auth=false → anonym). Liest States: Shelly-Kessel oben/unten,
Heizstab-Leistung (mqtt.0.energy.r9.heizstab.power_w / SmartFox), Lüfter, Gaswarner, Raumklima.

**Deploy** (Quelle = diese Datei): auf CT901
`iobroker file write <lokal>/heizung-operator.html /web.0/heizung/index.html`
**URL:** http://100.64.90.50:8082/web.0/heizung/index.html

## heizstab-bridge.js — Heizstab Manuell/Auto -> SmartFox Modbus (ioBroker-JS)
systemd-Dienst auf CT901 (`/opt/heizstab-bridge.py`, Unit `heizstab-bridge.service`).
Liest Modus aus ioBroker via **simple-api** (REST :8087, `0_userdata.0.heizstab.mode` / `.manual_on`),
stellt **SmartFox 100.64.90.62** per Modbus TCP (FC 0x10!) self-healing (alle 3 s, nur bei Abweichung):
- AUTO -> HReg **40400=0** (Control via Modbus aus -> SmartFox regelt per PV)
- MANUELL -> **40400=1**, **40401**=Stellwert (0.1%-Schritte: 1000=100%/EIN, 0=AUS)
- Ist-Leistung lesbar in 41047 (Aout %). Adressen literal (kein Modicon-Offset). SmartFox quittiert Writes verzögert -> Read-Back zählt. NIE zwei Modbus-Clients gleichzeitig (Race).
Deploy: Datei nach /opt/heizstab-bridge.py + Unit nach /etc/systemd/system/, `systemctl enable --now heizstab-bridge`.

## shelly-ble-gateway-v1.2.js — Shelly BLU lesen (BLE-Gateway-Script)
Gen2-Shelly als BLE-Gateway für BLU-Geräte (H&T/Motion). **Version MUSS zum Adapter passen**: shelly 10.6.1 → **v1.2** (v1.3 erst ≥11). Quelle: iobroker.shelly-Doku am Tag v10.3.0. Deploy auf die netzbetriebenen Plus1PM via RPC `Script.Stop`→`PutCode`(chunked)→`SetConfig enable`→`Start`. Werte: `shelly.0.ble.<mac>.{temperature,humidity,battery,…}`.

## heizraum-temp.js — Heizraum-Temp-Wächter (eigenständig im ioBroker)
ioBroker-JavaScript `script.js.Heizung.heizraum_temp` (CT901). Liest beide H&T (BLU `0c:ef:f6…` + WiFi `08b61fccf7a0`) nativ, meldet Übertemperatur an die Kern-API `https://admin.rosenweg4303.ch/api/technik/heizraum` (Header `X-Messaging-Key`), die sie an WhatsApp **und** Messenger gibt (`docs/technik-meldungen.md`). Nimmt die API nichts an, geht die Meldung wie früher **direkt** an den WhatsApp-Gateway `http://100.64.2.39:8090/gateway/send` (gleicher Header, Body `{channel,to,body}`), Ziel = Technik-Gruppe `120363407257445046@g.us`. Warn 40 °C / Alarm 45 °C, Anti-Spam (Flanke + 6h-Reminder nur im Alarm + Entwarnung, State in `0_userdata.0.heizraum.*`), Redundanz/blind-Erkennung. Messen und Entscheiden bewusst NICHT in der Kern-API (kein Single Point of Failure). `GW_KEY` steht nur im ausgerollten Script: beim Einspielen aus dem alten übernehmen. Deploy: `iobroker object set <id> '{minimal}'` dann `iobroker object set <id> "common.source=$(cat ...)"` (CLI splittet am ERSTEN `=`), dann `common.enabled=true`.

**Update:** Der Heizstab läuft jetzt als ioBroker-JavaScript `script.js.Heizung.heizstab` (Repo `iobroker/heizstab-bridge.js`, Modbus via `require('net')`, `on()`-Trigger + 3s-Self-Heal) — der frühere Python-systemd-Dienst (heizstab-bridge.service) ist **gestoppt + disabled** (durch den 2-Schritt-Script-Trick nicht mehr nötig). Einheitlich „alles im ioBroker".

**Update (Heizstab-Steuerung):** Manuelle Modbus-Ansteuerung des SmartFox funktioniert NICHT (externe Modbus-Steuerung am Gerät nicht freigegeben, keine UI-Einstellung dafür; FW 00.01.09.09 ≠ Doku 00.01.03.10). Daher: Operator-Heizstab-Buttons sind **display-only** (onclick raus, `pointer-events:none`), Bridge-Script `script.js.Heizung.heizstab` **disabled**. PV-Automatik am SmartFox läuft normal. Reaktivieren, falls Steuerweg (z.B. via UI-API-Call) gefunden wird.

**ENTFERNT 2026-06-30:** Heizstab-Bridge komplett gelöscht (ioBroker-Script `script.js.Heizung.heizstab` + Python-Reste auf CT901) — SmartFox-Modbus-Ansteuerung ist nicht möglich (externe Steuerung am Gerät nicht freigegeben). Operator-Heizstab = nur Anzeige. heizstab-bridge.js nur noch im git-Verlauf, falls je ein Steuerweg gefunden wird.
