const STATUSES = ['pending', 'processing', 'approved', 'rejected'];
function createAdminReturnList({ Order, Payment, quoteReturn, validId }) {
  return async function list(query = {}) {
    const status = query.status || 'active';
    if (!['active', 'all', ...STATUSES].includes(status)) throw Object.assign(new Error('Invalid return status filter'), { statusCode: 400 });
    if (query.orderId && !validId(query.orderId)) throw Object.assign(new Error('Invalid order ID'), { statusCode: 400 });
    const page = Math.max(1, Math.floor(Number(query.page)) || 1), limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit)) || 20));
    const filter = { ...(status === 'active' ? { $or: [
      { 'returnRequest.status': { $in: ['pending', 'processing'] } },
      { 'returnRequest.status': 'approved', 'returnRequest.fulfillment.stage': { $ne: 'completed' } },
    ] } : { 'returnRequest.status': { $in: status === 'all' ? STATUSES : [status] } }),
      ...(query.orderId ? { _id: query.orderId } : {}) };
    const [orders, total] = await Promise.all([
      Order.find(filter).populate('user', 'name phone email').sort({ 'returnRequest.requestedAt': -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Order.countDocuments(filter),
    ]);
    const data = await Promise.all(orders.map(async order => {
      try {
        const plan = quoteReturn(order);
        const payment = await Payment.findOne({ order: order._id }).select('status').lean();
        const paid = order.payment?.status === 'paid' || payment?.status === 'success';
        return { ...order, refundPreview: { amount: paid ? plan.amount : 0,
          destination: paid && plan.amount > 0 ? (['upi', 'card', 'wallet', 'online'].includes(order.payment?.method) ? 'original' : 'wallet') : 'none', fullRefund: plan.fullRefund } };
      } catch (error) { return { ...order, refundPreview: { error: error.message } }; }
    }));
    return { data, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } };
  };
}
module.exports = { createAdminReturnList };
