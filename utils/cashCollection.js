const mongoose = require('mongoose');
const Order = require('../models/Orders');
function fail(message, statusCode = 409) { throw Object.assign(new Error(message), { statusCode }); }
function summary(order) {
  const payment = order.payment || {};
  return { orderId: order._id, orderNumber: order.orderNumber, amount: order.grandTotal,
    method: payment.method, status: payment.status, onlinePending: Boolean(payment.onlineAttempt),
    cashReserved: Boolean(payment.cashCollectionStarted),
    message: payment.onlineAttempt ? 'Online payment is being checked. Do not collect cash.'
      : payment.status === 'paid' ? (payment.method === 'cod' ? 'Cash is already recorded. Do not collect again.' : 'Paid online — do not collect cash.')
      : payment.cashCollectionStarted ? 'Cash collection is reserved. Online payment is blocked until cash is recorded or released.'
      : 'Unpaid COD. Start cash collection before accepting cash.' };
}
async function cashCollection({ orderId, ref, actorId, driver = false, action = 'check' }) {
  if (!['check', 'prepare', 'release'].includes(action)) fail('Invalid cash collection action', 400);
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      let order;
      if (orderId || mongoose.isObjectIdOrHexString(ref)) order = await Order.findById(orderId || ref).session(session);
      else if (typeof ref === 'string' && ref.length >= 3 && ref.length <= 64) {
        order = await Order.findOne({ orderNumber: new RegExp(`^${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).session(session);
      }
      if (!order) fail('Order not found', 404);
      if (driver && String(order.assignedDriver) !== String(actorId)) fail('Order is assigned to another staff member', 403);
      if (action === 'check') { result = summary(order); return; }
      if (order.status !== 'out_for_delivery') fail('Cash can only be collected while the order is out for delivery');
      if (order.payment.status !== 'pending' || order.payment.method !== 'cod' || order.payment.codCollected) fail('Order is already paid or is not COD. Do not collect cash.');
      if (order.payment.onlineAttempt) fail('Online payment is being checked. Do not collect cash.');
      if (order.payment.cashCollectionStarted && driver && String(order.payment.cashCollectionBy) !== String(actorId)) {
        fail('Another staff member started cash collection. Contact an administrator.');
      }
      const updated = await Order.findOneAndUpdate({ _id: order._id, status: 'out_for_delivery',
        'payment.method': 'cod', 'payment.status': 'pending', 'payment.onlineAttempt': null }, { $set: {
        'payment.cashCollectionStarted': action === 'prepare',
        'payment.cashCollectionBy': action === 'prepare' ? actorId : null,
      } }, { new: true, session, runValidators: true });
      if (!updated) fail('Payment changed. Refresh and try again.');
      result = summary(updated);
    });
    return result;
  } finally { await session.endSession(); }
}
module.exports = { cashCollection, paymentSummary: summary };
