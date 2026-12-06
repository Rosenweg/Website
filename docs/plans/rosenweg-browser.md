# Plan: Rosenweg Browser

Stand 06.12.2026 · nur Plan, nichts gebaut · **Entscheid Stefan: noch nicht umsetzen**

Anlass: Auf den geteilten Telefonen ist Chrome der Standard-Browser (Rosenweg Gerät,
`Sperre.BROWSER_PAKET`) und drängt bei jeder Sitzung zur Google-Anmeldung, zu Sync und zu
Willkommensseiten. Stattdessen soll ein eigener Browser als Flutter-App kommen.

## Entscheide (06.12.2026)

| Frage | Entscheid |
|---|---|
| Wofür | **alle Webseiten**: normaler Browser mit Adresszeile und Suche, ersetzt Chrome als Standard für Links |
| Tabs | **ja, einfache Tabs**: Liste, neu, schliessen; `target=_blank` und `window.open` als neuer Tab |
| Plattformen | **Android + Desktop, auch Linux** |
| Daten | **Lesezeichen, Verlauf, Cookies usw. werden mit dem Backend synchronisiert**, am Rosenweg-Konto. Wer sich auf einem anderen Telefon anmeldet, hat seinen Browser wieder. |
| Gemeinsame Lesezeichen | pflegt die Anlage, für alle gleich |

Verworfen: Chrome per Richtlinie zähmen (Device Owner, `BrowserSignin=0` usw.) und Cromite als
Ersatz. Beides wäre kleiner gewesen; gewünscht ist ein eigener Rosenweg-Browser.

## Linux: Unterbau noch offen

Die Rosenweg-Apps laufen immer auf Linux, macOS, Windows, Android und iOS
([flutter-apps.md](flutter-apps.md)); **ohne Linux ist keine Option** (Stefan 06.12.2026).
Für einen Browser braucht es eine eingebettete WebView:

| Paket | Linux-Unterbau | Plattformen | Haken |
|---|---|---|---|
| `flutter_inappwebview` | — | Android, iOS, macOS, Windows, Web | **kein Linux**; sonst am vollständigsten (Tabs/Fenster, Downloads, Cookie-Verwaltung) |
| `webview_all` 1.5.5 | WebKitGTK (`webkit2gtk-4.1`, in Debian 13) | Android, iOS, macOS, Windows, Linux, Web | API wie `webview_flutter`, eher einfach; Tabs, Downloads, Cookie-Zugriff ungeprüft |
| `webview_cef` 0.6.2 | Chromium (CEF) | Windows, macOS, Linux | gross (eigener Chromium), Android bräuchte ein zweites Paket |

Stand pub.dev 06.12.2026. Vor dem Bau ein **Prototyp auf einer Linux-Station**: eingebettet in
Flutter, mehrere Tabs, Download, Cookies lesen/setzen (für den Sync). Danach entscheiden:
ein Paket für alles (`webview_all`), oder `flutter_inappwebview` für Android/macOS/Windows plus
`webview_cef` bzw. `webview_all` für Linux hinter einer gemeinsamen Schnittstelle.

## Aufbau

| Teil | Was | Wo |
|---|---|---|
| App | Flutter, `flutter_inappwebview`; Adresszeile, Suche, Tabs, Zurück/Vor, Downloads, Lesezeichen, Verlauf. Anmeldung, Thema und Rahmen aus `rosenweg_basis`. | neues Repo `Rosenweg/rosenweg-browser` |
| Sync | Endpunkte für Lesezeichen, Verlauf und Browserdaten je Konto; gemeinsame Lesezeichen aus der Anlage | Haupt-API (`api/routes/browser.js`) |
| Standard-Browser | `BROWSER_PAKET` auf den neuen Browser, Rechte wie bei den anderen Apps | `android-sip-rosenweg` |
| Verteilung | Katalog der Anlage (`telefon_apps`), erst nur Test-Telefon (2103); /apps-Register | Anlage, `pbx/api/app.py` |
| Chrome | erst auf `telefon_ausblenden`, wenn der Browser sich bewährt hat; bis dahin bleibt Chrome sichtbar | Anlage |

## Sync im Einzelnen

- **Lesezeichen:** Ordner und Einträge je Konto, Änderungen mit Zeitstempel, Konflikte: letzte
  Änderung gewinnt. Gemeinsame Lesezeichen nur lesen.
- **Verlauf:** je Konto, mit Obergrenze (z. B. 90 Tage oder 5000 Einträge). Löschen in der App
  löscht auf dem Server.
- **Offene Tabs:** optional, damit man auf dem nächsten Telefon dort weitermacht.
- **Cookies und Anmeldungen bei fremden Seiten:** siehe offene Frage unten.
- Beim Abmelden am geteilten Telefon löscht Rosenweg Gerät die App-Daten wie bisher. Nach der
  nächsten Anmeldung holt die App den Stand vom Server.

## Offene Fragen (vor dem Bau klären)

1. **Cookies auf dem Server sind Schlüssel.** Ein Sitzungs-Cookie ist so gut wie das Passwort der
   Seite, bei Bank, Mail oder Behörde. Liegen alle Cookies aller Bewohner in der Rosenweg-API,
   ist die API ein sehr lohnendes Ziel. Möglichkeiten:
   - Ende-zu-Ende verschlüsselt: der Server sieht nur Blobs, der Schlüssel hängt am Konto bzw.
     an der Karte. Am sichersten, aber aufwendig, und ohne Schlüssel kein Wiederherstellen.
   - Nur Cookies bestimmter Seiten synchronisieren (z. B. Rosenweg-Seiten und eine freigegebene
     Liste), alles andere nur lokal.
   - Server-seitig verschlüsselt, mit Ablaufzeit und Protokoll. Einfacher, aber wer die API
     übernimmt, hat alles.
2. **Passwörter:** speichert der Browser Passwörter? Wenn ja, gilt dasselbe wie bei Cookies, nur
   schärfer. Vorschlag: nein, Anmeldung bei Rosenweg-Seiten läuft ohnehin über `rosenweg-apps`.
3. **Downloads:** nur lokal (Rosenweg Gerät löscht sie beim Abmelden) oder in den persönlichen
   Ordner auf dem Fileserver?
4. **Private Telefone und Desktop:** auch dort Sync, oder nur auf geteilten Telefonen?
5. **Werbe- und Tracker-Sperre:** gewünscht? (`flutter_inappwebview` kann Inhalte blockieren.)

## Reihenfolge, wenn es losgeht

1. Offene Fragen 1–2 entscheiden (Cookies und Passwörter bestimmen den Sync-Entwurf) und Linux-Prototyp (Unterbau wählen).
2. App ohne Sync auf Android, ausprobieren auf dem Test-Telefon (2103), Chrome bleibt.
3. Sync für Lesezeichen und Verlauf (API + App).
4. Cookie-Sync nach dem Entscheid aus Frage 1.
5. Rosenweg Gerät: neuer Standard-Browser; danach Chrome ausblenden.
6. Desktop (Linux, macOS, Windows) mit dem Unterbau aus dem Prototyp.
