const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const mongooseReal = require('mongoose');
const express = require('express'), jwt = require('jsonwebtoken');
const { createOrderCancellationService } = require('../utils/orderCancellationService');
const oid = '111111111111111111111111', uid = '222222222222222222222222';
const aid = '333333333333333333333333', sid = '444444444444444444444444';
const pid = '555555555555555555555555', vid = '666666666666666666666666';
const other = '777777777777777777777777';
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const get = (row, key) => key.split('.').reduce((value, part) => value?.[part], row);
const eq = (a, b) => a == null && b == null || String(a) === String(b);
function matches(row, filter) {
  return row && Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(part => matches(row, part));
    const actual = get(row, key);
    if (value && typeof value === 'object' && !value.toHexString && !(value instanceof Date)) {
      if ('$exists' in value) return value.$exists ? actual !== undefined : actual === undefined;
      if ('$ne' in value) return !eq(actual, value.$ne);
      if ('$lte' in value) return actual != null && +new Date(actual) <= +new Date(value.$lte);
    }
    return eq(actual, value);
  });
}
function patch(row, update) {
  for (const [key, value] of Object.entries(update.$set || {})) {
    const parts = key.split('.'); let parent = row;
    for (const part of parts.slice(0, -1)) parent = parent[part] ||= {};
    parent[parts.at(-1)] = clone(value);
  }
  for (const [key, value] of Object.entries(update.$push || {})) (row[key] ||= []).push(clone(value));
  for (const key of Object.keys(update.$unset || {})) {
    const parts = key.split('.'); let parent = row;
    for (const part of parts.slice(0, -1)) parent = parent?.[part];
    if (parent) delete parent[parts.at(-1)];
  }
}
function harness() {
  let clock = 100000, tail = Promise.resolve(), refundStatus = 'processed', refundError = false, failStock = false, missingStock = false, online = 'cancelled';
  const db = { orders: [{ _id: oid, user: uid, status: 'placed', orderNumber: 'ORD-TEST', grandTotal: 120,
    items: [{ product: pid, variantId: vid, quantity: 2, productName: 'Tomato', subtotal: 100, seller: { sellerId: sid } }],
    payment: { method: 'cod', isCod: true, status: 'pending', codCollected: false, onlineAttempt: null } }],
  payments: [{ _id: aid, order: oid, user: uid, method: 'cod', status: 'pending', amount: 120 }],
  ledgers: [{ _id: sid, order: oid, status: 'credited' }], stock: 3, balance: 0, walletHistory: [] };
  const gatewayRefunds = new Map(); let calls = 0;
  function query(run) {
    let limit;
    const q = { session() { return q; }, select() { return q; }, populate() { return q; }, sort() { return q; },
      limit(value) { limit = value; return q; }, lean: () => Promise.resolve().then(() => run(limit)),
      then(resolve, reject) { return q.lean().then(resolve, reject); } };
    return q;
  }
  function model(name) {
    const update = (filter, value) => { const row = db[name].find(row => matches(row, filter)); if (row) patch(row, value); return row; };
    return { findById: id => query(() => clone(db[name].find(row => eq(row._id, id)) || null)),
      findOne: filter => query(() => clone(db[name].find(row => matches(row, filter)) || null)),
      find: filter => query(limit => clone(db[name].filter(row => matches(row, filter)).slice(0, limit))),
      findOneAndUpdate: (filter, value) => query(() => clone(update(filter, value) || null)),
      updateOne: async (filter, value) => ({ modifiedCount: update(filter, value) ? 1 : 0 }),
      async updateMany(filter, value) { for (const row of db[name].filter(row => matches(row, filter))) patch(row, value); },
    };
  }
  const mongoose = { Types: mongooseReal.Types, isObjectIdOrHexString: mongooseReal.isObjectIdOrHexString,
    async startSession() { return { async endSession() {}, async withTransaction(run) {
      const prior = tail; let release; tail = new Promise(resolve => { release = resolve; }); await prior;
      const snapshot = clone(db); try { return await run(); } catch (error) { Object.assign(db, snapshot); throw error; } finally { release(); }
    } }; },
  };
  const Order = model('orders'), Payment = model('payments'), SellerLedger = model('ledgers');
  const deps = { mongoose, Order, Payment, SellerLedger, now: () => new Date(clock),
    Product: { async updateOne(_filter, update, options) {
      assert.ok(options.session); if (failStock) throw Error('Stock DB failure');
      if (!missingStock) db.stock += update.$inc['variants.$.stock']; return { matchedCount: missingStock ? 0 : 1 };
    } },
    async creditWallet(args) {
      assert.ok(args.session); if (db.walletHistory.some(row => row.operationKey === args.operationKey)) return;
      db.balance += args.amount; db.walletHistory.push(args);
    },
    async refund(args) {
      calls++; if (refundError) throw Error('Gateway confirmation unavailable');
      const result = gatewayRefunds.get(args.receipt) || { id: 'rfnd_1', amount: Math.round(args.amount * 100), payment_id: args.paymentId, currency: 'INR', receipt: args.receipt };
      gatewayRefunds.set(args.receipt, result); return { ...result, status: refundStatus };
    },
    async resolveOnlineAttempt() {
      if (online === 'pending') return;
      db.orders[0].payment.onlineAttempt = null;
      if (online === 'paid') { db.orders[0].payment = { ...db.orders[0].payment, method: 'upi', isCod: false, status: 'paid', transactionId: 'pay_test' }; db.payments[0].method = 'upi'; db.payments[0].status = 'success'; }
    },
    async notify() {},
  };
  const service = createOrderCancellationService(deps);
  return { db, deps, service, Order, Payment, query, get calls() { return calls; }, gatewayRefunds,
    cancel: (extra = {}) => service.cancel({ id: oid, actor: { id: uid, role: 'customer' }, reason: 'Ordered by mistake', ...extra }),
    paid(method = 'upi') { db.orders[0].payment = { method, status: 'paid', isCod: method === 'cod', codCollected: method === 'cod', transactionId: method === 'balance' || method === 'cod' ? undefined : 'pay_test' }; db.payments[0].status = 'success'; db.payments[0].method = method; },
    refundStatus: value => { refundStatus = value; }, failRefund: value => { refundError = value; }, failStock: value => { failStock = value; },
    missingStock: value => { missingStock = value; }, online: value => { online = value; }, advance: value => { clock += value; },
  };
}
let h;
beforeEach(() => { h = harness(); });
test('unpaid COD cancellation restores stock once without inventing a refund', async () => {
  const order = await h.cancel(); assert.equal(order.status, 'cancelled'); assert.equal(h.db.stock, 5);
  assert.equal(order.cancellation.refundAmount, 0); assert.equal(order.cancellation.refundedTo, 'none');
  assert.equal(h.db.payments[0].status, 'cancelled'); assert.equal(h.db.balance, 0); assert.equal(h.calls, 0);
  await h.cancel(); assert.equal(h.db.stock, 5); assert.equal(h.db.orders[0].statusHistory.length, 1);
});
test('wallet-paid cancellation refunds the full total including delivery exactly once', async () => {
  h.paid('balance'); await h.cancel(); await h.cancel();
  assert.equal(h.db.balance, 120); assert.equal(h.db.walletHistory.length, 1);
  assert.equal(h.db.payments[0].refund.destination, 'wallet'); assert.equal(h.db.payments[0].status, 'refunded');
  assert.equal(h.db.orders[0].payment.status, 'refunded'); assert.equal(h.db.stock, 5);
});
test('online-paid cancellation refunds to original source and records gateway and bank references', async () => {
  h.paid(); await h.cancel();
  assert.equal(h.db.orders[0].payment.status, 'refunded'); assert.equal(h.db.payments[0].refund.amount, 120);
  assert.equal(h.db.payments[0].refund.destination, 'original'); assert.equal(h.db.payments[0].refund.gatewayRefundId, 'rfnd_1');
  assert.equal(h.db.balance, 0); assert.equal(h.gatewayRefunds.size, 1);
});
test('COD converted to online payment is refundable on cancellation', async () => {
  h.paid(); h.db.orders[0].payment.convertedFromCod = true; await h.cancel();
  assert.equal(h.db.orders[0].cancellation.refundedTo, 'original'); assert.equal(h.db.payments[0].status, 'refunded');
});
test('collected COD on an eligible open order is refunded to wallet exactly once', async () => {
  h.paid('cod'); await h.cancel(); await h.cancel();
  assert.equal(h.db.balance, 120); assert.equal(h.db.walletHistory.length, 1); assert.equal(h.calls, 0);
});
test('concurrent online cancellation creates one refund operation', async () => {
  h.paid(); await Promise.all([h.cancel(), h.cancel()]);
  assert.equal(h.gatewayRefunds.size, 1); assert.equal(h.db.stock, 5); assert.equal(h.db.balance, 0);
});
test('pending and unknown online refunds remain durable without a wallet fallback', async () => {
  h.paid(); h.refundStatus('pending'); await h.cancel();
  assert.equal(h.db.orders[0].status, 'cancelled'); assert.equal(h.db.orders[0].cancellation.state, 'processing');
  assert.equal(h.db.payments[0].status, 'success'); assert.equal(h.db.balance, 0);
  h.failRefund(true); await h.service.check({ id: oid, actor: { id: uid, role: 'customer' } });
  assert.equal(h.db.orders[0].cancellation.state, 'processing'); assert.equal(h.db.stock, 5);
  h.failRefund(false); h.refundStatus('processed'); h.advance(60000);
  await createOrderCancellationService(h.deps).runDue();
  assert.equal(h.db.payments[0].status, 'refunded'); assert.equal(h.gatewayRefunds.size, 1); assert.equal(h.db.stock, 5);
});
test('concurrent repeated cancellation cannot restore stock or wallet money twice', async () => {
  h.paid('balance'); await Promise.all([h.cancel(), h.cancel()]);
  assert.equal(h.db.balance, 120); assert.equal(h.db.stock, 5); assert.equal(h.db.walletHistory.length, 1);
});
test('out-for-delivery, delivered and returned orders cannot be cancelled', async () => {
  for (const status of ['out_for_delivery', 'delivered', 'returned']) { h.db.orders[0].status = status; await assert.rejects(h.cancel(), /before the order goes out/); }
  assert.equal(h.db.stock, 3); assert.equal(h.calls, 0);
});
test('only the owner, an administrator, or the sole owning seller can cancel', async () => {
  await assert.rejects(h.cancel({ actor: { id: other, role: 'customer' } }), /cannot manage/);
  await assert.rejects(h.cancel({ actor: { id: other, role: 'seller' } }), /cannot manage/);
  h.db.orders[0].items.push({ ...h.db.orders[0].items[0], seller: { sellerId: other } });
  await assert.rejects(h.cancel({ actor: { id: sid, role: 'seller' } }), /cannot manage/);
  await h.cancel({ actor: { id: aid, role: 'admin' }, reason: undefined }); assert.equal(h.db.orders[0].status, 'cancelled');
});
test('invalid reasons, invalid IDs and payment mismatches do not start refunds', async () => {
  await assert.rejects(h.cancel({ reason: 'bad' }), /5–500/);
  await assert.rejects(h.cancel({ id: 'bad' }), /Invalid order/);
  h.paid(); h.db.payments[0].amount = 100; await assert.rejects(h.cancel(), /amounts/);
  assert.equal(h.calls, 0); assert.equal(h.db.stock, 3);
});
test('active online checkout is reconciled before cancelling, including successful late capture', async () => {
  h.db.orders[0].payment.onlineAttempt = other; h.online('pending');
  await assert.rejects(h.cancel(), /confirmation is pending/);
  h.online('paid'); await h.cancel();
  assert.equal(h.db.payments[0].status, 'refunded'); assert.equal(h.db.balance, 0);
});
test('stock failure rolls back wallet refund, order cancellation and payment together', async () => {
  h.paid('balance'); h.failStock(true); await assert.rejects(h.cancel(), /Stock DB/);
  assert.equal(h.db.balance, 0); assert.equal(h.db.walletHistory.length, 0); assert.equal(h.db.orders[0].status, 'placed');
  assert.equal(h.db.payments[0].status, 'success'); assert.equal(h.db.stock, 3);
});
test('removed products do not block cancellation or strand a paid customer refund', async () => {
  h.paid(); h.missingStock(true); await h.cancel();
  assert.equal(h.db.payments[0].status, 'refunded'); assert.deepEqual(h.db.orders[0].cancellation.missingStockPacks, [vid]);
});
test('cancellation reverses seller credit and blocks future settlement', async () => {
  h.paid(); await h.cancel(); assert.equal(h.db.ledgers[0].status, 'reversed'); assert.equal(h.db.orders[0].commissionReversed, true);
});

// Exercise the real HTTP routes and authentication middleware with isolated model storage.
process.env.JWT_SECRET = 'customer-order-actions-isolated-tests';
const OrderModel = require('../models/Orders'), UserModel = require('../models/User'), AdminModel = require('../models/Admin');
const originals = [];
function stub(object, key, value) { originals.push([object, key, object[key]]); object[key] = value; }
for (const key of ['findById', 'findOne', 'findOneAndUpdate', 'updateOne']) stub(OrderModel, key, (...args) => h.Order[key](...args));
stub(UserModel, 'findById', id => h.query(() => ({ _id: id, status: 'active', isDemo: false })));
stub(AdminModel, 'findById', id => h.query(() => id === aid ? { _id: aid } : null));
const cancellationPath = require.resolve('../utils/orderCancellation'); require(cancellationPath);
const originalCancellation = require.cache[cancellationPath].exports;
require.cache[cancellationPath].exports = { cancel: args => h.service.cancel(args), check: args => h.service.check(args) };
const app = express(); app.use(express.json()); app.use('/orders', require('../middleware/mobileAccess')('orders'), require('../routes/orderRoute'));
const server = app.listen(0, '127.0.0.1');
async function call(path, body, user = uid) {
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  const token = user ? jwt.sign({ id: user, role: 'customer' }, process.env.JWT_SECRET, { issuer: 'vadi-backend', audience: 'vadi-mobile' }) : null;
  const response = await fetch(`http://127.0.0.1:${server.address().port}/orders/${oid}/${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
test('HTTP cancellation requires authenticated ownership and does not trust a submitted user ID', async () => {
  assert.equal((await call('cancel', { reason: 'Wrong order' }, null)).status, 401);
  assert.equal((await call('cancel', { reason: 'Wrong order' }, other)).status, 403);
  assert.equal((await call('cancel', { reason: 'Wrong order', userId: other })).status, 403);
  assert.equal((await call('cancel', { reason: 'Wrong order' })).status, 200);
});
test('HTTP paid cancellation and refund status check return a durable refund record', async () => {
  h.paid(); h.refundStatus('pending'); assert.equal((await call('cancel', { reason: 'Wrong order' })).status, 200);
  h.refundStatus('processed'); const checked = await call('cancel/refund/check', {});
  assert.equal(checked.status, 200); assert.equal(checked.body.data.cancellation.refundStatus, 'processed');
});
function delivered() { h.db.orders[0].status = 'delivered'; h.db.orders[0].deliveredAt = new Date(Date.now() - 60000).toISOString(); }
function returnBody(extra = {}) { return { reason: 'Damaged sealed product', packagingConfirmed: true, items: [{ variantId: vid, quantity: 1, action: 'refund' }], ...extra }; }
test('customers can request selected return quantities without an immediate unauthorized refund', async () => {
  delivered(); h.paid(); const result = await call('return', returnBody());
  assert.equal(result.status, 200); assert.equal(h.db.orders[0].returnRequest.status, 'pending');
  assert.equal(h.db.orders[0].returnRequest.items[0].quantity, 1); assert.equal(h.db.orders[0].returnRequest.packagingConfirmed, true);
  assert.equal(h.calls, 0); assert.equal(h.db.balance, 0);
});
test('return requests require sealed packaging, valid items, and the 24-hour window', async () => {
  delivered(); assert.equal((await call('return', returnBody({ packagingConfirmed: false }))).status, 400);
  assert.equal((await call('return', returnBody({ items: [{ variantId: vid, quantity: 0.5, action: 'refund' }] }))).status, 400);
  h.db.orders[0].deliveredAt = new Date(Date.now() - 25 * 3600000).toISOString();
  assert.equal((await call('return', returnBody())).status, 400);
  assert.equal(h.db.orders[0].returnRequest, undefined);
});
test('return requests cannot target another customer or duplicate an existing request', async () => {
  delivered(); assert.equal((await call('return', returnBody(), other)).status, 403);
  assert.equal((await call('return', returnBody())).status, 200);
  assert.equal((await call('return', returnBody())).status, 400);
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  for (const [object, key, value] of originals.reverse()) object[key] = value;
  require.cache[cancellationPath].exports = originalCancellation;
});
