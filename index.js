// routes/index.js — wallet / orders / admin-approval API for the plain-http server.js
const crypto = require('crypto');

// SMS text from the phone has raw newlines; hand-built JSON bodies break on them, so parse tolerantly.
function readRawBody(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('too_large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function parseLoose(txt) {
  txt = String(txt || '').trim();
  if (!txt) return {};
  try { return JSON.parse(txt); } catch (_) {}
  try { return JSON.parse(txt.replace(/[\r\n\t]+/g, ' ')); } catch (_) {}
  const o = {}; new URLSearchParams(txt).forEach((v, k) => { o[k] = v; });
  return o;
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; this.expose = true; } }

module.exports = function createApi(deps) {
  const uri = (process.env.MONGODB_URI || process.env.MONGO_URI || '').trim();
  let connecting = null;
  let M = null;

  function connect() {
    if (!uri) throw new HttpError(503, 'Wallet/orders are not available yet: MONGODB_URI is not set on the server.');
    if (!connecting) {
      const mongoose = require('mongoose');
      connecting = mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 })
        .then(() => { M = require('../models'); })
        .catch((e) => { connecting = null; console.error('MongoDB connect error:', e.message); throw new HttpError(503, 'Database is not reachable right now. Please try again.'); });
    }
    return connecting;
  }

  const hits = new Map();
  function limit(key, max, windowMs) {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || now - h.first > windowMs) { hits.set(key, { n: 1, first: now }); return; }
    if (++h.n > max) throw new HttpError(429, 'Too many requests. Please wait a few minutes.');
  }
  setInterval(() => { const now = Date.now(); hits.forEach((v, k) => { if (now - v.first > 15 * 60 * 1000) hits.delete(k); }); }, 5 * 60 * 1000).unref();

  const ctxBase = { deps, HttpError, limit, crypto, M: () => M, paymentInfo };

  async function handle(req, res, pathname) {
    const isUser = pathname === '/api/orders' || pathname.startsWith('/api/orders/') || pathname.startsWith('/api/wallet/');
    const isAdminR = pathname.startsWith('/api/admin/orders') || pathname.startsWith('/api/admin/addmoney') || pathname.startsWith('/api/admin/codes') || pathname.startsWith('/api/admin/users') || pathname.startsWith('/api/admin/payment') || pathname.startsWith('/api/admin/dashboard') || pathname.startsWith('/api/admin/sms') || pathname.startsWith('/api/admin/db/');
    const isBc = pathname === '/api/bctopup/callback' && (req.method === 'POST' || req.method === 'GET');
    const isSms = pathname === '/api/sms/incoming' && req.method === 'POST';
    if (!isUser && !isAdminR && !isBc && !isSms) return false;
    try {
      if (isSms) {
        // Merchant phone (MacroDroid) forwards every payment SMS here. Secret = Render env SMS_SECRET (or SMS_WEBHOOK_SECRET), sent in header X-Secret / X-SMS-Secret.
        let secret = (process.env.SMS_WEBHOOK_SECRET || process.env.SMS_SECRET || '').trim();
        // অ্যাডমিন প্যানেলের "SMS auto-add" থেকে সিক্রেট বদলানো থাকলে সেটাই চলবে
        try { await connect(); const sd = await M.Setting.findOne({ key: 'sms' }).lean(); if (sd && sd.value && sd.value.secret) secret = String(sd.value.secret).trim(); } catch (_) {}
        if (!secret) throw new HttpError(503, 'SMS webhook is not configured.');
        const qs = new URL(req.url, 'http://x').searchParams;
        const b = parseLoose(await readRawBody(req, 8192));
        const given = Buffer.from(String(b.secret || req.headers['x-sms-secret'] || req.headers['x-secret'] || qs.get('s') || ''));
        const want = Buffer.from(secret);
        if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) { console.log('sms-in REJECTED(401): সিক্রেট ভুল বা নেই — URL-এর ?s= আর Render SMS_SECRET মেলান'); throw new HttpError(401, 'Unauthorized'); }
        limit('smsin', 600, 10 * 60 * 1000);
        const text = String(b.text || b.message || b.body || b.content || '');
        const from = String(b.sender || b.from || b.number || '');
        if (!text.trim()) { console.log('sms-in REJECTED(400): text খালি। অ্যাপ থেকে আসা কী: ' + Object.keys(b).join(',')); throw new HttpError(400, 'No text'); }
        await connect();
        const r = await require('../services/paymentVerify').saveIncomingSms(text, from);
        console.log('sms-in', r.saved ? ('saved' + (r.autoCredited ? ' + auto-credited' : ' (pending request না থাকায় অপেক্ষায়)')) : ('skipped:' + r.reason), '| from=' + from + ' | text=' + text.replace(/\s+/g, ' ').slice(0, 90));
        deps.sendJson(res, 200, { ok: true, saved: !!r.saved, reason: r.reason || '' });
        return true;
      }
      if (isBc) {
        // BC Topup reports the final result here. The URL carries BCTOPUP_CALLBACK_SECRET (set in Render env).
        const secret = (process.env.BCTOPUP_CALLBACK_SECRET || '').trim();
        if (!secret) throw new HttpError(503, 'Callback is not configured.');
        limit('bcin', 300, 10 * 60 * 1000);
        const qs = new URL(req.url, 'http://x').searchParams;
        const given = Buffer.from(String(qs.get('s') || req.headers['x-callback-secret'] || ''));
        const want = Buffer.from(secret);
        if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw new HttpError(401, 'Unauthorized');
        let b = {};
        if (req.method === 'POST') { try { b = await deps.readJson(req, 8192); } catch (e) { if (!e || e.message !== 'bad_json') throw e; } }
        qs.forEach((v, k) => { if (k !== 's' && b[k] == null) b[k] = v; });
        await connect();
        const r = await require('../services/bctopup').handleCallback(b);
        deps.sendJson(res, 200, { ok: !!r.ok });
        return true;
      }
      if (isAdminR && !deps.isAdmin(req)) throw new HttpError(401, 'লগইন করুন');
      let customer = null;
      if (isUser) { customer = deps.getCustomer(req); if (!customer) throw new HttpError(401, 'Please log in first'); }
      await connect();
      const ctx = Object.assign({}, ctxBase, { req, res, pathname, method: req.method, user: customer, models: M });
      const mods = isAdminR ? [require('./admin')] : [require('./wallet'), require('./orders')];
      for (const m of mods) { if (await m.handle(ctx)) return true; }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (e && e.message === 'too_large') deps.sendJson(res, 413, { error: 'Data too large' });
      else if (e && e.message === 'bad_json') deps.sendJson(res, 400, { error: 'Bad request data' });
      else if (e && e.expose) deps.sendJson(res, e.status, { error: e.message });
      else { console.error('api error', e); deps.sendJson(res, 500, { error: 'Server error' }); }
    }
    return true;
  }

  // Payment numbers: saved from the admin panel (MongoDB); falls back to the old PAY_* settings if never saved.
  async function paymentInfo() {
    const env = { bkash: (process.env.PAY_BKASH || '').trim(), nagad: (process.env.PAY_NAGAD || '').trim(), rocket: (process.env.PAY_ROCKET || '').trim() };
    try {
      if (!uri) return env;
      await connect();
      const d = await M.Setting.findOne({ key: 'payment' }).lean();
      const v = (d && d.value) || {};
      const out = {};
      ['bkash', 'nagad', 'rocket'].forEach((k) => { out[k] = typeof v[k] === 'string' ? v[k] : env[k]; });
      return out;
    } catch (_) { return env; }
  }

  async function balanceOf(customerId) {
    try {
      if (!uri) return 0;
      await connect();
      return await require('../services/wallet').balanceOf(customerId);
    } catch (_) { return 0; }
  }

  return { handle, balanceOf, paymentInfo, HttpError };
};
module.exports.HttpError = HttpError;
