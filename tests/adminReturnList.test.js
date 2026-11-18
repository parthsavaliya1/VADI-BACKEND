const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAdminReturnList } = require('../utils/adminReturnList');
function setup() {
  const rows = Array.from({ length: 125 }, (_, i) => ({ _id: String(i), status: 'delivered', returnRequest: { status: i < 120 ? 'approved' : 'pending', fulfillment: { stage: 'completed' } }, payment: { method: 'card', status: 'paid' } }));
  let selected, offset = 0, size = 20;
  const match = (row, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(part => match(row, part));
    const actual = key.split('.').reduce((obj, part) => obj?.[part], row);
    return value?.$in ? value.$in.includes(actual) : value && '$ne' in Object(value) ? actual !== value.$ne : actual === value;
  });
  const matches = filter => rows.filter(row => match(row, filter));
  const chain = { populate() { return this; }, sort() { return this; }, skip(n) { offset = n; return this; }, limit(n) { size = n; return this; }, lean() { return Promise.resolve(selected.slice(offset, offset + size)); } };
  const list = createAdminReturnList({ Order: { find(filter) { selected = matches(filter); return chain; }, countDocuments(filter) { return matches(filter).length; } }, Payment: { findOne() { return { select() { return { lean: async () => null }; } }; } }, validId: value => /^\d+$/.test(value), quoteReturn(order) { if (order.badQuote) throw Error('Invalid return quantities'); return { amount: 315, fullRefund: true }; } });
  return { list, rows };
}
test('pending delivered orders remain visible beyond 100 historical approved returns', async () => {
  const { list } = setup(); const result = await list();
  assert.equal(result.data.length, 5); assert.equal(result.pagination.total, 5);
  assert.equal(result.data[0].status, 'delivered'); assert.equal(result.data[0].refundPreview.destination, 'original');
});
test('all statuses can be paginated without truncating history', async () => {
  const result = await setup().list({ status: 'all', page: 7, limit: 20 });
  assert.equal(result.data.length, 5); assert.equal(result.pagination.pages, 7); assert.equal(result.pagination.total, 125);
});
test('review link selects exactly the requested order including resolved requests', async () => {
  const result = await setup().list({ status: 'all', orderId: '3' });
  assert.deepEqual(result.data.map(row => row._id), ['3']);
});
test('refund quote errors do not hide pending requests', async () => {
  const { list, rows } = setup(); rows[120].badQuote = true;
  const result = await list(); assert.equal(result.data.length, 5); assert.equal(result.data[0].refundPreview.error, 'Invalid return quantities');
});
test('unpaid returns do not promise a refund', async () => {
  const { list, rows } = setup(); rows[120].payment.status = 'pending';
  assert.equal((await list()).data[0].refundPreview.amount, 0);
  assert.equal((await list()).data[0].refundPreview.destination, 'none');
});
test('invalid status and order filters are rejected', async () => {
  const { list } = setup();
  await assert.rejects(list({ status: 'delivered' }), { statusCode: 400 });
  await assert.rejects(list({ orderId: 'invalid' }), { statusCode: 400 });
});

test('approved pickups and replacements stay active until fulfillment completes', async () => {
  const { list, rows } = setup(); rows[0].returnRequest.fulfillment.stage = 'replacement_ready'; rows[1].returnRequest.fulfillment = undefined;
  const result = await list(); assert.equal(result.data.length, 7); assert.equal(result.pagination.total, 7);
});
