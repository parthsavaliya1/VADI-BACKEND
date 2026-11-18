const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(lang = 'en') {
  const notices = [], pushes = [], queued = [], seen = new Set();
  let deliver;
  const dependencies = {
    '../models/User': { findById: () => ({ select() { return this; }, async lean() {
      return { preferredLanguage: lang, pushToken: 'test-token' };
    } }) },
    '../models/Notification': {
      async create(notice) { notices.push(notice); },
      async updateOne(filter, update) {
        if (seen.has(filter.deliveryKey)) return { upsertedCount: 0 };
        seen.add(filter.deliveryKey); notices.push(update.$setOnInsert); return { upsertedCount: 1 };
      },
    },
    './expoPushSend': { sendExpoPush: async (tokens, message) => pushes.push(message) },
    '../models/Orders': {}, '../models/OrderStatusNotice': {},
    './deliveryHandover': { decryptHandoverCode: cipher => cipher === 'current-cipher' ? '123456' : null },
    './orderStatusQueue': { createOrderStatusQueue: options => {
      deliver = options.send;
      return { enqueue: async (...args) => queued.push(args), runDue: async () => {} };
    } },
  };
  const sandbox = { module: { exports: {} }, console, require(name) {
    assert.ok(name in dependencies, 'Unexpected dependency: ' + name); return dependencies[name];
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../utils/orderNotify.js'), 'utf8'), sandbox);
  return { api: sandbox.module.exports, deliver, notices, pushes, queued };
}
const order = { _id: 'order-1', user: 'user-1', orderNumber: 'VADI-123', status: 'packed' };

test('status changes enqueue without immediately creating an inbox notice or push', async () => {
  const h = load(); await h.api.notifyOrderStatus(order, 'packed', { previousStatus: 'shipped' });
  assert.equal(h.queued.length, 1); assert.equal(h.notices.length, 0); assert.equal(h.pushes.length, 0);
});
for (const [lang, expectedTitle, phrase] of [
  ['en', 'Order status corrected', 'sent by mistake'],
  ['hi', 'ऑर्डर की स्थिति में सुधार', 'गलती से'],
  ['gu', 'ઓર્ડરની સ્થિતિમાં સુધારો', 'ભૂલથી'],
]) test('correction messages use customer language: ' + lang, async () => {
  const h = load(lang); await h.deliver(order, 'packed', { correction: true, deliveryKey: 'notice-1' });
  assert.equal(h.notices[0].title, expectedTitle);
  assert.ok(h.notices[0].body.includes(phrase));
  assert.ok(h.notices[0].body.includes('VADI-123'));
  assert.equal(h.pushes[0].data.correction, true);
});
test('delivery uses the current encrypted code rather than a queued plaintext code', async () => {
  const h = load(); await h.deliver({ ...order, deliveryHandoverCipher: 'current-cipher' },
    'out_for_delivery', { deliveryKey: 'notice-1', handoverCode: '999999' });
  assert.ok(h.notices[0].body.includes('123456')); assert.ok(!h.notices[0].body.includes('999999'));
});
test('retrying a persisted delivery key does not duplicate inbox or push', async () => {
  const h = load();
  await h.deliver(order, 'packed', { deliveryKey: 'same-key' });
  await h.deliver(order, 'packed', { deliveryKey: 'same-key' });
  assert.equal(h.notices.length, 1); assert.equal(h.pushes.length, 1);
});
test('return decisions remain independent immediate events', async () => {
  const h = load(); await h.api.notifyOrderStatus(order, 'returned');
  assert.equal(h.queued.length, 0); assert.equal(h.notices[0].title, 'Return update');
});
