// Verwaltung: Status, Buchungen, Stornos, Nachträge, Monatsabrechnung, Einstellungen, Protokoll.
// Zugang regelt der Router (lesen = LESER/SCHREIBER, schreiben = nur SCHREIBER).
import {
  json, bad, body, heute, istDatum, plusMonate, monatsname, clean, zufall, zeitstempel,
  einstellungen, einstellungSetzen, protokoll,
} from './_lib.js';
import * as offline from './offline.js';
import { hatGebucht, essenEintragen } from './kiosk.js';
import * as gastromatic from './gastromatic.js';

const monatsanfang = () => `${heute().slice(0, 8)}01`;
const firmaSql = "COALESCE(c.name, 'Ohne Gesellschaft')";

// ---------- Monatsabrechnung ----------
async function hatDatenImMonat(env, m) {
  const r = await env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM bookings WHERE cancelled_at IS NULL AND substr(date, 1, 7) = ?1)
    + (SELECT COUNT(*) FROM guests WHERE cancelled_at IS NULL AND substr(date, 1, 7) = ?1)
    + (SELECT COUNT(*) FROM gruppen WHERE cancelled_at IS NULL AND substr(date, 1, 7) = ?1) AS n`).bind(m).first();
  return r && r.n > 0;
}

/** Fällig ab dem eingestellten Tag, wenn der Vormonat Buchungen hat und noch nicht exportiert ist. */
export async function abrechnungFaellig(env, s) {
  const t = heute();
  const tag = String(Math.min(Number(s.send_day) || 1, 28)).padStart(2, '0');
  const diesen = `${t.slice(0, 8)}${tag}`;
  const vormonat = plusMonate(`${t.slice(0, 8)}01`, -1).slice(0, 7);
  let due = false;
  if (t >= diesen) {
    const exp = await env.DB.prepare('SELECT 1 AS x FROM exports WHERE month = ?1 LIMIT 1').bind(vormonat).first();
    due = !exp && (await hatDatenImMonat(env, vormonat));
  }
  const next = due || t < diesen ? diesen : `${plusMonate(`${t.slice(0, 8)}01`, 1).slice(0, 8)}${tag}`;
  return { due, next, month: vormonat, label: monatsname(vormonat) };
}

// GET /api/admin/me
export function ich({ data }) {
  return json({ ok: true, user: { email: data.email, name: data.email }, darfSchreiben: data.darfSchreiben, darfLesen: data.darfLesen });
}

// GET /api/admin/status
export async function status({ env, data }) {
  const s = await einstellungen(env);
  const von = monatsanfang();
  const bis = heute();
  const [z, last, emp] = await env.DB.batch([
    env.DB.prepare(`SELECT
        (SELECT COUNT(*) FROM bookings WHERE cancelled_at IS NULL AND date BETWEEN ?1 AND ?2) AS meals,
        (SELECT COUNT(*) FROM guests WHERE cancelled_at IS NULL AND date BETWEEN ?1 AND ?2) AS guests,
        (SELECT COALESCE(SUM(count), 0) FROM gruppen WHERE cancelled_at IS NULL AND date BETWEEN ?1 AND ?2) AS groupMeals`).bind(von, bis),
    env.DB.prepare('SELECT * FROM exports ORDER BY id DESC LIMIT 1'),
    env.DB.prepare('SELECT COUNT(*) AS n FROM employees WHERE is_active = 1 AND pin_hash IS NOT NULL AND deleted = 0'),
  ]);
  const f = await abrechnungFaellig(env, s);
  const zahlen = z.results[0];
  return json({
    ok: true, periodFrom: von, meals: zahlen.meals, guests: zahlen.guests, groupMeals: zahlen.groupMeals,
    employees: emp.results[0].n, source: s.employee_source, importFile: s.last_import_file, importAt: s.last_import_at,
    sync: { at: s.last_sync_at, status: s.last_sync_status, error: s.last_sync_error },
    gastromatic: gastromatic.eingerichtet(env), punchCheck: s.punch_check === '1',
    lastExport: last.results[0] || null, nextSend: f.next, exportDue: f.due, dueLabel: f.label,
    darfSchreiben: data.darfSchreiben,
  });
}

// GET /api/admin/months – Monate mit Buchungen, neuester zuerst
export async function monate({ env }) {
  const [b, g, gr, ex, all] = await env.DB.batch([
    env.DB.prepare('SELECT substr(date, 1, 7) AS m, COUNT(*) AS n FROM bookings WHERE cancelled_at IS NULL GROUP BY m'),
    env.DB.prepare('SELECT substr(date, 1, 7) AS m, COUNT(*) AS n FROM guests WHERE cancelled_at IS NULL GROUP BY m'),
    env.DB.prepare('SELECT substr(date, 1, 7) AS m, SUM(count) AS n FROM gruppen WHERE cancelled_at IS NULL GROUP BY m'),
    env.DB.prepare("SELECT month AS m, MAX(at) AS at FROM exports WHERE month <> 'all' GROUP BY month"),
    env.DB.prepare("SELECT MAX(at) AS at FROM exports WHERE month = 'all'"),
  ]);
  const map = new Map();
  const add = (rows, k) => { for (const r of rows.results || []) { const x = map.get(r.m) || { month: r.m, meals: 0, guests: 0, groups: 0 }; x[k] += r.n || 0; map.set(r.m, x); } };
  add(b, 'meals'); add(g, 'guests'); add(gr, 'groups');
  const exp = new Map((ex.results || []).map((r) => [r.m, r.at]));
  const aktuell = heute().slice(0, 7);
  const rows = [...map.values()].sort((a, c) => c.month.localeCompare(a.month))
    .map((r) => ({ ...r, label: monatsname(r.month), current: r.month === aktuell, lastExport: exp.get(r.month) || null }));
  const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
  return json({ ok: true, rows, total: { meals: sum('meals'), guests: sum('guests'), groups: sum('groups'), lastExport: all.results[0]?.at || null } });
}

/** Zeitraum für einen Export: Monat 'JJJJ-MM' oder 'all'. */
async function zeitraum(env, key) {
  if (key === 'all') {
    const r = await env.DB.prepare(`SELECT MIN(d) AS d FROM (
      SELECT MIN(date) AS d FROM bookings WHERE cancelled_at IS NULL UNION ALL
      SELECT MIN(date) FROM guests WHERE cancelled_at IS NULL UNION ALL
      SELECT MIN(date) FROM gruppen WHERE cancelled_at IS NULL)`).first();
    return r && r.d ? { from: r.d, to: heute() } : null;
  }
  if (!/^\d{4}-\d{2}$/.test(String(key))) return null;
  const letzter = new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0)).getUTCDate();
  const to = `${key}-${String(letzter).padStart(2, '0')}`;
  return { from: `${key}-01`, to: to > heute() ? heute() : to };
}

// GET /api/admin/export-daten?key=JJJJ-MM|all  oder  ?from=&to=
// Liefert die Zeilen; das Excel baut der Browser. Jeder Abruf steht im Protokoll.
export async function exportDaten({ env, request, data }) {
  const u = new URL(request.url);
  let r;
  if (u.searchParams.get('key')) r = await zeitraum(env, u.searchParams.get('key'));
  else if (istDatum(u.searchParams.get('from')) && istDatum(u.searchParams.get('to'))) r = { from: u.searchParams.get('from'), to: u.searchParams.get('to') };
  if (!r) return json({ ok: true, empty: true, message: 'Im gewählten Zeitraum sind keine Buchungen gespeichert.' });
  if (r.from > r.to) return bad('Zeitraum ungültig.');
  const [m, g, gr] = await env.DB.batch([
    env.DB.prepare(`SELECT b.date, b.time, b.source, b.comment, b.punch_checked, e.id AS eid, e.staff_number, e.first_name, e.last_name, ${firmaSql} AS company
      FROM bookings b JOIN employees e ON e.id = b.employee_id LEFT JOIN companies c ON c.id = e.company_id
      WHERE b.cancelled_at IS NULL AND b.date BETWEEN ?1 AND ?2 ORDER BY b.date, b.time`).bind(r.from, r.to),
    env.DB.prepare(`SELECT g.date, g.time, g.paying_company, g.guest_name, g.reason, e.staff_number, e.first_name, e.last_name
      FROM guests g JOIN employees e ON e.id = g.host_employee_id
      WHERE g.cancelled_at IS NULL AND g.date BETWEEN ?1 AND ?2 ORDER BY g.date, g.time`).bind(r.from, r.to),
    env.DB.prepare(`SELECT g.date, g.time, g.paying_company, g.group_name, g.count, g.note, e.staff_number, e.first_name, e.last_name
      FROM gruppen g JOIN employees e ON e.id = g.host_employee_id
      WHERE g.cancelled_at IS NULL AND g.date BETWEEN ?1 AND ?2 ORDER BY g.date, g.time`).bind(r.from, r.to),
  ]);
  await protokoll(env, data.wer, 'export_downloaded', { from: r.from, to: r.to }).run();
  return json({ ok: true, from: r.from, to: r.to, meals: m.results || [], guests: g.results || [], groups: gr.results || [] });
}

// GET /api/admin/exports
export async function exporte({ env }) {
  const r = await env.DB.prepare('SELECT * FROM exports ORDER BY id DESC LIMIT 50').all();
  return json({ ok: true, rows: r.results || [] });
}

// POST /api/admin/exports { key, from, to, counts, how } – Monat als abgerechnet vermerken
export async function exportVermerken({ request, env, data }) {
  const b = await body(request);
  const key = String(b.key || '');
  if (key !== 'all' && !/^\d{4}-\d{2}$/.test(key)) return bad('Ungültiger Monat.');
  if (!istDatum(b.from) || !istDatum(b.to)) return bad('Ungültiger Zeitraum.');
  const c = b.counts || {};
  const counts = { bookings: Number(c.bookings) || 0, guests: Number(c.guests) || 0, groupMeals: Number(c.groupMeals) || 0 };
  const how = clean(b.how, 40) || 'heruntergeladen';
  await env.DB.batch([
    env.DB.prepare('INSERT INTO exports (at, month, period_from, period_to, how, counts, actor) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
      .bind(zeitstempel(), key, b.from, b.to, how, JSON.stringify(counts), data.wer),
    protokoll(env, data.wer, 'export_sent', { zeitraum: key === 'all' ? 'alle Daten' : monatsname(key), from: b.from, to: b.to, ...counts, how }),
  ]);
  return json({ ok: true });
}

// ---------- Buchungen ----------
// GET /api/admin/bookings?from&to&type&company&q
export async function buchungen({ env, request }) {
  const u = new URL(request.url);
  const from = istDatum(u.searchParams.get('from')) ? u.searchParams.get('from') : monatsanfang();
  const to = istDatum(u.searchParams.get('to')) ? u.searchParams.get('to') : heute();
  const type = ['meal', 'guest', 'group'].includes(u.searchParams.get('type')) ? u.searchParams.get('type') : 'all';
  const company = clean(u.searchParams.get('company'), 100);
  const q = clean(u.searchParams.get('q'), 60).toLowerCase();
  const person = "lower(e.first_name || ' ' || e.last_name || ' ' || e.last_name || ' ' || e.first_name || ' ' || COALESCE(e.staff_number, ''))";
  const filter = (alias, extra) => `${alias}.date BETWEEN ?1 AND ?2 AND (?3 = '' OR e.company_id = ?3)
    AND (?4 = '' OR instr(${person}${extra ? ` || ' ' || lower(${extra})` : ''}, ?4) > 0)`;
  const teile = [];
  if (type === 'all' || type === 'meal') teile.push(env.DB.prepare(`SELECT 'meal' AS kind, b.id, b.date, b.time, e.staff_number, e.first_name, e.last_name,
      ${firmaSql} AS company, b.punch_checked, b.source, b.comment, b.created_by, b.cancelled_at, b.cancelled_by, b.cancel_comment
      FROM bookings b JOIN employees e ON e.id = b.employee_id LEFT JOIN companies c ON c.id = e.company_id
      WHERE ${filter('b')} ORDER BY b.date DESC, b.time DESC LIMIT 2000`).bind(from, to, company, q));
  if (type === 'all' || type === 'guest') teile.push(env.DB.prepare(`SELECT 'guest' AS kind, g.id, g.date, g.time, e.staff_number, e.first_name, e.last_name,
      ${firmaSql} AS company, g.guest_name, g.paying_company, g.reason, g.source, g.cancelled_at, g.cancelled_by, g.cancel_comment
      FROM guests g JOIN employees e ON e.id = g.host_employee_id LEFT JOIN companies c ON c.id = e.company_id
      WHERE ${filter('g', 'g.guest_name')} ORDER BY g.date DESC, g.time DESC LIMIT 2000`).bind(from, to, company, q));
  if (type === 'all' || type === 'group') teile.push(env.DB.prepare(`SELECT 'group' AS kind, g.id, g.date, g.time, e.staff_number, e.first_name, e.last_name,
      ${firmaSql} AS company, g.group_name, g.count, g.note, g.paying_company, g.source, g.cancelled_at, g.cancelled_by, g.cancel_comment
      FROM gruppen g JOIN employees e ON e.id = g.host_employee_id LEFT JOIN companies c ON c.id = e.company_id
      WHERE ${filter('g', "g.group_name || ' ' || COALESCE(g.note, '')")} ORDER BY g.date DESC, g.time DESC LIMIT 2000`).bind(from, to, company, q));
  const erg = await env.DB.batch(teile);
  const rows = erg.flatMap((r) => r.results || []);
  rows.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time) || b.id - a.id);
  return json({ ok: true, from, to, rows: rows.slice(0, 2000), truncated: rows.length > 2000 });
}

// GET /api/admin/offline-rejected?from&to
export async function offlineAbgelehnt({ env, request }) {
  const u = new URL(request.url);
  const from = istDatum(u.searchParams.get('from')) ? u.searchParams.get('from') : monatsanfang();
  const to = istDatum(u.searchParams.get('to')) ? u.searchParams.get('to') : heute();
  return json({ ok: true, rows: await offline.abgelehnte(env, from, to) });
}

// POST /api/admin/bookings { employeeId, date, time, comment } – Essen nachtragen
export async function nachtragen({ request, env, data }) {
  const b = await body(request);
  const kommentar = clean(b.comment, 200);
  if (!kommentar) return bad('Bitte einen Kommentar angeben.');
  if (!istDatum(b.date) || b.date > heute()) return bad('Ungültiges Datum.');
  const zeit = /^\d{2}:\d{2}$/.test(b.time || '') ? b.time : '12:00';
  const e = await env.DB.prepare('SELECT * FROM employees WHERE id = ?1').bind(String(b.employeeId || '')).first();
  if (!e) return bad('Mitarbeiter nicht gefunden.');
  if (await hatGebucht(env, e.id, b.date)) return bad('Für diesen Tag ist schon ein Essen gebucht.');
  try {
    await env.DB.batch([
      essenEintragen(env, e.id, b.date, zeit, null, 'admin', kommentar, data.wer),
      protokoll(env, data.wer, 'booking_added', { nr: e.staff_number, name: `${e.first_name} ${e.last_name}`, date: b.date, time: zeit, comment: kommentar }),
    ]);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return bad('Für diesen Tag ist schon ein Essen gebucht.');
    throw err;
  }
  return json({ ok: true });
}

const TABELLEN = { bookings: ['bookings', 'booking_cancelled'], guests: ['guests', 'guest_cancelled'], groups: ['gruppen', 'group_cancelled'] };

// POST /api/admin/(bookings|guests|groups)/:id/cancel { comment }
export async function stornieren({ request, env, data, params }) {
  const [tabelle, aktion] = TABELLEN[params.art] || [];
  if (!tabelle) return bad('Unbekannte Art.');
  const b = await body(request);
  const kommentar = clean(b.comment, 200);
  if (!kommentar) return bad('Bitte einen Kommentar angeben.');
  const id = Number(params.id);
  const row = await env.DB.prepare(`SELECT id, date, cancelled_at FROM ${tabelle} WHERE id = ?1`).bind(id).first();
  if (!row) return bad('Eintrag nicht gefunden.');
  if (row.cancelled_at) return bad('Bereits storniert.');
  await env.DB.batch([
    env.DB.prepare(`UPDATE ${tabelle} SET cancelled_at = ?1, cancelled_by = ?2, cancel_comment = ?3 WHERE id = ?4 AND cancelled_at IS NULL`)
      .bind(zeitstempel(), data.wer, kommentar, id),
    protokoll(env, data.wer, aktion, { id, date: row.date, comment: kommentar }),
  ]);
  return json({ ok: true });
}

// ---------- Einstellungen ----------
async function kioskSchluessel(env, wer) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'kiosk_key'").first();
  if (r && r.value) return r.value;
  const key = zufall(24);
  await env.DB.prepare(`INSERT INTO settings (key, value, geaendert_von, geaendert_am) VALUES ('kiosk_key', ?1, ?2, ?3)
    ON CONFLICT(key) DO NOTHING`).bind(key, wer, zeitstempel()).run();
  return (await env.DB.prepare("SELECT value FROM settings WHERE key = 'kiosk_key'").first()).value;
}

// GET /api/admin/settings
export async function einstellungenLesen({ env, request, data }) {
  const s = await einstellungen(env);
  const out = {
    send_day: s.send_day, retention_months: s.retention_months, sounds_enabled: s.sounds_enabled,
    paying_companies: s.paying_companies, reasons: s.reasons, employee_source: s.employee_source, punch_check: s.punch_check,
    gastromatic_configured: gastromatic.eingerichtet(env),
  };
  // Der Freischalt-Link ist ein Zugangsschlüssel: nur für Adressen mit Schreibrecht
  if (data.darfSchreiben) out.kiosk_url = `${new URL(request.url).origin}/kiosk/#freischalten=${await kioskSchluessel(env, data.wer)}`;
  return json({ ok: true, settings: out });
}

// PUT /api/admin/settings
export async function einstellungenSpeichern({ request, env, data }) {
  const b = await body(request);
  const st = [];
  const geaendert = [];
  if (b.send_day !== undefined) {
    const d = Number(b.send_day);
    if (!Number.isInteger(d) || d < 1 || d > 28) return bad('Der Tag muss zwischen 1 und 28 liegen.');
    st.push(einstellungSetzen(env, 'send_day', String(d), data.wer)); geaendert.push('send_day');
  }
  if (b.retention_months !== undefined) {
    const m = Number(b.retention_months);
    if (!Number.isInteger(m) || m < 1 || m > 120) return bad('Löschfrist: 1 bis 120 Monate.');
    st.push(einstellungSetzen(env, 'retention_months', String(m), data.wer), einstellungSetzen(env, 'last_cleanup', '', data.wer)); geaendert.push('retention_months');
  }
  if (b.sounds_enabled !== undefined) { st.push(einstellungSetzen(env, 'sounds_enabled', b.sounds_enabled === '0' ? '0' : '1', data.wer)); geaendert.push('sounds_enabled'); }
  if (b.punch_check !== undefined) { st.push(einstellungSetzen(env, 'punch_check', b.punch_check === '1' ? '1' : '0', data.wer)); geaendert.push('punch_check'); }
  if (b.employee_source !== undefined) {
    if (!['datei', 'gastromatic'].includes(b.employee_source)) return bad('Unbekannte Quelle.');
    st.push(einstellungSetzen(env, 'employee_source', b.employee_source, data.wer)); geaendert.push('employee_source');
  }
  for (const k of ['paying_companies', 'reasons']) {
    if (b[k] === undefined) continue;
    if (!Array.isArray(b[k])) return bad('Liste erwartet.');
    let list = [...new Set(b[k].map((x) => clean(x, 120)).filter(Boolean))].slice(0, 50);
    if (k === 'reasons') list = list.filter((x) => x.toLowerCase() !== 'sonstiges');
    st.push(einstellungSetzen(env, k, list, data.wer)); geaendert.push(k);
  }
  if (!st.length) return json({ ok: true });
  st.push(protokoll(env, data.wer, 'settings_changed', { keys: geaendert, ...(b.employee_source ? { quelle: b.employee_source } : {}) }));
  await env.DB.batch(st);
  return json({ ok: true });
}

// POST /api/admin/kiosk-link – neuen Freischalt-Link erzeugen (alle Tablets müssen neu freigeschaltet werden)
export async function kioskLinkNeu({ request, env, data }) {
  await env.DB.batch([
    einstellungSetzen(env, 'kiosk_key', zufall(24), data.wer),
    protokoll(env, data.wer, 'kiosk_key_rotated', null),
  ]);
  return einstellungenLesen({ env, request, data });
}

// ---------- Datenschutzhinweise ----------
async function standardText(env, request) {
  const res = await env.ASSETS.fetch(new Request(new URL('/shared/privacy-default.txt', request.url)));
  return res.ok ? res.text() : '';
}
// GET /api/privacy (öffentlich)
export async function datenschutz({ env, request }) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'privacy_text'").first();
  if (r && r.value) return json({ ok: true, text: r.value, custom: true });
  return json({ ok: true, text: await standardText(env, request), custom: false });
}
// PUT /api/admin/privacy
export async function datenschutzSpeichern({ request, env, data }) {
  const b = await body(request);
  const t = String(b.text ?? '').replace(/\r\n?/g, '\n');
  if (!t.trim()) return bad('Der Text darf nicht leer sein.');
  if (t.length > 20000) return bad('Der Text ist zu lang (max. 20000 Zeichen).');
  await env.DB.batch([einstellungSetzen(env, 'privacy_text', t, data.wer), protokoll(env, data.wer, 'privacy_changed', { length: t.length })]);
  return json({ ok: true });
}
// DELETE /api/admin/privacy
export async function datenschutzZuruecksetzen({ env, data }) {
  await env.DB.batch([einstellungSetzen(env, 'privacy_text', '', data.wer), protokoll(env, data.wer, 'privacy_reset', null)]);
  return json({ ok: true });
}

// ---------- Protokoll ----------
// GET /api/admin/audit
export async function protokollLesen({ env }) {
  const r = await env.DB.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 500').all();
  return json({ ok: true, rows: r.results || [] });
}

// POST /api/admin/reset-bookings { confirm: 'LÖSCHEN' } – z. B. Testdaten vor dem Start entfernen
export async function buchungenLoeschen({ request, env, data }) {
  const b = await body(request);
  if (String(b.confirm || '').trim().toUpperCase() !== 'LÖSCHEN') return bad('Bitte zur Bestätigung LÖSCHEN eintippen.');
  const z = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM bookings) AS essen, (SELECT COUNT(*) FROM guests) AS gaeste,
    (SELECT COUNT(*) FROM gruppen) AS gruppen, (SELECT COUNT(*) FROM exports) AS exporte`).first();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM bookings'), env.DB.prepare('DELETE FROM guests'), env.DB.prepare('DELETE FROM gruppen'),
    env.DB.prepare('DELETE FROM exports'), env.DB.prepare('DELETE FROM offline_entries'),
    env.DB.prepare('DELETE FROM employees WHERE deleted = 1'),
    protokoll(env, data.wer, 'bookings_reset', z),
  ]);
  return json({ ok: true, ...z });
}

// ---------- Löschfrist (nächtlich) ----------
export async function aufraeumen(env) {
  const s = await einstellungen(env);
  const t = heute();
  const monate = Math.max(1, Number(s.retention_months) || 12);
  const grenze = plusMonate(t, -monate);
  const db = env.DB;
  const r = await db.batch([
    db.prepare('DELETE FROM bookings WHERE date < ?1').bind(grenze),
    db.prepare('DELETE FROM guests WHERE date < ?1').bind(grenze),
    db.prepare('DELETE FROM gruppen WHERE date < ?1').bind(grenze),
    db.prepare('DELETE FROM offline_entries WHERE substr(received_at, 1, 10) < ?1').bind(grenze),
    db.prepare('DELETE FROM exports WHERE substr(at, 1, 10) < ?1').bind(grenze),
    db.prepare('DELETE FROM audit_log WHERE substr(at, 1, 10) < ?1').bind(grenze),
    db.prepare('DELETE FROM gast_sitzungen WHERE ablauf < ?1').bind(Date.now()),
    // Gesperrte oder gelöschte Personen ohne Buchungen ganz entfernen
    db.prepare(`DELETE FROM employees WHERE (is_active = 0 OR deleted = 1)
      AND id NOT IN (SELECT employee_id FROM bookings) AND id NOT IN (SELECT host_employee_id FROM guests)
      AND id NOT IN (SELECT host_employee_id FROM gruppen)`),
    db.prepare('DELETE FROM companies WHERE id NOT IN (SELECT company_id FROM employees WHERE company_id IS NOT NULL)'),
  ]);
  const geloescht = r.slice(0, 3).reduce((n, x) => n + (x.meta?.changes || 0), 0);
  await db.batch([
    einstellungSetzen(env, 'last_cleanup', t, 'system'),
    ...(geloescht ? [protokoll(env, 'system', 'cleanup', { removed: geloescht, before: grenze })] : []),
  ]);
  return { geloescht, grenze };
}

