const crypto = require('node:crypto');
const { refundableTopups, positiveMoney } = require('./walletFunding');
function fail(message, statusCode = 409) { throw Object.assign(new Error(message), { statusCode }); }

function createWalletRefundService({ mongoose, Wallet, Txn, gateway, ensureWallet, notify, now = () => new Date() }) {
  async function transaction(work) {
    const session = await mongoose.startSession();
    try { let result; await session.withTransaction(async () => { result = await work(session); }); return result; }
    finally { await session.endSession(); }
  }
  const serializable = row => ({ _id: String(row._id), amount: row.amount, status: row.status,
    destination: 'original', refundId: row.refundId, bankReference: row.bankReference,
    balanceAfter: row.balanceAfter, fundsRestored: Boolean(row.fundsRestored), message: row.message });
  async function available(userId, session) {
    const wallet = await Wallet.findOne({ user: userId }).session(session || null);
    const rows = await Txn.find({ user: userId }).session(session || null).lean();
    const sources = refundableTopups(rows, wallet?.balance || 0);
    return { balance: Number(wallet?.balance || 0), refundable: Math.round(sources.reduce((sum, row) => sum + row.available, 0) * 100) / 100, sources };
  }
  async function reserve({ userId, sourceTransactionId, amount, requestId }) {
    if (!mongoose.isObjectIdOrHexString(sourceTransactionId)) fail('Choose a valid top-up', 400);
    const value = positiveMoney(amount);
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{12,100}$/.test(requestId)) fail('A valid refund request ID is required', 400);
    const operationKey = `wallet_refund:${userId}:${requestId}`;
    await ensureWallet(userId);
    return transaction(async session => {
      const prior = await Txn.findOne({ operationKey }).session(session);
      if (prior) {
        if (Number(prior.amount) !== value || String(prior.sourceTransaction) !== String(sourceTransactionId)) fail('Request ID was already used for another refund');
        return prior;
      }
      const pending = await Txn.findOne({ user: userId, reason: 'withdrawal', status: 'processing' }).session(session);
      if (pending) fail('A top-up refund is already pending. Check its status in History first.');
      const { sources, balance } = await available(userId, session);
      const source = sources.find(row => row.sourceTransactionId === String(sourceTransactionId));
      if (!source || value > source.available || value > balance) fail('The amount exceeds this top-up’s unused refundable balance');
      const original = await Txn.findById(sourceTransactionId).session(session);
      if (!original || String(original.user) !== String(userId) || original.reason !== 'topup' || original.status !== 'paid' || !original.razorpayPaymentId) fail('Verified top-up payment not found');
      const wallet = await Wallet.findOne({ user: userId }).session(session);
      const after = Math.round((balance - value) * 100) / 100;
      const updated = await Wallet.findOneAndUpdate({ _id: wallet._id, balance }, { $set: { balance: after } }, { new: true, session });
      if (!updated) fail('Wallet changed. Refresh and try again.');
      const id = new mongoose.Types.ObjectId();
      const [row] = await Txn.create([{ _id: id, user: userId, amount: value, direction: 'debit', reason: 'withdrawal',
        status: 'processing', destination: 'original', sourceTransaction: original._id,
        sourcePaymentId: original.razorpayPaymentId, sourceOrderId: original.razorpayOrderId, operationKey,
        paymentMethod: original.paymentMethod, refundReceipt: `wallet_${id}`, balanceBefore: balance, balanceAfter: after,
        postedAt: now(), nextCheckAt: now(), leaseUntil: new Date(0),
        message: 'Top-up refund requested. This amount is reserved from your wallet until the refund is confirmed.' }], { session });
      return row;
    });
  }
  async function process(id) {
    const client = gateway();
    if (!client) fail('Payment service is unavailable. The refund remains pending for checking.', 503);
    const token = crypto.randomUUID();
    const row = await Txn.findOneAndUpdate({ _id: id, reason: 'withdrawal', status: 'processing', leaseUntil: { $lte: now() } },
      { $set: { leaseToken: token, leaseUntil: new Date(+now() + 180000) } }, { new: true }).lean();
    if (!row) {
      const current = await Txn.findById(id).lean();
      if (!current) fail('Refund request not found', 404);
      return serializable(current);
    }
    const claim = { _id: row._id, leaseToken: token };
    try {
      let refund;
      async function lookup() {
        for (let skip = 0; ; skip += 100) {
          const page = await client.payments.fetchMultipleRefund(row.sourcePaymentId, { count: 100, skip });
          const result = page.items?.find(item => item.receipt === row.refundReceipt);
          if (result) return result;
          if (!page.items || page.items.length < 100) return null;
        }
      }
      refund = await lookup();
      if (!refund) {
        const source = await Txn.findById(row.sourceTransaction).lean();
        const payment = await client.payments.fetch(row.sourcePaymentId);
        if (!source || String(source.user) !== String(row.user) || payment.order_id !== row.sourceOrderId || payment.currency !== 'INR' ||
          payment.amount !== Math.round(Number(source.amount) * 100) || payment.status !== 'captured' ||
          Number(payment.amount_refunded || 0) + Math.round(row.amount * 100) > payment.amount) {
          fail('The original payment needs support reconciliation. The reserved refund amount has not been released.');
        }
        try {
          refund = await client.payments.refund(row.sourcePaymentId, { amount: Math.round(row.amount * 100), speed: 'normal', receipt: row.refundReceipt });
        } catch (error) {
          refund = await lookup();
          if (!refund) throw error; // A timeout is not proof of failure: keep funds reserved.
        }
      }
      if (!refund?.id || refund.payment_id !== row.sourcePaymentId || refund.amount !== Math.round(row.amount * 100) ||
        refund.currency !== 'INR' || refund.receipt !== row.refundReceipt) fail('Refund reference or amount does not match. Contact support.');
      const bankReference = refund.acquirer_data?.rrn || refund.acquirer_data?.arn || refund.acquirer_data?.utr || '';
      await Txn.updateOne(claim, { $set: { refundId: refund.id, bankReference } });
      if (refund.status === 'processed') {
        await Txn.updateOne(claim, { $set: { status: 'paid', completedAt: now(), message: 'Top-up refund processed to the original payment method.' } });
        await notify({ userId: row.user, kind: 'order', title: 'Wallet top-up refund processed',
          body: `₹${row.amount} was refunded to the payment method used to add money.`, deliveryKey: `wallet_refunded:${row._id}` });
      } else if (refund.status === 'failed') {
        await transaction(async session => {
          const current = await Txn.findById(row._id).session(session);
          if (current.status !== 'processing' || current.fundsRestored) return;
          const wallet = await Wallet.findOne({ user: row.user }).session(session);
          const before = Number(wallet.balance), after = Math.round((before + Number(row.amount)) * 100) / 100;
          const updated = await Wallet.findOneAndUpdate({ _id: wallet._id, balance: before }, { $set: { balance: after } }, { new: true, session });
          if (!updated) fail('Wallet changed. Refund restoration will be checked again.');
          await Txn.create([{ user: row.user, amount: row.amount, direction: 'credit', reason: 'withdrawal_reversal',
            status: 'paid', operationKey: `wallet_refund_restore:${row._id}`, sourceTransaction: row.sourceTransaction,
            relatedTransaction: row._id, balanceBefore: before, balanceAfter: after, postedAt: now(),
            message: 'The gateway confirmed the top-up refund failed. The reserved amount was restored to your wallet.' }], { session });
          await Txn.updateOne({ _id: row._id, status: 'processing' }, { $set: { status: 'failed', fundsRestored: true,
            message: 'Refund failed; reserved money was restored to the wallet.' } }, { session });
        });
      } else {
        await Txn.updateOne(claim, { $set: { message: 'Refund is pending with the payment provider. The amount remains reserved.' } });
      }
    } catch (error) {
      await Txn.updateOne({ ...claim, status: 'processing' }, { $set: { message: 'Refund confirmation is pending. The amount remains reserved; check again or contact support.',
        lastError: String(error.message).slice(0, 300) } });
    } finally {
      await Txn.updateOne(claim, { $set: { leaseUntil: new Date(0), nextCheckAt: new Date(+now() + 60000) }, $unset: { leaseToken: 1 } });
    }
    return serializable(await Txn.findById(row._id).lean());
  }
  async function request(args) {
    if (!gateway()) fail('Original-method refunds are currently unavailable', 503);
    const row = await reserve(args);
    return row.status === 'processing' ? process(row._id) : serializable(row);
  }
  async function check({ userId, transactionId }) {
    if (!mongoose.isObjectIdOrHexString(transactionId)) fail('Invalid refund ID', 400);
    const row = await Txn.findOne({ _id: transactionId, user: userId, reason: 'withdrawal' }).lean();
    if (!row) fail('Refund request not found', 404);
    return row.status === 'processing' ? process(row._id) : serializable(row);
  }
  async function runDue() {
    if (!gateway()) return;
    const rows = await Txn.find({ reason: 'withdrawal', status: 'processing', nextCheckAt: { $lte: now() } }).sort({ nextCheckAt: 1 }).limit(20).lean();
    for (const row of rows) { try { await process(row._id); } catch (error) { console.error('[wallet refund]', error.message); } }
  }
  return { available, request, check, process, runDue };
}
module.exports = { createWalletRefundService };
