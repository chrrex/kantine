// Kleine Helfer für alle Endpunkte: Antworten, Zeit (Europe/Berlin), Krypto, Einstellungen, Protokoll.

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });

export const bad = (error, status = 400) => json({ ok: false, error }, status);
export const fail = (code, extra = {}) => ({ ok: false, code, ...extra });

// ---------- Zeit ----------
const TZ = 'Europe/Berlin';
export function jetzt(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour') === '24' ? '00' : get('hour')}:${get('minute')}` };
}
export const heute = () => jetzt().date;
export const zeitstempel = () => new Date().toISOString().replace('T', ' ').slice(0, 19); // UTC
export const istDatum = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(`${s}T00:00:00Z`));
export function plusTage(iso, n) { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
export function plusMonate(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`); const tag = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n);
  const letzter = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(tag, letzter));
  return d.toISOString().slice(0, 10);
}
const MONATE = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
export const monatsname = (m) => `${MONATE[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

// ---------- Text ----------
export const clean = (s, max = 120) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// ---------- Krypto ----------
const enc = new TextEncoder();
export const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const zufall = (bytes = 16) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
export async function sha256(text) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(String(text)))); }

const hmacKeys = new Map();
export async function hmac(secret, text) {
  let key = hmacKeys.get(secret);
  if (!key) {
    key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    hmacKeys.set(secret, key);
  }
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(String(text))));
}

/** Gleich lange Zeichenketten in konstanter Zeit vergleichen. */
export function gleich(a, b) {
  a = String(a ?? ''); b = String(b ?? '');
  if (a.length !== b.length || !a.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Terminal-PIN → HMAC mit dem Geheimnis APP_SECRET. Der PIN selbst wird nie gespeichert. */
export function pinHash(env, pin) {
  return hmac(env.APP_SECRET, `pin:${String(pin).trim()}`);
}
export const pinGueltig = (pin) => /^\d{3,12}$/.test(String(pin ?? ''));

// ---------- Einstellungen ----------
export const STANDARD = {
  send_day: '1',                       // Erinnerung Monatsabrechnung ab diesem Tag
  paying_companies: JSON.stringify(['Schloss & Gut Liebenberg', 'DKB STIFTUNG']),
  reasons: JSON.stringify(['Bewerbungsgespräch', 'Geschäftspartner', 'Probearbeiten']),
  retention_months: '12',
  sounds_enabled: '1',
  privacy_text: '',
  employee_source: 'datei',            // datei | gastromatic
  punch_check: '0',                    // Stempelprüfung (nur mit Gastromatic)
  last_import_at: '', last_import_file: '',
  last_sync_at: '', last_sync_status: '', last_sync_error: '',
  last_cleanup: '',
  kiosk_key: '',                       // Freischalt-Schlüssel für Tablets
};
const LISTEN = new Set(['paying_companies', 'reasons']);

export async function einstellungen(env) {
  const r = await env.DB.prepare('SELECT key, value FROM settings').all();
  const s = { ...STANDARD };
  for (const row of r.results || []) if (row.key in STANDARD) s[row.key] = row.value ?? '';
  for (const k of LISTEN) { try { s[k] = JSON.parse(s[k] || '[]'); } catch { s[k] = []; } }
  return s;
}

export function einstellungSetzen(env, key, value, von = 'system') {
  const v = LISTEN.has(key) ? JSON.stringify(value) : String(value ?? '');
  return env.DB.prepare(`INSERT INTO settings (key, value, geaendert_von, geaendert_am) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, geaendert_von = excluded.geaendert_von, geaendert_am = excluded.geaendert_am`)
    .bind(key, v, von, zeitstempel());
}

// ---------- Protokoll ----------
export function protokoll(env, wer, aktion, details) {
  return env.DB.prepare('INSERT INTO audit_log (at, actor, action, details) VALUES (?1, ?2, ?3, ?4)')
    .bind(zeitstempel(), String(wer || 'system'), aktion, details ? JSON.stringify(details) : null);
}

export async function body(request) {
  try { return (await request.json()) || {}; } catch { return {}; }
}
