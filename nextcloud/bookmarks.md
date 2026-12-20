# Nextcloud Bookmarks (Lesezeichen je Person)

Seit 20.12.2026 auf der Nextcloud (CT 104, Nextcloud 33.0.5): App **Bookmarks** 16.2.8 aus dem App Store.
Grund: Rosenweg Browser auf den geteilten Telefonen und die Erweiterung „Rosenweg Lesezeichen“ für Firefox
und Chromium gleichen die Lesezeichen jeder Person darüber ab (Plan `docs/plans/rosenweg-browser.md`,
Entscheid Stefan 20.12.2026: Nextcloud Bookmarks statt `app_daten`).

## Einstellungen

| Einstellung | Wert | Warum |
|---|---|---|
| `privacy.enableScraping` | `false` | die Nextcloud ruft gespeicherte Seiten nicht ab (Titel, Beschreibung, Vorschaubilder) |
| Vorschau-Dienste (Screenly, Webshot, Pageres) | leer | keine externen Dienste |

Eingerichtet mit:

```sh
OCC="sudo -n pct exec 104 -- sudo -u www-data php /var/www/nextcloud/occ"   # auf pve1 (100.64.2.20)
$OCC config:app:set bookmarks privacy.enableScraping --value=false
$OCC app:install bookmarks
```

Prüfen: `$OCC config:list bookmarks`. Updates kommen mit den übrigen Nextcloud-Apps (`occ app:update --all`).

## Zugang der Clients

| Client | Ausweis gegenüber der Nextcloud |
|---|---|
| Rosenweg Browser (geteiltes Telefon) | App-Passwort der Sitzung von Rosenweg Gerät (`nextcloud_konto`), beim Abmelden widerrufen |
| Erweiterung „Rosenweg Lesezeichen“ | Authentik `rosenweg-apps` (PKCE, auf Stationen still über Kerberos) → `POST /api/telefon/privat/nextcloud` (PBX) mit `geraet_kennung` der Installation → App-Passwort; Abmelden: `POST /api/telefon/privat/nextcloud/widerrufen` |

REST-API: `https://nextcloud.rosenweg4303.ch/index.php/apps/bookmarks/public/rest/v2/…`
(`folder`, `bookmark`, `folder/-1/hash` zum Erkennen von Änderungen, `lock` während eines Abgleichs).
