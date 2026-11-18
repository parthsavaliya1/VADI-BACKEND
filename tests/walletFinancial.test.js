const { test } = require('node:test');
const assert = require('node:assert/strict');
const realMongoose = require('mongoose');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { refundableTopups, positiveMoney } = require('../utils/walletFunding');
const { historyPage, originalRefundHistory, walletHistoryResponse } = require('../utils/walletHistory');
const { createWalletRefundService } = require('../utils/walletRefundService');
const { createWalletTopupService } = require('../utils/walletTopupService');
const uid = '111111111111111111111111', sourceId = '222222222222222222222222', wid = '333333333333333333333333';
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const equal = (a, b) => a == null && b == null || String(a) === String(b);
const get = (row, key) => key.split('.').reduce((value, part) => value?.[part], row);
function matches(row, filter) {
  return row && Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(part => matches(row, part));
    if (key === '$and') return value.every(part => matches(row, part));
    const actual = get(row, key);
    if (value && typeof value === 'object' && !value.toHexString && !(value instanceof Date)) {
      if ('$ne' in value) return !equal(actual, value.$ne);
      if ('$in' in value) return value.$in.some(part => equal(actual, part));
      if ('$exists' in value) return value.$exists ? actual !== undefined : actual === undefined;
      if ('$lte' in value) return actual != null && +new Date(actual) <= +new Date(value.$lte);
      if ('$gte' in value) return actual != null && +new Date(actual) >= +new Date(value.$gte);
      if ('$gt' in value) return actual != null && +new Date(actual) > +new Date(value.$gt);
    }
    return equal(actual, value);
  });
}
function patch(row, update, inserted) {
  for (const [key, value] of Object.entries({ ...(inserted ? update.$setOnInsert : {}), ...update.$set })) {
    const parts = key.split('.'); let parent = row;
    for (const part of parts.slice(0, -1)) parent = parent[part] ||= {};
    parent[parts.at(-1)] = clone(value);
  }
  for (const key of Object.keys(update.$unset || {})) delete row[key];
}
function topup(amount = 100, patch = {}) { return { _id: sourceId, user: uid, amount, direction: 'credit', reason: 'topup', status: 'paid',
  razorpayPaymentId: 'pay_source', razorpayOrderId: 'order_source', paymentMethod: 'upi', createdAt: new Date(0), postedAt: new Date(0), ...patch }; }
function entry(amount, reason, direction, time, extra = {}) { return { _id: String(time).padStart(24, '0'), amount, reason, direction, status: 'paid', createdAt: new Date(time), ...extra }; }
function harness() {
  let clock = 100000, tail = Promise.resolve(), refundState = 'processed', failBefore = false, loseResponse = false, loseCreation = false;
  const db = { wallets: [{ _id: wid, user: uid, balance: 100 }], txns: [clone(topup())] };
  const remoteOrders = [{ id: 'order_source', amount: 10000, currency: 'INR', notes: { userId: uid, purpose: 'wallet' } }];
  const remotePayments = [{ id: 'pay_source', order_id: 'order_source', status: 'captured', amount: 10000, currency: 'INR', method: 'upi' }];
  const refunds = [], notifications = []; let refundCreates = 0;
  function query(run) {
    let sorting, limit;
    const q = { session() { return q; }, select() { return q; }, populate() { return q; },
      sort(value) { sorting = value; return q; }, limit(value) { limit = value; return q; },
      lean: () => Promise.resolve().then(() => run(sorting, limit)),
      then(resolve, reject) { return q.lean().then(resolve, reject); } };
    return q;
  }
  function collection(name) {
    function checkUnique(row) {
      for (const key of ['operationKey', 'razorpayPaymentId']) if (row[key] && db[name].some(other => other !== row && other[key] === row[key])) {
        throw Object.assign(Error('duplicate'), { code: 11000 });
      }
    }
    const read = (filter, sorting, limit) => {
      let rows = db[name].filter(row => matches(row, filter));
      if (sorting) rows = [...rows].sort((a, b) => {
        for (const [key, direction] of Object.entries(sorting)) { const comparison = String(get(a, key)).localeCompare(String(get(b, key))); if (comparison) return comparison * direction; }
        return 0;
      });
      return limit ? rows.slice(0, limit) : rows;
    };
    const update = (filter, values, options = {}) => {
      let row = db[name].find(value => matches(value, filter)), inserted = false;
      if (!row && options.upsert) { row = { ...clone(filter), _id: String(new realMongoose.Types.ObjectId()) }; db[name].push(row); inserted = true; }
      if (!row) return null;
      patch(row, values, inserted); checkUnique(row); return row;
    };
    return { find: filter => query((sort, limit) => clone(read(filter, sort, limit))),
      findOne: filter => query(sort => clone(read(filter, sort)[0] || null)),
      findById: id => query(() => clone(db[name].find(row => equal(row._id, id)) || null)),
      updateOne: async (filter, values, options) => ({ modifiedCount: update(filter, values, options) ? 1 : 0 }),
      findOneAndUpdate: (filter, values, options) => query(() => clone(update(filter, values, options))),
      async create(values) {
        const rows = values.map(value => ({ _id: String(new realMongoose.Types.ObjectId()), leaseUntil: new Date(0).toISOString(), createdAt: new Date(clock).toISOString(), ...clone(value) }));
        for (const row of rows) { checkUnique(row); db[name].push(row); } return clone(rows);
      },
    };
  }
  const mongoose = { Types: realMongoose.Types, isObjectIdOrHexString: realMongoose.isObjectIdOrHexString,
    async startSession() { return { async endSession() {}, async withTransaction(run) {
      const prior = tail; let release; tail = new Promise(resolve => { release = resolve; }); await prior; const snapshot = clone(db);
      try { return await run(); } catch (error) { Object.assign(db, snapshot); throw error; } finally { release(); }
    } }; },
  };
  const Wallet = collection('wallets'), Txn = collection('txns');
  const sandbox = { module: { exports: {} }, console, require(name) {
    if (name === 'mongoose') return mongoose; if (name === '../models/Wallet') return Wallet;
    if (name === '../models/WalletTransaction') return Txn; throw Error(name);
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../utils/wallet.js'), 'utf8'), sandbox);
  const wallet = sandbox.module.exports;
  const client = { orders: {
    async create(body) {
      const order = { ...clone(body), id: 'order_' + remoteOrders.length }; remoteOrders.push(order);
      if (loseCreation) throw Error('creation response lost'); return clone(order);
    },
    async fetch(id) { return clone(remoteOrders.find(row => row.id === id)); },
    async all({ receipt }) { return { items: clone(remoteOrders.filter(row => row.receipt === receipt)) }; },
    async fetchPayments(id) { return { items: clone(remotePayments.filter(row => row.order_id === id)) }; },
  }, payments: {
    async fetch(id) { return clone(remotePayments.find(row => row.id === id)); },
    async fetchMultipleRefund(paymentId) { return { items: clone(refunds.filter(row => row.payment_id === paymentId).map(row => ({ ...row, status: refundState }))) }; },
    async refund(paymentId, body) {
      if (failBefore) throw Error('gateway unavailable');
      refundCreates++;
      const refund = { ...clone(body), id: 'rfnd_' + refundCreates, currency: 'INR', payment_id: paymentId, status: refundState, acquirer_data: { rrn: 'BANK-REFERENCE' } };
      refunds.push(refund); if (loseResponse) throw Error('response lost'); return clone(refund);
    },
  } };
  const deps = { mongoose, Wallet, Txn, gateway: () => client, ensureWallet: wallet.ensureWallet, now: () => new Date(clock),
    notify: async row => notifications.push(row), keyId: () => 'test-key', verify: async details => {
      if (details.signature !== 'valid') throw Error('signature failed');
      const payment = remotePayments.find(row => row.id === details.paymentId);
      if (payment?.status !== 'captured') throw Error('not captured');
    } };
  const service = createWalletRefundService(deps), topups = createWalletTopupService(deps);
  const request = (extra = {}) => service.request({ userId: uid, sourceTransactionId: sourceId, amount: 40, requestId: 'request_123456789', ...extra });
  return { db, service, topups, wallet, deps, request, refunds, notifications, remoteOrders, remotePayments,
    get refundCreates() { return refundCreates; }, advance: value => { clock += value; },
    refundState: value => { refundState = value; }, failRefund: value => { failBefore = value; },
    loseResponse: value => { loseResponse = value; }, loseCreation: value => { loseCreation = value; },
    capture(id, status = 'captured', patch = {}) { const remote = remoteOrders.find(row => row.id === id); const payment = { id: 'pay_' + id, order_id: id, status, amount: remote.amount, currency: 'INR', method: 'upi', ...patch }; remotePayments.push(payment); return payment; },
  };
}

test('money validation rejects invalid, fractional-paise and nonfinite values', () => {
  for (const value of [-1, 0, 0.5, '1.001', NaN, Infinity, true, {}, '1e3', '100001']) assert.throws(() => positiveMoney(value));
  assert.equal(positiveMoney('10.25'), 10.25);
});
test('only unused verified top-up money is refundable, excluding rewards and unlinked refunds', () => {
  const rows = [topup(), entry(40, 'order', 'debit', 1, { order: 'order1' }), entry(50, 'referral', 'credit', 2), entry(30, 'refund', 'credit', 3)];
  assert.equal(refundableTopups(rows, 140)[0].available, 60);
});
test('partial refunds of wallet purchases restore only the original top-up-funded proportion', () => {
  const rows = [topup(50), entry(50, 'referral', 'credit', 1), entry(100, 'order', 'debit', 2, { order: 'order1' }), entry(50, 'refund', 'credit', 3, { order: 'order1' })];
  assert.equal(refundableTopups(rows, 50)[0].available, 25);
  rows.push(entry(50, 'refund', 'credit', 4, { order: 'order1' }));
  assert.equal(refundableTopups(rows, 100)[0].available, 50);
});
test('COD order refunds cannot turn spent top-ups or rewards into refundable deposits', () => {
  const rows = [topup(), entry(100, 'order', 'debit', 1, { order: 'walletOrder' }), entry(100, 'refund', 'credit', 2, { order: 'codOrder' })];
  assert.equal(refundableTopups(rows, 100).length, 0);
});
test('funding follows FIFO across top-ups and uses credit posting time', () => {
  const rows = [topup(), topup(100, { _id: '444444444444444444444444', razorpayPaymentId: 'pay_second', createdAt: new Date(1), postedAt: new Date(1) }), entry(150, 'order', 'debit', 2)];
  assert.equal(refundableTopups(rows, 50)[0].sourceTransactionId, '444444444444444444444444');
  assert.equal(refundableTopups([entry(100, 'order', 'debit', 1), topup(100, { postedAt: new Date(2) })], 100)[0].available, 100);
});
test('failed refund restoration happens after intervening spending, not retroactively', () => {
  const rows = [topup(), entry(100, 'referral', 'credit', 1), entry(100, 'withdrawal', 'debit', 2, { sourceTransaction: sourceId, status: 'failed', fundsRestored: true }),
    entry(100, 'order', 'debit', 3, { order: 'order1' }), entry(100, 'withdrawal_reversal', 'credit', 4, { sourceTransaction: sourceId })];
  assert.equal(refundableTopups(rows, 100)[0].available, 100);
});
test('pending top-ups add no refundable funds and wallet balance caps eligibility', () => {
  assert.equal(refundableTopups([topup(100, { status: 'pending' })], 100).length, 0);
  assert.equal(refundableTopups([topup()], 20)[0].available, 20);
});
test('a refund reserves wallet balance once and records original destination and references', async () => {
  const h = harness(); h.refundState('pending'); const result = await h.request();
  assert.equal(h.db.wallets[0].balance, 60); assert.equal(result.status, 'processing'); assert.equal(result.destination, 'original');
  assert.equal(result.refundId, 'rfnd_1'); assert.equal(result.bankReference, 'BANK-REFERENCE');
  assert.equal((await h.service.available(uid)).refundable, 60);
});
test('processed and repeated requests do not debit twice or create duplicate refunds', async () => {
  const h = harness(); const first = await h.request(), second = await h.request();
  assert.equal(first.status, 'paid'); assert.equal(first._id, second._id);
  assert.equal(h.refundCreates, 1); assert.equal(h.db.wallets[0].balance, 60);
  await assert.rejects(h.request({ amount: 20 }), /already used/);
});
test('pending refund blocks a second request with a different request ID', async () => {
  const h = harness(); h.refundState('pending'); await h.request();
  await assert.rejects(h.request({ requestId: 'different_123456789' }), /already pending/);
  assert.equal(h.db.wallets[0].balance, 60);
});
test('gateway timeout keeps funds reserved and retry reconciles the same request', async () => {
  const h = harness(); h.failRefund(true); const result = await h.request();
  assert.equal(result.status, 'processing'); assert.equal(h.db.wallets[0].balance, 60);
  h.failRefund(false); await h.service.check({ userId: uid, transactionId: result._id });
  assert.equal(h.db.wallets[0].balance, 60); assert.equal(h.refundCreates, 1);
});
test('lost successful gateway response is recovered by receipt', async () => {
  const h = harness(); h.loseResponse(true); const result = await h.request();
  assert.equal(result.status, 'paid'); assert.equal(h.refundCreates, 1); assert.equal(h.db.wallets[0].balance, 60);
});
test('confirmed failure restores balance exactly once with a visible reversal entry', async () => {
  const h = harness(); h.refundState('failed'); const result = await h.request();
  assert.equal(result.status, 'failed'); assert.equal(result.fundsRestored, true); assert.equal(h.db.wallets[0].balance, 100);
  await h.service.check({ userId: uid, transactionId: result._id });
  assert.equal(h.db.txns.filter(row => row.reason === 'withdrawal_reversal').length, 1);
  assert.equal((await h.service.available(uid)).refundable, 100);
});
test('foreign source, spent balance, and invalid request IDs cannot reserve funds', async () => {
  const h = harness();
  await assert.rejects(h.request({ userId: '555555555555555555555555' }));
  await assert.rejects(h.request({ requestId: 'short' }));
  await h.wallet.debitWallet({ userId: uid, amount: 70, orderId: sourceId });
  await assert.rejects(h.request(), /exceeds/); assert.equal(h.refundCreates, 0); assert.equal(h.db.wallets[0].balance, 30);
});
test('concurrent checkout spending and refund reservation cannot spend the same balance', async () => {
  const h = harness();
  const results = await Promise.allSettled([h.request(), h.wallet.debitWallet({ userId: uid, amount: 80, orderId: sourceId })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok([20, 60].includes(h.db.wallets[0].balance));
});
test('restarting the refund worker completes pending requests without another debit', async () => {
  const h = harness(); h.refundState('pending'); await h.request(); h.refundState('processed'); h.advance(60000);
  await createWalletRefundService(h.deps).runDue();
  assert.equal(h.db.txns.find(row => row.reason === 'withdrawal').status, 'paid');
  assert.equal(h.db.wallets[0].balance, 60); assert.equal(h.refundCreates, 1);
});
test('payment mismatch does not issue a refund or release uncertain funds', async () => {
  const h = harness(); h.remotePayments[0].currency = 'USD'; const result = await h.request();
  assert.equal(result.status, 'processing'); assert.equal(h.refundCreates, 0); assert.equal(h.db.wallets[0].balance, 60);
});
test('only captured top-ups credit the wallet, preserving the pending history row', async () => {
  const h = harness(); const created = await h.topups.create({ userId: uid, amount: 50 });
  const payment = h.capture(created.razorpayOrderId, 'authorized');
  assert.equal((await h.topups.check({ userId: uid, razorpayOrderId: created.razorpayOrderId })).status, 'pending');
  assert.equal(h.db.wallets[0].balance, 100);
  await assert.rejects(h.topups.confirm({ userId: uid, razorpayOrderId: created.razorpayOrderId, razorpayPaymentId: payment.id, razorpaySignature: 'valid' }), /not captured/);
  payment.status = 'captured';
  await h.topups.confirm({ userId: uid, razorpayOrderId: created.razorpayOrderId, razorpayPaymentId: payment.id, razorpaySignature: 'valid' });
  await h.topups.webhook(payment);
  assert.equal(h.db.wallets[0].balance, 150);
  assert.equal(h.db.txns.filter(row => row.razorpayPaymentId === payment.id).length, 1);
});
test('failed and mismatched top-ups do not credit money', async () => {
  const h = harness(); const created = await h.topups.create({ userId: uid, amount: 50 });
  const payment = h.capture(created.razorpayOrderId, 'failed');
  assert.equal((await h.topups.check({ userId: uid, razorpayOrderId: created.razorpayOrderId })).status, 'failed');
  payment.status = 'captured'; payment.amount = 1;
  await assert.rejects(h.topups.check({ userId: uid, razorpayOrderId: created.razorpayOrderId }), /does not match/);
  assert.equal(h.db.wallets[0].balance, 100);
});
test('lost top-up creation metadata and app termination recover by receipt and worker', async () => {
  const h = harness(); h.loseCreation(true); await assert.rejects(h.topups.create({ userId: uid, amount: 50 }), /response lost/);
  h.capture(h.remoteOrders.at(-1).id); h.advance(60000); await h.topups.runDue();
  assert.equal(h.db.wallets[0].balance, 150); assert.equal(h.db.txns.at(-1).status, 'paid');
});
test('wallet credits and debits record before and after balances atomically', async () => {
  const h = harness(); await h.wallet.creditWallet({ userId: uid, amount: 25, reason: 'referral' });
  await h.wallet.debitWallet({ userId: uid, amount: 50, orderId: sourceId });
  assert.equal(h.db.wallets[0].balance, 75);
  assert.equal(h.db.txns.at(-2).balanceBefore, 100); assert.equal(h.db.txns.at(-2).balanceAfter, 125);
  assert.equal(h.db.txns.at(-1).balanceBefore, 125); assert.equal(h.db.txns.at(-1).balanceAfter, 75);
});
test('wallet mutations reject zero, negative and fractional-paise values', async () => {
  const h = harness();
  for (const amount of [0, -1, 0.001, 1.005]) {
    await assert.rejects(h.wallet.creditWallet({ userId: uid, amount, reason: 'referral' }));
    await assert.rejects(h.wallet.debitWallet({ userId: uid, amount, orderId: sourceId }));
  }
  assert.equal(h.db.wallets[0].balance, 100);
});
test('wallet credit idempotency prevents a second balance increase', async () => {
  const h = harness();
  await h.wallet.creditWallet({ userId: uid, amount: 25, reason: 'referral', operationKey: 'unique-server-operation' });
  await h.wallet.creditWallet({ userId: uid, amount: 25, reason: 'referral', operationKey: 'unique-server-operation' });
  assert.equal(h.db.wallets[0].balance, 125);
  assert.equal(h.db.txns.filter(row => row.operationKey === 'unique-server-operation').length, 1);
});
test('history pagination handles identical timestamps without losing or duplicating records', () => {
  const rows = Array.from({ length: 65 }, (_, index) => ({ _id: String(index).padStart(3, '0'), createdAt: new Date(1000), reason: 'topup' }));
  const first = historyPage(rows), second = historyPage(rows, first.nextCursor), third = historyPage(rows, second.nextCursor);
  assert.equal(new Set([...first.items, ...second.items, ...third.items].map(row => row._id)).size, 65);
  assert.equal(third.nextCursor, null); assert.throws(() => historyPage(rows, 'bad'), /Invalid history cursor/);
});
test('original-payment order refunds appear in history without changing wallet balance', () => {
  const rows = originalRefundHistory([{ _id: 'p1', order: { _id: 'o1', orderNumber: 'ORD-1' }, refund: { amount: 50, refundedAt: new Date(), gatewayRefundId: 'rfnd_1' } }],
    [{ _id: 'o1', returnRequest: { refundOperation: { amount: 50 } } }, { _id: 'o2', orderNumber: 'ORD-2', returnRequest: { refundOperation: { amount: 20 } } }]);
  assert.equal(rows.length, 2); assert.equal(rows[0].affectsBalance, false); assert.equal(rows[0].refundId, 'rfnd_1');
  assert.equal(rows[1].status, 'processing');
});
test('legacy apps receive a paid-history array while updated apps get full paginated status history', () => {
  const rows = [topup(), entry(40, 'withdrawal', 'debit', 2, { status: 'processing' }),
    entry(30, 'original_refund', 'credit', 3, { affectsBalance: false })];
  const legacy = walletHistoryResponse(rows);
  assert.ok(Array.isArray(legacy)); assert.equal(legacy.length, 1);
  const modern = walletHistoryResponse(rows, { paginate: true });
  assert.equal(modern.items.length, 3); assert.equal(modern.items[0].affectsBalance, false);
});
