const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'isolated-admin-assignment-test';
const Order = require('../models/Orders');
const Driver = require('../models/Driver');
const Admin = require('../models/Admin');
const User = require('../models/User');
const { assignOrderStaff } = require('../utils/assignOrderStaff');
const oid = '111111111111111111111111', did = '222222222222222222222222';
const aid = '333333333333333333333333', uid = '444444444444444444444444';
const otherDriver = '555555555555555555555555';
let order, driver, conflict, writes;
const originals = [];
function stub(object, key, value) { originals.push([object, key, object[key]]); object[key] = value; }
function query(read) {
  return { select() { return this; }, lean: async () => read(),
    then(resolve, reject) { return Promise.resolve().then(read).then(resolve, reject); } };
}
stub(Order, 'findById', id => query(() => id === oid ? structuredClone(order) : null));
stub(Driver, 'findOne', filter => query(() => driver && filter._id === driver._id && driver.isActive && !driver.isDemo ? driver : null));
stub(Admin, 'findById', id => query(() => id === aid ? { _id: aid } : null));
stub(User, 'findById', id => query(() => ({ _id: id, status: 'active', isDemo: false })));
stub(Order, 'findOneAndUpdate', async (filter, update) => {
  writes.push({ filter, update });
  if (conflict) return null;
  assert.equal(filter.status, order.status);
  assert.equal(filter.assignedDriver, order.assignedDriver || null);
  assert.equal(filter.deliveryHandoverVerifiedAt, null);
  Object.assign(order, update.$set);
  (order.assignmentHistory ||= []).push(update.$push.assignmentHistory);
  return structuredClone(order);
});
beforeEach(() => {
  order = { _id: oid, status: 'packed', assignedDriver: null, driverLocation: { lat: 10, lng: 20 } };
  driver = { _id: did, name: 'Delivery staff', phone: '9000000000', isActive: true, isDemo: false, otp: 'never-return' };
  conflict = false; writes = [];
});
const app = express(); app.use(express.json()); app.use('/api/admin', require('../routes/adminPanelRoutes'));
const server = app.listen(0, '127.0.0.1');
async function request(body = { driverId: did, currentDriverId: null }, token = jwt.sign({ id: aid, role: 'admin' }, process.env.JWT_SECRET), id = oid) {
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/orders/${id}/assign`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('only signed-in administrators can assign orders', async () => {
  assert.equal((await request(undefined, null)).status, 401);
  const customer = jwt.sign({ id: uid, role: 'customer' }, process.env.JWT_SECRET, { issuer: 'vadi-backend', audience: 'vadi-mobile' });
  assert.equal((await request(undefined, customer)).status, 403);
  assert.equal(writes.length, 0);
});
test('admin assigns active staff without changing order status or exposing credentials', async () => {
  const result = await request({ driverId: did, currentDriverId: null, adminId: uid });
  assert.equal(result.status, 200);
  assert.equal(order.assignedDriver, did); assert.equal(order.status, 'packed');
  assert.equal(order.driverLocation, null);
  assert.equal(order.assignmentHistory[0].assignedBy, aid);
  assert.equal(order.assignmentHistory[0].from, null);
  assert.equal(order.assignmentHistory[0].to, did);
  assert.deepEqual(Object.keys(result.body.data.assignedDriver).sort(), ['_id', 'isActive', 'name', 'phone']);
});
test('reassignment records the old driver and clears their location', async () => {
  order.assignedDriver = otherDriver;
  const result = await request({ driverId: did, currentDriverId: otherDriver });
  assert.equal(result.status, 200);
  assert.equal(order.assignmentHistory[0].from, otherDriver);
  assert.equal(order.driverLocation, null);
});
test('repeating the saved assignment is idempotent', async () => {
  order.assignedDriver = did;
  assert.equal((await request({ driverId: did, currentDriverId: did })).status, 200);
  assert.equal(writes.length, 0);
});
test('rejects invalid and missing identifiers', async () => {
  for (const value of [undefined, '', 'bad-id', {}, []]) {
    assert.equal((await request({ driverId: value })).status, 400);
  }
  assert.equal((await request(undefined, undefined, 'bad-id')).status, 400);
  assert.equal(writes.length, 0);
});
test('returns not found for an absent order', async () => {
  assert.equal((await request(undefined, undefined, otherDriver)).status, 404);
});
test('inactive, review and missing staff cannot be assigned', async () => {
  driver.isActive = false; assert.equal((await request()).status, 400);
  driver.isActive = true; driver.isDemo = true; assert.equal((await request()).status, 400);
  driver = null; assert.equal((await request()).status, 400);
  assert.equal(writes.length, 0);
});
test('closed and already verified deliveries cannot be reassigned', async () => {
  for (const status of ['delivered', 'cancelled', 'returned']) {
    order.status = status; assert.equal((await request()).status, 409);
  }
  order.status = 'out_for_delivery'; order.deliveryHandoverVerifiedAt = new Date();
  assert.equal((await request()).status, 409); assert.equal(writes.length, 0);
});
test('all open statuses support assignment', async () => {
  for (const status of ['placed', 'confirmed', 'packed', 'shipped', 'out_for_delivery']) {
    order.status = status; order.assignedDriver = null;
    assert.equal((await request()).status, 200); assert.equal(order.status, status);
  }
});
test('stale assignment screens and concurrent order changes cannot overwrite newer data', async () => {
  order.assignedDriver = otherDriver;
  assert.equal((await request()).status, 409); assert.equal(writes.length, 0);
  conflict = true;
  assert.equal((await request({ driverId: did, currentDriverId: otherDriver })).status, 409);
  assert.equal(order.assignedDriver, otherDriver);
});
test('unexpected database errors fail without revealing internal details', async () => {
  const original = Order.findById;
  Order.findById = () => { throw Error('private connection string'); };
  try {
    const response = await request(); assert.equal(response.status, 500);
    assert.ok(!JSON.stringify(response.body).includes('private connection'));
  } finally { Order.findById = original; }
});
test('assignment utility preserves handover codes and payment data', async () => {
  order.deliveryHandoverCipher = 'encrypted-code'; order.payment = { status: 'paid' };
  await assignOrderStaff({ orderId: oid, driverId: did, adminId: aid });
  assert.equal(order.deliveryHandoverCipher, 'encrypted-code');
  assert.equal(order.payment.status, 'paid');
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  for (const [object, key, value] of originals.reverse()) object[key] = value;
});
