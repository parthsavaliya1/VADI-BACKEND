const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createReturnFulfillment } = require('../utils/returnFulfillment');
const oid = '111111111111111111111111', did = '222222222222222222222222', aid = '333333333333333333333333';
const get = (obj, key) => key.split('.').reduce((row, part) => row?.[part], obj);
function set(obj, key, value) { const parts = key.split('.'); let row = obj; for (const part of parts.slice(0, -1)) row = row[part] ||= {}; row[parts.at(-1)] = value; }
function matches(row, filter) { return Object.entries(filter).every(([key, value]) => key === '$or' ? value.some(part => matches(row, part)) : value && typeof value === 'object' && '$exists' in value ? (get(row, key) !== undefined) === value.$exists : String(get(row, key)) === String(value)); }
function fixture() {
  let state = { order: { _id: oid, orderNumber: 'ORD1', user: aid, payment: { method: 'cod', status: 'paid' }, items: [{ product: 'product1', variantId: 'pack1', productName: 'Ghee', quantity: 1 }], returnRequest: { status: 'approved', restocked: false, items: [{ variantId: 'pack1', quantity: 1, action: 'replace' }] } }, stocks: { product1: 4 } };
  const query = read => ({ select() { return this; }, session() { return this; }, then(resolve, reject) { return Promise.resolve().then(() => structuredClone(read())).then(resolve, reject); } });
  const Order = { findById: () => query(() => state.order), async updateOne(filter, update) {
    if (!matches(state.order, filter)) return { modifiedCount: 0 };
    for (const [key, value] of Object.entries(update.$set || {})) set(state.order, key, value);
    for (const [key, value] of Object.entries(update.$inc || {})) set(state.order, key, (get(state.order, key) || 0) + value);
    for (const [key, value] of Object.entries(update.$push || {})) set(state.order, key, [...(get(state.order, key) || []), value]);
    return { modifiedCount: 1 };
  } };
  const service = createReturnFulfillment({ Order, Product: { async updateOne(filter, update) {
    const stock = state.stocks[filter._id]; if (stock === undefined || filter.variants && stock < filter.variants.$elemMatch.stock.$gte) return { matchedCount: 0, modifiedCount: 0 };
    state.stocks[filter._id] += update.$inc['variants.$.stock']; return { matchedCount: 1, modifiedCount: 1 };
  } }, Driver: { findOne: filter => query(() => filter._id === did ? { _id: did, name: 'Driver', phone: '999' } : null) }, startSession: async () => ({ async endSession() {}, async withTransaction(fn) { const before = structuredClone(state); try { await fn(); } catch (error) { state = before; throw error; } } }), handover: { generateHandoverCode: () => '123456', encryptHandoverCode: value => 'encrypted:' + value, decryptHandoverCode: value => value?.replace('encrypted:', ''), codesEqualTimingSafe: (a, b) => a === b } });
  const admin = { id: aid, role: 'admin' }, driver = { id: did, role: 'driver' };
  const act = (action, body = {}, actor = admin) => service.act({ id: oid, version: state.order.returnRequest.fulfillment?.version || 0, action, actor, ...body });
  return { service, act, admin, driver, get state() { return state; }, async received() { await act('assign_pickup', { driverId: did }); await act('collect', { code: '123456' }, driver); await act('receive'); } };
}
test('complete pickup, inspection, zero-payable replacement and delivery with independent codes', async () => {
  const h = fixture(); await h.received(); await h.act('inspect', { note: 'Damaged jar, do not restock' });
  assert.equal(h.state.stocks.product1, 4);
  await h.act('pack_replacement'); assert.equal(h.state.stocks.product1, 3);
  await h.act('assign_delivery', { driverId: did });
  const customer = h.service.publicData(h.state.order, 'customer');
  assert.equal(customer.confirmationCode, '123456'); assert.equal(customer.replacement.reference, 'RPL-ORD1'); assert.equal(customer.amountPayable, 0);
  await h.act('deliver', { code: '123456' }, h.driver);
  assert.equal(h.state.order.returnRequest.fulfillment.stage, 'completed'); assert.equal(h.state.order.payment.status, 'paid');
  assert.equal(h.service.publicData(h.state.order, 'customer').confirmationCode, undefined);
});
test('inspection and packing cannot skip collection or receipt', async () => {
  const h = fixture(); await assert.rejects(h.act('inspect', { note: 'Received goods' }), /Receive/); await assert.rejects(h.act('pack_replacement'), /Inspect/);
  assert.equal(h.state.stocks.product1, 4);
});
test('customers and unassigned staff cannot move returns; only admin can assign', async () => {
  const h = fixture(); await assert.rejects(h.act('assign_pickup', { driverId: did }, { role: 'customer', id: aid }), { statusCode: 403 });
  await assert.rejects(h.act('assign_pickup', { driverId: did }, h.driver), { statusCode: 403 });
  await h.act('assign_pickup', { driverId: did }); await assert.rejects(h.act('collect', { code: '123456' }, { role: 'driver', id: aid }), { statusCode: 403 });
});
test('wrong codes persist attempts, lock after five and never complete collection', async () => {
  const h = fixture(); await h.act('assign_pickup', { driverId: did });
  for (let i = 0; i < 5; i++) await assert.rejects(h.act('collect', { code: '000000' }, h.driver), /Incorrect/);
  await assert.rejects(h.act('collect', { code: '123456' }, h.driver), /locked/);
  assert.equal(h.state.order.returnRequest.fulfillment.stage, 'pickup_assigned');
  await h.act('assign_pickup', { driverId: did }); await h.act('collect', { code: '123456' }, h.driver);
});
test('only customer tracking exposes code; staff and admin never receive cipher', async () => {
  const h = fixture(); await h.act('assign_pickup', { driverId: did });
  for (const role of ['admin', 'driver', 'customer']) { const value = h.service.publicData(h.state.order, role); assert.equal(value.codeCipher, undefined); assert.equal(!!value.confirmationCode, role === 'customer'); }
});
test('duplicate and stale packing cannot reserve stock twice', async () => {
  const h = fixture(); await h.received(); await h.act('inspect', { note: 'Damaged goods' }); const version = h.state.order.returnRequest.fulfillment.version;
  await h.act('pack_replacement'); await assert.rejects(h.act('pack_replacement', { version }), /changed/); assert.equal(h.state.stocks.product1, 3);
});
test('stock shortage rolls back all packs and keeps replacement uncreated', async () => {
  const h = fixture(); h.state.order.items.push({ product: 'product2', variantId: 'pack2', productName: 'Almonds', quantity: 1 }); h.state.order.returnRequest.items.push({ variantId: 'pack2', quantity: 1, action: 'replace' }); h.state.stocks.product2 = 0;
  await h.received(); await h.act('inspect', { note: 'Do not restock' }); await assert.rejects(h.act('pack_replacement'), /Insufficient/);
  assert.equal(h.state.stocks.product1, 4); assert.equal(h.state.order.returnRequest.fulfillment.stage, 'inspected');
});
test('resalable stock is restored once and damaged goods remain excluded', async () => {
  const h = fixture(); await h.received(); await h.act('inspect', { note: 'Sealed resaleable pack', restock: true }); assert.equal(h.state.stocks.product1, 5);
  await assert.rejects(h.act('inspect', { note: 'Repeat inspection', restock: true })); assert.equal(h.state.stocks.product1, 5);
});
test('refund-only return finishes after inspection without replacement stock changes', async () => {
  const h = fixture(); h.state.order.returnRequest.items[0].action = 'refund'; await h.received(); await h.act('inspect', { note: 'Damaged item received' });
  assert.equal(h.state.order.returnRequest.fulfillment.stage, 'completed'); assert.equal(h.state.stocks.product1, 4);
});
test('pending or rejected requests and inactive staff cannot start pickup', async () => {
  const h = fixture(); await assert.rejects(h.act('assign_pickup', { driverId: aid }), /active staff/);
  for (const status of ['pending', 'rejected']) { h.state.order.returnRequest.status = status; await assert.rejects(h.act('assign_pickup', { driverId: did }), /Approve/); }
});
