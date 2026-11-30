// Salimov Buyer: single-file server. Node.js 22.13+ (uses built-in node:sqlite), no npm dependencies.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOADS = path.join(DATA_DIR, 'uploads');
const PUBLIC = path.join(__dirname, 'public');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_CHAT = process.env.TELEGRAM_CHAT_ID || '';
const SITE_URL = (process.env.SITE_URL || '').replace(/\/$/, '');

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
const reqRow = r => ({ ...JSON.parse(r.json), id: r.id, createdAt: r.created_at });
const offRow = r => ({ ...JSON.parse(r.json), id: r.id, reqId: r.req_id, createdAt: r.created_at });
const getCfg = k => { const r = q.getCfg.get(k); return r ? JSON.parse(r.json) : null; };

// ---------- helpers ----------
const newId = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const str = (v, max) => String(v ?? '').trim().slice(0, max);
function send(res, code, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too_large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('bad_json'), { code: 400 })); } });
    req.on('error', reject);
  });
}
function safeEq(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function sign(v) { return crypto.createHmac('sha256', SECRET).update(v).digest('hex'); }
function isAdmin(req) {
  const m = /(?:^|;\s*)sb_admin=([^;]+)/.exec(req.headers.cookie || ''); if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  return !!exp && +exp > Date.now() && safeEq(sig || '', sign(exp));
}
const ipHits = new Map();
function limited(ip, key, max, windowMs) {
  const k = ip + '|' + key, now = Date.now();
  const arr = (ipHits.get(k) || []).filter(t => now - t < windowMs); arr.push(now); ipHits.set(k, arr);
  return arr.length > max;
}
setInterval(() => ipHits.clear(), 6 * 3600e3).unref();
const clientIp = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';

function savePhoto(dataUrl, id, n) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64'); if (buf.length > 3 * 1024 * 1024) return null;
  const name = `${id}-${n}-${crypto.randomBytes(6).toString('hex')}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  fs.writeFileSync(path.join(UPLOADS, name), buf);
  return { url: '/uploads/' + name, file: name };
}

// ---------- telegram ----------
const DEFAULT_NAMES = {
  cats: { auto: 'Авто и запчасти', clothes: 'Одежда', shoes: 'Обувь', watches: 'Часы', bags: 'Сумки и клатчи', wallets: 'Кошельки и аксессуары', perfume: 'Парфюмерия', textile: 'Текстиль и ткани', furniture: 'Мебель', kids: 'Детская одежда', home: 'Для дома', used: 'Б/У с историей' },
  grades: { orig: 'Оригинал', lux: 'Люкс-копия', dup: 'Дубликат', new: 'Новое', used: 'Б/У', a_off: 'Оригинал снятый, в цвет', a_new: 'Новый оригинал под покраску', a_newp: 'Новый оригинал, окрашен в цвет', a_anp: 'Аналог, окрашен в цвет' },
};
function names() {
  const c = getCfg('catalog'); const out = { cats: { ...DEFAULT_NAMES.cats }, grades: { ...DEFAULT_NAMES.grades } };
  if (c) { (c.cats || []).forEach(x => out.cats[x.id] = x.name); (c.grades || []).forEach(x => out.grades[x.id] = x.name); }
  return out;
}
async function tg(method, body) {
  if (!TG_TOKEN || !TG_CHAT) return;
  try {
    const opts = body instanceof FormData ? { method: 'POST', body } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, opts);
    if (!r.ok) console.error('telegram', method, r.status, (await r.text()).slice(0, 200));
  } catch (e) { console.error('telegram', method, e.message); }
}
async function notifyNew(r) {
  const n = names();
  const text = ['🆕 Новая заявка', [n.cats[r.cat] || r.cat, r.sub].filter(Boolean).join(' · '), r.title,
    r.grade && 'Класс: ' + (n.grades[r.grade] || r.grade), r.size && 'Размер: ' + r.size, r.color && 'Цвет: ' + r.color,
    r.qty && 'Кол-во: ' + r.qty, r.budget && 'Бюджет: ' + r.budget, r.desc,
    'Клиент: ' + [r.name, r.city].filter(Boolean).join(', ') + ' · ' + r.contact,
    SITE_URL && SITE_URL + '/#admin'].filter(Boolean).join('\n').slice(0, 1000);
  const photos = (r.photos || []).filter(p => p.file);
  if (!photos.length) return tg('sendMessage', { chat_id: TG_CHAT, text, disable_web_page_preview: true });
  const fd = new FormData(); fd.append('chat_id', TG_CHAT);
  fd.append('media', JSON.stringify(photos.map((p, i) => ({ type: 'photo', media: 'attach://p' + i, ...(i === 0 ? { caption: text } : {}) }))));
  photos.forEach((p, i) => fd.append('p' + i, new Blob([fs.readFileSync(path.join(UPLOADS, p.file))], { type: 'image/jpeg' }), p.file));
  return tg('sendMediaGroup', fd);
}

// ---------- static ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveFile(res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- API ----------
const REQ_FIELDS = { cat: 40, sub: 80, grade: 40, title: 140, size: 80, color: 60, qty: 20, budget: 60, desc: 2000, name: 60, contact: 80, city: 60 };
const STATUSES = ['new', 'work', 'done', 'closed'];

async function api(req, res, url) {
  const p = url.pathname, m = req.method;
  const admin = isAdmin(req);

  if (p === '/api/public' && m === 'GET') return send(res, 200, { site: getCfg('site'), catalog: getCfg('catalog'), admin });

  if (p === '/api/requests' && m === 'POST') {
    if (limited(clientIp(req), 'new', 12, 3600e3)) return send(res, 429, { error: 'Слишком много заявок. Попробуйте позже.' });
    const b = await readBody(req, 14 * 1024 * 1024);
    const r = {}; for (const [k, max] of Object.entries(REQ_FIELDS)) r[k] = str(b[k], max);
    if (!r.title || !r.name || !r.contact) return send(res, 400, { error: 'Укажите, что ищете, имя и контакт.' });
    const id = newId(), token = crypto.randomBytes(18).toString('hex');
    r.photos = (Array.isArray(b.photos) ? b.photos.slice(0, 4) : []).map((d, i) => savePhoto(d, id, i)).filter(Boolean);
    r.status = 'new';
    const createdAt = Date.now();
    q.insReq.run(id, token, createdAt, JSON.stringify(r));
    notifyNew(r);
    return send(res, 200, { id, token, createdAt });
  }

  if (p === '/api/my' && m === 'POST') {
    const b = await readBody(req, 64 * 1024);
    const out = { requests: [], offers: [] };
    for (const t of (Array.isArray(b.tokens) ? b.tokens.slice(0, 200) : [])) {
      const row = q.getReq.get(String(t.id || '')); if (!row || !safeEq(row.token, String(t.token || ''))) continue;
      out.requests.push(reqRow(row)); out.offers.push(...q.offByReq.all(row.id).map(offRow));
    }
    return send(res, 200, out);
  }

  let mm = /^\/api\/requests\/([\w-]+)\/(accept|cancel)$/.exec(p);
  if (mm && m === 'POST') {
    const b = await readBody(req, 16 * 1024);
    const row = q.getReq.get(mm[1]); if (!row || !safeEq(row.token, String(b.token || ''))) return send(res, 404, { error: 'Заявка не найдена' });
    const r = JSON.parse(row.json);
    if (mm[2] === 'accept') {
      const off = q.offByReq.all(row.id).find(o => o.id === b.offerId); if (!off) return send(res, 404, { error: 'Предложение не найдено' });
      r.status = 'done'; r.chosenOffer = off.id;
      const o = JSON.parse(off.json);
      tg('sendMessage', { chat_id: TG_CHAT, text: `✅ Клиент принял предложение\n${r.title}\nЦена: ${o.price}${o.days ? '\nСрок: ' + o.days : ''}\nКлиент: ${r.name} · ${r.contact}` });
    } else { r.status = 'closed'; }
    q.updReq.run(JSON.stringify(r), row.id);
    return send(res, 200, { ok: true });
  }

  // ----- admin -----
  if (p === '/api/admin/login' && m === 'POST') {
    if (limited(clientIp(req), 'login', 10, 900e3)) return send(res, 429, { error: 'Слишком много попыток. Подождите 15 минут.' });
    const b = await readBody(req, 4096);
    if (!ADMIN_PASSWORD || !safeEq(String(b.password || ''), ADMIN_PASSWORD)) return send(res, 401, { error: 'Неверный пароль' });
    const exp = String(Date.now() + 30 * 864e5);
    const secure = (req.headers['x-forwarded-proto'] === 'https' || SITE_URL.startsWith('https')) ? '; Secure' : '';
    return send(res, 200, { ok: true }, { 'Set-Cookie': `sb_admin=${encodeURIComponent(exp + '.' + sign(exp))}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 86400}${secure}` });
  }
  if (p === '/api/admin/logout' && m === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': 'sb_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
  if (p.startsWith('/api/admin/') && !admin) return send(res, 401, { error: 'Нужен вход' });

  if (p === '/api/admin/state' && m === 'GET') return send(res, 200, { requests: q.allReq.all().map(reqRow), offers: q.allOff.all().map(offRow) });

  if (p === '/api/admin/offers' && m === 'POST') {
    const b = await readBody(req, 32 * 1024);
    const row = q.getReq.get(String(b.reqId || '')); if (!row) return send(res, 404, { error: 'Заявка не найдена' });
    const o = { price: str(b.price, 40), days: str(b.days, 40), comment: str(b.comment, 1200) };
    if (!o.price) return send(res, 400, { error: 'Укажите цену' });
    const id = newId(); q.insOff.run(id, row.id, Date.now(), JSON.stringify(o));
    const r = JSON.parse(row.json); if (r.status === 'new') { r.status = 'work'; q.updReq.run(JSON.stringify(r), row.id); }
    return send(res, 200, { id });
  }
  mm = /^\/api\/admin\/offers\/([\w-]+)$/.exec(p);
  if (mm && m === 'DELETE') { q.delOff.run(mm[1]); return send(res, 200, { ok: true }); }

  mm = /^\/api\/admin\/requests\/([\w-]+)$/.exec(p);
  if (mm && m === 'PATCH') {
    const b = await readBody(req, 4096); const row = q.getReq.get(mm[1]); if (!row) return send(res, 404, { error: 'Не найдено' });
    if (!STATUSES.includes(b.status)) return send(res, 400, { error: 'Неверный статус' });
    const r = JSON.parse(row.json); r.status = b.status; q.updReq.run(JSON.stringify(r), row.id); return send(res, 200, { ok: true });
  }
  if (mm && m === 'DELETE') {
    const row = q.getReq.get(mm[1]);
    if (row) { for (const ph of JSON.parse(row.json).photos || []) fs.rm(path.join(UPLOADS, path.basename(ph.file || '')), () => {}); q.delOffByReq.run(row.id); q.delReq.run(row.id); }
    return send(res, 200, { ok: true });
  }
  mm = /^\/api\/admin\/config\/(catalog|site)$/.exec(p);
  if (mm && m === 'PUT') { const b = await readBody(req, 512 * 1024); q.setCfg.run(mm[1], JSON.stringify(b.value ?? null)); return send(res, 200, { ok: true }); }
  if (p === '/api/admin/telegram-test' && m === 'POST') {
    if (!TG_TOKEN || !TG_CHAT) return send(res, 400, { error: 'Telegram не настроен на сервере' });
    await tg('sendMessage', { chat_id: TG_CHAT, text: '✅ Salimov Buyer: Telegram работает' }); return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Not found' });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname.startsWith('/uploads/')) return serveFile(res, path.join(UPLOADS, path.basename(url.pathname)), 'public, max-age=31536000, immutable');
    let rel = decodeURIComponent(url.pathname); if (rel === '/' || rel.endsWith('/')) rel += 'index.html';
    const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
    return serveFile(res, file, rel.endsWith('.html') ? 'no-cache' : 'public, max-age=3600');
  } catch (e) {
    if (!res.headersSent) send(res, e.code === 413 ? 413 : e.code === 400 ? 400 : 500, { error: e.code === 413 ? 'Слишком большие фото' : 'Ошибка сервера' });
    if (!e.code) console.error(e);
  }
}).listen(PORT, process.env.HOST || '0.0.0.0', () => console.log(`Salimov Buyer on :${PORT} (telegram ${TG_TOKEN && TG_CHAT ? 'on' : 'off'}, admin ${ADMIN_PASSWORD ? 'on' : 'NO PASSWORD SET'})`));
