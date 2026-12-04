// Offline-Buchungen: Ist das WLAN weg, verschlüsselt das Tablet die PIN-Eingabe mit dem öffentlichen
// Schlüssel des Servers (RSA-OAEP) und reicht sie später nach. Nur der Worker kann sie lesen.
// Der private Schlüssel liegt verschlüsselt (AES-GCM, abgeleitet von APP_SECRET) in der Datenbank.
import { jetzt, zeitstempel, einstellungen } from './_lib.js';
import { personZumPin, aktivAm, hatGebucht, stempel, essenEintragen } from './kiosk.js';

export const MAX_TAGE = 7;            // ältere Einträge werden nicht mehr angenommen
const MAX_VORAUS_MS = 10 * 60e3;      // Uhr des Tablets darf etwas vorgehen
// Free-Plan: höchstens 50 Datenbankabfragen je Anfrage, darum wenige Einträge je Sendung (das Tablet schickt den Rest danach)
const MAX_JE_SENDUNG = 5;

export const GRUENDE = {
  pin_unknown: 'PIN unbekannt',
  inactive: 'Kein aktives Profil',
  already_booked: 'An diesem Tag schon gebucht',
  not_punched: 'An diesem Tag nicht eingestempelt',
  invalid_time: 'Ungültige Uhrzeit auf dem Tablet',
  undecryptable: 'Eintrag nicht lesbar',
};

const b64 = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const RSA = { name: 'RSA-OAEP', hash: 'SHA-256' };

async function aesSchluessel(env) {
  const roh = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`offline-key:${env.APP_SECRET}`));
  return crypto.subtle.importKey('raw', roh, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function schluesselLaden(env) {
  const r = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('offline_public_key', 'offline_private_key')").all();
  const m = Object.fromEntries((r.results || []).map((x) => [x.key, x.value]));
  return m.offline_public_key && m.offline_private_key ? m : null;
}

async function schluesselAnlegen(env) {
  const paar = await crypto.subtle.generateKey({ ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['encrypt', 'decrypt']);
  const spki = b64(await crypto.subtle.exportKey('spki', paar.publicKey));
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', paar.privateKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const geheim = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesSchluessel(env), pkcs8);
  const t = zeitstempel();
  // INSERT OR IGNORE: legen zwei Anfragen gleichzeitig an, gewinnt die erste
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO settings (key, value, geaendert_von, geaendert_am) VALUES ('offline_public_key', ?1, 'system', ?2)").bind(spki, t),
    env.DB.prepare("INSERT OR IGNORE INTO settings (key, value, geaendert_von, geaendert_am) VALUES ('offline_private_key', ?1, 'system', ?2)").bind(`${b64(iv)}.${b64(geheim)}`, t),
  ]);
}

export async function oeffentlicherSchluessel(env) {
  let k = await schluesselLaden(env);
  if (!k) { await schluesselAnlegen(env); k = await schluesselLaden(env); }
  return k ? k.offline_public_key : null;
}

let privatCache = null;
async function privaterSchluessel(env) {
  const k = await schluesselLaden(env);
  if (!k) throw new Error('kein Schlüssel');
  if (privatCache && privatCache.pub === k.offline_public_key) return privatCache.key;
  const [iv, daten] = k.offline_private_key.split('.');
  const pkcs8 = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await aesSchluessel(env), unb64(daten));
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, RSA, false, ['decrypt']);
  privatCache = { pub: k.offline_public_key, key };
  return key;
}

const idOk = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id);

function vermerken(env, id, d) {
  return env.DB.prepare(`INSERT OR IGNORE INTO offline_entries (id, received_at, date, time, employee_id, status, reason, booking_id)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
    .bind(id, zeitstempel(), d.date ?? null, d.time ?? null, d.employeeId ?? null, d.status, d.reason ?? null, d.bookingId ?? null).run();
}

async function einen(env, s, item, privat) {
  const id = item && item.id;
  if (!idOk(id)) return { id, status: 'invalid' };
  const schon = await env.DB.prepare('SELECT status FROM offline_entries WHERE id = ?1').bind(id).first();
  if (schon) return { id, status: schon.status, duplicate: true };

  let p;
  try {
    const roh = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privat, unb64(String(item.enc || '')));
    p = JSON.parse(new TextDecoder().decode(roh));
  } catch {
    await vermerken(env, id, { status: 'rejected', reason: 'undecryptable' });
    return { id, status: 'rejected', reason: 'undecryptable' };
  }
  const ts = Date.parse(p.ts);
  const now = Date.now();
  if (!Number.isFinite(ts) || ts > now + MAX_VORAUS_MS || ts < now - MAX_TAGE * 864e5) {
    await vermerken(env, id, { status: 'rejected', reason: 'invalid_time' });
    return { id, status: 'rejected', reason: 'invalid_time' };
  }
  const { date, time } = jetzt(new Date(Math.min(ts, now)));
  const ablehnen = async (reason, employeeId) => { await vermerken(env, id, { date, time, employeeId, status: 'rejected', reason }); return { id, status: 'rejected', reason }; };

  const person = await personZumPin(env, p.pin);
  if (!person) return ablehnen('pin_unknown');
  if (!aktivAm(person, date)) return ablehnen('inactive', person.id);
  if (await hatGebucht(env, person.id, date)) return ablehnen('already_booked', person.id);
  const st = await stempel(env, s, person, date);
  if (st === false) return ablehnen('not_punched', person.id);
  try {
    const r = await essenEintragen(env, person.id, date, time, st === undefined ? null : st === true ? 1 : 0, 'offline', 'offline erfasst').run();
    await vermerken(env, id, { date, time, employeeId: person.id, status: 'accepted', bookingId: r.meta && r.meta.last_row_id });
    return { id, status: 'accepted' };
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) return ablehnen('already_booked', person.id);
    throw e;
  }
}

/** Nachgereichte Einträge prüfen und buchen. Älteste zuerst, damit bei zwei Eingaben derselben Person die erste zählt. */
export async function verarbeiten(env, items) {
  const liste = (Array.isArray(items) ? [...items] : [])
    .sort((a, b) => String(a?.order ?? '').localeCompare(String(b?.order ?? ''))).slice(0, MAX_JE_SENDUNG);
  if (!liste.length) return [];
  const s = await einstellungen(env);
  let privat = null;
  try { privat = await privaterSchluessel(env); } catch { /* dann ist jeder Eintrag unlesbar */ }
  const out = [];
  for (const item of liste) out.push(await einen(env, s, item, privat));
  return out;
}

export async function abgelehnte(env, von, bis) {
  const r = await env.DB.prepare(`SELECT o.id, o.date, o.time, o.reason, o.received_at, e.staff_number, e.first_name, e.last_name
      FROM offline_entries o LEFT JOIN employees e ON e.id = o.employee_id
      WHERE o.status = 'rejected' AND COALESCE(o.date, substr(o.received_at, 1, 10)) BETWEEN ?1 AND ?2
      ORDER BY COALESCE(o.date, substr(o.received_at, 1, 10)) DESC, o.time DESC LIMIT 500`).bind(von, bis).all();
  return (r.results || []).map((x) => ({ ...x, reason_text: GRUENDE[x.reason] || x.reason }));
}
