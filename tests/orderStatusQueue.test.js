const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOrderStatusQueue, isCorrection } = require('../utils/orderStatusQueue');

function harness() {
  let clock = 0, sequence = 0;
  const jobs = new Map(), sent = [];
  let order = { _id: 'order-1', user: 'user-1', status: 'packed' };
  let failSend = false;
  const copy = value => value == null ? value : structuredClone(value);
  function get(row, key) { return key.split('.').reduce((value, part) => value?.[part], row); }
  function matches(row, filter) {
    return row && Object.entries(filter).every(([key, value]) => {
      const actual = get(row, key);
      if (value && typeof value === 'object' && '$lte' in value) return actual != null && +actual <= +value.$lte;
      return actual === value;
    });
  }
  function apply(row, update, inserted = false) {
    for (const [key, value] of Object.entries({ ...(inserted ? update.$setOnInsert : {}), ...update.$set })) {
      const parts = key.split('.'); let parent = row;
      for (const part of parts.slice(0, -1)) parent = parent[part] ||= {};
      parent[parts.at(-1)] = copy(value);
    }
    for (const key of Object.keys(update.$unset || {})) delete row[key];
    return row;
  }
  const query = value => ({ select() { return this; }, async lean() { return copy(value()); } });
  const Job = {
    async updateOne(filter, update, options = {}) {
      let row = jobs.get(filter._id), inserted = false;
      if (!row && options.upsert) { row = { _id: filter._id }; jobs.set(filter._id, row); inserted = true; }
      if (matches(row, filter)) apply(row, update, inserted);
    },
    findOne(filter) { return query(() => [...jobs.values()].find(row => matches(row, filter))); },
    findOneAndUpdate(filter, update) {
      return query(() => {
        const row = [...jobs.values()].find(row => matches(row, filter));
        return row ? apply(row, update) : null;
      });
    },
  };
  const deps = { Job, Order: { findById: () => query(() => order) },
    now: () => new Date(clock), uuid: () => String(++sequence),
    send: async (current, status, extra) => {
      if (failSend) throw Error('temporary database failure');
      sent.push({ status, extra, order: current });
    },
  };
  return {
    queue: createOrderStatusQueue(deps), restart: () => createOrderStatusQueue(deps), jobs, sent,
    advance: ms => { clock += ms; }, fail: value => { failSend = value; },
    async change(queue, status, previousStatus = order.status) {
      order.status = status;
      await queue.enqueue(order, status, { previousStatus });
    },
    setOrder: value => { order = value; },
    mutateOrder: patch => Object.assign(order, patch),
  };
}

test('waits a full 30 seconds before notifying', async () => {
  const h = harness(); await h.change(h.queue, 'shipped');
  h.advance(29999); await h.queue.runDue(); assert.equal(h.sent.length, 0);
  h.advance(1); await h.queue.runDue(); assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].status, 'shipped');
});
test('quick revert to the previously notified status produces no notice', async () => {
  const h = harness(); await h.change(h.queue, 'shipped');
  h.advance(5000); await h.change(h.queue, 'packed');
  h.advance(30000); await h.queue.runDue(); assert.equal(h.sent.length, 0);
});
test('multiple quick updates reset the delay and send only the final status', async () => {
  const h = harness(); await h.change(h.queue, 'shipped'); h.advance(25000);
  await h.change(h.queue, 'out_for_delivery'); h.advance(5000);
  await h.queue.runDue(); assert.equal(h.sent.length, 0);
  h.advance(25000); await h.queue.runDue();
  assert.deepEqual(h.sent.map(item => item.status), ['out_for_delivery']);
});
test('reverting an already notified update sends an explicit correction', async () => {
  const h = harness(); await h.change(h.queue, 'shipped'); h.advance(30000); await h.queue.runDue();
  await h.change(h.queue, 'packed'); h.advance(30000); await h.queue.runDue();
  assert.deepEqual(h.sent.map(item => item.extra.correction), [false, true]);
});
test('jobs and last notified status survive worker restart', async () => {
  const h = harness(); await h.change(h.queue, 'shipped');
  const restarted = h.restart(); h.advance(30000); await restarted.runDue();
  await h.change(restarted, 'packed'); h.advance(30000); await restarted.runDue();
  assert.equal(h.sent.length, 2); assert.equal(h.sent[1].extra.correction, true);
});
test('repeated status and subsequent sweeps do not send duplicates', async () => {
  const h = harness(); await h.change(h.queue, 'shipped'); h.advance(30000); await h.queue.runDue();
  await h.change(h.queue, 'shipped'); h.advance(30000);
  await h.queue.runDue(); await h.queue.runDue(); assert.equal(h.sent.length, 1);
});
test('missing orders and stale jobs are discarded', async () => {
  for (const value of [null, { _id: 'order-1', user: 'user-1', status: 'delivered' }]) {
    const h = harness(); await h.change(h.queue, 'shipped'); h.setOrder(value);
    h.advance(30000); await h.queue.runDue(); assert.equal(h.sent.length, 0);
    assert.equal(h.jobs.get('order-1').pending, undefined);
  }
});
test('send failure keeps the durable job for a later retry', async () => {
  const h = harness(); await h.change(h.queue, 'shipped'); h.fail(true); h.advance(30000);
  await h.queue.runDue(); assert.ok(h.jobs.get('order-1').pending);
  h.fail(false); h.advance(30000); await h.queue.runDue(); assert.equal(h.sent.length, 1);
});
test('concurrent workers claim each job only once', async () => {
  const h = harness(); await h.change(h.queue, 'shipped'); h.advance(30000);
  await Promise.all([h.queue.runDue(), h.restart().runDue()]); assert.equal(h.sent.length, 1);
});
test('expired processing leases recover after a crashed worker', async () => {
  const h = harness(); await h.change(h.queue, 'shipped');
  h.jobs.get('order-1').leaseUntil = new Date(150000);
  h.advance(30000); await h.queue.runDue(); assert.equal(h.sent.length, 0);
  h.advance(120000); await h.restart().runDue(); assert.equal(h.sent.length, 1);
});
test('delivery code rotation still sends the current code after a quick revert', async () => {
  const h = harness(); h.mutateOrder({ deliveryHandoverGeneratedAt: new Date(1), deliveryHandoverCipher: 'old' });
  await h.change(h.queue, 'out_for_delivery'); h.advance(30000); await h.queue.runDue();
  await h.change(h.queue, 'shipped');
  h.mutateOrder({ deliveryHandoverGeneratedAt: new Date(2), deliveryHandoverCipher: 'new' });
  await h.change(h.queue, 'out_for_delivery'); h.advance(30000); await h.queue.runDue();
  assert.equal(h.sent.length, 2); assert.equal(h.sent[1].order.deliveryHandoverCipher, 'new');
  assert.equal(JSON.stringify(h.jobs.get('order-1')).includes('deliveryHandoverCipher'), false);
});
test('correction classification handles reopening delivered orders', () => {
  assert.equal(isCorrection('delivered', 'packed'), true);
  assert.equal(isCorrection('packed', 'shipped'), false);
  assert.equal(isCorrection('shipped', 'cancelled'), false);
});
