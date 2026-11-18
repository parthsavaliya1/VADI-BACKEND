const express = require('express');
const mongoose = require('mongoose');
const WalletTransaction = require('../models/WalletTransaction');
const Payment = require('../models/Payment');
const Order = require('../models/Orders');
const { ensureWallet } = require('../utils/wallet');
const { originalRefundHistory, delayedCodRefundHistory, walletHistoryResponse } = require('../utils/walletHistory');
const { refunds, topups } = require('../utils/walletOperations');
const router = express.Router();
// This router is mounted behind mobileAccess('wallet'); never trust a submitted user ID.
router.use((req, res, next) => req.auth?.role === 'customer' && !req.auth.demo ? next()
  : res.status(403).json({ success: false, message: 'Customer sign-in required' }));
function handle(work) {
  return async (req, res) => {
    try { res.json({ success: true, data: await work(req, req.auth.userId) }); }
    catch (error) {
      res.status(error.statusCode || 503).json({ success: false,
        message: error.statusCode ? error.message : 'Wallet service is temporarily unavailable. Check History before retrying a payment or refund.' });
    }
  };
}
router.get('/', handle(async (_req, userId) => ({ balance: Number((await ensureWallet(userId)).balance) })));
router.get('/refundable-topups', handle((_req, userId) => refunds.available(userId)));
router.get('/history', handle(async (req, userId) => {
  const [rows, payments, pending, delayed] = await Promise.all([
    WalletTransaction.find({ user: userId }).populate('order', 'orderNumber').lean(),
    Payment.find({ user: userId, 'refund.destination': 'original', 'refund.amount': { $gt: 0 } })
      .select('_id order refund gateway.paymentId updatedAt').populate('order', 'orderNumber').lean(),
    Order.find({ user: userId, $or: [
      { 'returnRequest.status': 'processing', 'returnRequest.refundOperation.amount': { $gt: 0 } },
      { 'cancellation.state': 'processing', 'cancellation.refundedTo': 'original' },
    ] }).select('_id orderNumber returnRequest.refundOperation.amount returnRequest.requestedAt cancellation.refundOperation.amount cancellation.requestedAt updatedAt').lean(),
    require('../models/CodOnlineAttempt').find({ user: userId, state: { $in: ['refund_pending', 'refunded'] } })
      .select('_id order amount state refundId gatewayPaymentId updatedAt createdAt').populate('order', 'orderNumber').lean(),
  ]);
  return walletHistoryResponse([...rows.map(row => { const { lastError, leaseToken, operationKey, ...publicRow } = row; return publicRow; }),
    ...originalRefundHistory(payments, pending), ...delayedCodRefundHistory(delayed)], { cursor: req.query.cursor, paginate: req.query.paginate === 'true' });
}));
router.post('/topup/order', handle((req, userId) => topups.create({ userId, amount: req.body.amount })));
router.post('/topup/verify', handle((req, userId) => topups.confirm({ ...req.body, userId })));
router.post('/topup/check', handle((req, userId) => {
  if (req.body.transactionId && !mongoose.isObjectIdOrHexString(req.body.transactionId)) throw Object.assign(new Error('Invalid top-up ID'), { statusCode: 400 });
  if (!req.body.transactionId && typeof req.body.razorpayOrderId !== 'string') throw Object.assign(new Error('Top-up reference is required'), { statusCode: 400 });
  return topups.check({ userId, transactionId: req.body.transactionId, razorpayOrderId: req.body.razorpayOrderId });
}));
router.post('/withdrawals', handle((req, userId) => refunds.request({ userId,
  sourceTransactionId: req.body.sourceTransactionId, amount: req.body.amount, requestId: req.body.requestId })));
router.post('/withdrawals/:id/check', handle((req, userId) => refunds.check({ userId, transactionId: req.params.id })));
module.exports = router;
