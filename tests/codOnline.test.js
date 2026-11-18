const { test } = require('node:test');
const assert = require('node:assert/strict');
const realMongoose = require('mongoose');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { createCodOnlineService } = require('../utils/codOnlineService');
const oid = '111111111111111111111111', uid = '222222222222222222222222';
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const get = (row, key) => key.split('.').reduce((value, part) => value?.[part], row);
const equal = (a, b) => a == null && b == null || String(a) === String(b);
function matches(row, filter) {
  return row && Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(item => matches(row, item));
    const actual = get(row, key);
    if (value && typeof value === 'object' && !value.toHexString) {
      if ('$ne' in value) return !equal(actual, value.$ne);
      if ('$in' in value) return value.$in.some(item => equal(actual, item));
      if ('$lte' in value) return actual != null && +new Date(actual) <= +new Date(value.$lte);
      if ('$gt' in value) return actual != null && +new Date(actual) > +new Date(value.$gt);
    }
    return equal(actual, value);
  });
}
function patch(row, update) {
  for (const [key, value] of Object.entries({ ...Object.fromEntries(Object.entries(update).filter(([key]) => !key.startsWith('$'))), ...update.$set })) {
    const parts = key.split('.'); let parent = row;
    for (const part of parts.slice(0, -1)) parent = parent[part] ||= {};
    parent[parts.at(-1)] = clone(value);
  }
  for (const key of Object.keys(update.$unset || {})) delete row[key];
}
function harness() {
  let clock = 0, transactionTail = Promise.resolve();
  const db = { orders: [{ _id: oid, user: uid, orderNumber: 'ORD-1', status: 'shipped', grandTotal: 150,
    payment: { method: 'cod', status: 'pending', isCod: true, codCollected: false, onlineAttempt: null } }],
  payments: [{ _id: '333333333333333333333333', order: oid, user: uid, method: 'cod', status: 'pending', amount: 150 }], attempts: [] };
  function query(run) {
    let sort, limit;
    const q = { session() { return q; }, select() { return q; }, populate() { return q; },
      sort(value) { sort = value; return q; }, limit(value) { limit = value; return q; },
      lean() { return Promise.resolve().then(() => run(sort, limit)); },
      then(resolve, reject) { return q.lean().then(resolve, reject); } };
    return q;
  }
  function collection(name) {
    const read = (filter, sort, limit) => {
      let rows = db[name].filter(row => matches(row, filter));
      if (sort) { const [key, direction] = Object.entries(sort)[0]; rows = [...rows].sort((a, b) => String(get(a, key)).localeCompare(String(get(b, key))) * direction); }
      return limit ? rows.slice(0, limit) : rows;
    };
    const update = (filter, values, options = {}) => {
      let row = db[name].find(row => matches(row, filter));
      if (!row && options.upsert) { row = { ...clone(filter) }; db[name].push(row); }
      if (!row) return null;
      patch(row, values); return row;
    };
    return {
      find: filter => query((sort, limit) => clone(read(filter, sort, limit))),
      findOne: filter => query(sort => clone(read(filter, sort)[0] || null)),
      findById: id => query(() => clone(db[name].find(row => equal(row._id, id)) || null)),
      updateOne: async (filter, values, options) => ({ modifiedCount: update(filter, values, options) ? 1 : 0 }),
      findOneAndUpdate: (filter, values, options) => query(() => clone(update(filter, values, options))),
      create: async rows => { for (const row of rows) db[name].push({ leaseUntil: new Date(0).toISOString(), createdAt: new Date(clock).toISOString(), settlementDone: false, ...clone(row) }); },
    };
  }
  const mongoose = { Types: realMongoose.Types, isObjectIdOrHexString: realMongoose.isObjectIdOrHexString,
    async startSession() { return { async endSession() {}, async withTransaction(run) {
      const prior = transactionTail; let release; transactionTail = new Promise(resolve => { release = resolve; });
      await prior; const snapshot = clone(db);
      try { return await run(); } catch (error) { Object.assign(db, snapshot); throw error; } finally { release(); }
    } }; },
  };
  const remoteOrders = [], remotePayments = new Map(), refunds = [], notifications = [], settlements = [];
  let remoteId = 0, failCreate = false, refundStatus = 'processed', failRefund = false, configured = true;
  const client = { orders: {
    async all({ receipt }) { return { items: clone(remoteOrders.filter(row => row.receipt === receipt)) }; },
    async create(body) {
      const row = { ...clone(body), id: 'order_' + (++remoteId) }; remoteOrders.push(row); remotePayments.set(row.id, []);
      if (failCreate) throw Error('response lost'); return clone(row);
    },
    async fetch(id) { return clone(remoteOrders.find(row => row.id === id)); },
    async fetchPayments(id) { return { items: clone(remotePayments.get(id) || []) }; },
  } };
  const deps = { mongoose, Order: collection('orders'), Payment: collection('payments'), Attempt: collection('attempts'),
    gateway: () => configured ? client : null, keyId: () => 'test-key', now: () => new Date(clock),
    verify: async details => {
      if (details.signature !== 'valid-signature') throw Error('invalid signature');
      const payment = remotePayments.get(details.orderId)?.find(row => row.id === details.paymentId);
      if (payment?.status !== 'captured' || payment.amount !== details.amountInPaise) throw Error('not captured');
    },
    settle: async id => settlements.push(String(id)), notify: async data => notifications.push(data),
    refund: async data => { if (failRefund) throw Error('refund unavailable'); if (!refunds.some(row => row.receipt === data.receipt)) refunds.push(data); return { id: 'rfnd_1', status: refundStatus }; },
  };
  const service = createCodOnlineService(deps);
  function loadHelper(filename) {
    const sandbox = { module: { exports: {} }, console, require: name => {
      if (name === 'mongoose') return mongoose;
      if (name === '../models/Orders') return deps.Order;
      if (name === '../models/Payment') return deps.Payment;
      throw Error('Unexpected dependency ' + name);
    } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../utils/', filename), 'utf8'), sandbox);
    return sandbox.module.exports;
  }
  const request = (action, details = {}) => service.customer(action, { orderId: oid, userId: uid, ...details });
  return { db, service, deps, request, remoteOrders, remotePayments, refunds, notifications, settlements,
    cash: loadHelper('cashCollection.js').cashCollection,
    finalize: loadHelper('codCashGuard.js').updatePaymentAndDelivery,
    advance: value => { clock += value; }, failCreation: value => { failCreate = value; },
    refundState: value => { refundStatus = value; }, failRefund: value => { failRefund = value; },
    configured: value => { configured = value; },
    pay(status = 'captured', patch = {}, gatewayOrder = remoteOrders.at(-1)) {
      const payment = { id: 'pay_' + gatewayOrder.id, order_id: gatewayOrder.id, status, amount: gatewayOrder.amount, currency: 'INR', method: 'upi', ...patch };
      remotePayments.set(gatewayOrder.id, [payment]); return payment;
    },
  };
}

test('COD checkout uses saved total and reuses its gateway order across retries and restarts', async () => {
  const h = harness(); const checkout = await h.request('start', { amount: 1 });
  assert.equal(checkout.amountInPaise, 15000); assert.equal(h.db.orders[0].payment.method, 'cod');
  assert.equal(h.db.orders[0].payment.status, 'pending'); assert.ok(h.db.orders[0].payment.onlineAttempt);
  assert.equal((await h.request('start')).razorpayOrderId, checkout.razorpayOrderId);
  const restarted = createCodOnlineService(h.deps);
  assert.equal((await restarted.customer('start', { orderId: oid, userId: uid })).razorpayOrderId, checkout.razorpayOrderId);
  assert.equal(h.remoteOrders.length, 1);
});
test('captured payment converts the same order and payment record without changing fulfillment', async () => {
  const h = harness(); await h.request('start'); const payment = h.pay();
  const result = await h.request('verify', { razorpayOrderId: payment.order_id, razorpayPaymentId: payment.id, razorpaySignature: 'valid-signature' });
  assert.equal(result.state, 'paid'); assert.equal(h.db.orders.length, 1); assert.equal(h.db.payments.length, 1);
  assert.equal(h.db.orders[0].status, 'shipped');
  assert.equal(h.db.orders[0].payment.isCod, false); assert.equal(h.db.orders[0].payment.codCollected, false);
  assert.equal(h.db.orders[0].payment.onlineAttempt, null); assert.equal(h.db.orders[0].payment.method, 'upi');
  assert.equal(h.db.payments[0].status, 'success'); assert.equal(h.db.payments[0].isCod, false);
  assert.equal(h.notifications[0].deliveryKey.startsWith('cod_paid:'), true);
});
test('only the owning customer can start, check, or cancel a checkout', async () => {
  const h = harness();
  for (const action of ['start', 'check', 'cancel']) await assert.rejects(h.request(action, { userId: '555555555555555555555555' }), /another customer/);
  assert.equal(h.remoteOrders.length, 0);
});
test('closed, cash-collected, online-paid and cash-reserved orders reject new payment', async () => {
  for (const status of ['delivered', 'cancelled', 'returned']) {
    const h = harness(); h.db.orders[0].status = status; await assert.rejects(h.request('start'), /unpaid, open/);
  }
  for (const patch of [{ codCollected: true }, { status: 'paid' }, { method: 'card' }, { cashCollectionStarted: true }]) {
    const h = harness(); Object.assign(h.db.orders[0].payment, patch); await assert.rejects(h.request('start'));
    assert.equal(h.remoteOrders.length, 0);
  }
});
test('uncaptured authorization never marks an order paid and cannot unlock cash', async () => {
  const h = harness(); await h.request('start'); h.pay('authorized');
  assert.equal((await h.request('check')).state, 'pending');
  assert.equal((await h.request('cancel')).state, 'pending');
  assert.equal(h.db.orders[0].payment.status, 'pending'); assert.ok(h.db.orders[0].payment.onlineAttempt);
});
test('failed or dismissed checkout stays COD and releases cash only after gateway reconciliation', async () => {
  const h = harness(); await h.request('start'); h.pay('failed');
  assert.equal((await h.request('cancel')).state, 'cod');
  assert.equal(h.db.orders[0].payment.onlineAttempt, null); assert.equal(h.db.orders[0].payment.method, 'cod');
  assert.equal(h.db.attempts[0].state, 'cancelled');
});
test('an unattempted created payment can be dismissed while late captures remain refundable', async () => {
  const h = harness(); await h.request('start'); h.pay('created');
  assert.equal((await h.request('cancel')).state, 'cod');
  const payment = h.pay('captured'); await h.service.webhook(payment);
  assert.equal(h.refunds.length, 1); assert.equal(h.db.orders[0].payment.status, 'pending');
});
test('late payment on a closed order is refunded and clears its stale checkout marker', async () => {
  const h = harness(); await h.request('start'); h.db.orders[0].status = 'cancelled'; h.pay();
  assert.equal((await h.request('check')).state, 'refunded');
  assert.equal(h.db.orders[0].payment.onlineAttempt, null); assert.equal(h.db.orders[0].status, 'cancelled');
});
test('closing checkout after a successful payment still records paid online', async () => {
  const h = harness(); await h.request('start'); h.pay();
  assert.equal((await h.request('cancel')).state, 'paid'); assert.equal(h.refunds.length, 0);
});
test('late payment on cancelled checkout is refunded instead of overwriting recorded cash', async () => {
  const h = harness(); await h.request('start'); await h.request('cancel');
  h.db.orders[0].payment.status = 'paid'; h.db.orders[0].payment.codCollected = true; h.db.orders[0].status = 'delivered';
  const payment = h.pay(); assert.equal(await h.service.webhook(payment), true);
  assert.equal(h.refunds.length, 1); assert.equal(h.db.orders[0].payment.method, 'cod');
  assert.equal(h.db.orders[0].payment.codCollected, true); assert.equal(h.db.attempts[0].state, 'refunded');
});
test('late payment from an old checkout does not overwrite a newer active checkout', async () => {
  const h = harness(); await h.request('start'); const oldRemote = h.remoteOrders[0];
  await h.request('cancel'); await h.request('start'); const currentId = h.db.orders[0].payment.onlineAttempt;
  const payment = h.pay('captured', {}, oldRemote); await h.service.webhook(payment);
  assert.equal(h.refunds.length, 1); assert.equal(h.db.orders[0].payment.onlineAttempt, currentId);
  assert.equal(h.db.orders[0].payment.status, 'pending');
});
test('lost gateway-creation response is recovered by receipt without creating another order', async () => {
  const h = harness(); h.failCreation(true); await assert.rejects(h.request('start'), /response lost/);
  h.failCreation(false); const retry = await h.request('start');
  assert.equal(retry.state, 'checkout'); assert.equal(h.remoteOrders.length, 1);
});
test('amount, currency and gateway notes mismatch cannot mark payment paid', async () => {
  for (const patch of [{ amount: 1 }, { currency: 'USD' }, { order_id: 'order_other' }]) {
    const h = harness(); await h.request('start'); h.pay('captured', patch);
    await assert.rejects(h.request('check'), /does not match/); assert.equal(h.db.orders[0].payment.status, 'pending');
  }
  const h = harness(); await h.request('start'); h.remoteOrders[0].notes.userId = 'someone-else';
  await assert.rejects(h.request('check'), /does not match/);
});
test('signature and gateway order are checked before client verification', async () => {
  const h = harness(); await h.request('start'); const payment = h.pay();
  await assert.rejects(h.request('verify', { razorpayOrderId: 'order_other' }), /another checkout/);
  await assert.rejects(h.request('verify', { razorpayOrderId: payment.order_id, razorpayPaymentId: payment.id, razorpaySignature: 'forged' }), /invalid signature/);
  assert.equal(h.db.orders[0].payment.status, 'pending');
});
test('worker recovers captured payments after app termination', async () => {
  const h = harness(); await h.request('start'); h.pay(); h.advance(60000);
  await createCodOnlineService(h.deps).runDue(); assert.equal(h.db.orders[0].payment.status, 'paid');
});
test('pending refunds remain durable and resume after a gateway failure', async () => {
  const h = harness(); await h.request('start'); await h.request('cancel'); const payment = h.pay();
  h.failRefund(true); await assert.rejects(h.service.webhook(payment), /refund unavailable/);
  assert.equal(h.db.attempts[0].state, 'refund_pending');
  h.failRefund(false); h.refundState('pending'); await h.service.webhook(payment);
  assert.equal(h.db.attempts[0].state, 'refund_pending');
  h.refundState('processed'); h.remotePayments.set(payment.order_id, [{ ...payment, status: 'refunded' }]);
  await h.service.webhook(payment); assert.equal(h.db.attempts[0].state, 'refunded'); assert.equal(h.refunds.length, 1);
});
test('concurrent starts reserve only one checkout', async () => {
  const h = harness(); await Promise.allSettled([h.request('start'), h.request('start')]);
  assert.equal(h.db.attempts.length, 1); assert.equal(h.remoteOrders.length, 1);
});
test('gateway outage does not unlock pending cash collection', async () => {
  const h = harness(); await h.request('start'); const id = h.db.orders[0].payment.onlineAttempt;
  h.configured(false); await assert.rejects(h.request('cancel'), /unavailable/);
  assert.equal(h.db.orders[0].payment.onlineAttempt, id);
});
test('other Razorpay methods are recorded as online for original-method refunds', async () => {
  const h = harness(); await h.request('start'); h.pay('captured', { method: 'netbanking' });
  await h.request('check'); assert.equal(h.db.orders[0].payment.method, 'online');
});
test('cash reservation and online checkout cannot both win a concurrent request', async () => {
  const h = harness(); h.db.orders[0].status = 'out_for_delivery';
  const results = await Promise.allSettled([h.request('start'), h.cash({ orderId: oid, actorId: uid, action: 'prepare' })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(Boolean(h.db.orders[0].payment.onlineAttempt) && Boolean(h.db.orders[0].payment.cashCollectionStarted), false);
});
test('cash-first reservation blocks online payment until explicitly released', async () => {
  const h = harness(); h.db.orders[0].status = 'out_for_delivery';
  await h.cash({ orderId: oid, actorId: uid, action: 'prepare' });
  await assert.rejects(h.request('start'), /started cash collection/);
  await h.cash({ orderId: oid, actorId: uid, action: 'release' });
  assert.equal((await h.request('start')).state, 'checkout');
});
test('pending online checkout blocks cash reservation, collection, and delivery completion', async () => {
  const h = harness(); h.db.orders[0].status = 'out_for_delivery'; await h.request('start');
  await assert.rejects(h.cash({ orderId: oid, actorId: uid, action: 'prepare' }), /Do not collect cash/);
  await assert.rejects(h.finalize({ orderId: oid, cashOnly: true }), /Do not collect cash/);
  await assert.rejects(h.finalize({ orderId: oid, update: { status: 'delivered' } }), /Do not collect cash/);
  assert.equal(h.db.payments[0].status, 'pending'); assert.equal(h.db.orders[0].status, 'out_for_delivery');
});
test('cash recording requires reservation and atomically updates payment and order', async () => {
  const h = harness(); h.db.orders[0].status = 'out_for_delivery';
  await assert.rejects(h.finalize({ orderId: oid, cashOnly: true }), /Start cash collection/);
  await h.cash({ orderId: oid, actorId: uid, action: 'prepare' });
  await h.finalize({ orderId: oid, cashOnly: true });
  assert.equal(h.db.orders[0].payment.codCollected, true); assert.equal(h.db.payments[0].codCollected, true);
  assert.equal(h.db.orders[0].payment.cashCollectionStarted, false);
  await assert.rejects(h.request('start')); await assert.rejects(h.finalize({ orderId: oid, cashOnly: true }), /already paid/);
});
test('delivery of online-converted COD never records cash', async () => {
  const h = harness(); h.db.orders[0].status = 'out_for_delivery'; await h.request('start'); h.pay(); await h.request('check');
  await h.finalize({ orderId: oid, update: { status: 'delivered' }, expectedStatus: 'out_for_delivery' });
  assert.equal(h.db.orders[0].status, 'delivered'); assert.equal(h.db.orders[0].payment.codCollected, false);
  assert.equal(h.db.payments[0].codCollected, false);
});
test('another delivery person cannot check, reserve or finalize an assigned order', async () => {
  const h = harness(); h.db.orders[0].status = 'out_for_delivery'; h.db.orders[0].assignedDriver = uid;
  const other = '666666666666666666666666';
  await assert.rejects(h.cash({ orderId: oid, actorId: other, driver: true }), /another staff/);
  await assert.rejects(h.finalize({ orderId: oid, driverId: other }), /another staff/);
});
test('failed payment record update rolls back cash collection and preserves reservation', async () => {
  const h = harness(); h.db.orders[0].status = 'out_for_delivery';
  await h.cash({ orderId: oid, actorId: uid, action: 'prepare' });
  h.db.payments.length = 0;
  await assert.rejects(h.finalize({ orderId: oid, cashOnly: true }), /record is missing/);
  assert.equal(h.db.orders[0].payment.status, 'pending'); assert.equal(h.db.orders[0].payment.cashCollectionStarted, true);
});
