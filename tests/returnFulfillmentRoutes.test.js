const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express'), jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'return-logistics-test-secret';
const Order = require('../models/Orders'), User = require('../models/User'), Driver = require('../models/Driver'), Admin = require('../models/Admin');
const service = require('../utils/returnFulfillment');
const owner = '111111111111111111111111', stranger = '222222222222222222222222', driver = '333333333333333333333333', otherDriver = '444444444444444444444444', oid = '555555555555555555555555';
const original = [];
function stub(target, key, fn) { original.push([target, key, target[key]]); target[key] = fn; }
const query = data => ({ select() { return this; }, then(resolve) { return Promise.resolve(data).then(resolve); } });
stub(User, 'findById', id => query({ _id: id, status: 'active' })); stub(Driver, 'findById', id => query({ _id: id, isActive: true })); stub(Admin, 'findById', id => query({ _id: id }));
const { encryptHandoverCode } = require('../utils/deliveryHandover');
stub(Order, 'findById', id => query(id === oid ? { _id: oid, user: owner, returnRequest: { status: 'approved', fulfillment: { stage: 'pickup_assigned', version: 1, pickupDriver: { id: driver }, codeCipher: encryptHandoverCode('123456') } } } : null));
const app = express(); app.use(express.json()); app.use('/after-sales', require('../routes/returnFulfillmentRoutes'));
const server = app.listen(0);
after(() => { server.close(); for (const [obj, key, value] of original.reverse()) obj[key] = value; });
function token(id, role) { return jwt.sign({ id, role, ...(role === 'customer' ? { aud: 'vadi-mobile', iss: 'vadi-backend' } : {}) }, process.env.JWT_SECRET); }
async function call(id, role, suffix = oid, method = 'GET', body) { const response = await fetch(`http://127.0.0.1:${server.address().port}/after-sales/${suffix}`, { method, headers: { ...(id ? { Authorization: `Bearer ${token(id, role)}` } : {}), 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: response.status, body: await response.json() }; }
test('customer owner can see pickup code; another customer cannot access tracking', async () => {
  const own = await call(owner, 'customer'); assert.equal(own.status, 200); assert.equal(own.body.data.confirmationCode, '123456'); assert.equal(own.body.data.codeCipher, undefined);
  assert.equal((await call(stranger, 'customer')).status, 404);
});
test('assigned staff can track but cannot see customer code; unassigned staff denied', async () => {
  const own = await call(driver, 'driver'); assert.equal(own.status, 200); assert.equal(own.body.data.confirmationCode, undefined); assert.equal(own.body.data.codeCipher, undefined);
  assert.equal((await call(otherDriver, 'driver')).status, 404);
});
test('anonymous access, customer writes and customer access to staff queue are denied', async () => {
  assert.equal((await call()).status, 401);
  assert.equal((await call(owner, 'customer', oid + '/action', 'POST', { action: 'collect', version: 1, code: '123456' })).status, 403);
  assert.equal((await call(owner, 'customer', 'assigned')).status, 403);
});
