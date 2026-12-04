# Projektanweisungen für Claude

Diese Datei beschreibt Aufbau, Regeln und Arbeitsweise. Bitte vor jeder Änderung lesen.

## Wer und wofür
- Auftraggeber: Christian Rex, Hoteldirektor Schloss & Gut Liebenberg. Sprache Deutsch, intern immer duzen.
- Das Projekt ist **eigenständig** und läuft getrennt vom Weihnachtsmarkt-Dashboard (`chrrex/WM-Dashboard`, Worker `wm-dashboard`): eigenes Repo, eigener Worker, eigene D1-Datenbank, eigene Access-Anwendung. Nichts aus dem Dashboard ändern und keine IDs von dort übernehmen.
- Kein Google (weder Hosting noch Dienste).
- **Kantinen-App:** Mitarbeitende buchen ihr Mittagessen am Tablet mit dem Terminal-PIN; Gäste und Gruppen; Monatsabrechnung als Excel für HR. Worker `kantine`, D1-Datenbank `kantine` (Jurisdiktion EU), Repo `chrrex/kantine`.
- **Datenschutz hat Vorrang:** PINs nur als HMAC (`APP_SECRET`), nie im Klartext speichern, protokollieren oder in Fehlermeldungen nennen. Der Gastromatic-Prüf-Endpunkt gibt keine Namen und keine PINs aus. `alt/` enthält die frühere Server- und iPad-Version (nur Archiv; `docs/` ist die laufende iPad-Testversion auf GitHub Pages – nicht löschen, solange sie im Einsatz ist).

## Technik
- **Cloudflare Workers** mit statischen Dateien (`public/`), API unter `/api/*` (`run_worker_first`).
- **Cloudflare D1** (SQLite), Bindung `DB`. Tabellen legt `tabellenAnlegen()` in `src/worker.js` an. Neue Spalten per `ALTER TABLE … ADD COLUMN` im try/catch. `schema.sql` nur zur Übersicht mitpflegen.
- **Cloudflare Access** (E-Mail-Code). `src/api/_middleware.js` prüft das Access-JWT selbst (Signatur, AUD, Ablauf) und setzt `data.email` und `data.darfSchreiben`. Schreibende Methoden nur für `SCHREIBER`, dazu ein Origin-Check.
- **Frontend:** Vanilla JS, kein Build-Schritt. Daten immer über `textContent`/DOM einsetzen, nie `innerHTML` mit Daten. Fremdbibliotheken lokal ablegen (ExcelJS liegt in `public/admin/vendor/`), Sicherheits-Header in `public/_headers` (CSP nur `'self'`).
- **Zugänge der Kantine:** Verwaltung `/admin` und `/api/admin/*` über Access (LESER lesen, SCHREIBER schreiben). Tablet `/kiosk/` ohne Access, freigeschaltet über den Freischalt-Link (`#freischalten=…`) → HttpOnly-Cookie. Routen und Zugang stehen in `src/worker.js` (`ROUTEN`).
- **Free-Plan:** höchstens 50 D1-Abfragen je Anfrage. Viele Zeilen per `json_each(?1)` in einer Abfrage schreiben, Offline-Nachreichen in kleinen Paketen.
- **Bereitstellung:** GitHub-Repo, mit Cloudflare Workers Builds verbunden. Ein Push auf `main` stellt automatisch bereit, das dauert 1–3 Minuten.
- **Zeitplan:** `triggers.crons` in `wrangler.jsonc` (UTC). Mehrere Quellen per `event.cron` in `scheduled()` trennen. Free-Plan: höchstens 50 Unteranfragen je Lauf, also mit Budget arbeiten und Läufe fortsetzen.

## Sicherheitsregeln (verbindlich)
1. API-Schlüssel nur als Cloudflare-**Geheimnis** (Worker → Einstellungen → Variablen und Geheimnisse). Nie im Code, im Repo oder im Chat. Christian nie bitten, einen Schlüssel in den Chat zu kopieren.
2. Speichern dürfen nur Adressen in `SCHREIBER`. Das prüft immer der Server, nicht nur die Seite.
3. Keine Personendaten speichern, wenn es nicht nötig ist. Bei externen Quellen nur benötigte Felder anfordern und lieber Summen je Tag speichern. Bei kleinen Gruppen eine Mindestgröße einhalten (im Dashboard 5), damit niemand herausrechenbar ist.
4. Sensible Bereiche nur für eine eigene Leserliste (Variable, z. B. `…_LESER`), die serverseitig geprüft wird.
5. Jede Änderung mit `geaendert_von` und `geaendert_am` speichern.

## Arbeitsweise
- **Repo einbinden:** in einer Claude-Code-Sitzung mit `add_repo` (Zugriff „push“), dann klonen.
- **Commits:** kleine, sprechende Commits auf Deutsch. Pushen mit `git push https://github.com/<owner>/<repo>.git main`.
- **Vor dem Push testen:**
  - Logik mit Node und einer nachgebauten D1. `node:sqlite` mit `prepare/bind/all/first/run/batch` reicht. Achtung: echte D1-Methoden liefern Promises, `.catch()` direkt an `.first()` daher nur über `Promise.resolve().then(...)`.
  - Externe APIs mit einer kleinen Attrappe (http-Server mit denselben Pfaden), Basisadresse über eine Variable umbiegen.
  - Oberfläche mit Playwright bei 1440, 768 und 375 px prüfen: keine Fehler in der Konsole, kein seitliches Scrollen.
- **Externe API anbinden:** erst die Doku suchen, dann einen Prüf-Endpunkt bauen, der ohne Speichern zeigt, was ankommt. Christian die Ausgabe schicken lassen und erst dann den Abgleich fertig bauen.
- **Antworten an Christian:** kurz, ohne Fachjargon, Schritte in Cloudflare mit den genauen Menünamen. Nach dem Push sagen, dass die Bereitstellung 1–3 Minuten braucht.

## Bekannte Stolpersteine
- **Access:** Ohne passende Allow-Regel wird kein Code verschickt, ohne Fehlermeldung. „Require“-Regeln müssen alle zutreffen. Neue Konten haben als Anmeldemethode oft nur „Cloudflare“: One-time PIN aktivieren.
- **Variablen:** Ohne `"keep_vars": true` verschwinden die im Dashboard gepflegten Variablen bei der nächsten Bereitstellung.
- **Service Worker:** Ein Offline-Cache kann alte Versionen zeigen. Network-first verwenden und den Cache-Namen bei Bedarf hochzählen.
- **Zeitzonen:** Cron läuft in UTC, Daten in Europe/Berlin auswerten (`toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })`).
