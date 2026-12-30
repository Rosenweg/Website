#!/bin/bash
# Karten-Anmeldung auf den DCs einrichten (root auf dc1 und dc2). Ablauf: README.md
#   einrichten.sh ca           nur einmal, auf dc1: CA und Geheimnis erzeugen
#   einrichten.sh ausgeben     CA und Geheimnis als tar auf stdout (nur in eine Pipe)
#   einrichten.sh annehmen     dasselbe von stdin uebernehmen (zweiter DC)
#   einrichten.sh kdc          KDC-Zertifikat, PKINIT einschalten, Samba neu starten
#   einrichten.sh dienst       Ausgabestelle installieren und starten
#   einrichten.sh pruefen      Stand ansehen, aendert nichts
#   einrichten.sh zurueck      Dienst weg, PKINIT aus; CA bleibt liegen
set -euo pipefail
umask 077
D=/var/lib/samba/private/karten-ca
K=/etc/krb5.conf
S=/root/krb5.conf.vor-karten
Z=/opt/karten-ausweis
R=AD.ROSENWEG4303.CH
KURZ=$(hostname -s)
H=$KURZ.ad.rosenweg4303.ch
HIER=$(cd "$(dirname "$0")" && pwd)
JAHRE10=3650
case $KURZ in dc1|dc2) ;; *) echo "nur auf dc1 und dc2" >&2; exit 1 ;; esac

neustart() {
  systemctl restart samba-ad-dc
  for _ in $(seq 60); do
    [ "$(ss -Hltn 'sport = :88' | wc -l)" -gt 0 ] && [ "$(ss -Hltn 'sport = :389' | wc -l)" -gt 0 ] && return 0
    sleep 1
  done
  return 1
}
block_weg() { sed -i '/^# KARTEN-ANMELDUNG ANFANG/,/^# KARTEN-ANMELDUNG ENDE/d' "$K"; }
# Geht die gewöhnliche Anmeldung am KDC dieses DC (Maschinenkonto, Passwort)?
anmeldung_geht() {
  local t ok=1
  t=$(mktemp -d)
  printf '[libdefaults]\n default_realm = %s\n dns_lookup_kdc = false\n[realms]\n %s = {\n  kdc = 127.0.0.1\n }\n' "$R" "$R" > "$t/krb5.conf"
  if KRB5_CONFIG="$t/krb5.conf" timeout 30 python3 - "$t/cc" <<'P' >/dev/null 2>&1
import sys
from samba.credentials import MUST_USE_KERBEROS, Credentials
from samba.param import LoadParm
lp = LoadParm()
lp.load_default()
c = Credentials()
c.guess(lp)
c.set_machine_account(lp)
c.set_kerberos_state(MUST_USE_KERBEROS)
c.get_named_ccache(lp, "FILE:" + sys.argv[1])
P
  then ok=0; fi
  rm -rf "$t"
  return $ok
}
wieder_weg() {
  trap - EXIT
  echo "nehme PKINIT zurueck" >&2
  block_weg
  if neustart && anmeldung_geht; then echo "Stand wie vorher" >&2; else echo "KDC FEHLT WEITER" >&2; fi
  exit 1
}
gueltig() { openssl verify -CAfile "$D/ca.pem" "$D/kdc.pem" >/dev/null; }

case "${1:-}" in
ca)
  [ ! -e "$D" ] || { echo "$D gibt es schon" >&2; exit 1; }
  N=$(mktemp -d "$D.XXXXXX")
  trap 'rm -rf "$N"' EXIT
  cat > "$N/ca.cnf" <<'C'
[req]
distinguished_name=dn
[dn]
[ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
C
  openssl req -x509 -newkey rsa:3072 -nodes -keyout "$N/ca.key" -out "$N/ca.pem" -days $JAHRE10 \
    -subj "/O=Rosenweg/CN=Rosenweg Karten-Anmeldung CA" -config "$N/ca.cnf" -extensions ca 2>/dev/null
  openssl rand -hex 32 > "$N/geheimnis"
  rm "$N/ca.cnf"
  mv "$N" "$D"
  trap - EXIT
  openssl x509 -in "$D/ca.pem" -noout -subject -enddate -fingerprint -sha256
  ;;
ausgeben)
  [ ! -t 1 ] || { echo "nur in eine Pipe" >&2; exit 1; }
  tar -C "$D" -cf - ca.pem ca.key geheimnis
  ;;
annehmen)
  [ ! -e "$D" ] || { echo "$D gibt es schon" >&2; exit 1; }
  N=$(mktemp -d "$D.XXXXXX")
  trap 'rm -rf "$N"' EXIT
  tar -C "$N" --no-same-owner -xf - ca.pem ca.key geheimnis
  [ "$(openssl x509 -in "$N/ca.pem" -noout -pubkey | sha256sum)" = "$(openssl pkey -in "$N/ca.key" -pubout | sha256sum)" ]
  [ "$(wc -c < "$N/geheimnis")" -ge 64 ]
  chmod 600 "$N"/*
  mv "$N" "$D"
  trap - EXIT
  openssl x509 -in "$D/ca.pem" -noout -subject -enddate -fingerprint -sha256
  ;;
kdc)
  [ -s "$D/ca.key" ] || { echo "zuerst ca bzw. annehmen" >&2; exit 1; }
  ! grep -q '^# KARTEN-ANMELDUNG ANFANG' "$K" || { echo "PKINIT ist schon eingeschaltet" >&2; exit 1; }
  ! grep -qE '^\[kdc\]' "$K" || { echo "$K hat schon einen Abschnitt [kdc]" >&2; exit 1; }
  if [ ! -s "$D/kdc.pem" ]; then
    N=$(mktemp -d "$D/neu.XXXXXX")
    trap 'rm -rf "$N"' EXIT
    cat > "$N/kdc.cnf" <<C
[req]
distinguished_name=dn
[dn]
[kdc]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=1.3.6.1.5.2.3.5
subjectAltName=DNS:$H,otherName:1.3.6.1.5.2.2;SEQUENCE:kp
[kp]
r=EXP:0,GeneralString:$R
p=EXP:1,SEQUENCE:kpn
[kpn]
t=EXP:0,INTEGER:2
n=EXP:1,SEQUENCE:kps
[kps]
a=GeneralString:krbtgt
b=GeneralString:$R
C
    openssl req -new -newkey rsa:3072 -nodes -keyout "$N/kdc.key" -out "$N/kdc.csr" -subj "/CN=$H" -config "$N/kdc.cnf" 2>/dev/null
    openssl x509 -req -in "$N/kdc.csr" -CA "$D/ca.pem" -CAkey "$D/ca.key" -set_serial "0x$(openssl rand -hex 16)" \
      -out "$N/kdc.pem" -days $((JAHRE10 - 1)) -extfile "$N/kdc.cnf" -extensions kdc 2>/dev/null
    mv "$N/kdc.key" "$N/kdc.pem" "$D/"
    rm -rf "$N"
    trap - EXIT
  fi
  gueltig
  anmeldung_geht || { echo "Anmeldung geht schon vorher nicht, nichts geaendert" >&2; exit 1; }
  cp -p "$K" "$S"
  [ -z "$(tail -c1 "$K")" ] || echo >> "$K"
  # Ab hier fuehrt jeder Abbruch zurueck, sonst griffe der Abschnitt ungeprueft beim naechsten Neustart
  trap wieder_weg EXIT
  trap 'exit 1' INT TERM HUP
  cat >> "$K" <<C
# KARTEN-ANMELDUNG ANFANG (Website-Repo ad-dc/karten-ausweis)
[kdc]
    enable-pkinit = yes
    pkinit_identity = FILE:$D/kdc.pem,$D/kdc.key
    pkinit_anchors = FILE:$D/ca.pem
    pkinit_principal_in_certificate = yes
# KARTEN-ANMELDUNG ENDE
C
  neustart
  sleep 3
  anmeldung_geht
  trap - EXIT
  echo "PKINIT ist an ($KURZ)"
  ;;
dienst)
  [ -s "$D/geheimnis" ] || { echo "zuerst ca bzw. annehmen" >&2; exit 1; }
  install -d -m 755 "$Z"
  install -m 644 "$HIER/karten-ausweis.py" "$Z/karten-ausweis.py"
  install -m 644 "$HIER/karten-ausweis.service" /etc/systemd/system/karten-ausweis.service
  systemctl daemon-reload
  systemctl enable karten-ausweis.service
  systemctl restart karten-ausweis.service
  curl -fsS --retry 10 --retry-delay 1 --retry-connrefused --max-time 5 http://localhost:8447/health; echo
  ;;
pruefen)
  grep -c '^# KARTEN-ANMELDUNG ANFANG' "$K" || true
  if [ -s "$D/kdc.pem" ]; then gueltig && openssl x509 -in "$D/kdc.pem" -noout -subject -enddate; fi
  systemctl is-active samba-ad-dc karten-ausweis || true
  ;;
zurueck)
  systemctl disable --now karten-ausweis.service 2>/dev/null || true
  rm -f /etc/systemd/system/karten-ausweis.service
  systemctl daemon-reload
  if grep -q '^# KARTEN-ANMELDUNG ANFANG' "$K"; then
    block_weg
    neustart || { echo "KDC FEHLT" >&2; exit 1; }
  fi
  echo "zurueckgenommen ($KURZ); $D bleibt liegen"
  ;;
*) sed -n '2,10p' "$0"; exit 2 ;;
esac
