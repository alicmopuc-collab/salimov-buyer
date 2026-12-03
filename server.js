// Salimov Buyer: single-file server for a VPS. Node.js 22.13+ (built-in node:sqlite), no npm dependencies.
// On Vercel the same API runs from api/index.js with Redis storage instead.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createApi } = require('./lib/core');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOADS = path.join(DATA_DIR, 'uploads');
const PUBLIC = path.join(__dirname, 'public');

fs.mkdirSync(UPLOADS, { recursive: true });
const secretFile = path.join(DATA_DIR, '.session-secret');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const SECRET = fs.readFileSync(secretFile, 'utf8').trim();

const db = new DatabaseSync(path.join(DATA_DIR, 'salimov.db'));
db.exec(`
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, token TEXT NOT NULL, created_at INTEGER NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS offers (id TEXT PRIMARY KEY, req_id TEXT NOT NULL, created_at INTEGER NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, json TEXT NOT NULL);
`);
const q = {
  insReq: db.prepare('INSERT INTO requests (id, token, created_at, json) VALUES (?, ?, ?, ?)'),
  getReq: db.prepare('SELECT * FROM requests WHERE id = ?'),
  updReq: db.prepare('UPDATE requests SET json = ? WHERE id = ?'),
  delReq: db.prepare('DELETE FROM requests WHERE id = ?'),
  allReq: db.prepare('SELECT * FROM requests ORDER BY created_at DESC LIMIT 2000'),
  insOff: db.prepare('INSERT INTO offers (id, req_id, created_at, json) VALUES (?, ?, ?, ?)'),
  delOff: db.prepare('DELETE FROM offers WHERE id = ?'),
  delOffByReq: db.prepare('DELETE FROM offers WHERE req_id = ?'),
  offByReq: db.prepare('SELECT * FROM offers WHERE req_id = ? ORDER BY created_at DESC'),
  allOff: db.prepare('SELECT * FROM offers ORDER BY created_at DESC LIMIT 5000'),
  getCfg: db.prepare('SELECT json FROM config WHERE key = ?'),
  setCfg: db.prepare('INSERT INTO config (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json'),
};
const reqRow = r => r && { id: r.id, token: r.token, createdAt: r.created_at, data: JSON.parse(r.json) };
const offRow = r => r && { id: r.id, reqId: r.req_id, createdAt: r.created_at, data: JSON.parse(r.json) };

const ipHits = new Map();
setInterval(() => ipHits.clear(), 6 * 3600e3).unref();

const store = {
  async insReq(r) { q.insReq.run(r.id, r.token, r.createdAt, JSON.stringify(r.data)); },
  async getReq(id) { return reqRow(q.getReq.get(id)); },
  async updReq(id, data) { q.updReq.run(JSON.stringify(data), id); },
  async delReq(id) { q.delOffByReq.run(id); q.delReq.run(id); },
  async allReq() { return q.allReq.all().map(reqRow); },
  async insOff(o) { q.insOff.run(o.id, o.reqId, o.createdAt, JSON.stringify(o.data)); },
  async delOff(id) { q.delOff.run(id); },
  async offByReq(id) { return q.offByReq.all(id).map(offRow); },
  async allOff() { return q.allOff.all().map(offRow); },
  async getCfg(k) { const r = q.getCfg.get(k); return r ? JSON.parse(r.json) : null; },
  async setCfg(k, v) { q.setCfg.run(k, JSON.stringify(v)); },
  async savePhoto(name, buf) { fs.writeFileSync(path.join(UPLOADS, name), buf); return '/uploads/' + name; },
  async delPhoto(name) { if (name) fs.rm(path.join(UPLOADS, path.basename(name)), () => {}); },
  async limited(key, max, windowMs) {
    const now = Date.now(); const arr = (ipHits.get(key) || []).filter(t => now - t < windowMs); arr.push(now); ipHits.set(key, arr);
    return arr.length > max;
  },
};

const { handle, setupMiniApp, configured } = createApi(store, { ...process.env, SECRET });

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveFile(res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
    fs.createReadStream(file).pipe(res);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) return handle(req, res, url.pathname);
  if (url.pathname.startsWith('/uploads/')) return serveFile(res, path.join(UPLOADS, path.basename(url.pathname)), 'public, max-age=31536000, immutable');
  let rel; try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel === '/' || rel.endsWith('/')) rel += 'index.html';
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  return serveFile(res, file, rel.endsWith('.html') ? 'no-cache' : 'public, max-age=3600');
}).listen(PORT, process.env.HOST || '0.0.0.0', () => (setupMiniApp().catch(() => {}), console.log(`Salimov Buyer on :${PORT} (telegram ${configured.telegram ? 'on' : 'off'}, admin ${configured.admin ? 'on' : 'NO PASSWORD SET'})`)));
