# Kantinen-App · Schloss & Gut Liebenberg

Mitarbeitende buchen ihr Mittagessen am Tablet in der Kantine mit ihrem **Terminal-PIN**. Sie können **Gäste** (zahlende Firma, Gastname, Grund) und **Gruppen** (Anzahl Essen) eintragen. HR erstellt in der Verwaltung jeden Monat das **Excel für das Steuerbüro**: ein Blatt je Gesellschaft, dazu Gäste und Gruppen.

Läuft auf **Cloudflare** (Worker + D1-Datenbank), wird über GitHub bereitgestellt. Die frühere Server- und iPad-Version liegt in `alt/`, die iPad-Testversion läuft bis zur Umstellung weiter unter https://chrrex.github.io/kantine/ipad/.

## Bestandteile

| Bereich | Adresse | Zugang |
| --- | --- | --- |
| Kantinen-Tablet | `/kiosk/` | einmal mit dem Freischalt-Link freischalten |
| Verwaltung | `/admin/` | Cloudflare Access (Code per E-Mail), Adressen in `LESER` / `SCHREIBER` |
| Datenschutzhinweise | `/shared/datenschutz.html` | öffentlich |

## Funktionen

- **Mitarbeiterliste** aus einer Excel-/CSV-Datei von HR (Vorschau mit Fehlerprüfung, dann übernehmen) **oder** aus Gastromatic (Abgleich jede Nacht, optional Stempelprüfung). Umschalten unter *Mitarbeitende → Quelle*.
- **Tablet:** PIN → grüner Bildschirm mit Vorname. Nach 5 falschen PINs 1 Minute Sperre. Ohne WLAN wird die Eingabe verschlüsselt zwischengespeichert (gelber Bildschirm) und automatisch nachgereicht; Gäste und Gruppen gehen nur online.
- **Verwaltung:** Buchungen filtern, stornieren und nachtragen (immer mit Kommentar), Monatsabrechnung als Excel, Erinnerung ab einem einstellbaren Tag, Protokoll aller Änderungen.
- **Löschfrist:** Buchungen, Gästedaten und Protokoll werden nach 12 Monaten (einstellbar) jede Nacht automatisch gelöscht.

## Datenschutz und Sicherheit

- PINs werden nur als HMAC mit dem Geheimnis `APP_SECRET` gespeichert, nie im Klartext, nie im Protokoll, nie in Fehlermeldungen.
- Die Importdatei liest der Browser; zum Server gehen nur die Zeilen über HTTPS.
- Die Datenbank wird mit **Jurisdiktion EU** angelegt (Daten bleiben in der EU).
- Verwaltung nur über Cloudflare Access; der Worker prüft das Token selbst. Lesen nur für `LESER`/`SCHREIBER`, ändern nur für `SCHREIBER`. Jeder Excel-Abruf steht im Protokoll.
- Tablet-Cookie: HttpOnly, Secure, SameSite=Strict. Ein neuer Freischalt-Link sperrt alle alten Tablets.
- Offline-Eingaben sind mit dem öffentlichen Schlüssel des Servers verschlüsselt (RSA-OAEP); der private Schlüssel liegt verschlüsselt in der Datenbank.
- Keine fremden Skripte oder Schriften (Content-Security-Policy in `public/_headers`).
- Der Standardtext der Datenschutzhinweise (`public/shared/privacy-default.txt`) ist ein Entwurf und muss vor dem Start von der bzw. dem Datenschutzbeauftragten geprüft werden (Auftragsverarbeitung Cloudflare).

## Einrichtung bei Cloudflare (einmalig)

Die Menüs werden gelegentlich umbenannt. Wenn ein Punkt anders heißt, nach dem fett gedruckten Begriff suchen.

1. **Datenbank:** Speicher & Datenbanken → **D1** → **Datenbank erstellen**. Name `kantine`, unter Standort **Jurisdiktion: Europäische Union** wählen. Die **Datenbank-ID** in `wrangler.jsonc` bei `database_id` eintragen (auf GitHub direkt in der Datei bearbeiten).
2. **Worker:** Workers & Pages → Erstellen → **Repository importieren** → `chrrex/kantine`. Projektname `kantine`, Build-Befehl leer, Bereitstellungsbefehl `npx wrangler deploy`. Den Schalter *Mit Cloudflare Access schützen* **aus** lassen (sonst kommt das Tablet nicht durch).
3. **Access für die Verwaltung:** Zero Trust → Access-Steuerung → **Anwendungen** → Anwendung hinzufügen → **Self-hosted**. Name „Kantine Verwaltung“. Zwei öffentliche Hostnamen: `kantine.<konto>.workers.dev` mit Pfad `admin` und dieselbe Adresse mit Pfad `api/admin`. Richtlinie: Aktion **Allow**, **Include → E-Mails** mit allen Adressen aus HR und Direktion. Anmeldemethode **One-time PIN** anhaken. Danach den **Application Audience (AUD) Tag** kopieren.
4. **Variablen:** Worker → Einstellungen → **Variablen und Geheimnisse**:

| Name | Typ | Wert |
| --- | --- | --- |
| `APP_SECRET` | **Geheimnis** | lange Zufallszeichenfolge (mind. 32 Zeichen, z. B. aus dem Passwortmanager). Später nicht mehr ändern – sonst müssen Mitarbeiterliste und Tablet neu eingerichtet werden. |
| `ACCESS_TEAM_DOMAIN` | Text | `<teamname>.cloudflareaccess.com` |
| `ACCESS_AUD` | Text | AUD-Tag aus Schritt 3 |
| `SCHREIBER` | Text | Adressen, die ändern dürfen (mit Komma) |
| `LESER` | Text | optional: Adressen, die nur ansehen und exportieren dürfen |
| `GASTROMATIC_CLIENT_ID` | Text | optional, für die Gastromatic-Anbindung |
| `GASTROMATIC_CLIENT_SECRET` | **Geheimnis** | optional |

5. **Start:** `https://kantine.<konto>.workers.dev/admin/` öffnen → E-Mail → Code. Unter **Mitarbeitende** die Liste importieren (Vorlage dort herunterladen), unter **Settings** die Auswahllisten prüfen und den **Freischalt-Link** einmal in Safari auf dem Tablet öffnen, dann „Zum Home-Bildschirm“ und Geführten Zugriff einschalten.

## Gastromatic anbinden

1. In Gastromatic einen API-Zugang mit Lesezugriff auf Organisationen, Mitarbeiter und Stempelzeiten anlegen.
2. `GASTROMATIC_CLIENT_ID` und `GASTROMATIC_CLIENT_SECRET` im Worker anlegen.
3. Verwaltung → Mitarbeitende → **Verbindung prüfen**. Die Ausgabe enthält keine Namen und keine PINs, nur Anzahlen und befüllte Felder. Wichtig: Steht bei `aktiv_mit_terminal_pin` eine 0, liegt der PIN in einem anderen Feld als `terminal_id`.
4. Erst dann die Quelle auf **Gastromatic** stellen und **Jetzt abgleichen**. Danach gleicht die App jede Nacht ab.

## Wenn etwas nicht klappt

- **„Das Geheimnis APP_SECRET fehlt“:** Variable anlegen, danach neu laden.
- **„Zugangsschutz ist noch nicht eingerichtet“:** `ACCESS_TEAM_DOMAIN` oder `ACCESS_AUD` fehlen.
- **„Datenbank ist noch nicht verbunden“ / Bereitstellung schlägt fehl:** `database_id` in `wrangler.jsonc` fehlt oder passt nicht.
- **„Du bist nicht angemeldet“:** Die Access-Anwendung deckt `/admin` oder `/api/admin` nicht ab, oder der AUD-Tag stimmt nicht.
- **Kein Code per E-Mail:** Adresse steht in keiner Allow-Regel (Cloudflare schickt dann stillschweigend nichts) oder One-time PIN ist nicht aktiv. Adressen unter „Include“, nicht „Require“.
- **Tablet zeigt „nicht freigeschaltet“:** aktuellen Freischalt-Link aus Settings öffnen.
- **Variablen verschwinden nach Push:** `"keep_vars": true` muss in `wrangler.jsonc` stehen.

## Entwicklung

- Tests (Logik mit nachgebauter D1 und Gastromatic-Attrappe): `npm test`
- Oberfläche lokal: `node test/dev-server.js` → http://localhost:8788/admin/ (Anmeldung als `hr@sgl.test`, mit `?als=leser@sgl.test` als Leser)
- Ein Push auf `main` stellt automatisch bereit (1–3 Minuten).
- Datensicherung: D1 → Datenbank → **Time Travel** (Wiederherstellung auf einen Zeitpunkt der letzten Tage) oder `npx wrangler d1 export kantine --remote --output=backup.sql`.

## Aufbau

```
wrangler.jsonc          Worker, Datenbank-Bindung, nächtlicher Lauf
src/worker.js           Routen mit Zugang, Tabellen, nächtlicher Lauf
src/api/_middleware.js  Access-Token prüfen, Tablet-Cookie prüfen
src/api/kiosk.js        Tablet: PIN, Essen, Gäste, Gruppen
src/api/offline.js      verschlüsselte Offline-Buchungen
src/api/admin.js        Verwaltung, Monatsabrechnung, Löschfrist
src/api/mitarbeiter.js  Datei-Import, Personen
src/api/gastromatic.js  Gastromatic (Prüfen, Abgleich, Stempelprüfung)
public/kiosk/           Tablet-Oberfläche
public/admin/           Verwaltung (Excel entsteht im Browser)
public/shared/          Schriften, Logo, Datenschutzhinweise
test/                   Tests und lokaler Testserver
alt/                    frühere Server- und iPad-Version (Archiv)
docs/                   GitHub Pages: iPad-Testversion und Klick-Demo
```

## Offene Punkte

- Datenschutzhinweise und Auftragsverarbeitung Cloudflare von der bzw. dem Datenschutzbeauftragten prüfen lassen
- Betriebsrat informieren
- Gastromatic-API-Zugang anlegen und mit „Verbindung prüfen“ das PIN-Feld bestätigen
- Automatischer Mailversand an HR (später, z. B. über Cloudflare Email)
- Umstellung vom iPad-Test auf diese Version, danach `docs/ipad` abschalten
- Später: Übernahme ins WIR-Portal
