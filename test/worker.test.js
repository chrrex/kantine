// Tests der Logik mit nachgebauter D1 und Gastromatic-Attrappe:  npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { d1 } from './d1-attrappe.js';
import worker from '../src/worker.js';

const ORIGIN = 'https://kantine.test';
const TEAM = 'team.cloudflareaccess.com';
const HR = 'hr@sgl.de';
const LESER = 'leser@sgl.de';
let env; let keys; let gServer; let gUrl;
const gastro = { punched: new Set(['501']), employees: [] };

// ---------- Access-Token wie von Cloudflare ----------
const b64u = (buf) => Buffer.from(buf).toString('base64url');
async function token(email, aud = 'aud-test') {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1' }));
  const now = Math.floor(Date.now() / 1000);
  const p = b64u(JSON.stringify({ email, aud: [aud], iss: `https://${TEAM}`, exp: now + 600, iat: now }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(sig)}`;
}

const realFetch = globalThis.fetch;
before(async () => {
  keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' };
  globalThis.fetch = async (url, opts) => {
    if (String(url) === `https://${TEAM}/cdn-cgi/access/certs`) return new Response(JSON.stringify({ keys: [jwk] }));
    return realFetch(url, opts);
  };
  // Gastromatic-Attrappe mit denselben Pfaden wie die echte API
  gServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/oauth/token') return send({ access_token: 'tok', expires_in: 3600 });
    if (req.headers.authorization !== 'Bearer tok') return send({}, 401);
    if (u.pathname === '/v1/organizations/') return send({ results: [{ id: 'o1', name: 'Schloss & Gut Liebenberg' }] });
    if (u.pathname === '/v1/organizations/o1/employees/') return send({ results: gastro.employees });
    if (u.pathname === '/v1/punch_times/') return send({ results: gastro.punched.has(u.searchParams.get('employee')) ? [{ id: 1, deleted: false }] : [] });
    if (u.pathname === '/v1/actual_times/') return send({ results: [] });
    send({}, 404);
  });
  await new Promise((r) => gServer.listen(0, '127.0.0.1', r));
  gUrl = `http://127.0.0.1:${gServer.address().port}`;

  env = {
    DB: d1(), APP_SECRET: 'test-geheimnis-mit-genug-laenge-1234567890', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: 'aud-test',
    SCHREIBER: `${HR}, chef@sgl.de`, LESER,
    ASSETS: { fetch: async (req) => {
      const p = new URL(req.url).pathname;
      if (p === '/shared/privacy-default.txt') return new Response(fs.readFileSync(new URL('../public/shared/privacy-default.txt', import.meta.url), 'utf8'));
      return new Response('asset', { status: 200 });
    } },
  };
});
after(() => { globalThis.fetch = realFetch; gServer.close(); });

const ctx = { waitUntil: () => {} };
let tabletCookie = '';
async function call(method, path, { body, als, tablet, origin } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (als) headers['Cf-Access-Jwt-Assertion'] = await token(als);
  if (tablet) headers.Cookie = tabletCookie;
  if (origin) headers.Origin = origin; else if (method !== 'GET') headers.Origin = ORIGIN;
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, ctx);
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}
const admin = (m, p, body) => call(m, p, { body, als: HR });
const tablet = (m, p, body) => call(m, p, { body, tablet: true });
const allesInDb = () => JSON.stringify(['employees', 'settings', 'audit_log', 'bookings', 'guests', 'offline_entries'].map((t) => env.DB._db.prepare(`SELECT * FROM ${t}`).all()));

const LISTE = [
  { staff_number: '1001', first_name: 'Anna', last_name: 'Becker', company: 'Schloss & Gut Liebenberg', pin: '4711', active: true, line: 2 },
  { staff_number: '1002', first_name: 'Ben', last_name: 'Schulz', company: 'Schloss & Gut Liebenberg', pin: '0815', active: true, line: 3 },
  { staff_number: '2001', first_name: 'Clara', last_name: 'Wagner', company: 'Gutsbetrieb', pin: '2468', active: true, line: 4 },
  { staff_number: '2002', first_name: 'David', last_name: 'Klein', company: 'Gutsbetrieb', pin: '1357', active: false, line: 5 },
];

test('Zugang: ohne Anmeldung, nur lesen, fremde Herkunft', async () => {
  assert.equal((await call('GET', '/api/admin/status')).status, 401);
  assert.equal((await call('GET', '/api/admin/status', { als: 'fremd@x.de' })).status, 403);
  assert.equal((await call('GET', '/api/admin/status', { als: LESER })).status, 200);
  assert.equal((await call('PUT', '/api/admin/settings', { als: LESER, body: { send_day: 3 } })).status, 403);
  assert.equal((await call('PUT', '/api/admin/settings', { als: HR, body: { send_day: 3 }, origin: 'https://boese.de' })).status, 403);
  assert.equal((await admin('PUT', '/api/admin/settings', { send_day: 3 })).status, 200);
  const me = await call('GET', '/api/admin/me', { als: LESER });
  assert.equal(me.data.darfSchreiben, false);
  assert.equal((await call('GET', '/api/kiosk/config')).status, 401);
  assert.equal((await call('GET', '/api/privacy')).data.custom, false);
  assert.equal((await call('GET', '/api/nix')).status, 404);
});

test('Tablet freischalten: nur mit gültigem Link, Link nur für Schreibrecht sichtbar', async () => {
  const l = await call('GET', '/api/admin/settings', { als: LESER });
  assert.equal(l.data.settings.kiosk_url, undefined);
  const s = await admin('GET', '/api/admin/settings');
  const key = s.data.settings.kiosk_url.split('#freischalten=')[1];
  assert.match(key, /^[0-9a-f]{48}$/);
  assert.equal((await call('POST', '/api/kiosk/activate', { body: { key: 'falsch' } })).status, 403);
  const ok = await call('POST', '/api/kiosk/activate', { body: { key } });
  assert.equal(ok.status, 200);
  const sc = ok.headers.get('Set-Cookie');
  assert.match(sc, /HttpOnly/); assert.match(sc, /Secure/); assert.match(sc, /SameSite=Strict/);
  tabletCookie = sc.split(';')[0];
  const cfg = await tablet('GET', '/api/kiosk/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.employees, 0);
  assert.ok(cfg.data.offlineKey.length > 200);
});

test('Import: Fehler erkennen, übernehmen, PIN nie im Klartext', async () => {
  const doppelt = await admin('POST', '/api/admin/import', { records: [...LISTE, { ...LISTE[0], staff_number: '9', line: 6 }], columns: ['staff_number'], file: 'x.xlsx' });
  assert.equal(doppelt.data.ok, false);
  assert.ok(doppelt.data.errors.some((e) => e.includes('identisch')));
  assert.ok(!JSON.stringify(doppelt.data).includes('4711'), 'Fehlermeldung darf die PIN nicht nennen');
  const vorschau = await admin('POST', '/api/admin/import', { records: LISTE, columns: ['staff_number'], file: 'liste.xlsx' });
  assert.equal(vorschau.data.ok, true); assert.equal(vorschau.data.applied, false);
  assert.equal(vorschau.data.summary.withPin, 3);
  const r = await admin('POST', '/api/admin/import', { records: LISTE, columns: ['staff_number'], file: 'liste.xlsx', apply: true });
  assert.equal(r.data.applied, true);
  assert.equal((await tablet('GET', '/api/kiosk/config')).data.employees, 3);
  assert.equal((await tablet('GET', '/api/kiosk/config')).data.pinLength, 4, 'alle PINs 4-stellig → automatisch buchen');
  for (const pin of ['4711', '0815', '2468', '1357']) assert.ok(!allesInDb().includes(`"${pin}"`) && !allesInDb().includes(`:${pin}`), `PIN ${pin} im Klartext gefunden`);
  // LESER darf nicht importieren
  assert.equal((await call('POST', '/api/admin/import', { als: LESER, body: { records: LISTE } })).status, 403);
});

test('Essen buchen: ok, doppelt, inaktiv, Sperre nach 5 Fehlern', async () => {
  env.DB.reset();
  const a = await tablet('POST', '/api/kiosk/meal', { pin: '4711' });
  assert.equal(a.data.ok, true); assert.equal(a.data.firstName, 'Anna');
  assert.ok(env.DB.abfragen < 50, `zu viele Abfragen: ${env.DB.abfragen}`);
  assert.deepEqual(Object.keys(a.data).sort(), ['firstName', 'ok', 'punchChecked', 'time']);
  assert.equal((await tablet('POST', '/api/kiosk/meal', { pin: '4711' })).data.code, 'already_booked');
  assert.equal((await tablet('POST', '/api/kiosk/meal', { pin: '1357' })).data.code, 'pin_unknown'); // inaktiv = kein PIN gespeichert
  for (let i = 0; i < 4; i++) assert.equal((await tablet('POST', '/api/kiosk/meal', { pin: '9999' })).data.code, 'pin_unknown');
  const gesperrt = await tablet('POST', '/api/kiosk/meal', { pin: '0815' });
  assert.equal(gesperrt.data.code, 'locked');
  env.DB._db.prepare('UPDATE sperren SET bis = 0').run();
  assert.equal((await tablet('POST', '/api/kiosk/meal', { pin: '0815' })).data.ok, true);
});

test('Gäste und Gruppe', async () => {
  await admin('PUT', '/api/admin/settings', { paying_companies: ['SGL', 'DKB STIFTUNG'], reasons: ['Geschäftspartner', 'Sonstiges'] });
  const st = await tablet('POST', '/api/kiosk/guest/start', { pin: '2468' });
  assert.equal(st.data.ok, true); assert.deepEqual(st.data.reasons, ['Geschäftspartner']);
  const bad = await tablet('POST', '/api/kiosk/guest/complete', { token: st.data.token, payingCompany: 'Fremd', reason: 'Geschäftspartner', guests: ['X'] });
  assert.equal(bad.data.code, 'invalid');
  const g = await tablet('POST', '/api/kiosk/guest/complete', { token: st.data.token, payingCompany: 'SGL', reason: 'Sonstiges', reasonOther: 'Lieferant', guests: ['Max Gast', ' Eva  Gast '], includeSelf: true });
  assert.equal(g.data.ok, true); assert.equal(g.data.guestCount, 2); assert.equal(g.data.selfBooked, true); assert.deepEqual(g.data.guests, ['Max Gast', 'Eva Gast']);
  assert.equal((await tablet('POST', '/api/kiosk/guest/complete', { token: st.data.token, payingCompany: 'SGL', reason: 'Geschäftspartner', guests: ['Y'] })).data.code, 'session_expired');
  const st2 = await tablet('POST', '/api/kiosk/guest/start', { pin: '2468' });
  assert.equal(st2.data.alreadyBooked, true);
  const gr = await tablet('POST', '/api/kiosk/group/complete', { token: st2.data.token, payingCompany: 'DKB STIFTUNG', groupName: 'Tagung Müller AG', count: 12, note: '2 vegetarisch' });
  assert.equal(gr.data.ok, true); assert.equal(gr.data.count, 12);
});

test('Offline nachreichen: verschlüsselt, doppelt, abgelehnt', async () => {
  const pub = (await tablet('GET', '/api/kiosk/config')).data.offlineKey;
  const key = await crypto.subtle.importKey('spki', Buffer.from(pub, 'base64'), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const verschl = async (o) => Buffer.from(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, new TextEncoder().encode(JSON.stringify(o)))).toString('base64');
  const gestern = new Date(Date.now() - 864e5).toISOString();
  const items = [
    { id: 'offline-aaaa1', order: `${gestern}-0001`, enc: await verschl({ pin: '0815', ts: gestern }) },
    { id: 'offline-aaaa2', order: `${gestern}-0002`, enc: await verschl({ pin: '0000', ts: gestern }) },
    { id: 'offline-aaaa3', order: `${gestern}-0003`, enc: 'kaputt' },
  ];
  assert.ok(!items.some((i) => i.enc.includes('0815')));
  env.DB.reset();
  const r = await tablet('POST', '/api/kiosk/offline-sync', { items });
  assert.ok(env.DB.abfragen < 50, `zu viele Abfragen: ${env.DB.abfragen}`);
  assert.deepEqual(r.data.results.map((x) => x.status), ['accepted', 'rejected', 'rejected']);
  const nochmal = await tablet('POST', '/api/kiosk/offline-sync', { items });
  assert.ok(nochmal.data.results.every((x) => x.duplicate));
  const abgelehnt = await admin('GET', '/api/admin/offline-rejected?from=2000-01-01&to=2999-01-01');
  assert.equal(abgelehnt.data.rows.length, 2);
  // Mehr als 5 Einträge: der Rest kommt mit der nächsten Sendung
  const viele = []; for (let i = 0; i < 8; i++) viele.push({ id: `offline-bbbb${i}`, order: `${gestern}-1${i}`, enc: 'x' });
  assert.equal((await tablet('POST', '/api/kiosk/offline-sync', { items: viele })).data.results.length, 5);
});

test('Verwaltung: Liste, Storno, Nachtrag, Monate, Export', async () => {
  const l = await admin('GET', '/api/admin/bookings?from=2000-01-01&to=2999-01-01');
  const kinds = l.data.rows.map((r) => r.kind).sort();
  assert.deepEqual([...new Set(kinds)], ['group', 'guest', 'meal']);
  const suche = await admin('GET', `/api/admin/bookings?from=2000-01-01&to=2999-01-01&q=${encodeURIComponent('eva')}`);
  assert.equal(suche.data.rows.length, 1);
  const essen = l.data.rows.find((r) => r.kind === 'meal' && r.first_name === 'Anna');
  assert.equal((await admin('POST', `/api/admin/bookings/${essen.id}/cancel`, {})).data.ok, false);
  assert.equal((await admin('POST', `/api/admin/bookings/${essen.id}/cancel`, { comment: 'doppelt' })).data.ok, true);
  assert.equal((await admin('POST', `/api/admin/bookings/${essen.id}/cancel`, { comment: 'nochmal' })).data.ok, false);
  const emp = (await admin('GET', '/api/admin/employees?q=becker')).data.rows[0];
  const heute = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' });
  assert.equal((await admin('POST', '/api/admin/bookings', { employeeId: emp.id, date: heute, comment: 'Tablet defekt' })).data.ok, true);
  assert.equal((await admin('POST', '/api/admin/bookings', { employeeId: emp.id, date: heute, comment: 'x' })).data.ok, false);
  const m = await admin('GET', '/api/admin/months');
  assert.ok(m.data.rows.length >= 1);
  const ex = await call('GET', `/api/admin/export-daten?key=${heute.slice(0, 7)}`, { als: LESER });
  assert.equal(ex.data.ok, true);
  assert.ok(ex.data.meals.every((x) => !('pin_hash' in x)));
  assert.equal((await call('POST', '/api/admin/exports', { als: LESER, body: { key: heute.slice(0, 7), from: ex.data.from, to: ex.data.to } })).status, 403);
  assert.equal((await admin('POST', '/api/admin/exports', { key: heute.slice(0, 7), from: ex.data.from, to: ex.data.to, counts: { bookings: 1 }, how: 'heruntergeladen' })).data.ok, true);
  const audit = (await admin('GET', '/api/admin/audit')).data.rows.map((a) => a.action);
  for (const a of ['export_downloaded', 'export_sent', 'booking_cancelled', 'booking_added', 'employees_imported']) assert.ok(audit.includes(a), a);
});

test('Person hinzufügen und löschen', async () => {
  assert.match((await admin('POST', '/api/admin/employees', { first_name: 'X', last_name: 'Y', pin: '5555', company: 'Erfundene GmbH' })).data.error, /aus der Liste/);
  const firmen = (await admin('GET', '/api/admin/companies?aktiv=1')).data.rows.map((c) => c.name).sort();
  assert.deepEqual(firmen, ['Gutsbetrieb', 'Schloss & Gut Liebenberg']);
  assert.match((await admin('POST', '/api/admin/employees', { first_name: 'E', last_name: 'F', pin: '4711' })).data.error, /schon an Anna Becker/);
  const ok = await admin('POST', '/api/admin/employees', { first_name: 'Emil', last_name: 'Neu', pin: '91822', company: 'Gutsbetrieb' });
  assert.equal(ok.data.ok, true);
  assert.equal((await tablet('GET', '/api/kiosk/config')).data.pinLength, null, 'gemischte Längen → grüner Haken nötig');
  assert.equal((await tablet('POST', '/api/kiosk/meal', { pin: '91822' })).data.firstName, 'Emil');
  const e = (await admin('GET', '/api/admin/employees?q=emil')).data.rows[0];
  const d = await admin('DELETE', `/api/admin/employees/${e.id}`);
  assert.equal(d.data.keptForBookings, true);
  assert.equal((await tablet('POST', '/api/kiosk/meal', { pin: '91822' })).data.code, 'pin_unknown');
});

test('Gastromatic: Prüfen ohne Namen/PINs, Abgleich, Stempelprüfung', async () => {
  assert.equal((await admin('POST', '/api/admin/gastromatic/pruefen', {})).status, 400);
  Object.assign(env, { GASTROMATIC_CLIENT_ID: 'id', GASTROMATIC_CLIENT_SECRET: 'secret', GASTROMATIC_URL: gUrl });
  gastro.employees = [
    { id: 501, staff_number: '1001', first_name: 'Anna', last_name: 'Becker', terminal_id: '7777', is_active: true, organization: { id: 'o1' } },
    { id: 502, staff_number: '3001', first_name: 'Gerd', last_name: 'Stempel', terminal_id: '6543', is_active: true, organization: 'o1' },
    { id: 503, staff_number: '3002', first_name: 'Hanna', last_name: 'Weg', terminal_id: '1212', is_active: false, leaveDate: '01.01.2026' },
  ];
  const p = await admin('POST', '/api/admin/gastromatic/pruefen', {});
  assert.equal(p.data.ok, true);
  assert.equal(p.data.ergebnis.aktiv_mit_terminal_pin, 2);
  const text = JSON.stringify(p.data);
  for (const geheim of ['Anna', 'Becker', '7777', '6543']) assert.ok(!text.includes(geheim), `${geheim} im Prüf-Ergebnis`);
  assert.equal((await admin('POST', '/api/admin/gastromatic/sync', {})).status, 400); // Quelle ist noch Datei
  await admin('PUT', '/api/admin/settings', { employee_source: 'gastromatic', punch_check: '1' });
  assert.equal((await admin('POST', '/api/admin/import', { records: LISTE })).status, 400);
  const s = await admin('POST', '/api/admin/gastromatic/sync', {});
  assert.equal(s.data.ok, true); assert.equal(s.data.withPin, 2);
  assert.equal((await tablet('POST', '/api/kiosk/meal', { pin: '0815' })).data.code, 'pin_unknown'); // Datei-Liste gesperrt
  assert.equal((await tablet('POST', '/api/kiosk/meal', { pin: '6543' })).data.code, 'not_punched');
  gastro.punched.add('502');
  const ok = await tablet('POST', '/api/kiosk/meal', { pin: '6543' });
  assert.equal(ok.data.ok, true); assert.equal(ok.data.punchChecked, true);
  // Gastromatic nicht erreichbar → trotzdem buchen, Vermerk „nicht geprüft“
  env.GASTROMATIC_URL = 'http://127.0.0.1:1';
  const anna = await tablet('POST', '/api/kiosk/meal', { pin: '7777' });
  assert.equal(anna.data.ok, true); assert.equal(anna.data.punchChecked, false);
  const zeile = (await admin('GET', '/api/admin/bookings?q=1001')).data.rows.find((r) => r.punch_checked === 0);
  assert.ok(zeile, 'Vermerk „Stempelung nicht geprüft“ fehlt');
  env.GASTROMATIC_URL = gUrl;
  await admin('PUT', '/api/admin/settings', { employee_source: 'datei', punch_check: '0' });
});

test('Löschfrist und nächtlicher Lauf', async () => {
  const db = env.DB._db;
  db.prepare("INSERT INTO companies (id, name) VALUES ('c-alt', 'Alte Testfirma')").run();
  db.prepare("INSERT INTO bookings (employee_id, date, time, source) VALUES ('x', '2020-01-01', '12:00', 'kiosk')").run();
  db.prepare("INSERT INTO guests (host_employee_id, date, time, paying_company, guest_name, reason) VALUES ('x', '2020-01-01', '12:00', 'a', 'Alt Gast', 'b')").run();
  let wait; await worker.scheduled({ cron: '30 1 * * *' }, env, { waitUntil: (p) => { wait = p; } }); await wait;
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE date = '2020-01-01'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM guests WHERE guest_name = 'Alt Gast'").get().n, 0);
  assert.ok((await admin('GET', '/api/admin/audit')).data.rows.some((a) => a.action === 'cleanup'));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM companies WHERE id = 'c-alt'").get().n, 0, 'verwaiste Gesellschaft entfernt');
});

test('Neuer Freischalt-Link sperrt alte Tablets', async () => {
  await admin('POST', '/api/admin/kiosk-link', {});
  assert.equal((await tablet('GET', '/api/kiosk/config')).status, 401);
});

test('Buchungen löschen nur mit Bestätigung', async () => {
  assert.equal((await admin('POST', '/api/admin/reset-bookings', {})).data.ok, false);
  const r = await admin('POST', '/api/admin/reset-bookings', { confirm: 'löschen' });
  assert.equal(r.data.ok, true);
  assert.equal(env.DB._db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 0);
});
