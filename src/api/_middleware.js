// Zugangsprüfung für jede Anfrage an /api/*.
//
// Drei Arten von Zugang:
// - Verwaltung: Anmeldung über Cloudflare Access (E-Mail-Code). Der Worker prüft das signierte
//   Access-Token selbst (Signatur, AUD, Ablauf). Lesen dürfen Adressen in LESER oder SCHREIBER,
//   speichern nur Adressen in SCHREIBER.
// - Tablet: einmalige Freischaltung mit dem Freischalt-Link aus der Verwaltung. Danach trägt das
//   Tablet ein HttpOnly-Cookie, das mit APP_SECRET signiert ist.
// - Öffentlich: nur Datenschutzhinweise und die Freischaltung selbst.
import { json, hmac, gleich } from './_lib.js';

let certCache = { at: 0, keys: null, team: null };

async function accessKeys(team) {
  if (certCache.keys && certCache.team === team && Date.now() - certCache.at < 60 * 60 * 1000) return certCache.keys;
  const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error('certs');
  const j = await r.json();
  certCache = { at: Date.now(), keys: j.keys || [], team };
  return certCache.keys;
}

function b64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function accessEmail(token, env) {
  if (!token) throw new Error('kein Token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Token-Format');
  const [h, p, sig] = parts;
  const dec = new TextDecoder();
  const header = JSON.parse(dec.decode(b64url(h)));
  const payload = JSON.parse(dec.decode(b64url(p)));
  if (header.alg !== 'RS256') throw new Error('alg');
  const keys = await accessKeys(env.ACCESS_TEAM_DOMAIN);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('kid');
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new Error('Signatur');
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now) throw new Error('abgelaufen');
  if (payload.nbf && payload.nbf > now + 60) throw new Error('nbf');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const erlaubt = String(env.ACCESS_AUD).split(',').map((s) => s.trim()).filter(Boolean);
  if (!aud.some((a) => erlaubt.includes(a))) throw new Error('aud');
  if (payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) throw new Error('iss');
  if (!payload.email) throw new Error('email');
  return String(payload.email).toLowerCase();
}

export function cookie(request, name) {
  const c = request.headers.get('Cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}

const liste = (v) => String(v || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);

// ---------- Tablet ----------
export const TABLET_COOKIE = 'kantine_tablet';
export const tabletWert = (env, kioskKey) => hmac(env.APP_SECRET, `tablet:${kioskKey}`);

async function tabletFreigeschaltet(request, env) {
  const c = cookie(request, TABLET_COOKIE);
  if (!c) return false;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'kiosk_key'").first();
  if (!row || !row.value) return false;
  return gleich(c, await tabletWert(env, row.value));
}

/**
 * Prüft den Zugang. zugang: 'oeffentlich' | 'tablet' | 'angemeldet' | 'lesen' | 'schreiben'.
 * Gibt eine Fehlerantwort zurück oder null, wenn alles passt (und setzt c.data).
 */
export async function zugangPruefen(c, zugang) {
  const { request, env } = c;
  if (!env.DB) return json({ ok: false, error: 'Datenbank ist noch nicht verbunden (Bindung DB fehlt).' }, 500);
  if (zugang !== 'oeffentlich' && !env.APP_SECRET) {
    return json({ ok: false, error: 'Das Geheimnis APP_SECRET fehlt noch (Worker → Einstellungen → Variablen und Geheimnisse).' }, 500);
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== new URL(request.url).origin) return json({ ok: false, error: 'Ungültige Herkunft.' }, 403);
  }

  if (zugang === 'oeffentlich') return null;

  if (zugang === 'tablet') {
    if (await tabletFreigeschaltet(request, env)) { c.data.wer = 'Tablet'; return null; }
    return json({ ok: false, code: 'kiosk_not_authorized' }, 401);
  }

  // Verwaltung
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    return json({ ok: false, error: 'Zugangsschutz ist noch nicht eingerichtet (ACCESS_TEAM_DOMAIN / ACCESS_AUD fehlen).' }, 500);
  }
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || cookie(request, 'CF_Authorization');
  let email;
  try { email = await accessEmail(token, env); } catch { return json({ ok: false, code: 'not_signed_in', error: 'Nicht angemeldet.' }, 401); }

  const schreiber = liste(env.SCHREIBER);
  const leser = liste(env.LESER);
  c.data.email = email;
  c.data.wer = email;
  c.data.darfSchreiben = schreiber.includes(email);
  c.data.darfLesen = c.data.darfSchreiben || leser.includes(email);

  if (zugang === 'angemeldet') return null;
  if (!c.data.darfLesen) return json({ ok: false, code: 'no_role', error: 'Für diese Adresse ist die Verwaltung nicht freigegeben.' }, 403);
  if (zugang === 'schreiben' && !c.data.darfSchreiben) return json({ ok: false, error: 'Keine Berechtigung zum Speichern.' }, 403);
  return null;
}
