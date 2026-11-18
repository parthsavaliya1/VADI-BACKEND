function originalRefundHistory(payments, pendingOrders) {
  const completed = new Set(payments.map(payment => String(payment.order?._id || payment.order)));
  return [
    ...payments.map(payment => ({ _id: `original_refund:${payment._id}`, amount: payment.refund.amount,
      direction: 'credit', reason: 'original_refund', status: 'paid', affectsBalance: false, destination: 'original',
      order: payment.order, refundId: payment.refund.gatewayRefundId, razorpayPaymentId: payment.gateway?.paymentId,
      bankReference: payment.refund.bankReference, createdAt: payment.refund.refundedAt || payment.updatedAt, message: 'Order refund processed to the original payment method. Wallet balance was not changed.' })),
    ...pendingOrders.filter(order => !completed.has(String(order._id))).map(order => ({
      _id: `original_refund_pending:${order._id}`, amount: order.cancellation?.refundOperation?.amount || order.returnRequest?.refundOperation?.amount || 0,
      direction: 'credit', reason: 'original_refund', status: 'processing', affectsBalance: false, destination: 'original',
      order: { _id: order._id, orderNumber: order.orderNumber }, createdAt: order.cancellation?.requestedAt || order.returnRequest?.requestedAt || order.updatedAt,
      message: 'Order refund to the original payment method is pending. Wallet balance was not changed.',
    })),
  ];
}
function historyPage(rows, cursor, limit = 30) {
  let after;
  if (cursor) {
    try {
      if (typeof cursor !== 'string' || cursor.length > 1000) throw Error();
      after = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (!Number.isFinite(after.at) || typeof after.id !== 'string') throw Error();
    } catch { throw Object.assign(new Error('Invalid history cursor'), { statusCode: 400 }); }
  }
  const sorted = [...rows].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt) || String(b._id).localeCompare(String(a._id)));
  const remaining = after ? sorted.filter(row => +new Date(row.createdAt) < after.at ||
    (+new Date(row.createdAt) === after.at && String(row._id).localeCompare(after.id) < 0)) : sorted;
  const items = remaining.slice(0, limit), last = items.at(-1);
  return { items, nextCursor: remaining.length > limit && last
    ? Buffer.from(JSON.stringify({ at: +new Date(last.createdAt), id: String(last._id) })).toString('base64url') : null };
}
function walletHistoryResponse(rows, { cursor, paginate } = {}) {
  if (paginate || cursor) return historyPage(rows, cursor);
  // Installed older apps expect an array of posted wallet movements.
  return historyPage(rows.filter(row => row.status === 'paid' && row.affectsBalance !== false), undefined, 100).items;
}
function delayedCodRefundHistory(rows) {
  return rows.map(row => ({ _id: 'delayed_cod_refund:' + row._id, amount: row.amount / 100, direction: 'credit',
    reason: 'original_refund', status: row.state === 'refunded' ? 'paid' : 'processing', affectsBalance: false,
    destination: 'original', order: row.order, refundId: row.refundId, razorpayPaymentId: row.gatewayPaymentId,
    createdAt: row.updatedAt || row.createdAt, message: 'Delayed payment from a closed checkout refunded to its original payment method; wallet balance unchanged.' }));
}
module.exports = { originalRefundHistory, delayedCodRefundHistory, historyPage, walletHistoryResponse };
