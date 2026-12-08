// Lesender Zugriff auf die Gastromatic Public API.
// - Zugangsdaten nur als Cloudflare-Variablen: GASTROMATIC_CLIENT_ID (Text) und
//   GASTROMATIC_CLIENT_SECRET (Geheimnis). Optional GASTROMATIC_URL (Standard https://api.gastromatic.de).
// - Es werden nur die Felder angefordert, die die Kantine braucht.
// - Free-Plan: höchstens 50 Unteranfragen je Aufruf, darum mit Budget.
import { json, bad, clean, zeitstempel, pinHash, einstellungSetzen, protokoll, heute, istDatum } from './_lib.js';

const EMPLOYEE_FIELDS = 'id,staff_number,first_name,last_name,terminal_id,is_active,deactivation_date,leaveDate,organization';
const TIMEOUT_MS = 6000;
const PUNCH_TIMEOUT_MS = 3500;

export const eingerichtet = (env) => !!(env.GASTROMATIC_CLIENT_ID && env.GASTROMATIC_CLIENT_SECRET);
const basis = (env) => String(env.GASTROMATIC_URL || 'https://api.gastromatic.de').replace(/\/+$/, '');

export class GastromaticFehler extends Error {}

export function isoDatum(value) {
  if (!value) return null;
  const s = String(value).trim();
  let m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
const idVon = (v) => (v && typeof v === 'object' ? v.id : v) || null;

async function holenMitZeit(url, options, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...options, signal: ctrl.signal }); }
  catch (e) { throw new GastromaticFehler(e.name === 'AbortError' ? 'Zeitüberschreitung bei Gastromatic' : 'Gastromatic nicht erreichbar'); }
  finally { clearTimeout(t); }
}

// Das Zugriffstoken bleibt nur im Arbeitsspeicher (nie in der Datenbank).
let tokenCache = { token: null, bis: 0, fuer: '' };

async function token(env, budget, ms) {
  if (tokenCache.token && tokenCache.fuer === env.GASTROMATIC_CLIENT_ID && Date.now() < tokenCache.bis) return tokenCache.token;
  if (!eingerichtet(env)) throw new GastromaticFehler('Gastromatic-Zugangsdaten fehlen (GASTROMATIC_CLIENT_ID / GASTROMATIC_CLIENT_SECRET).');
  if (budget && budget.n-- <= 0) throw new GastromaticFehler('Abfragebudget aufgebraucht');
  const res = await holenMitZeit(`${basis(env)}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.GASTROMATIC_CLIENT_ID, client_secret: env.GASTROMATIC_CLIENT_SECRET }),
  }, ms);
  if (!res.ok) throw new GastromaticFehler(`Anmeldung bei Gastromatic fehlgeschlagen (HTTP ${res.status}). Client ID und Secret prüfen.`);
  const j = await res.json();
  const ttl = Math.max(60, Math.min(Number(j.expires_in) || 3600, 3600) - 600);
  tokenCache = { token: j.access_token, bis: Date.now() + ttl * 1000, fuer: env.GASTROMATIC_CLIENT_ID };
  return tokenCache.token;
}

async function apiGet(env, pfad, params, budget, ms = TIMEOUT_MS) {
  const t = await token(env, budget, ms);
  if (budget && budget.n-- <= 0) throw new GastromaticFehler('Abfragebudget aufgebraucht');
  const url = new URL(`${basis(env)}/v1${pfad}`);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  const res = await holenMitZeit(url, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' } }, ms);
  if (res.status === 401 || res.status === 403) {
    tokenCache = { token: null, bis: 0, fuer: '' };
    throw new GastromaticFehler(`Kein Zugriff auf ${pfad} (HTTP ${res.status}). Berechtigungen des API-Zugangs in Gastromatic prüfen.`);
  }
  if (!res.ok) throw new GastromaticFehler(`Gastromatic-Fehler bei ${pfad} (HTTP ${res.status}).`);
  return res.json();
}

async function alleSeiten(env, pfad, params, budget) {
  const alle = [];
  let after;
  for (let seite = 0; seite < 200; seite++) {
    const j = await apiGet(env, pfad, { ...params, after }, budget);
    const rows = Array.isArray(j) ? j : j.results || [];
    alle.push(...rows);
    const next = Array.isArray(j) ? null : j.after;
    if (!rows.length || !next || next === after) break;
    after = next;
  }
  return alle;
}

async function laden(env, budget) {
  const orgs = await alleSeiten(env, '/organizations/', { fields: 'id,name' }, budget);
  const companies = orgs.map((o) => ({ id: `g-${o.id}`, gid: o.id, name: clean(o.name || o.id, 120) }));
  const employees = [];
  for (const org of companies) {
    const list = await alleSeiten(env, `/organizations/${encodeURIComponent(org.gid)}/employees/`, { fields: EMPLOYEE_FIELDS }, budget);
    for (const e of list) employees.push({ ...e, _org: idVon(e.organization) || org.gid });
  }
  return { companies, employees };
}

/** War die Person am Tag eingestempelt? true / false, oder null wenn Gastromatic nicht erreichbar ist. */
export async function warEingestempelt(env, gastromaticId, datum) {
  try {
    const params = { employee: gastromaticId, start: datum, end: datum, fields: 'id,deleted' };
    const p = await apiGet(env, '/punch_times/', params, null, PUNCH_TIMEOUT_MS);
    if ((p.results || []).some((r) => !r.deleted)) return true;
    const a = await apiGet(env, '/actual_times/', { employee: gastromaticId, start: datum, end: datum, fields: 'id' }, null, PUNCH_TIMEOUT_MS);
    return (a.results || []).length > 0;
  } catch (e) {
    console.warn('Stempelprüfung nicht möglich:', e.message);
    return null;
  }
}

/**
 * Prüf-Endpunkt: zeigt ohne zu speichern, was von Gastromatic ankommt.
 * Gibt bewusst KEINE Namen und KEINE PINs aus – nur Anzahlen und welche Felder befüllt sind.
 */
export async function pruefen(env) {
  const budget = { n: 45 };
  const { companies, employees } = await laden(env, budget);
  const felder = {};
  for (const e of employees) for (const [k, v] of Object.entries(e)) if (!k.startsWith('_') && v !== null && v !== '' && v !== undefined) felder[k] = (felder[k] || 0) + 1;
  const aktiv = employees.filter((e) => e.is_active === true || e.is_active === 'true' || e.is_active === 1);
  const pins = aktiv.filter((e) => e.terminal_id).map((e) => String(e.terminal_id).trim());
  const doppelt = pins.length - new Set(pins).size;
  const zeichen = [...new Set(pins.map((p) => (/^\d+$/.test(p) ? `${p.length} Ziffern` : 'nicht nur Ziffern')))];
  return {
    gesellschaften: companies.length,
    je_gesellschaft: companies.map((c) => ({ name: c.name, mitarbeitende: employees.filter((e) => e._org === c.gid).length })),
    mitarbeitende: employees.length,
    aktiv: aktiv.length,
    aktiv_mit_terminal_pin: pins.length,
    pin_format: zeichen,
    doppelte_pins: doppelt,
    befuellte_felder: felder,
    abfragen: 45 - budget.n,
  };
}

/** Mitarbeitende aus Gastromatic übernehmen. Wer fehlt, wird gesperrt (Buchungen bleiben). */
export async function abgleichen(env, wer = 'system') {
  const start = zeitstempel();
  try {
    const { companies, employees } = await laden(env, { n: 45 });
    const t = heute();
    const rows = [];
    let mitPin = 0;
    for (const e of employees) {
      const pin = e.terminal_id ? String(e.terminal_id).trim() : '';
      const aktiv = (e.is_active === true || e.is_active === 'true' || e.is_active === 1) ? 1 : 0;
      const austritt = isoDatum(e.leaveDate);
      const deaktiviert = isoDatum(e.deactivation_date);
      const pinOk = pin && /^\d{3,12}$/.test(pin) && aktiv;
      if (pinOk) mitPin++;
      rows.push({
        id: `g-${e.id}`, gid: String(e.id), nr: clean(e.staff_number, 30), vn: clean(e.first_name, 60), nn: clean(e.last_name, 60),
        firma: `g-${e._org}`, pin: pinOk ? await pinHash(env, pin) : null, len: pinOk ? pin.length : null, aktiv,
        deakt: istDatum(deaktiviert) ? deaktiviert : null, austritt: istDatum(austritt) ? austritt : null,
      });
    }
    if (!rows.length) throw new GastromaticFehler('Gastromatic hat keine Mitarbeitenden geliefert – nichts geändert.');
    const db = env.DB;
    await db.batch([
      db.prepare(`INSERT INTO companies (id, name) SELECT json_extract(value, '$.id'), json_extract(value, '$.name') FROM json_each(?1) WHERE true
        ON CONFLICT(id) DO UPDATE SET name = excluded.name`).bind(JSON.stringify(companies.map((c) => ({ id: c.id, name: c.name })))),
      // Wer nicht mehr geliefert wird, wird gesperrt
      db.prepare(`UPDATE employees SET is_active = 0, pin_hash = NULL, geaendert_von = ?2, geaendert_am = ?3
        WHERE is_active = 1 AND id NOT IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(rows.map((r) => r.id)), wer, start),
      db.prepare(`INSERT INTO employees (id, schluessel, quelle, gastromatic_id, staff_number, first_name, last_name, company_id, pin_hash, pin_len, is_active, deleted, deactivation_date, leave_date, geaendert_von, geaendert_am)
        SELECT json_extract(value, '$.id'), json_extract(value, '$.id'), 'gastromatic', json_extract(value, '$.gid'), json_extract(value, '$.nr'),
          json_extract(value, '$.vn'), json_extract(value, '$.nn'), json_extract(value, '$.firma'), json_extract(value, '$.pin'),
          json_extract(value, '$.len'), json_extract(value, '$.aktiv'), 0, json_extract(value, '$.deakt'), json_extract(value, '$.austritt'), ?2, ?3
        FROM json_each(?1) WHERE true
        ON CONFLICT(id) DO UPDATE SET staff_number = excluded.staff_number, first_name = excluded.first_name, last_name = excluded.last_name,
          company_id = excluded.company_id, pin_hash = excluded.pin_hash, pin_len = excluded.pin_len, is_active = excluded.is_active, deleted = 0,
          deactivation_date = excluded.deactivation_date, leave_date = excluded.leave_date,
          geaendert_von = excluded.geaendert_von, geaendert_am = excluded.geaendert_am`).bind(JSON.stringify(rows), wer, start),
      db.prepare('DELETE FROM companies WHERE id NOT IN (SELECT company_id FROM employees WHERE company_id IS NOT NULL)'),
      einstellungSetzen(env, 'last_sync_at', start, wer),
      einstellungSetzen(env, 'last_sync_status', 'ok', wer),
      einstellungSetzen(env, 'last_sync_error', '', wer),
      protokoll(env, wer, 'gastromatic_sync', { gesellschaften: companies.length, mitarbeitende: rows.length, mit_pin: mitPin, stand: t }),
    ]);
    return { companies: companies.length, employees: rows.length, withPin: mitPin };
  } catch (e) {
    await env.DB.batch([
      einstellungSetzen(env, 'last_sync_at', start, wer),
      einstellungSetzen(env, 'last_sync_status', 'error', wer),
      einstellungSetzen(env, 'last_sync_error', String(e.message).slice(0, 300), wer),
    ]);
    throw e;
  }
}

// POST /api/admin/gastromatic/pruefen
export async function pruefenEndpunkt({ env }) {
  if (!eingerichtet(env)) return bad('Gastromatic ist noch nicht eingerichtet: GASTROMATIC_CLIENT_ID (Text) und GASTROMATIC_CLIENT_SECRET (Geheimnis) im Worker anlegen.');
  try { return json({ ok: true, ergebnis: await pruefen(env) }); } catch (e) { return bad(e.message, 502); }
}

// POST /api/admin/gastromatic/sync
export async function abgleichEndpunkt({ env, data }) {
  if (!eingerichtet(env)) return bad('Gastromatic ist noch nicht eingerichtet.');
  const q = await env.DB.prepare("SELECT value FROM settings WHERE key = 'employee_source'").first();
  if (!q || q.value !== 'gastromatic') return bad('Die Mitarbeiterliste kommt derzeit aus einer Datei. Erst unter „Quelle der Mitarbeiterliste“ auf Gastromatic umstellen.');
  try { return json({ ok: true, ...(await abgleichen(env, data.wer)) }); } catch (e) { return bad(e.message, 502); }
}
