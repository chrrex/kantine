-- Nur zur Übersicht: Die Tabellen legt der Worker beim ersten Aufruf selbst an (src/worker.js → TABELLEN).
CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT NOT NULL);
-- Mitarbeitende: PIN nur als HMAC (pin_hash), nie im Klartext. quelle: datei | gastromatic | manuell
CREATE TABLE employees (id TEXT PRIMARY KEY, schluessel TEXT, quelle TEXT, gastromatic_id TEXT, staff_number TEXT, pin_len INTEGER,
  first_name TEXT, last_name TEXT, company_id TEXT, pin_hash TEXT, is_active INTEGER, deleted INTEGER,
  deactivation_date TEXT, leave_date TEXT, geaendert_von TEXT, geaendert_am TEXT);
-- Essen: höchstens eins je Person und Tag (Index uq_booking_per_day). punch_checked: NULL = keine Prüfung, 1 = geprüft, 0 = Gastromatic nicht erreichbar
CREATE TABLE bookings (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id TEXT, date TEXT, time TEXT, punch_checked INTEGER,
  source TEXT, comment TEXT, created_at TEXT, created_by TEXT, cancelled_at TEXT, cancelled_by TEXT, cancel_comment TEXT);
CREATE TABLE guests (id INTEGER PRIMARY KEY AUTOINCREMENT, host_employee_id TEXT, date TEXT, time TEXT, paying_company TEXT,
  guest_name TEXT, reason TEXT, source TEXT, created_at TEXT, cancelled_at TEXT, cancelled_by TEXT, cancel_comment TEXT);
CREATE TABLE gruppen (id INTEGER PRIMARY KEY AUTOINCREMENT, host_employee_id TEXT, date TEXT, time TEXT, paying_company TEXT,
  group_name TEXT, count INTEGER, note TEXT, source TEXT, created_at TEXT, cancelled_at TEXT, cancelled_by TEXT, cancel_comment TEXT);
-- Einstellungen (u. a. Auswahllisten, Freischalt-Schlüssel, Offline-Schlüsselpaar – privater Teil AES-verschlüsselt)
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, geaendert_von TEXT, geaendert_am TEXT);
CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, actor TEXT, action TEXT, details TEXT);
CREATE TABLE exports (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, month TEXT, period_from TEXT, period_to TEXT, how TEXT, counts TEXT, actor TEXT);
CREATE TABLE offline_entries (id TEXT PRIMARY KEY, received_at TEXT, date TEXT, time TEXT, employee_id TEXT, status TEXT, reason TEXT, booking_id INTEGER);
CREATE TABLE sperren (schluessel TEXT PRIMARY KEY, fehler INTEGER, bis INTEGER);           -- PIN-Sperre nach 5 Fehlversuchen
CREATE TABLE gast_sitzungen (token_hash TEXT PRIMARY KEY, employee_id TEXT, punch_checked INTEGER, ablauf INTEGER);
