const { positiveMoney } = require('./walletFunding');
function fail(message, statusCode = 409) { throw Object.assign(new Error(message), { statusCode }); }
function createWalletTopupService({ mongoose, Wallet, Txn, gateway, keyId, ensureWallet, verify, now = () => new Date() }) {
  async function transaction(work) {
    const session = await mongoose.startSession();
    try { let result; await session.withTransaction(async () => { result = await work(session); }); return result; }
    finally { await session.endSession(); }
  }
  async function create({ userId, amount }) {
    const value = positiveMoney(amount), client = gateway();
    if (!client) fail('Online top-up is currently unavailable', 503);
    const wallet = await ensureWallet(userId), id = new mongoose.Types.ObjectId();
    const receipt = `wallet_topup_${id}`;
    await Txn.create([{ _id: id, user: userId, amount: value, direction: 'credit', reason: 'topup', status: 'pending',
      gatewayReceipt: receipt, balanceBefore: wallet.balance, balanceAfter: wallet.balance,
      message: 'Checkout started; payment is not confirmed.', nextCheckAt: new Date(+now() + 60000),
      watchUntil: new Date(+now() + 7 * 86400000), leaseUntil: new Date(0) }]);
    const remote = await client.orders.create({ amount: Math.round(value * 100), currency: 'INR', receipt,
      notes: { userId: String(userId), purpose: 'wallet', walletTransactionId: String(id) } });
    await Txn.updateOne({ _id: id }, { $set: { razorpayOrderId: remote.id } });
    return { key: keyId(), amount: value, amountInPaise: Math.round(value * 100), currency: 'INR',
      razorpayOrderId: remote.id, description: `Add ₹${value} to wallet` };
  }
  async function reconcile(id) {
    const client = gateway();
    if (!client) fail('Payment service is unavailable. Please check again later.', 503);
    const token = require('node:crypto').randomUUID();
    const row = await Txn.findOneAndUpdate({ _id: id, reason: 'topup', $or: [{ leaseUntil: { $lte: now() } }, { leaseUntil: { $exists: false } }] },
      { $set: { leaseToken: token, leaseUntil: new Date(+now() + 180000) } }, { new: true }).lean();
    if (!row) fail('This payment is being checked. Try again shortly.');
    const claim = { _id: row._id, leaseToken: token };
    try {
      if (row.status === 'paid') return { status: 'paid', balance: Number((await Wallet.findOne({ user: row.user }).lean())?.balance || 0), already_paid: true };
      let remote;
      if (row.razorpayOrderId) remote = await client.orders.fetch(row.razorpayOrderId);
      else if (row.gatewayReceipt) {
        const page = await client.orders.all({ receipt: row.gatewayReceipt, count: 100 });
        remote = page.items?.find(item => item.receipt === row.gatewayReceipt);
        if (remote) { row.razorpayOrderId = remote.id; await Txn.updateOne(claim, { $set: { razorpayOrderId: remote.id } }); }
      }
      if (!remote) return { status: 'pending', message: 'Top-up checkout has not been confirmed.' };
      if (String(remote.notes?.userId) !== String(row.user) || remote.notes?.purpose !== 'wallet' ||
        remote.currency !== 'INR' || remote.amount !== Math.round(row.amount * 100)) fail('Gateway order does not match this wallet top-up');
      const payments = await client.orders.fetchPayments(remote.id);
      const payment = payments.items?.find(item => item.status === 'captured');
      if (!payment) {
        const failed = payments.items?.length > 0 && payments.items.every(item => item.status === 'failed');
        await Txn.updateOne(claim, { $set: { status: failed ? 'failed' : 'pending',
          message: failed ? 'Top-up payment failed; wallet was not credited.' : 'Payment has not been captured. No money has been added to the wallet.' } });
        return { status: failed ? 'failed' : 'pending', message: 'Top-up is not yet confirmed as paid.' };
      }
      if (typeof payment.id !== 'string' || !payment.id || payment.currency !== 'INR' || payment.order_id !== remote.id || payment.amount !== Math.round(row.amount * 100)) fail('Payment amount or reference does not match this top-up');
      const balance = await transaction(async session => {
        const current = await Txn.findById(row._id).session(session);
        const wallet = await ensureWallet(row.user, session);
        if (current.status === 'paid') return Number(wallet.balance);
        const existing = await Txn.findOne({ razorpayPaymentId: payment.id, status: 'paid' }).session(session);
        if (existing) {
          if (String(existing.user) !== String(row.user)) fail('Payment belongs to another wallet', 403);
          // Older versions created separate pending and paid rows. Preserve the pending row as an audit entry.
          await Txn.updateOne({ _id: current._id }, { $set: { status: 'cancelled', message: 'This payment was already credited in another history entry.' } }, { session });
          return Number(wallet.balance);
        }
        const before = Number(wallet.balance), after = Math.round((before + Number(row.amount)) * 100) / 100;
        const updated = await Wallet.findOneAndUpdate({ _id: wallet._id, balance: before }, { $set: { balance: after } }, { new: true, session });
        if (!updated) fail('Wallet changed. Payment confirmation will be checked again.');
        await Txn.updateOne({ _id: current._id }, { $set: { status: 'paid', razorpayPaymentId: payment.id,
          paymentMethod: payment.method || 'online', balanceBefore: before, balanceAfter: after,
          postedAt: now(), message: 'Money added to wallet after captured payment confirmation.' } }, { session });
        return after;
      });
      return { status: 'paid', balance };
    } finally {
      await Txn.updateOne(claim, { $set: { leaseUntil: new Date(0), nextCheckAt: new Date(+now() + 60000) }, $unset: { leaseToken: 1 } });
    }
  }
  async function check({ userId, razorpayOrderId, transactionId }) {
    const row = await Txn.findOne({ user: userId, reason: 'topup', ...(transactionId ? { _id: transactionId } : { razorpayOrderId }) }).lean();
    if (!row) fail('Top-up payment not found', 404);
    return reconcile(row._id);
  }
  async function confirm({ userId, razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
    const row = await Txn.findOne({ user: userId, reason: 'topup', razorpayOrderId }).lean();
    if (!row) fail('Top-up payment not found', 404);
    await verify({ orderId: razorpayOrderId, paymentId: razorpayPaymentId, signature: razorpaySignature,
      userId, amountInPaise: Math.round(row.amount * 100) });
    return reconcile(row._id);
  }
  async function webhook(entity) {
    if (!entity?.order_id || !gateway()) return false;
    let row = await Txn.findOne({ reason: 'topup', razorpayOrderId: entity.order_id }).lean();
    if (!row) {
      const remote = await gateway().orders.fetch(entity.order_id);
      if (!mongoose.isObjectIdOrHexString(remote.notes?.walletTransactionId)) return false;
      row = await Txn.findOne({ _id: remote.notes.walletTransactionId, reason: 'topup' }).lean();
    }
    if (!row) return false;
    await reconcile(row._id); return true;
  }
  async function runDue() {
    if (!gateway()) return;
    const rows = await Txn.find({ reason: 'topup', status: { $in: ['pending', 'failed'] }, $and: [
      { $or: [{ nextCheckAt: { $lte: now() } }, { nextCheckAt: { $exists: false } }] },
      { $or: [{ watchUntil: { $gt: now() } }, { createdAt: { $gte: new Date(+now() - 7 * 86400000) } }] },
    ] }).sort({ nextCheckAt: 1 }).limit(20).lean();
    for (const row of rows) { try { await reconcile(row._id); } catch (error) { console.error('[wallet top-up]', error.message); } }
  }
  return { create, confirm, check, reconcile, webhook, runDue };
}
module.exports = { createWalletTopupService };
