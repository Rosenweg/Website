#!/bin/sh
# Platz-Waechter der Telefonanlage (CT 220), 01.12.2026: Die 16-GB-Platte lief mit den App-Dateien
# voll, sqlite meldete "disk I/O error", Katalog und Telefon-Status lieferten 500.
# Ab PBX_PLATZ_MAX Prozent (Standard 85) Exit 1 -> Unit failed -> Dienstwacht meldet an die Technik.
set -eu
MAX="${PBX_PLATZ_MAX:-85}"
ORT="${PBX_TELEFON_APPS_DIR:-/var/lib/pbx-api/apps}"
[ -d "$ORT" ] || ORT=/
BELEGT=$(df --output=pcent "$ORT" | tail -1 | tr -dc 0-9)
if [ "$BELEGT" -ge "$MAX" ]; then
    echo "Platte der Telefonanlage zu ${BELEGT}% belegt (Grenze ${MAX}%): $(du -sh "$ORT" 2>/dev/null | cut -f1) App-Dateien in $ORT" >&2
    exit 1
fi
echo "Platte zu ${BELEGT}% belegt (Grenze ${MAX}%)"
