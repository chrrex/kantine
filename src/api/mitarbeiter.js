// Mitarbeiterliste: Datei-Import (Vorschau und Übernehmen), Person hinzufügen/löschen, Liste.
// Die Datei liest der Browser; hierher kommen nur die Zeilen. PINs werden sofort als HMAC gespeichert
// und nie im Klartext abgelegt oder protokolliert.
import { json, bad, body, clean, zufall, zeitstempel, pinHash, pinGueltig, einstellungen, einstellungSetzen, protokoll } from './_lib.js';

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
const schluessel = (r) => (r.staff_number ? `nr:${r.staff_number}` : `name:${norm(r.last_name)}|${norm(r.first_name)}|${norm(r.company)}`);
const MAX_ZEILEN = 3000;

// GET /api/admin/companies  (?aktiv=1: nur Gesellschaften mit aktiven Mitarbeitenden, z. B. für „Person hinzufügen“)
export async function gesellschaften({ env, request }) {
  const nurAktiv = new URL(request.url).searchParams.get('aktiv') === '1';
  const r = await env.DB.prepare(`SELECT id, name FROM companies c
    WHERE ?1 = 0 OR EXISTS (SELECT 1 FROM employees e WHERE e.company_id = c.id AND e.is_active = 1 AND e.deleted = 0)
    ORDER BY name`).bind(nurAktiv ? 1 : 0).all();
  return json({ ok: true, rows: r.results || [] });
}

// GET /api/admin/employees?q=
export async function liste({ env, request }) {
  const q = clean(new URL(request.url).searchParams.get('q'), 60).toLowerCase();
  const r = await env.DB.prepare(`SELECT e.id, e.staff_number, e.first_name, e.last_name, e.is_active, e.quelle,
      (e.pin_hash IS NOT NULL) AS has_pin, COALESCE(c.name, 'Ohne Gesellschaft') AS company
    FROM employees e LEFT JOIN companies c ON c.id = e.company_id
    WHERE e.deleted = 0 AND (?1 = '' OR instr(lower(e.first_name || ' ' || e.last_name || ' ' || e.last_name || ' ' || e.first_name || ' ' || COALESCE(e.staff_number, '')), ?1) > 0)
    ORDER BY e.is_active DESC, e.last_name, e.first_name LIMIT 1000`).bind(q).all();
  return json({ ok: true, rows: (r.results || []).map((x) => ({ ...x, has_pin: !!x.has_pin })) });
}

/** Zeilen aus dem Browser prüfen (wie die iPad-Version). */
function pruefen(records) {
  const errors = []; const warnings = []; const list = [];
  for (const raw of records) {
    const rec = {
      staff_number: clean(raw.staff_number, 30).replace(/\.0$/, ''),
      first_name: clean(raw.first_name, 60), last_name: clean(raw.last_name, 60),
      company: clean(raw.company, 80) || 'Ohne Gesellschaft',
      pin: String(raw.pin ?? '').replace(/\s/g, '').replace(/\.0$/, ''),
      active: raw.active !== false, line: Number(raw.line) || 0,
    };
    if (!rec.last_name && !rec.first_name && !rec.pin) continue;
    if (!rec.last_name) { errors.push(`Zeile ${rec.line}: Nachname fehlt.`); continue; }
    if (rec.pin && !/^\d{3,10}$/.test(rec.pin)) { errors.push(`Zeile ${rec.line} (${rec.first_name} ${rec.last_name}): PIN ist ungültig – nur Ziffern, 3 bis 10 Stellen.`); continue; }
    if (!rec.pin && rec.active) warnings.push(`Zeile ${rec.line} (${rec.first_name} ${rec.last_name}): keine PIN – kann am Tablet nicht buchen.`);
    list.push(rec);
  }
  if (!list.length) errors.push('Die Datei enthält keine Mitarbeitenden.');
  const seenKey = new Map(); const seenPin = new Map();
  for (const r of list) {
    const k = schluessel(r);
    if (seenKey.has(k)) errors.push(`Zeile ${r.line}: ${r.staff_number ? `Personalnummer ${r.staff_number}` : `${r.first_name} ${r.last_name}`} kommt doppelt vor (auch Zeile ${seenKey.get(k)}).`);
    else seenKey.set(k, r.line);
    if (r.pin && r.active) {
      // Die Meldung nennt bewusst nicht die PIN selbst
      if (seenPin.has(r.pin)) errors.push(`Zeile ${r.line}: PIN von ${r.first_name} ${r.last_name} ist identisch mit Zeile ${seenPin.get(r.pin)}. Jede PIN darf nur einmal vergeben sein.`);
      else seenPin.set(r.pin, r.line);
    }
  }
  return { errors, warnings, list };
}

// POST /api/admin/import { records, file, columns, apply }
export async function importieren({ request, env, data }) {
  const b = await body(request);
  const s = await einstellungen(env);
  if (s.employee_source !== 'datei') return bad('Die Mitarbeiterliste kommt derzeit aus Gastromatic. Für den Datei-Import erst die Quelle auf „Datei“ umstellen.');
  const records = Array.isArray(b.records) ? b.records : [];
  if (records.length > MAX_ZEILEN) return bad(`Die Datei hat mehr als ${MAX_ZEILEN} Zeilen.`);
  const { errors, warnings, list } = pruefen(records);
  const columns = Array.isArray(b.columns) ? b.columns.map((c) => clean(c, 30)) : [];
  if (!columns.includes('staff_number') && list.length) warnings.push('Keine Spalte „Personalnummer“ gefunden – Personen werden über Name und Gesellschaft zugeordnet.');

  const vorhanden = (await env.DB.prepare('SELECT id, schluessel, is_active FROM employees WHERE deleted = 0').all()).results || [];
  const nachKey = new Map(vorhanden.filter((e) => e.schluessel).map((e) => [e.schluessel, e]));
  const neu = new Set(list.map(schluessel));
  const summary = {
    total: list.length,
    active: list.filter((r) => r.active).length,
    withPin: list.filter((r) => r.pin && r.active).length,
    added: list.filter((r) => !nachKey.has(schluessel(r))).length,
    deactivated: vorhanden.filter((e) => e.is_active && !neu.has(e.schluessel)).length,
    companies: [...new Set(list.map((r) => r.company))].sort((a, c) => a.localeCompare(c, 'de')),
    columns,
  };
  if (!b.apply || errors.length) return json({ ok: errors.length === 0, errors, warnings, summary, applied: false });

  // Übernehmen: neue Liste ersetzt die alte; wer fehlt, wird gesperrt (Buchungen bleiben erhalten)
  const firmen = new Map(((await env.DB.prepare('SELECT id, name FROM companies').all()).results || []).map((c) => [c.name, c.id]));
  const neueFirmen = [];
  for (const name of summary.companies) if (!firmen.has(name)) { const id = `c-${zufall(6)}`; firmen.set(name, id); neueFirmen.push({ id, name }); }
  const rows = [];
  for (const r of list) {
    const k = schluessel(r);
    const alt = nachKey.get(k);
    rows.push({
      id: alt ? alt.id : `e-${zufall(8)}`, k, nr: r.staff_number, vn: r.first_name, nn: r.last_name, firma: firmen.get(r.company),
      aktiv: r.active ? 1 : 0, pin: r.pin && r.active ? await pinHash(env, r.pin) : null, len: r.pin && r.active ? r.pin.length : null,
    });
  }
  const t = zeitstempel();
  const datei = clean(b.file, 120);
  const db = env.DB;
  await db.batch([
    db.prepare(`INSERT INTO companies (id, name) SELECT json_extract(value, '$.id'), json_extract(value, '$.name') FROM json_each(?1) WHERE true
      ON CONFLICT(id) DO NOTHING`).bind(JSON.stringify(neueFirmen)),
    db.prepare(`UPDATE employees SET is_active = 0, pin_hash = NULL, geaendert_von = ?2, geaendert_am = ?3
      WHERE is_active = 1 AND id NOT IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(rows.map((r) => r.id)), data.wer, t),
    db.prepare(`INSERT INTO employees (id, schluessel, quelle, gastromatic_id, staff_number, first_name, last_name, company_id, pin_hash, pin_len, is_active, deleted, geaendert_von, geaendert_am)
      SELECT json_extract(value, '$.id'), json_extract(value, '$.k'), 'datei', NULL, json_extract(value, '$.nr'), json_extract(value, '$.vn'),
        json_extract(value, '$.nn'), json_extract(value, '$.firma'), json_extract(value, '$.pin'), json_extract(value, '$.len'), json_extract(value, '$.aktiv'), 0, ?2, ?3
      FROM json_each(?1) WHERE true
      ON CONFLICT(id) DO UPDATE SET schluessel = excluded.schluessel, quelle = 'datei', staff_number = excluded.staff_number,
        first_name = excluded.first_name, last_name = excluded.last_name, company_id = excluded.company_id, pin_hash = excluded.pin_hash, pin_len = excluded.pin_len,
        is_active = excluded.is_active, deleted = 0, geaendert_von = excluded.geaendert_von, geaendert_am = excluded.geaendert_am`)
      .bind(JSON.stringify(rows), data.wer, t),
    // Gesellschaften, zu denen niemand mehr gehört, entfernen
    db.prepare('DELETE FROM companies WHERE id NOT IN (SELECT company_id FROM employees WHERE company_id IS NOT NULL)'),
    einstellungSetzen(env, 'last_import_at', t, data.wer),
    einstellungSetzen(env, 'last_import_file', datei, data.wer),
    protokoll(env, data.wer, 'employees_imported', { file: datei, total: summary.total, active: summary.active, added: summary.added, deactivated: summary.deactivated }),
  ]);
  return json({ ok: true, errors, warnings, summary, applied: true });
}

// POST /api/admin/employees { first_name, last_name, staff_number, company, pin }
export async function hinzufuegen({ request, env, data }) {
  const b = await body(request);
  const r = {
    staff_number: clean(b.staff_number, 30), first_name: clean(b.first_name, 60), last_name: clean(b.last_name, 60),
    company: clean(b.company, 80) || 'Ohne Gesellschaft', pin: String(b.pin ?? '').replace(/\s/g, ''),
  };
  if (!r.last_name) return bad('Bitte einen Nachnamen eingeben.');
  if (!r.first_name) return bad('Bitte einen Vornamen eingeben.');
  if (!pinGueltig(r.pin) || r.pin.length > 10) return bad('Die PIN braucht 3 bis 10 Ziffern.');
  const k = schluessel(r);
  const e = await env.DB.prepare('SELECT * FROM employees WHERE schluessel = ?1 ORDER BY deleted ASC, is_active DESC LIMIT 1').bind(k).first();
  if (e && e.is_active && !e.deleted) return bad(r.staff_number ? `Personalnummer ${r.staff_number} ist schon vergeben (${e.first_name} ${e.last_name}).` : `${r.first_name} ${r.last_name} ist schon in der Liste.`);
  const h = await pinHash(env, r.pin);
  const clash = await env.DB.prepare('SELECT first_name, last_name FROM employees WHERE pin_hash = ?1 AND is_active = 1 AND deleted = 0 AND id <> ?2')
    .bind(h, e ? e.id : '').first();
  if (clash) return bad(`Diese PIN ist schon an ${clash.first_name} ${clash.last_name} vergeben. Jede PIN darf nur einmal vorkommen.`);
  // Nur Gesellschaften, die es in der aktuellen Mitarbeiterliste gibt
  const firma = await env.DB.prepare('SELECT id, name FROM companies WHERE lower(name) = lower(?1)').bind(r.company).first();
  if (!firma) return bad('Bitte eine Gesellschaft aus der Liste auswählen.');
  const st = [];
  const id = e ? e.id : `e-${zufall(8)}`;
  const t = zeitstempel();
  st.push(env.DB.prepare(`INSERT INTO employees (id, schluessel, quelle, staff_number, first_name, last_name, company_id, pin_hash, pin_len, is_active, deleted, geaendert_von, geaendert_am)
    VALUES (?1, ?2, 'manuell', ?3, ?4, ?5, ?6, ?7, ?10, 1, 0, ?8, ?9)
    ON CONFLICT(id) DO UPDATE SET staff_number = excluded.staff_number, first_name = excluded.first_name, last_name = excluded.last_name,
      company_id = excluded.company_id, pin_hash = excluded.pin_hash, pin_len = excluded.pin_len, is_active = 1, deleted = 0,
      geaendert_von = excluded.geaendert_von, geaendert_am = excluded.geaendert_am`)
    .bind(id, k, r.staff_number, r.first_name, r.last_name, firma.id, h, data.wer, t, r.pin.length));
  st.push(protokoll(env, data.wer, 'employee_added', { name: `${r.first_name} ${r.last_name}`, nr: r.staff_number, company: firma.name, wieder_aktiviert: e ? true : undefined }));
  await env.DB.batch(st);
  return json({ ok: true, name: `${r.first_name} ${r.last_name}`, revived: !!e });
}

// DELETE /api/admin/employees/:id
export async function loeschen({ env, data, params }) {
  const e = await env.DB.prepare('SELECT * FROM employees WHERE id = ?1').bind(params.id).first();
  if (!e) return bad('Person nicht gefunden.');
  const used = await env.DB.prepare(`SELECT EXISTS(SELECT 1 FROM bookings WHERE employee_id = ?1)
    OR EXISTS(SELECT 1 FROM guests WHERE host_employee_id = ?1) OR EXISTS(SELECT 1 FROM gruppen WHERE host_employee_id = ?1) AS u`).bind(e.id).first();
  const t = zeitstempel();
  await env.DB.batch([
    used.u
      ? env.DB.prepare('UPDATE employees SET is_active = 0, pin_hash = NULL, deleted = 1, geaendert_von = ?2, geaendert_am = ?3 WHERE id = ?1').bind(e.id, data.wer, t)
      : env.DB.prepare('DELETE FROM employees WHERE id = ?1').bind(e.id),
    protokoll(env, data.wer, 'employee_deleted', { name: `${e.first_name} ${e.last_name}`, nr: e.staff_number, buchungen_bleiben: used.u ? true : undefined }),
  ]);
  return json({ ok: true, keptForBookings: !!used.u });
}
