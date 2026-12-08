# Düsenpflege (Druckserver CT 111)

Tintendrucker trocknen ein, wenn sie lange nichts drucken. Täglich um 10:30 prüft
`duesenpflege.sh`, ob DruckerR13 in den letzten 5 Tagen gedruckt hat. Wenn
nicht, kommt eine kleine A3-Testseite mit je einem Feld C, M, Y und K
(15 × 15 mm) und einer Zeile Text. Tagsüber, damit niemand nachts geweckt wird.

Weitere Drucker oder einen anderen Abstand setzt man in
`/etc/systemd/system/duesenpflege.service.d/override.conf`:

    [Service]
    Environment=DUESENPFLEGE_DRUCKER="DruckerR13 DruckerX"
    Environment=DUESENPFLEGE_TAGE=7

Einrichten auf CT 111:

    install -m 0755 duesenpflege.sh /usr/local/sbin/duesenpflege.sh
    install -m 0644 duesenpflege.service duesenpflege.timer /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now duesenpflege.timer

Ausprobieren ohne zu drucken: `duesenpflege.sh --trocken`
