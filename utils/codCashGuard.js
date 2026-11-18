const mongoose = require('mongoose');
const Order = require('../models/Orders');
const Payment = require('../models/Payment');
function fail(message) { throw Object.assign(new Error(message), { statusCode: 409 }); }

// All cash collection paths write the same order in a transaction as checkout reservation.
async function updatePaymentAndDelivery({ orderId, update = {}, expectedStatus, expectedCipher, driverId, cashOnly = false }) {
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).select('+deliveryHandoverCipher').session(session);
      if (!order || ['delivered', 'cancelled', 'returned'].includes(order.status)) fail('Order is closed or unavailable. Refresh it.');
      if (expectedStatus && order.status !== expectedStatus) fail('Order status changed. Refresh and try again.');
      if (expectedCipher && order.deliveryHandoverCipher !== expectedCipher) fail('Delivery code changed. Ask for the latest code.');
      if (driverId && String(order.assignedDriver) !== String(driverId)) fail('This order is assigned to another staff member.');
      if (order.payment.onlineAttempt) fail('Online payment is being checked. Do not collect cash. Ask the customer to check payment or choose Keep COD.');
      const unpaidCod = order.payment.method === 'cod' && order.payment.status === 'pending' && !order.payment.codCollected;
      if (cashOnly && !unpaidCod) fail('This order is already paid or is not COD. Do not collect cash.');
      if (unpaidCod && !order.payment.cashCollectionStarted) fail('Start cash collection on this order before accepting cash or confirming delivery.');
      if (unpaidCod && driverId && String(order.payment.cashCollectionBy) !== String(driverId)) fail('Another staff member reserved cash collection. Contact an administrator.');
      if (!unpaidCod && order.payment.status !== 'paid') fail('Payment is not complete. Resolve payment before confirming delivery.');
      const patch = { ...update };
      if (unpaidCod) {
        patch['payment.status'] = 'paid'; patch['payment.codCollected'] = true; patch['payment.paidAt'] = new Date();
        patch['payment.cashCollectionStarted'] = false; patch['payment.cashCollectionBy'] = null;
        const record = await Payment.findOneAndUpdate({ order: order._id, method: 'cod' }, { $set: {
          status: 'success', codCollected: true, collectedAt: new Date(),
        } }, { session, new: true });
        if (!record) fail('COD payment record is missing. Contact support before collecting cash.');
      }
      result = await Order.findOneAndUpdate({ _id: order._id, status: order.status,
        'payment.onlineAttempt': null, 'payment.method': order.payment.method, 'payment.status': order.payment.status },
      patch, { new: true, runValidators: true, session }).populate('items.product', 'name image');
      if (!result) fail('Payment or delivery changed. Refresh and try again.');
    });
    return result;
  } finally { await session.endSession(); }
}
module.exports = { updatePaymentAndDelivery };
