// Einstieg: statische Seiten aus public/, API unter /api/*, nächtlicher Lauf (Löschfrist, Gastromatic).
import { zugangPruefen } from './api/_middleware.js';
import { json } from './api/_lib.js';
import * as kiosk from './api/kiosk.js';
import * as admin from './api/admin.js';
import * as mitarbeiter from './api/mitarbeiter.js';
import * as gastromatic from './api/gastromatic.js';

// Routen: [Methode, Muster, Handler, Zugang, Namen der Pfad-Parameter]
// Zugang: oeffentlich | tablet | angemeldet | lesen | schreiben
const ROUTEN = [
  ['GET', /^\/api\/privacy$/, admin.datenschutz, 'oeffentlich'],

  ['POST', /^\/api\/kiosk\/activate$/, kiosk.aktivieren, 'oeffentlich'],
  ['GET', /^\/api\/kiosk\/config$/, kiosk.config, 'tablet'],
  ['GET', /^\/api\/kiosk\/ping$/, kiosk.ping, 'tablet'],
  ['POST', /^\/api\/kiosk\/meal$/, kiosk.essen, 'tablet'],
  ['POST', /^\/api\/kiosk\/guest\/start$/, kiosk.gastStart, 'tablet'],
  ['POST', /^\/api\/kiosk\/guest\/complete$/, kiosk.gastFertig, 'tablet'],
  ['POST', /^\/api\/kiosk\/group\/complete$/, kiosk.gruppeFertig, 'tablet'],
  ['POST', /^\/api\/kiosk\/offline-sync$/, kiosk.offlineNachreichen, 'tablet'],

  ['GET', /^\/api\/admin\/me$/, admin.ich, 'angemeldet'],
  ['GET', /^\/api\/admin\/status$/, admin.status, 'lesen'],
  ['GET', /^\/api\/admin\/months$/, admin.monate, 'lesen'],
  ['GET', /^\/api\/admin\/export-daten$/, admin.exportDaten, 'lesen'],
  ['GET', /^\/api\/admin\/exports$/, admin.exporte, 'lesen'],
  ['POST', /^\/api\/admin\/exports$/, admin.exportVermerken, 'schreiben'],
  ['GET', /^\/api\/admin\/bookings$/, admin.buchungen, 'lesen'],
  ['POST', /^\/api\/admin\/bookings$/, admin.nachtragen, 'schreiben'],
  ['POST', /^\/api\/admin\/(bookings|guests|groups)\/(\d+)\/cancel$/, admin.stornieren, 'schreiben', ['art', 'id']],
  ['GET', /^\/api\/admin\/offline-rejected$/, admin.offlineAbgelehnt, 'lesen'],
  ['GET', /^\/api\/admin\/settings$/, admin.einstellungenLesen, 'lesen'],
  ['PUT', /^\/api\/admin\/settings$/, admin.einstellungenSpeichern, 'schreiben'],
  ['POST', /^\/api\/admin\/kiosk-link$/, admin.kioskLinkNeu, 'schreiben'],
  ['PUT', /^\/api\/admin\/privacy$/, admin.datenschutzSpeichern, 'schreiben'],
  ['DELETE', /^\/api\/admin\/privacy$/, admin.datenschutzZuruecksetzen, 'schreiben'],
  ['GET', /^\/api\/admin\/audit$/, admin.protokollLesen, 'lesen'],
  ['POST', /^\/api\/admin\/reset-bookings$/, admin.buchungenLoeschen, 'schreiben'],

  ['GET', /^\/api\/admin\/companies$/, mitarbeiter.gesellschaften, 'lesen'],
  ['GET', /^\/api\/admin\/employees$/, mitarbeiter.liste, 'lesen'],
  ['POST', /^\/api\/admin\/employees$/, mitarbeiter.hinzufuegen, 'schreiben'],
  ['DELETE', /^\/api\/admin\/employees\/([A-Za-z0-9_-]{1,80})$/, mitarbeiter.loeschen, 'schreiben', ['id']],
  ['POST', /^\/api\/admin\/import$/, mitarbeiter.importieren, 'schreiben'],

  ['POST', /^\/api\/admin\/gastromatic\/pruefen$/, gastromatic.pruefenEndpunkt, 'schreiben'],
  ['POST', /^\/api\/admin\/gastromatic\/sync$/, gastromatic.abgleichEndpunkt, 'schreiben'],
];

// Tabellen beim ersten Aufruf anlegen; neue Spalten später per ALTER TABLE im try/catch ergänzen.
const TABELLEN = [
  `CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, name TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS employees (
    id TEXT PRIMARY KEY, schluessel TEXT, quelle TEXT, gastromatic_id TEXT, staff_number TEXT,
    first_name TEXT NOT NULL DEFAULT '', last_name TEXT NOT NULL DEFAULT '', company_id TEXT,
    pin_hash TEXT, is_active INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0,
    deactivation_date TEXT, leave_date TEXT, geaendert_von TEXT, geaendert_am TEXT, pin_len INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_employees_pin ON employees(pin_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_employees_key ON employees(schluessel)`,
  `CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
    punch_checked INTEGER, source TEXT NOT NULL DEFAULT 'kiosk', comment TEXT, created_at TEXT, created_by TEXT,
    cancelled_at TEXT, cancelled_by TEXT, cancel_comment TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_per_day ON bookings(employee_id, date) WHERE cancelled_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(date)`,
  `CREATE TABLE IF NOT EXISTS guests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, host_employee_id TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
    paying_company TEXT NOT NULL, guest_name TEXT NOT NULL, reason TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'kiosk',
    created_at TEXT, cancelled_at TEXT, cancelled_by TEXT, cancel_comment TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_guests_date ON guests(date)`,
  `CREATE TABLE IF NOT EXISTS gruppen (
    id INTEGER PRIMARY KEY AUTOINCREMENT, host_employee_id TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
    paying_company TEXT NOT NULL, group_name TEXT NOT NULL, count INTEGER NOT NULL, note TEXT, source TEXT NOT NULL DEFAULT 'kiosk',
    created_at TEXT, cancelled_at TEXT, cancelled_by TEXT, cancel_comment TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_gruppen_date ON gruppen(date)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT, geaendert_von TEXT, geaendert_am TEXT)`,
  `CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, details TEXT)`,
  `CREATE TABLE IF NOT EXISTS exports (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, month TEXT, period_from TEXT, period_to TEXT, how TEXT, counts TEXT, actor TEXT)`,
  `CREATE TABLE IF NOT EXISTS offline_entries (id TEXT PRIMARY KEY, received_at TEXT NOT NULL, date TEXT, time TEXT, employee_id TEXT, status TEXT NOT NULL, reason TEXT, booking_id INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sperren (schluessel TEXT PRIMARY KEY, fehler INTEGER NOT NULL DEFAULT 0, bis INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS gast_sitzungen (token_hash TEXT PRIMARY KEY, employee_id TEXT NOT NULL, punch_checked INTEGER, ablauf INTEGER NOT NULL)`,
];

let tabellenDa = false;
export async function tabellenAnlegen(db) {
  if (tabellenDa || !db) return;
  await db.batch(TABELLEN.map((sql) => db.prepare(sql)));
  // Spätere Spalten (bei bestehenden Datenbanken nachrüsten)
  try { await db.prepare('ALTER TABLE employees ADD COLUMN pin_len INTEGER').run(); } catch { /* gibt es schon */ }
  tabellenDa = true;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    const methode = request.method === 'HEAD' ? 'GET' : request.method;
    let pfadPasst = false;
    for (const [m, muster, handler, zugang, namen = []] of ROUTEN) {
      const treffer = url.pathname.match(muster);
      if (!treffer) continue;
      pfadPasst = true;
      if (m !== methode) continue;
      const c = {
        request, env, data: {},
        params: Object.fromEntries(namen.map((n, i) => [n, decodeURIComponent(treffer[i + 1])])),
        waitUntil: (p) => ctx.waitUntil(p),
      };
      try {
        if (env.DB) await tabellenAnlegen(env.DB);
        const nein = await zugangPruefen(c, zugang);
        if (nein) return nein;
        return await handler(c);
      } catch (e) {
        console.error('Fehler', url.pathname, e && e.message); // nie Anfrageinhalte (PINs) protokollieren
        return json({ ok: false, error: 'Interner Fehler.' }, 500);
      }
    }
    return json({ ok: false, error: pfadPasst ? 'Methode nicht erlaubt.' : 'Nicht gefunden.' }, pfadPasst ? 405 : 404);
  },

  // Nächtlicher Lauf (wrangler.jsonc → triggers): Löschfrist, danach ggf. Gastromatic-Abgleich.
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    ctx.waitUntil((async () => {
      await tabellenAnlegen(env.DB);
      try { await admin.aufraeumen(env); } catch (e) { console.error('Löschfrist:', e.message); }
      try {
        const q = await env.DB.prepare("SELECT value FROM settings WHERE key = 'employee_source'").first();
        if (q && q.value === 'gastromatic' && gastromatic.eingerichtet(env) && env.APP_SECRET) await gastromatic.abgleichen(env, 'system');
      } catch (e) { console.error('Gastromatic-Abgleich:', e.message); }
    })());
  },
};
