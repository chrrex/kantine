// Kantinen-Tablet: Freischaltung, PIN prüfen, Essen buchen, Gäste und Gruppen eintragen.
import { json, bad, fail, body, jetzt, clean, zufall, sha256, pinHash, pinGueltig, gleich, einstellungen, protokoll, zeitstempel } from './_lib.js';
import { TABLET_COOKIE, tabletWert } from './_middleware.js';
import * as gastromatic from './gastromatic.js';
import * as offline from './offline.js';
import { abrechnungFaellig } from './admin.js';

const MAX_FEHLER = 5;
const SPERRE_MS = 60 * 1000;
const SITZUNG_MS = 10 * 60 * 1000;

// ---------- Freischaltung ----------
// POST /api/kiosk/activate { key } – der Schlüssel kommt aus dem Freischalt-Link (#freischalten=…)
export async function aktivieren({ request, env }) {
  if (!env.APP_SECRET) return bad('APP_SECRET fehlt.', 500);
  const b = await body(request);
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'kiosk_key'").first();
  if (!row || !row.value || !gleich(String(b.key || ''), row.value)) {
    await new Promise((r) => setTimeout(r, 800)); // Durchprobieren bremsen
    return bad('Der Freischalt-Link ist ungültig oder wurde ersetzt. Bitte den aktuellen Link aus der Verwaltung öffnen.', 403);
  }
  const wert = await tabletWert(env, row.value);
  await protokoll(env, 'Tablet', 'kiosk_activated', null).run();
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'Set-Cookie': `${TABLET_COOKIE}=${wert}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${400 * 24 * 3600}`,
    },
  });
}

// ---------- Prüfungen ----------
async function gesperrtSekunden(env) {
  const r = await env.DB.prepare("SELECT bis FROM sperren WHERE schluessel = 'tablet'").first();
  return r && r.bis > Date.now() ? Math.ceil((r.bis - Date.now()) / 1000) : 0;
}
function fehlerZaehlen(env) {
  return env.DB.prepare(`INSERT INTO sperren (schluessel, fehler, bis) VALUES ('tablet', 1, 0)
    ON CONFLICT(schluessel) DO UPDATE SET
      bis = CASE WHEN fehler + 1 >= ?1 THEN ?2 ELSE bis END,
      fehler = CASE WHEN fehler + 1 >= ?1 THEN 0 ELSE fehler + 1 END`).bind(MAX_FEHLER, Date.now() + SPERRE_MS).run();
}
const fehlerZuruecksetzen = (env) => env.DB.prepare("UPDATE sperren SET fehler = 0 WHERE schluessel = 'tablet' AND fehler > 0").run();

export async function personZumPin(env, pin) {
  if (!pinGueltig(pin)) return null;
  // Gleiche Person in mehreren Gesellschaften mit gleichem PIN: aktiver Eintrag mit kleinster Personalnummer gewinnt
  return env.DB.prepare(`SELECT * FROM employees WHERE pin_hash = ?1 AND deleted = 0
    ORDER BY is_active DESC, staff_number ASC LIMIT 1`).bind(await pinHash(env, pin)).first();
}

export function aktivAm(e, datum) {
  if (!e.is_active) return false;
  if (e.deactivation_date && e.deactivation_date <= datum) return false;
  if (e.leave_date && e.leave_date < datum) return false;
  return true;
}

export async function hatGebucht(env, id, datum) {
  return !!(await env.DB.prepare('SELECT 1 AS x FROM bookings WHERE employee_id = ?1 AND date = ?2 AND cancelled_at IS NULL').bind(id, datum).first());
}

/** Stempelprüfung: true/false/null (nicht erreichbar) oder undefined (nicht eingeschaltet). */
export async function stempel(env, s, person, datum) {
  if (s.employee_source !== 'gastromatic' || s.punch_check !== '1' || !gastromatic.eingerichtet(env) || !person.gastromatic_id) return undefined;
  return gastromatic.warEingestempelt(env, person.gastromatic_id, datum);
}
const geprueftWert = (p) => (p === undefined ? null : p === true ? 1 : 0);

async function pinPruefen(env, pin, nochNichtGebucht) {
  const warten = await gesperrtSekunden(env);
  if (warten) return fail('locked', { seconds: warten });
  const { date } = jetzt();
  const person = await personZumPin(env, pin);
  if (!person) { await fehlerZaehlen(env); return fail('pin_unknown'); }
  await fehlerZuruecksetzen(env);
  if (!aktivAm(person, date)) return fail('inactive');
  const schonGebucht = await hatGebucht(env, person.id, date);
  if (nochNichtGebucht && schonGebucht) return fail('already_booked', { firstName: person.first_name });
  const s = await einstellungen(env);
  const p = await stempel(env, s, person, date);
  if (p === false) return fail('not_punched', { firstName: person.first_name });
  return { ok: true, person, schonGebucht, geprueft: geprueftWert(p), s };
}

function essenEintragen(env, id, datum, zeit, geprueft, quelle = 'kiosk', kommentar = null, von = 'Tablet') {
  return env.DB.prepare(`INSERT INTO bookings (employee_id, date, time, punch_checked, source, comment, created_at, created_by)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`).bind(id, datum, zeit, geprueft, quelle, kommentar, zeitstempel(), von);
}
export { essenEintragen };

// ---------- Endpunkte ----------
// GET /api/kiosk/config
export async function config({ env }) {
  const s = await einstellungen(env);
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM employees WHERE is_active = 1 AND pin_hash IS NOT NULL AND deleted = 0').first();
  // Haben alle PINs dieselbe Länge, bucht das Tablet ohne grünen Haken, sobald die letzte Ziffer getippt ist
  const l = await env.DB.prepare(`SELECT COUNT(DISTINCT pin_len) AS arten, MAX(pin_len) AS len, SUM(pin_len IS NULL) AS offen
    FROM employees WHERE is_active = 1 AND pin_hash IS NOT NULL AND deleted = 0`).first();
  return json({
    ok: true,
    sounds: s.sounds_enabled !== '0',
    groups: true,
    employees: n ? n.n : 0,
    pinLength: l && l.arten === 1 && !l.offen ? l.len : null,
    exportDue: (await abrechnungFaellig(env, s)).due,
    offlineKey: await offline.oeffentlicherSchluessel(env),
    offlineMaxAgeDays: offline.MAX_TAGE,
  });
}

// GET /api/kiosk/ping
export const ping = () => json({ ok: true });

// POST /api/kiosk/meal { pin }
export async function essen({ request, env }) {
  const b = await body(request);
  const c = await pinPruefen(env, b.pin, true);
  if (!c.ok) return json(c);
  const { date, time } = jetzt();
  try {
    await essenEintragen(env, c.person.id, date, time, c.geprueft).run();
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) return json(fail('already_booked', { firstName: c.person.first_name }));
    throw e;
  }
  return json({ ok: true, firstName: c.person.first_name, time, punchChecked: c.geprueft !== 0 });
}

// POST /api/kiosk/guest/start { pin } – auch für Gruppen
export async function gastStart({ request, env }) {
  const b = await body(request);
  const c = await pinPruefen(env, b.pin, false);
  if (!c.ok) return json(c);
  const token = zufall(24);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM gast_sitzungen WHERE ablauf < ?1').bind(Date.now()),
    env.DB.prepare('INSERT INTO gast_sitzungen (token_hash, employee_id, punch_checked, ablauf) VALUES (?1, ?2, ?3, ?4)')
      .bind(await sha256(token), c.person.id, c.geprueft, Date.now() + SITZUNG_MS),
  ]);
  return json({
    ok: true, token,
    host: { firstName: c.person.first_name, lastName: c.person.last_name },
    alreadyBooked: c.schonGebucht,
    payingCompanies: c.s.paying_companies,
    reasons: c.s.reasons,
  });
}

async function sitzung(env, token) {
  if (!/^[0-9a-f]{48}$/.test(String(token || ''))) return null;
  const h = await sha256(token);
  const s = await env.DB.prepare('SELECT * FROM gast_sitzungen WHERE token_hash = ?1 AND ablauf > ?2').bind(h, Date.now()).first();
  return s ? { ...s, h } : null;
}

// POST /api/kiosk/guest/complete
export async function gastFertig({ request, env }) {
  const b = await body(request);
  const sz = await sitzung(env, b.token);
  if (!sz) return json(fail('session_expired'));
  const s = await einstellungen(env);
  const firma = clean(b.payingCompany);
  if (!s.paying_companies.includes(firma)) return json(fail('invalid', { field: 'payingCompany' }));
  let grund = clean(b.reason);
  if (grund === 'Sonstiges') { grund = clean(b.reasonOther, 200); if (!grund) return json(fail('invalid', { field: 'reasonOther' })); }
  else if (!s.reasons.includes(grund)) return json(fail('invalid', { field: 'reason' }));
  const namen = (Array.isArray(b.guests) ? b.guests : []).map((g) => clean(g)).filter(Boolean);
  if (!namen.length || namen.length > 30) return json(fail('invalid', { field: 'guests' }));

  const { date, time } = jetzt();
  const person = await env.DB.prepare('SELECT id, first_name FROM employees WHERE id = ?1').bind(sz.employee_id).first();
  if (!person) return json(fail('session_expired'));
  const jetztTs = zeitstempel();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM gast_sitzungen WHERE token_hash = ?1').bind(sz.h),
    ...namen.map((n) => env.DB.prepare(`INSERT INTO guests (host_employee_id, date, time, paying_company, guest_name, reason, source, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'kiosk', ?7)`).bind(person.id, date, time, firma, n, grund, jetztTs)),
  ]);
  let selbst = false;
  if (b.includeSelf && !(await hatGebucht(env, person.id, date))) {
    try { await essenEintragen(env, person.id, date, time, sz.punch_checked).run(); selbst = true; } catch { /* gleichzeitig gebucht */ }
  }
  return json({ ok: true, firstName: person.first_name, guestCount: namen.length, selfBooked: selbst, payingCompany: firma, reason: grund, guests: namen });
}

// POST /api/kiosk/group/complete
export async function gruppeFertig({ request, env }) {
  const b = await body(request);
  const sz = await sitzung(env, b.token);
  if (!sz) return json(fail('session_expired'));
  const s = await einstellungen(env);
  const firma = clean(b.payingCompany);
  if (!s.paying_companies.includes(firma)) return json(fail('invalid', { field: 'payingCompany' }));
  const name = clean(b.groupName, 120);
  const anzahl = Number(b.count);
  if (!name || !Number.isInteger(anzahl) || anzahl < 1 || anzahl > 500) return json(fail('invalid'));
  const bemerkung = clean(b.note, 500);
  const person = await env.DB.prepare('SELECT id, first_name FROM employees WHERE id = ?1').bind(sz.employee_id).first();
  if (!person) return json(fail('session_expired'));
  const { date, time } = jetzt();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM gast_sitzungen WHERE token_hash = ?1').bind(sz.h),
    env.DB.prepare(`INSERT INTO gruppen (host_employee_id, date, time, paying_company, group_name, count, note, source, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'kiosk', ?8)`).bind(person.id, date, time, firma, name, anzahl, bemerkung, zeitstempel()),
  ]);
  return json({ ok: true, firstName: person.first_name, groupName: name, count: anzahl, note: bemerkung, payingCompany: firma });
}

// POST /api/kiosk/offline-sync { items }
export async function offlineNachreichen({ request, env }) {
  const b = await body(request);
  return json({ ok: true, results: await offline.verarbeiten(env, b.items) });
}
