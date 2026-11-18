const crypto = require('node:crypto');
const OPEN_STATUSES = ['placed', 'confirmed', 'packed', 'shipped', 'out_for_delivery'];
function fail(message, statusCode = 409) { throw Object.assign(new Error(message), { statusCode }); }

function createCodOnlineService({ mongoose, Order, Payment, Attempt, gateway, keyId, verify, refund, settle, notify, now = () => new Date() }) {
  async function transaction(run) {
    const session = await mongoose.startSession();
    try { let result; await session.withTransaction(async () => { result = await run(session); }); return result; }
    finally { await session.endSession(); }
  }
  async function ownedOrder(orderId, userId, session) {
    if (!mongoose.isObjectIdOrHexString(orderId)) fail('Invalid order ID', 400);
    const query = Order.findById(orderId);
    const order = await (session ? query.session(session) : query);
    if (!order) fail('Order not found', 404);
    if (String(order.user) !== String(userId)) fail('This order belongs to another customer', 403);
    return order;
  }
  function unpaidCod(order) {
    return OPEN_STATUSES.includes(order.status) && order.payment?.method === 'cod' &&
      order.payment.status === 'pending' && !order.payment.codCollected && !order.payment.cashCollectionStarted;
  }
  async function reserve(orderId, userId) {
    return transaction(async session => {
      const order = await ownedOrder(orderId, userId, session);
      if (order.payment.cashCollectionStarted) fail('Staff has started cash collection. Ask staff to release it before paying online.');
      if (!unpaidCod(order)) fail('Only unpaid, open COD orders can be paid online');
      if (order.payment.onlineAttempt) return String(order.payment.onlineAttempt);
      const amount = Math.round(Number(order.grandTotal) * 100);
      if (!Number.isSafeInteger(amount) || amount < 100) fail('Order amount is invalid', 400);
      const id = new mongoose.Types.ObjectId();
      const updated = await Order.updateOne({ _id: order._id, 'payment.method': 'cod',
        'payment.status': 'pending', 'payment.codCollected': { $ne: true }, 'payment.onlineAttempt': null,
        'payment.cashCollectionStarted': { $ne: true },
        status: { $in: OPEN_STATUSES } }, { $set: { 'payment.onlineAttempt': id } }, { session });
      if (updated.modifiedCount !== 1) fail('Payment changed. Refresh the order and try again.');
      await Attempt.create([{ _id: id, order: order._id, user: order.user, amount,
        state: 'active', nextCheckAt: now(), watchUntil: new Date(+now() + 7 * 86400000) }], { session });
      return String(id);
    });
  }

  async function applyCaptured(attempt, payment) {
    return transaction(async session => {
      const order = await Order.findById(attempt.order).session(session);
      if (!order) return false;
      if (order.payment?.transactionId === payment.id && order.payment?.status === 'paid') {
        await Attempt.updateOne({ _id: attempt._id }, { $set: { state: 'paid', gatewayPaymentId: payment.id } }, { session });
        return true;
      }
      const current = await Attempt.findById(attempt._id).session(session);
      if (current?.state !== 'active' || !unpaidCod(order) || String(order.payment.onlineAttempt) !== String(attempt._id)) return false;
      const method = ['upi', 'card', 'wallet'].includes(payment.method) ? payment.method : 'online';
      const paidAt = now();
      // Updating this same order document serializes checkout, cash and cancellation transactions.
      const updated = await Order.updateOne({ _id: order._id, 'payment.onlineAttempt': attempt._id,
        'payment.status': 'pending', 'payment.method': 'cod', 'payment.codCollected': { $ne: true },
        'payment.cashCollectionStarted': { $ne: true },
        status: { $in: OPEN_STATUSES } }, { $set: {
        'payment.method': method, 'payment.status': 'paid', 'payment.isCod': false,
        'payment.codCollected': false, 'payment.onlineAttempt': null, 'payment.convertedFromCod': true,
        'payment.transactionId': payment.id, 'payment.gatewayOrderId': attempt.gatewayOrderId, 'payment.paidAt': paidAt,
      } }, { session });
      if (updated.modifiedCount !== 1) fail('Payment changed during verification. Please check again.');
      const record = await Payment.findOneAndUpdate({ order: order._id }, { $set: {
        user: order.user, amount: attempt.amount / 100, currency: 'INR', method, status: 'success',
        isCod: false, codCollected: false, collectedAt: null,
        'gateway.name': 'razorpay', 'gateway.orderId': attempt.gatewayOrderId, 'gateway.paymentId': payment.id,
      } }, { session, new: true, upsert: true, runValidators: true });
      if (!record) fail('Payment record could not be saved');
      await Attempt.updateOne({ _id: attempt._id }, { $set: { state: 'paid', gatewayPaymentId: payment.id } }, { session });
      return true;
    });
  }
  async function finishPaid(attempt) {
    await settle(attempt.order);
    await notify({ userId: attempt.user, orderId: attempt.order, kind: 'order',
      title: 'Payment received', body: 'Your COD order has been paid online. Do not pay cash at delivery.',
      deliveryKey: `cod_paid:${attempt._id}`, data: { type: 'order', orderId: String(attempt.order) } });
    await Attempt.updateOne({ _id: attempt._id }, { $set: { settlementDone: true } });
    return { state: 'paid', message: 'Paid online. Do not pay cash at delivery.' };
  }
  async function cancel(attempt) {
    await transaction(async session => {
      const current = await Attempt.findById(attempt._id).session(session);
      if (current?.state !== 'active') return;
      await Order.updateOne({ _id: attempt.order, 'payment.onlineAttempt': attempt._id },
        { $set: { 'payment.onlineAttempt': null } }, { session });
      await Attempt.updateOne({ _id: attempt._id, state: 'active' }, { $set: { state: 'cancelled' } }, { session });
    });
    return { state: 'cod', message: 'Online checkout closed. Your order remains cash on delivery.' };
  }
  async function sync(attemptId, action = 'check') {
    const client = gateway();
    if (!client) fail('Online payment is currently unavailable', 503);
    const token = crypto.randomUUID();
    let attempt = await Attempt.findOneAndUpdate({ _id: attemptId, leaseUntil: { $lte: now() } },
      { $set: { leaseToken: token, leaseUntil: new Date(+now() + 180000) } }, { new: true }).lean();
    if (!attempt) fail('Payment is being checked. Please try again shortly.');
    const claim = { _id: attempt._id, leaseToken: token };
    try {
      if (attempt.state === 'paid') return await finishPaid(attempt);
      if (attempt.state === 'refunded') return { state: 'refunded', message: 'The delayed online payment was refunded to its original payment method.' };
      const receipt = `cod_${attempt._id}`;
      if (attempt.state === 'refund_pending') {
        const result = await refund({ paymentId: attempt.gatewayPaymentId, amount: attempt.amount / 100, receipt });
        const state = result.status === 'processed' ? 'refunded' : 'refund_pending';
        await Attempt.updateOne(claim, { $set: { state, refundId: result.id } });
        return { state, message: state === 'refunded' ? 'The delayed online payment was refunded to its original payment method.' : 'The delayed online payment refund is pending. Please check again later.' };
      }
      let gatewayOrder;
      if (attempt.gatewayOrderId) gatewayOrder = await client.orders.fetch(attempt.gatewayOrderId);
      else {
        const existing = await client.orders.all({ receipt, count: 100 });
        gatewayOrder = existing.items?.find(item => item.receipt === receipt);
        if (!gatewayOrder && action === 'start' && attempt.state === 'active') {
          // A timed-out creation is recovered by its unique receipt before retrying.
          if (attempt.creationStartedAt && +now() - +new Date(attempt.creationStartedAt) < 60000) {
            fail('Checkout creation is being confirmed. Please check again shortly.', 503);
          }
          await Attempt.updateOne(claim, { $set: { creationStartedAt: now() } });
          gatewayOrder = await client.orders.create({ amount: attempt.amount, currency: 'INR', receipt,
            notes: { userId: String(attempt.user), codAttemptId: String(attempt._id), orderId: String(attempt.order) } });
        }
        if (gatewayOrder) {
          await Attempt.updateOne(claim, { $set: { gatewayOrderId: gatewayOrder.id } });
          attempt.gatewayOrderId = gatewayOrder.id;
        }
      }
      if (!gatewayOrder) {
        if (action === 'cancel' && (!attempt.creationStartedAt || +now() - +new Date(attempt.creationStartedAt) >= 60000)) return await cancel(attempt);
        return { state: 'pending', message: 'Checkout is being confirmed. Do not pay cash until the payment check finishes.' };
      }
      if (gatewayOrder.currency !== 'INR' || Number(gatewayOrder.amount) !== attempt.amount ||
          String(gatewayOrder.notes?.userId) !== String(attempt.user) ||
          String(gatewayOrder.notes?.codAttemptId) !== String(attempt._id) ||
          String(gatewayOrder.notes?.orderId) !== String(attempt.order)) fail('Gateway order does not match this COD order', 409);
      const payments = await client.orders.fetchPayments(gatewayOrder.id);
      const captured = payments.items?.find(payment => payment.status === 'captured');
      if (captured) {
        if (captured.currency !== 'INR' || captured.amount !== attempt.amount || captured.order_id !== gatewayOrder.id) fail('Payment amount or reference does not match this order');
        if (await applyCaptured(attempt, captured)) return await finishPaid(attempt);
        // A cancelled checkout can authorize late. Never apply it over cash or another payment.
        await transaction(async session => {
          await Attempt.updateOne(claim, { $set: { state: 'refund_pending', gatewayPaymentId: captured.id } }, { session });
          await Order.updateOne({ _id: attempt.order, 'payment.onlineAttempt': attempt._id },
            { $set: { 'payment.onlineAttempt': null } }, { session });
        });
        const result = await refund({ paymentId: captured.id, amount: attempt.amount / 100, receipt });
        const state = result.status === 'processed' ? 'refunded' : 'refund_pending';
        await Attempt.updateOne(claim, { $set: { state, refundId: result.id } });
        return { state, message: 'A delayed payment from the closed checkout is being refunded to its original payment method.' };
      }
      if (payments.items?.some(payment => payment.status === 'authorized')) {
        return { state: 'pending', message: 'Payment confirmation is pending. Do not pay cash or start another payment.' };
      }
      if (action === 'cancel' && attempt.state === 'active') return await cancel(attempt);
      if (attempt.state === 'cancelled') return { state: 'cod', message: 'The checkout is closed. Your order remains COD.' };
      if (action === 'start') return { state: 'checkout', key: keyId(), razorpayOrderId: gatewayOrder.id,
        amountInPaise: attempt.amount, currency: 'INR' };
      return { state: 'pending', message: 'No successful payment yet. Resume online payment or choose Keep COD.' };
    } catch (error) {
      await Attempt.updateOne(claim, { $set: { lastError: String(error.message).slice(0, 300) } });
      throw error;
    } finally {
      const latest = await Attempt.findById(attempt._id).lean();
      await Attempt.updateOne(claim, { $set: { leaseUntil: new Date(0),
        nextCheckAt: new Date(+now() + (latest?.state === 'cancelled' ? 3600000 : 60000)) }, $unset: { leaseToken: 1 } });
    }
  }
  async function customer(action, { orderId, userId, ...details }) {
    if (!gateway()) fail('Online payment is currently unavailable', 503);
    const order = await ownedOrder(orderId, userId);
    if (action === 'start') return sync(await reserve(orderId, userId), 'start');
    const attempt = order.payment.onlineAttempt ? await Attempt.findById(order.payment.onlineAttempt)
      : await Attempt.findOne({ order: orderId, user: userId }).sort({ createdAt: -1 });
    if (!attempt) return { state: order.payment.status === 'paid' ? 'paid' : 'cod' };
    if (action === 'verify') {
      if (details.razorpayOrderId !== attempt.gatewayOrderId) fail('This payment belongs to another checkout', 400);
      await verify({ orderId: attempt.gatewayOrderId, paymentId: details.razorpayPaymentId,
        signature: details.razorpaySignature, userId, amountInPaise: attempt.amount });
    }
    return sync(attempt._id, action === 'cancel' ? 'cancel' : 'check');
  }
  async function webhook(entity) {
    if (!entity?.order_id || !gateway()) return false;
    let attempt = await Attempt.findOne({ gatewayOrderId: entity.order_id });
    if (!attempt) {
      const remote = await gateway().orders.fetch(entity.order_id);
      if (!mongoose.isObjectIdOrHexString(remote.notes?.codAttemptId)) return false;
      attempt = await Attempt.findById(remote.notes.codAttemptId);
    }
    if (!attempt) return false;
    await sync(attempt._id);
    return true;
  }
  async function runDue() {
    if (!gateway()) return;
    const due = await Attempt.find({ nextCheckAt: { $lte: now() }, $or: [
      { state: 'active' }, { state: 'refund_pending' }, { state: 'paid', settlementDone: false },
      { state: 'cancelled', watchUntil: { $gt: now() } },
    ] }).sort({ nextCheckAt: 1 }).limit(20).lean();
    for (const attempt of due) {
      try { await sync(attempt._id); }
      catch (error) { console.error('[cod-online] reconciliation:', error.message); }
    }
  }
  return { customer, webhook, runDue, sync };
}
module.exports = { createCodOnlineService, OPEN_STATUSES };
