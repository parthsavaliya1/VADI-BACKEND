const CANCELLABLE = ['placed', 'confirmed', 'packed', 'shipped'];
const ONLINE = ['upi', 'card', 'wallet', 'online'];
function fail(message, statusCode = 409) { throw Object.assign(new Error(message), { statusCode }); }
function createOrderCancellationService({ mongoose, Order, Payment, Product, SellerLedger, creditWallet,
  refund, resolveOnlineAttempt, notify, now = () => new Date() }) {
  async function transaction(work) {
    const session = await mongoose.startSession();
    try { let result; await session.withTransaction(async () => { result = await work(session); }); return result; }
    finally { await session.endSession(); }
  }
  function authorize(order, actor) {
    if (!actor || !mongoose.isObjectIdOrHexString(actor.id)) fail('Sign in to manage this order', 401);
    if (actor.role === 'admin') return;
    if (actor.role === 'customer' && String(order.user) === String(actor.id)) return;
    if (actor.role === 'seller' && order.items?.length && order.items.every(item => String(item.seller?.sellerId) === String(actor.id))) return;
    fail('You cannot manage this order', 403);
  }
  async function owned(id, actor, session) {
    if (!mongoose.isObjectIdOrHexString(id)) fail('Invalid order ID', 400);
    const query = Order.findById(id);
    const order = await (session ? query.session(session) : query);
    if (!order) fail('Order not found', 404);
    authorize(order, actor); return order;
  }
  async function reserve({ id, actor, reason }) {
    return transaction(async session => {
      const order = await owned(id, actor, session);
      if (order.status === 'cancelled' && order.cancellation?.state) return order;
      if (!CANCELLABLE.includes(order.status)) fail('You can cancel before the order goes out for delivery. After delivery, request a return.');
      if (order.payment?.onlineAttempt) fail('Online payment confirmation is pending. Check payment before cancelling.');
      if (order.payment?.cashCollectionStarted) fail('Cash collection is reserved. Ask staff to release it before cancelling.');
      const note = typeof reason === 'string' ? reason.trim() : actor.role === 'admin' ? 'Cancelled by administrator' : actor.role === 'seller' ? 'Cancelled by seller' : '';
      if (note.length < 5 || note.length > 500) fail('Enter a cancellation reason of 5–500 characters', 400);
      const payment = await Payment.findOne({ order: order._id }).session(session);
      const paid = order.payment?.status === 'paid' || payment?.status === 'success';
      if (order.payment?.status === 'refunded' || payment?.refund?.amount > 0 || ['refunded', 'partial_refund'].includes(payment?.status)) fail('A refund is already recorded. Contact support to reconcile it.');
      if (paid && !payment) fail('The paid order has no payment record. Contact support.');
      const amount = Math.round(Number(order.grandTotal) * 100) / 100;
      if (!Number.isFinite(amount) || amount < 0 || (paid && Math.round(Number(payment.amount) * 100) !== Math.round(amount * 100))) fail('Order and payment amounts need support reconciliation');
      const online = paid && ONLINE.includes(order.payment.method);
      if (paid && !online && !['cod', 'balance'].includes(order.payment.method)) fail('Payment method requires support reconciliation');
      const paymentId = online ? order.payment.transactionId || payment?.gateway?.paymentId : null;
      if (online && !paymentId) fail('Original payment reference is missing. Contact support.');
      const destination = !paid ? 'none' : online ? 'original' : 'wallet';
      const cancellation = { state: online ? 'processing' : 'completed', reason: note, requestedAt: now(), requestedBy: actor.id,
        refundStatus: !paid ? 'none' : online ? 'processing' : 'processed', refundAmount: paid ? amount : 0,
        refundedTo: destination, stockRestored: true, leaseUntil: new Date(0), nextCheckAt: now(),
        ...(online ? { refundOperation: { receipt: `cancel_${id}`, paymentId, amount } } : {}) };
      const history = { from: order.status, to: 'cancelled', reason: note, changedAt: now(),
        ...(actor.role === 'admin' ? { changedBy: actor.id } : { changedByUser: actor.id, actorRole: actor.role }) };
      const patch = { status: 'cancelled', cancelledAt: now(), cancelReason: note, cancellation,
        commissionReversed: true, deliveryHandoverCipher: null, deliveryHandoverGeneratedAt: null,
        deliveryHandoverVerifiedAt: null, deliveryHandoverVerifiedByDriver: null, deliveryHandoverWrongAttempts: 0,
        driverLocation: null, 'payment.status': !paid ? 'cancelled' : online ? 'paid' : 'refunded' };
      const claimed = await Order.findOneAndUpdate({ _id: id, status: order.status, 'cancellation.state': { $exists: false },
        'payment.onlineAttempt': null, 'payment.cashCollectionStarted': { $ne: true } }, { $set: patch, $push: { statusHistory: history } },
      { new: true, runValidators: true, session });
      if (!claimed) fail('Order changed while cancelling. Refresh and try again.');
      if (paid && !online && amount > 0) await creditWallet({ userId: order.user, amount, reason: 'refund',
        orderId: order._id, operationKey: `cancel_wallet:${id}`, session });
      if (payment) await Payment.updateOne({ _id: payment._id }, { $set: {
        status: !paid ? 'cancelled' : online ? 'success' : 'refunded',
        ...(paid && !online ? { refund: { amount, reason: note, destination: 'wallet', refundedAt: now() } } : {}),
      } }, { session });
      const missingStock = [];
      for (const item of order.items || []) {
        const restored = await Product.updateOne({ _id: item.product, 'variants._id': item.variantId },
          { $inc: { 'variants.$.stock': item.quantity } }, { session });
        if (!restored.matchedCount) missingStock.push(String(item.variantId));
      }
      if (missingStock.length) await Order.updateOne({ _id: id }, { $set: { 'cancellation.missingStockPacks': missingStock } }, { session });
      await SellerLedger.updateMany({ order: order._id, status: 'credited' }, { $set: { status: 'reversed' } }, { session });
      return claimed;
    });
  }
  async function reconcile(id) {
    const token = require('node:crypto').randomUUID();
    const order = await Order.findOneAndUpdate({ _id: id, status: 'cancelled', 'cancellation.state': 'processing',
      $or: [{ 'cancellation.leaseUntil': { $lte: now() } }, { 'cancellation.leaseUntil': { $exists: false } }] },
    { $set: { 'cancellation.leaseToken': token, 'cancellation.leaseUntil': new Date(+now() + 180000) } }, { new: true });
    if (!order) return Order.findById(id);
    const filter = { _id: id, 'cancellation.leaseToken': token };
    try {
      const operation = order.cancellation.refundOperation;
      const result = await refund({ paymentId: operation.paymentId, amount: operation.amount, receipt: operation.receipt });
      const bankReference = result.acquirer_data?.rrn || result.acquirer_data?.arn || result.acquirer_data?.utr || '';
      await Order.updateOne(filter, { $set: { 'cancellation.refundOperation.gatewayRefundId': result.id,
        'cancellation.refundOperation.bankReference': bankReference, 'cancellation.refundOperation.error': '',
        'cancellation.refundStatus': result.status } });
      if (result.status === 'processed') await transaction(async session => {
        const current = await Order.findById(id).session(session);
        if (current.cancellation?.state === 'completed') return;
        if (current.status !== 'cancelled' || current.cancellation?.refundOperation?.receipt !== operation.receipt) fail('Cancellation changed. Contact support.');
        const payment = await Payment.findOne({ order: id }).session(session);
        if (!payment) fail('Payment record missing during refund reconciliation');
        await Payment.updateOne({ _id: payment._id }, { $set: { status: 'refunded', refund: { amount: operation.amount,
          reason: current.cancelReason, destination: 'original', refundedAt: now(), gatewayRefundId: result.id, bankReference } } }, { session });
        await Order.updateOne({ _id: id, 'cancellation.state': 'processing' }, { $set: { 'payment.status': 'refunded',
          'cancellation.state': 'completed', 'cancellation.refundStatus': 'processed', 'cancellation.completedAt': now() } }, { session });
        await SellerLedger.updateMany({ order: id, status: 'credited' }, { $set: { status: 'reversed' } }, { session });
      });
    } catch (error) {
      await Order.updateOne({ ...filter, 'cancellation.state': 'processing' }, { $set: {
        'cancellation.refundStatus': error.refundStatus === 'failed' ? 'failed' : 'processing',
        ...(error.gatewayRefundId ? { 'cancellation.refundOperation.gatewayRefundId': error.gatewayRefundId } : {}),
        'cancellation.refundOperation.error': error.refundStatus === 'failed'
          ? 'The payment provider reported that the refund failed. Contact support with the refund reference.'
          : 'Refund confirmation is pending. It will be checked again; no second refund or wallet credit will be issued.' } });
      console.error('[cancellation refund]', error.message);
    } finally {
      await Order.updateOne(filter, { $set: { 'cancellation.leaseUntil': new Date(0), 'cancellation.nextCheckAt': new Date(+now() + 60000) },
        $unset: { 'cancellation.leaseToken': 1 } });
    }
    return Order.findById(id);
  }
  async function cancel(args) {
    const current = await owned(args.id, args.actor);
    if (!current.cancellation?.state && current.payment?.onlineAttempt) {
      await resolveOnlineAttempt({ orderId: args.id, userId: String(current.user) });
    }
    let order = await reserve(args);
    if (order.cancellation?.state === 'processing') order = await reconcile(args.id);
    await notify(order, 'cancelled');
    return order;
  }
  async function check({ id, actor }) {
    const order = await owned(id, actor);
    if (order.status !== 'cancelled' || !order.cancellation?.state) fail('No recorded cancellation refund to check');
    return order.cancellation.state === 'processing' ? reconcile(id) : order;
  }
  async function runDue() {
    const orders = await Order.find({ status: 'cancelled', 'cancellation.state': 'processing',
      'cancellation.nextCheckAt': { $lte: now() } }).sort({ 'cancellation.nextCheckAt': 1 }).limit(20).lean();
    for (const order of orders) { try { await reconcile(order._id); } catch (error) { console.error('[cancellation reconciliation]', error.message); } }
  }
  return { cancel, check, reconcile, runDue };
}
module.exports = { createOrderCancellationService, CANCELLABLE };
