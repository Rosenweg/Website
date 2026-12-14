#!/bin/sh
# Antwort auf jede unbekannte Adresse am unverschlüsselten Port (nur aus dem WLAN «Rosenweg» erreichbar):
# weiter zur Oberfläche. Damit erkennen Telefone ohne Uplink «Im Netzwerk anmelden».
printf "Status: 302 Found\r\nLocation: https://router.rosenweg/\r\nCache-Control: no-store\r\nContent-Type: text/plain\r\n\r\nWeiter zu https://router.rosenweg/\n"
