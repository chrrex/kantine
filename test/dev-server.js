// Lokaler Testserver für die Oberfläche (Playwright): statische Dateien aus public/ mit den Headern aus
// public/_headers, /api/* an den Worker mit nachgebauter D1. Anmeldung: ?als=<email> setzt ein Test-Token.
// Aufruf: node test/dev-server.js [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { d1 } from './d1-attrappe.js';
import worker from '../src/worker.js';

const PORT = Number(process.argv[2] || 8788);
const ROOT = new URL('../public/', import.meta.url).pathname;
const TEAM = 'team.cloudflareaccess.com';
const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, o) => (String(url).includes('/cdn-cgi/access/certs') ? new Response(JSON.stringify({ keys: [jwk] })) : realFetch(url, o));
const b64u = (b) => Buffer.from(b).toString('base64url');
async function token(email) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1' }));
  const now = Math.floor(Date.now() / 1000);
  const p = b64u(JSON.stringify({ email, aud: ['aud'], iss: `https://${TEAM}`, exp: now + 3600 }));
  return `${h}.${p}.${b64u(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${h}.${p}`)))}`;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
const headerRules = [];
{ let cur = null; for (const line of fs.readFileSync(path.join(ROOT, '_headers'), 'utf8').split('\n')) {
  if (!line.trim() || line.startsWith('#')) continue;
  if (!line.startsWith(' ')) { cur = { pattern: line.trim(), headers: {} }; headerRules.push(cur); } else { const i = line.indexOf(':'); cur.headers[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
} }
const match = (pat, p) => (pat.endsWith('*') ? p.startsWith(pat.slice(0, -1)) : p === pat);

const env = {
  DB: d1(), APP_SECRET: 'dev-geheimnis-0123456789abcdef0123456789', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: 'aud',
  SCHREIBER: 'hr@sgl.test', LESER: 'leser@sgl.test',
  ASSETS: { fetch: async (req) => new Response(fs.readFileSync(path.join(ROOT, new URL(req.url).pathname))) },
};
let als = 'hr@sgl.test';

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.searchParams.has('als')) als = url.searchParams.get('als');
  if (url.pathname.startsWith('/api/')) {
    const chunks = []; for await (const c of req) chunks.push(c);
    const headers = new Headers(req.headers);
    if (als && als !== 'niemand') headers.set('Cf-Access-Jwt-Assertion', await token(als));
    const r = await worker.fetch(new Request(`http://localhost:${PORT}${url.pathname}${url.search}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), env, { waitUntil() {} });
    const out = {}; r.headers.forEach((v, k) => { out[k] = v; });
    if (out['set-cookie']) out['set-cookie'] = out['set-cookie'].replace('; Secure', '');
    res.writeHead(r.status, out); res.end(Buffer.from(await r.arrayBuffer())); return;
  }
  let p = url.pathname;
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (fs.existsSync(path.join(ROOT, p, 'index.html'))) { res.writeHead(307, { Location: `${url.pathname}/` }); res.end(); return; }
    res.writeHead(404); res.end('nicht gefunden'); return;
  }
  const h = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' };
  for (const r of headerRules) if (match(r.pattern, url.pathname)) Object.assign(h, r.headers);
  res.writeHead(200, h); res.end(fs.readFileSync(file));
}).listen(PORT, () => console.log(`Testserver: http://localhost:${PORT}/`));
