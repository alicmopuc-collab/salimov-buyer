// Salimov Buyer on Vercel: the same API as server.js, stored in Upstash Redis (free tier).
// Needs env: KV_REST_API_URL + KV_REST_API_TOKEN (added automatically by the Upstash integration),
// ADMIN_PASSWORD, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, optional SITE_URL, SESSION_SECRET.
'use strict';
const crypto = require('node:crypto');
const { createApi } = require('../lib/core');

const env = process.env;
const R_URL = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const R_TOKEN = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || '';

async function redis(...cmd) {
  const r = await fetch(R_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + R_TOKEN }, body: JSON.stringify(cmd) });
  const j = await r.json(); if (j.error) throw new Error('redis: ' + j.error); return j.result;
}
async function pipe(cmds) {
  const r = await fetch(R_URL + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + R_TOKEN }, body: JSON.stringify(cmds) });
  const j = await r.json(); const bad = j.find?.(x => x.error); if (bad) throw new Error('redis: ' + bad.error); return j.map(x => x.result);
}
const parse = s => (s == null ? null : JSON.parse(s));
const hashVals = arr => { const out = []; for (let i = 1; i < (arr || []).length; i += 2) out.push(JSON.parse(arr[i])); return out; };
const byNewest = (a, b) => b.createdAt - a.createdAt;

// Keys: hash "req" id -> {id,token,createdAt,data}; hash "off" id -> {id,reqId,createdAt,data};
// "cfg:<key>" -> json; "ph:<file>" -> base64 photo; "rl:<key>" -> counter with expiry.
const store = {
  async insReq(r) { await redis('HSET', 'req', r.id, JSON.stringify(r)); },
  async getReq(id) { return parse(await redis('HGET', 'req', id)); },
  async updReq(id, data) { const r = await this.getReq(id); if (r) { r.data = data; await redis('HSET', 'req', id, JSON.stringify(r)); } },
  async delReq(id) {
    const offs = await this.offByReq(id);
    await pipe([['HDEL', 'req', id], ...offs.map(o => ['HDEL', 'off', o.id])]);
  },
  async allReq() { return hashVals(await redis('HGETALL', 'req')).sort(byNewest); },
  async insOff(o) { await redis('HSET', 'off', o.id, JSON.stringify(o)); },
  async delOff(id) { await redis('HDEL', 'off', id); },
  async offByReq(id) { return (await this.allOff()).filter(o => o.reqId === id); },
  async allOff() { return hashVals(await redis('HGETALL', 'off')).sort(byNewest); },
  async getCfg(k) { return parse(await redis('GET', 'cfg:' + k)); },
  async setCfg(k, v) { await redis('SET', 'cfg:' + k, JSON.stringify(v)); },
  async savePhoto(name, buf, mime) { await redis('SET', 'ph:' + name, mime + ';' + buf.toString('base64')); return '/uploads/' + name; },
  async readPhoto(name) { const v = await redis('GET', 'ph:' + name); if (!v) return null; const i = v.indexOf(';'); return { mime: v.slice(0, i), buf: Buffer.from(v.slice(i + 1), 'base64') }; },
  async delPhoto(name) { if (name) await redis('DEL', 'ph:' + name); },
  async limited(key, max, windowMs) {
    const [n] = await pipe([['INCR', 'rl:' + key], ['PEXPIRE', 'rl:' + key, String(windowMs), 'NX']]);
    return n > max;
  },
};

const SECRET = env.SESSION_SECRET || crypto.createHash('sha256').update('salimov|' + (env.ADMIN_PASSWORD || '') + '|' + R_TOKEN).digest('hex');

// Vercel buffers the body before calling us; use it when it is there.
async function readBody(req, limit) {
  if (+(req.headers['content-length'] || 0) > limit) throw Object.assign(new Error('too_large'), { code: 413 });
  let b; try { b = req.body; } catch { throw Object.assign(new Error('bad_json'), { code: 400 }); }
  if (b && typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  if (typeof b === 'string' || Buffer.isBuffer(b)) { try { return b.length ? JSON.parse(b.toString()) : {}; } catch { throw Object.assign(new Error('bad_json'), { code: 400 }); } }
  return {};
}

const { handle } = createApi(store, { ...env, SECRET, readBody });

module.exports = async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!R_URL || !R_TOKEN) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Подключите Upstash Redis в настройках проекта Vercel (Storage).'); }
  const photo = url.searchParams.get('__photo');
  if (photo != null || url.pathname.startsWith('/uploads/')) {
    const name = (photo ?? url.pathname.slice(9)).replace(/[^\w.-]/g, '');
    const ph = name && await store.readPhoto(name);
    if (!ph) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': ph.mime, 'Content-Length': ph.buf.length, 'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    return res.end(ph.buf);
  }
  const p = url.searchParams.get('__p');
  return handle(req, res, p != null ? '/api/' + p.replace(/^\/+/, '') : url.pathname);
};
