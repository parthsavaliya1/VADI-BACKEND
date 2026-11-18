const mongoose = require('mongoose');
const crypto = require('node:crypto');
const Order = require('../models/Orders');
const cancellations = require('./orderCancellation');
const { resolveOrderReturn } = require('./orderReturns');
const { notifyOrderStatus } = require('./orderNotify');
async function reconcileReturn(id) {
  const token = crypto.randomUUID(), now = new Date();
  const order = await Order.findOneAndUpdate({ _id: id, status: 'delivered', 'returnRequest.status': 'processing',
    $or: [{ 'returnRequest.reconcileLeaseUntil': { $lte: now } }, { 'returnRequest.reconcileLeaseUntil': { $exists: false } }] },
  { $set: { 'returnRequest.reconcileLeaseToken': token, 'returnRequest.reconcileLeaseUntil': new Date(+now + 180000) } }, { new: true }).lean();
  if (!order) return;
  try {
    const operation = order.returnRequest.refundOperation;
    const result = await resolveOrderReturn({ id: String(id), action: 'approve', restock: Boolean(operation.restock),
      adminNote: operation.adminNote || '', adminId: operation.adminId || order.returnRequest.resolvedBy });
    if (!result.processing) await notifyOrderStatus(result.order, 'returned');
  } finally {
    await Order.updateOne({ _id: id, 'returnRequest.reconcileLeaseToken': token }, { $set: {
      'returnRequest.reconcileLeaseUntil': new Date(0), 'returnRequest.nextRefundCheckAt': new Date(Date.now() + 60000),
    }, $unset: { 'returnRequest.reconcileLeaseToken': 1 } });
  }
}
async function runReturns() {
  const orders = await Order.find({ status: 'delivered', 'returnRequest.status': 'processing',
    'returnRequest.refundOperation.receipt': { $exists: true },
    $or: [{ 'returnRequest.nextRefundCheckAt': { $lte: new Date() } }, { 'returnRequest.nextRefundCheckAt': { $exists: false } }],
  }).limit(20).lean();
  for (const order of orders) { try { await reconcileReturn(order._id); } catch (error) { console.error('[return reconciliation]', error.message); } }
}
async function webhook(payload) {
  const entity = payload?.payload?.refund?.entity;
  if (!entity?.id) return false;
  const receipt = typeof entity.receipt === 'string' && /^(cancel|return)_[a-f0-9]{24}$/i.test(entity.receipt) ? entity.receipt : null;
  const clauses = [{ 'cancellation.refundOperation.gatewayRefundId': entity.id }, { 'returnRequest.refundOperation.gatewayRefundId': entity.id }];
  if (receipt) clauses.push({ 'cancellation.refundOperation.receipt': receipt }, { 'returnRequest.refundOperation.receipt': receipt });
  const order = await Order.findOne({ $or: clauses }).lean();
  if (!order) return false;
  if (order.cancellation?.state === 'processing') await cancellations.reconcile(order._id);
  else if (order.returnRequest?.status === 'processing') await reconcileReturn(order._id);
  return true;
}
module.exports = { reconcileReturn, webhook, async runDue() { await Promise.all([cancellations.runDue(), runReturns()]); } };
