// services/bctopup.js — sends paid Free Fire UID top-up orders AND Unipin code (voucher) orders to BC Topup automatically.
// Voucher packages: no Player UID; the request is { item, orderid, url }; the code from BC Topup's answer is saved on the order (deliveredCode).
//
// Render → Environment (the API key is NEVER written in code):
//   BCTOPUP_API_KEY          your BC Topup API key
//   BCTOPUP_RESELLER_ID      your Reseller ID (BC Topup → API Management → Copy ID)
//   BCTOPUP_CALLBACK_SECRET  a long random text that you make up
//   BCTOPUP_ENABLED          "true" turns it on; anything else (or missing) = off
//   BCTOPUP_TEST_UIDS        optional: only these Player UIDs are sent (comma separated). Empty = everyone
//   BCTOPUP_ITEM_MAP         optional JSON: {"Package name on your site":"item code"}
//   PUBLIC_URL               optional; defaults to Render's RENDER_EXTERNAL_URL
//
// Order flow (bc.state on the Order):
//   ''  → 'sending' (claimed atomically: one order can never be sent twice)
//       → 'success'     BC Topup said success  → order Completed
//       → 'failed'      BC Topup said failed   → order Rejected + money back to wallet
//       → 'processing'  timeout / network / unknown answer → NOT sent again, waits for the callback
//       → 'error'       BC Topup refused the request (bad key, low balance...) → stays Pending, admin can retry
const { Order } = require('../models');
const wallet = require('./wallet');

const API_BASE = 'https://bctopup.com/base';
const TIMEOUT_MS = 25000;

// "BD" UID top-up item codes from the BC Topup price list (<diamonds>bd)
const DIAMONDS = new Set([25, 50, 100, 115, 240, 355, 480, 610, 850, 1090, 1240, 2530, 5060, 7590, 10120, 12650, 15180, 17710, 20240]);
const MEMBERSHIP = {
  'weekly lite': 'litebd', 'weekly lite membership': 'litebd',
  'weekly': 'weeklybd', 'weekly membership': 'weeklybd',
  'monthly': 'monthlybd', 'monthly membership': 'monthlybd'
};
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Package list from the website (name, price, bcCode, voucher) — handed over by routes/orders.js and routes/admin.js
let pkgLookup = null;
function setLookup(fn) { if (typeof fn === 'function') pkgLookup = fn; }
function pkgFor(packageName) {
  if (!pkgLookup) return null;
  try {
    const list = pkgLookup() || [];
    for (let i = 0; i < list.length; i++) if (list[i] && list[i].name === packageName) return list[i];
  } catch (e) { /* ignore */ }
  return null;
}

function env(k) { return String(process.env[k] || '').trim(); }
function enabled() { return ['true', '1', 'yes', 'on'].includes(env('BCTOPUP_ENABLED').toLowerCase()); }
function testUids() { return env('BCTOPUP_TEST_UIDS').split(/[\s,]+/).filter(Boolean); }

// Package name on your site → BC Topup item code. Unknown name → null (order stays Pending for manual handling).
function itemFor(packageName) {
  const raw = String(packageName || '').trim();
  let custom = {};
  try { custom = JSON.parse(env('BCTOPUP_ITEM_MAP') || '{}'); } catch (e) { console.error('[bctopup] BCTOPUP_ITEM_MAP is not valid JSON'); }
  // 1) the "BC Topup item code" typed on the package in /admin
  const pk = pkgFor(raw);
  if (pk && pk.bcCode && /^[a-z0-9._-]{2,60}$/i.test(String(pk.bcCode))) return String(pk.bcCode);
  // 2) BCTOPUP_ITEM_MAP (old way), 3) guess from the name
  if (own(custom, raw) && /^[a-z0-9]{2,30}$/i.test(String(custom[raw]))) return String(custom[raw]);
  const n = raw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const m = n.match(/^(\d{1,6}) ?(diamonds?|daimonds?|dm)$/);
  if (m && DIAMONDS.has(Number(m[1]))) return m[1] + 'bd';
  return own(MEMBERSHIP, n) ? MEMBERSHIP[n] : null;
}

function endpoint() {
  const full = env('BCTOPUP_ENDPOINT');
  if (full) return full;
  const id = env('BCTOPUP_RESELLER_ID');
  return id ? API_BASE + '?resaler=' + encodeURIComponent(id) : '';
}
function callbackUrl() {
  const base = (env('PUBLIC_URL') || env('RENDER_EXTERNAL_URL')).replace(/\/+$/, '');
  const s = env('BCTOPUP_CALLBACK_SECRET');
  return base && s ? base + '/api/bctopup/callback?s=' + encodeURIComponent(s) : '';
}
function configProblem() {
  if (!env('BCTOPUP_API_KEY')) return 'BCTOPUP_API_KEY is not set';
  if (!endpoint()) return 'BCTOPUP_RESELLER_ID is not set';
  if (!callbackUrl()) return 'PUBLIC_URL / BCTOPUP_CALLBACK_SECRET is not set';
  return '';
}

// Can this order be sent automatically right now?  → { ok, item } or { ok:false, reason }
function eligibility(order) {
  if (!enabled()) return { ok: false, reason: 'disabled' };
  const t = testUids(); // test mode: only listed UIDs are sent, so code (voucher) orders (no UID) stay manual while testing
  if (t.length && !t.includes(String(order.uid))) return { ok: false, reason: 'not-test-uid' };
  const item = itemFor(order.packageName);
  if (!item) return { ok: false, reason: 'no-item' };
  const p = configProblem();
  if (p) return { ok: false, reason: p };
  return { ok: true, item };
}

const OPEN = { $in: ['sending', 'processing'] };

function isVoucherOrder(order) {
  if (order && order.voucher) return true;
  const p = order && pkgFor(order.packageName);
  return !!(p && p.voucher);
}

// Finds the voucher code(s) in BC Topup's answer / callback. Field names are matched loosely (code, voucher, pin, serial...).
const CODE_KEYS = /^(code|codes|voucher|vouchers|voucher_code|vouchercode|unipin_code|unipincode|unipin|pin|pins|pin_code|pincode|redeem_code|redeemcode|serial_code|card_code)$/i;
function extractCodes(data) {
  const out = [];
  const add = (v) => { const s = String(v).trim(); if (s.length >= 4 && s.length <= 200 && out.indexOf(s) < 0) out.push(s); };
  const take = (v, depth) => {
    if (v == null) return;
    if (typeof v === 'string' || typeof v === 'number') return add(v);
    if (Array.isArray(v)) return v.slice(0, 10).forEach((x) => take(x, depth + 1));
    if (typeof v === 'object' && depth < 4) walk(v, depth + 1);
  };
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 4) return;
    Object.keys(o).forEach((k) => {
      if (CODE_KEYS.test(k)) take(o[k], depth);
      else if (o[k] && typeof o[k] === 'object') walk(o[k], depth + 1);
    });
  };
  walk(data, 0);
  return out.slice(0, 10);
}

// Final result from BC Topup (direct answer or callback). Runs once per order: the status change is atomic.
async function settle(orderId, outcome, data) {
  const msg = String((data && data.message) || '').slice(0, 200);
  if (outcome === 'success') {
    const cur = await Order.findById(orderId).lean();
    if (cur && isVoucherOrder(cur)) {
      const codes = extractCodes(data);
      if (!codes.length) {
        // BC Topup said success but we could not find the code → NEVER mark done, NEVER send again, NEVER refund. Check BC Topup → Orders and give the code by hand.
        await Order.updateOne({ _id: orderId, status: 'Pending', 'bc.state': OPEN }, { $set: { 'bc.state': 'processing', 'bc.message': 'BC Topup success but no code in answer - check BC Topup dashboard' } });
        console.error('[bctopup] SUCCESS WITHOUT CODE — deliver by hand:', String(orderId), JSON.stringify(data || {}).slice(0, 300));
        return { changed: false, state: 'processing' };
      }
      const v = await Order.findOneAndUpdate(
        { _id: orderId, status: 'Pending', 'bc.state': OPEN },
        { $set: { status: 'Completed', paid: true, deliveredCode: codes.join('\n'), 'bc.state': 'success', 'bc.doneAt': new Date(), adminNote: 'Auto: BC Topup code' } },
        { new: true });
      return { changed: !!v, state: 'success' };
    }
    const o = await Order.findOneAndUpdate(
      { _id: orderId, status: 'Pending', 'bc.state': OPEN },
      { $set: { status: 'Completed', paid: true, 'bc.state': 'success', 'bc.doneAt': new Date(), 'bc.playerName': String((data && data.player_name) || '').slice(0, 60), adminNote: 'Auto: BC Topup' } },
      { new: true });
    return { changed: !!o, state: 'success' };
  }
  const o = await Order.findOneAndUpdate(
    { _id: orderId, status: 'Pending', 'bc.state': OPEN },
    { $set: { status: 'Rejected', 'bc.state': 'failed', 'bc.message': msg, 'bc.doneAt': new Date(), adminNote: 'Auto: BC Topup failed' } },
    { new: true });
  if (!o) return { changed: false, state: 'failed' };
  try {
    await wallet.credit(o.customerId, o.price, 'Refund: ' + o.packageName + (o.uid ? ' (UID ' + o.uid + ')' : ''), o._id);
    await Order.updateOne({ _id: o._id }, { $set: { 'bc.refunded': true } });
  } catch (e) { console.error('[bctopup] REFUND FAILED — refund this order by hand:', String(o._id), e.message); }
  return { changed: true, state: 'failed', message: msg };
}

async function sendOrder(orderId) {
  const order = await Order.findById(orderId).lean();
  if (!order || !order.paid || order.status !== 'Pending') return { sent: false, reason: 'not-payable' };
  if (order.bc && order.bc.state) return { sent: false, reason: 'already-' + order.bc.state };
  const el = eligibility(order);
  if (!el.ok) {
    if (el.reason !== 'disabled' && el.reason !== 'not-test-uid') console.error('[bctopup] not sent:', String(order._id), el.reason);
    return { sent: false, reason: el.reason };
  }
  // Claim the order. Only one caller can win → a diamond top-up can never be sent twice.
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, paid: true, status: 'Pending', 'bc.state': { $in: ['', null] } },
    { $set: { 'bc.state': 'sending', 'bc.item': el.item, 'bc.orderid': String(order._id), 'bc.sentAt': new Date() } },
    { new: true });
  if (!claimed) return { sent: false, reason: 'claimed-by-other' };

  let data = null, httpStatus = 0, netErr = '';
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(endpoint(), {
        method: 'POST',
        headers: { 'X-API-Key': env('BCTOPUP_API_KEY'), 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(isVoucherOrder(order)
          ? { item: el.item, orderid: String(order._id), url: callbackUrl() }
          : { playerid: String(order.uid), item: el.item, orderid: String(order._id), url: callbackUrl() }),
        signal: ctl.signal
      });
      httpStatus = r.status;
      data = await r.json().catch(() => null);
    } finally { clearTimeout(timer); }
  } catch (e) { netErr = e && e.name === 'AbortError' ? 'timeout' : String((e && e.message) || e).slice(0, 100); }

  const status = data && String(data.status || '').toLowerCase();
  if (status === 'success') return Object.assign({ sent: true }, await settle(order._id, 'success', data));
  if (status === 'failed') return Object.assign({ sent: true }, await settle(order._id, 'failed', data));

  const message = String((data && data.message) || netErr || ('HTTP ' + httpStatus)).slice(0, 200);
  // 4xx = BC Topup refused the request itself (bad key, low balance...) → nothing was delivered
  const state = !netErr && httpStatus >= 400 && httpStatus < 500 ? 'error' : 'processing';
  await Order.updateOne({ _id: order._id, 'bc.state': 'sending' }, { $set: { 'bc.state': state, 'bc.message': message } });
  console.error('[bctopup] order', String(order._id), state, message);
  return { sent: true, state, message };
}

// Fire-and-forget (the customer does not wait for BC Topup)
function dispatch(orderId) {
  sendOrder(orderId)
    .then((r) => { if (r && r.sent) console.log('[bctopup] order', String(orderId), '→', r.state); })
    .catch((e) => console.error('[bctopup] dispatch error:', e && e.message));
}

// Admin "Complete" on an order whose request was refused: allow one more try
async function resetError(orderId) {
  await Order.updateOne({ _id: orderId, 'bc.state': 'error' }, { $set: { 'bc.state': '' } });
}

// BC Topup calls our callback URL with the final result
async function handleCallback(b) {
  const orderid = String(b.orderid || '').trim();
  if (!/^[a-f0-9]{24}$/.test(orderid)) return { ok: false, error: 'bad orderid' };
  const o = await Order.findOne({ _id: orderid, 'bc.orderid': orderid }).lean();
  if (!o) return { ok: false, error: 'unknown order' };
  if (b.item && o.bc && o.bc.item && String(b.item).toLowerCase() !== String(o.bc.item).toLowerCase()) return { ok: false, error: 'item mismatch' };
  const status = String(b.status || '').toLowerCase();
  if (status === 'success') return Object.assign({ ok: true }, await settle(orderid, 'success', b));
  if (status === 'failed') return Object.assign({ ok: true }, await settle(orderid, 'failed', b));
  return { ok: true, state: 'ignored' };
}

module.exports = { extractCodes, setLookup, itemFor, eligibility, sendOrder, dispatch, resetError, handleCallback };
