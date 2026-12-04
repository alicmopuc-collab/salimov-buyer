// Salimov Buyer: shared API logic. Storage is pluggable (SQLite on a VPS, Redis on Vercel).
'use strict';
const crypto = require('node:crypto');

const DEFAULT_NAMES = {
  cats: { cut: 'Распил и разбор', auto: 'Кузов и оптика', wheels: 'Диски и шины', motor: 'Двигатели и КПП', interior: 'Салон', clothes: 'Одежда', shoes: 'Обувь', watches: 'Часы', bags: 'Сумки и клатчи', wallets: 'Кошельки и аксессуары', perfume: 'Парфюмерия', textile: 'Текстиль и ткани', furniture: 'Мебель', kids: 'Детская одежда', home: 'Для дома', used: 'Б/У с историей' },
  grades: { orig: 'Оригинал', lux: 'Люкс-копия', dup: 'Дубликат', new: 'Новое', used: 'Б/У', a_off: 'Оригинал снятый, в цвет', a_new: 'Новый оригинал под покраску', a_newp: 'Новый оригинал, окрашен в цвет', a_anp: 'Аналог, окрашен в цвет' },
};
const REQ_FIELDS = { cat: 40, sub: 80, grade: 40, title: 140, size: 80, color: 60, qty: 20, budget: 60, desc: 2000, name: 60, contact: 80, city: 60 };
const STATUSES = ['new', 'work', 'done', 'closed'];

const newId = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const str = (v, max) => String(v ?? '').trim().slice(0, max);
function safeEq(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function send(res, code, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}
function streamBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too_large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('bad_json'), { code: 400 })); } });
    req.on('error', reject);
  });
}
const clientIp = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '';
function parsePhoto(dataUrl) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64'); if (buf.length > 3 * 1024 * 1024) return null;
  return { buf, ext: m[1] === 'jpeg' ? 'jpg' : m[1], mime: 'image/' + m[1] };
}

/**
 * store: async { insReq, getReq, updReq, delReq, allReq, insOff, delOff, offByReq, allOff, getCfg, setCfg,
 *                savePhoto(name, buf, mime) -> url, readPhoto(name) -> Buffer|null, delPhoto(name), limited(key, max, ms) }
 * rows: request {id, token, createdAt, data}, offer {id, reqId, createdAt, data}
 */
function createApi(store, env) {
  const ADMIN_PASSWORD = env.ADMIN_PASSWORD || '';
  const TG_TOKEN = env.TELEGRAM_BOT_TOKEN || '';
  const TG_CHAT = env.TELEGRAM_CHAT_ID || '';
  const SITE_URL = (env.SITE_URL || '').replace(/\/$/, '');
  const SECRET = env.SECRET;
  const readBody = env.readBody || streamBody;

  const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
  // Admin session cookie: exp.gen.sig. Bumping "sessgen" signs out every device at once.
  const sessGen = async () => String((await store.getCfg('sessgen')) || 1);
  async function isAdmin(req) {
    const m = /(?:^|;\s*)sb_admin=([^;]+)/.exec(req.headers.cookie || ''); if (!m) return false;
    const [exp, gen, sig] = decodeURIComponent(m[1]).split('.');
    if (!exp || !gen || !sig || !(+exp > Date.now())) return false;
    return gen === await sessGen() && safeEq(sig, sign('v2|' + exp + '|' + gen));
  }
  // Telegram Mini App: initData signed by the bot token; only the owner's Telegram id gets admin
  function tgWebAppUser(initData) {
    if (!TG_TOKEN || !initData) return null;
    const params = new URLSearchParams(String(initData)); const hash = params.get('hash'); if (!hash) return null;
    params.delete('hash');
    const dcs = [...params.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => k + '=' + v).join('\n');
    const key = crypto.createHmac('sha256', 'WebAppData').update(TG_TOKEN).digest();
    if (!safeEq(crypto.createHmac('sha256', key).update(dcs).digest('hex'), hash)) return null;
    if (Date.now() / 1000 - +params.get('auth_date') > 86400) return null;
    try { return JSON.parse(params.get('user') || 'null'); } catch { return null; }
  }
  async function adminCookie(req) {
    const exp = String(Date.now() + 30 * 864e5), gen = await sessGen();
    const secure = (req.headers['x-forwarded-proto'] === 'https' || SITE_URL.startsWith('https')) ? '; Secure' : '';
    return `sb_admin=${encodeURIComponent(exp + '.' + gen + '.' + sign('v2|' + exp + '|' + gen))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${secure}`;
  }
  // urlencoded form body (from the Telegram login page)
  async function readForm(req) {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') return Object.fromEntries(new URLSearchParams(req.body));
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 4096) break; chunks.push(c); }
    return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
  }
  const reqOut = r => ({ ...r.data, id: r.id, createdAt: r.createdAt });
  const offOut = o => ({ ...o.data, id: o.id, reqId: o.reqId, createdAt: o.createdAt });

  async function names() {
    const c = await store.getCfg('catalog'); const out = { cats: { ...DEFAULT_NAMES.cats }, grades: { ...DEFAULT_NAMES.grades } };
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
  async function notifyNew(r, bufs) {
    const n = await names();
    const text = ['🆕 Новая заявка', [n.cats[r.cat] || r.cat, r.sub].filter(Boolean).join(' · '), r.title,
      r.grade && 'Класс: ' + (n.grades[r.grade] || r.grade), r.size && 'Размер: ' + r.size, r.color && 'Цвет: ' + r.color,
      r.qty && 'Кол-во: ' + r.qty, r.budget && 'Бюджет: ' + r.budget, r.desc,
      'Клиент: ' + [r.name, r.city].filter(Boolean).join(', ') + ' · ' + r.contact,
      SITE_URL && SITE_URL + '/#admin'].filter(Boolean).join('\n').slice(0, 1000);
    if (!bufs.length) return tg('sendMessage', { chat_id: TG_CHAT, text, disable_web_page_preview: true });
    const fd = new FormData(); fd.append('chat_id', TG_CHAT);
    fd.append('media', JSON.stringify(bufs.map((p, i) => ({ type: 'photo', media: 'attach://p' + i, ...(i === 0 ? { caption: text } : {}) }))));
    bufs.forEach((p, i) => fd.append('p' + i, new Blob([p.buf], { type: p.mime }), p.name));
    return tg('sendMediaGroup', fd);
  }

  async function api(req, res, p) {
    const m = req.method;
    const admin = await isAdmin(req);

    if (p === '/api/public' && m === 'GET') return send(res, 200, { site: await store.getCfg('site'), catalog: await store.getCfg('catalog'), admin });

    if (p === '/api/requests' && m === 'POST') {
      if (await store.limited(clientIp(req) + '|new', 12, 3600e3)) return send(res, 429, { error: 'Слишком много заявок. Попробуйте позже.' });
      const b = await readBody(req, 14 * 1024 * 1024);
      const r = {}; for (const [k, max] of Object.entries(REQ_FIELDS)) r[k] = str(b[k], max);
      if (!r.title || !r.name || !r.contact) return send(res, 400, { error: 'Укажите, что ищете, имя и контакт.' });
      const id = newId(), token = crypto.randomBytes(18).toString('hex');
      const bufs = (Array.isArray(b.photos) ? b.photos.slice(0, 4) : []).map(parsePhoto).filter(Boolean)
        .map((ph, i) => ({ ...ph, name: `${id}-${i}-${crypto.randomBytes(6).toString('hex')}.${ph.ext}` }));
      r.photos = [];
      for (const ph of bufs) r.photos.push({ url: await store.savePhoto(ph.name, ph.buf, ph.mime), file: ph.name });
      r.status = 'new';
      const createdAt = Date.now();
      await store.insReq({ id, token, createdAt, data: r });
      await notifyNew(r, bufs);
      return send(res, 200, { id, token, createdAt });
    }

    if (p === '/api/my' && m === 'POST') {
      const b = await readBody(req, 64 * 1024);
      const out = { requests: [], offers: [] };
      for (const t of (Array.isArray(b.tokens) ? b.tokens.slice(0, 200) : [])) {
        const row = await store.getReq(String(t.id || '')); if (!row || !safeEq(row.token, String(t.token || ''))) continue;
        out.requests.push(reqOut(row)); out.offers.push(...(await store.offByReq(row.id)).map(offOut));
      }
      return send(res, 200, out);
    }

    let mm = /^\/api\/requests\/([\w-]+)\/(accept|cancel)$/.exec(p);
    if (mm && m === 'POST') {
      const b = await readBody(req, 16 * 1024);
      const row = await store.getReq(mm[1]); if (!row || !safeEq(row.token, String(b.token || ''))) return send(res, 404, { error: 'Заявка не найдена' });
      const r = row.data;
      if (mm[2] === 'accept') {
        const off = (await store.offByReq(row.id)).find(o => o.id === b.offerId); if (!off) return send(res, 404, { error: 'Предложение не найдено' });
        r.status = 'done'; r.chosenOffer = off.id;
        const o = off.data;
        await tg('sendMessage', { chat_id: TG_CHAT, text: `✅ Клиент принял предложение\n${r.title}\nЦена: ${o.price}${o.days ? '\nСрок: ' + o.days : ''}\nКлиент: ${r.name} · ${r.contact}` });
      } else { r.status = 'closed'; }
      await store.updReq(row.id, r);
      return send(res, 200, { ok: true });
    }

    // ----- admin -----
    if (p === '/api/admin/login' && m === 'POST') {
      if (await store.limited(clientIp(req) + '|login', 10, 900e3)) return send(res, 429, { error: 'Слишком много попыток. Подождите 15 минут.' });
      const b = await readBody(req, 4096);
      if (!ADMIN_PASSWORD || !safeEq(String(b.password || ''), ADMIN_PASSWORD)) return send(res, 401, { error: 'Неверный пароль' });
      return send(res, 200, { ok: true }, { 'Set-Cookie': await adminCookie(req) });
    }
    // Telegram login: the bot sends a one-time link to the owner's chat (only TELEGRAM_CHAT_ID receives it)
    if (p === '/api/admin/tg-link' && m === 'POST') {
      if (!TG_TOKEN || !TG_CHAT) return send(res, 400, { error: 'Telegram не настроен на сервере' });
      if (await store.limited(clientIp(req) + '|tglink', 5, 900e3)) return send(res, 429, { error: 'Слишком часто. Подождите 15 минут.' });
      const t = crypto.randomBytes(24).toString('hex');
      await store.setCfg('tglogin', { h: crypto.createHash('sha256').update(t).digest('hex'), exp: Date.now() + 10 * 60e3 });
      const base = SITE_URL || ('https://' + String(req.headers.host || '').replace(/[^\w.:-]/g, ''));
      await tg('sendMessage', { chat_id: TG_CHAT, text: `🔑 Вход в админку Salimov\nСсылка действует 10 минут, один раз:\n${base}/api/admin/tg-login?t=${t}\n\nЕсли вы не запрашивали вход, просто проигнорируйте.`, disable_web_page_preview: true });
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/tg-login' && m === 'GET') {
      const t = String(new URL(req.url, 'http://x').searchParams.get('t') || '').replace(/[^a-f0-9]/g, '');
      const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Вход</title><body style="font:16px system-ui;background:#F2ECE1;color:#1c1812;display:grid;place-items:center;min-height:100vh;margin:0"><form method="post" action="/api/admin/tg-login" style="text-align:center"><input type="hidden" name="t" value="${t}"><p>Вход в админку Salimov</p><button style="font:inherit;padding:14px 28px;border-radius:999px;border:0;background:#1c1812;color:#fff">Войти</button></form>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); return res.end(html);
    }
    if (p === '/api/admin/tg-login' && m === 'POST') {
      if (await store.limited(clientIp(req) + '|tglogin', 10, 900e3)) return send(res, 429, { error: 'Слишком много попыток' });
      const raw = await readForm(req);
      const t = String(raw.t || '').replace(/[^a-f0-9]/g, '');
      const rec = await store.getCfg('tglogin');
      const ok = t && rec && rec.exp > Date.now() && safeEq(crypto.createHash('sha256').update(t).digest('hex'), rec.h);
      if (!ok) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><p style="font:16px system-ui;padding:24px">Ссылка устарела или уже использована. Запросите новую на странице админки.</p>'); }
      await store.setCfg('tglogin', null);
      res.writeHead(303, { Location: '/#admin', 'Set-Cookie': await adminCookie(req), 'Cache-Control': 'no-store' }); return res.end();
    }
    if (p === '/api/admin/tg-webapp' && m === 'POST') {
      const b = await readBody(req, 8192); const u = tgWebAppUser(b.initData);
      if (!u || !TG_CHAT || String(u.id) !== String(TG_CHAT)) return send(res, 200, { ok: false });
      return send(res, 200, { ok: true }, { 'Set-Cookie': await adminCookie(req) });
    }
    if (p === '/api/admin/logout-all' && m === 'POST') {
      if (!admin) return send(res, 401, { error: 'Нужен вход' });
      await store.setCfg('sessgen', +(await sessGen()) + 1);
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'sb_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
    }
    if (p === '/api/admin/logout' && m === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': 'sb_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
    if (p.startsWith('/api/admin/') && !admin) return send(res, 401, { error: 'Нужен вход' });

    if (p === '/api/admin/state' && m === 'GET') return send(res, 200, { requests: (await store.allReq()).map(reqOut), offers: (await store.allOff()).map(offOut) });

    if (p === '/api/admin/offers' && m === 'POST') {
      const b = await readBody(req, 32 * 1024);
      const row = await store.getReq(String(b.reqId || '')); if (!row) return send(res, 404, { error: 'Заявка не найдена' });
      const o = { price: str(b.price, 40), days: str(b.days, 40), comment: str(b.comment, 1200) };
      if (!o.price) return send(res, 400, { error: 'Укажите цену' });
      const id = newId(); await store.insOff({ id, reqId: row.id, createdAt: Date.now(), data: o });
      if (row.data.status === 'new') { row.data.status = 'work'; await store.updReq(row.id, row.data); }
      return send(res, 200, { id });
    }
    mm = /^\/api\/admin\/offers\/([\w-]+)$/.exec(p);
    if (mm && m === 'DELETE') { await store.delOff(mm[1]); return send(res, 200, { ok: true }); }

    mm = /^\/api\/admin\/requests\/([\w-]+)$/.exec(p);
    if (mm && m === 'PATCH') {
      const b = await readBody(req, 4096); const row = await store.getReq(mm[1]); if (!row) return send(res, 404, { error: 'Не найдено' });
      if (!STATUSES.includes(b.status)) return send(res, 400, { error: 'Неверный статус' });
      row.data.status = b.status; await store.updReq(row.id, row.data); return send(res, 200, { ok: true });
    }
    if (mm && m === 'DELETE') {
      const row = await store.getReq(mm[1]);
      if (row) { for (const ph of row.data.photos || []) await store.delPhoto(String(ph.file || '').replace(/[^\w.-]/g, '')); await store.delReq(row.id); }
      return send(res, 200, { ok: true });
    }
    mm = /^\/api\/admin\/config\/(catalog|site)$/.exec(p);
    if (mm && m === 'PUT') { const b = await readBody(req, 512 * 1024); await store.setCfg(mm[1], b.value ?? null); return send(res, 200, { ok: true }); }
    if (p === '/api/admin/telegram-test' && m === 'POST') {
      if (!TG_TOKEN || !TG_CHAT) return send(res, 400, { error: 'Telegram не настроен на сервере' });
      await tg('sendMessage', { chat_id: TG_CHAT, text: '✅ Salimov Buyer: Telegram работает' }); return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Not found' });
  }

  async function handle(req, res, p) {
    try { return await api(req, res, p); }
    catch (e) {
      if (!res.headersSent) send(res, e.code === 413 ? 413 : e.code === 400 ? 400 : 500, { error: e.code === 413 ? 'Слишком большие фото' : 'Ошибка сервера' });
      if (!e.code) console.error(e);
    }
  }
  // Telegram Mini App: the bot's menu button opens the site inside Telegram (needs https SITE_URL)
  async function setupMiniApp() {
    if (!TG_TOKEN || !/^https:\/\//.test(SITE_URL)) return;
    await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Открыть', web_app: { url: SITE_URL + '/' } } });
    await tg('setMyShortDescription', { short_description: 'Найдём любую вещь под ваш запрос: авто и запчасти, одежда, часы, сумки и товары для дома.' });
  }
  return { handle, setupMiniApp, configured: { telegram: !!(TG_TOKEN && TG_CHAT), admin: !!ADMIN_PASSWORD } };
}

module.exports = { createApi };
