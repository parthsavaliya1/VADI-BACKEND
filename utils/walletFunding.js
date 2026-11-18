const cents = amount => Math.round(Number(amount) * 100);
const id = value => String(value?._id || value || '');

// Reconstruct the cash-funded portion of the ledger. Rewards and COD refunds
// cannot become refundable top-up money merely by increasing the wallet balance.
function refundableTopups(rows, balance) {
  const lots = new Map(), orders = new Map();
  const sorted = [...rows].sort((a, b) => +new Date(a.postedAt || a.createdAt) - +new Date(b.postedAt || b.createdAt) || id(a._id).localeCompare(id(b._id)));
  for (const row of sorted) {
    const amount = cents(row.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) continue;
    if (row.reason === 'withdrawal') {
      if (['processing', 'pending', 'paid', 'failed'].includes(row.status)) {
        const source = lots.get(id(row.sourceTransaction));
        if (source) source.remaining = Math.max(0, source.remaining - amount);
      }
      continue;
    }
    if (row.status !== 'paid') continue;
    if (row.direction === 'credit' && row.reason === 'topup' && row.razorpayPaymentId) {
      lots.set(id(row._id), { row, original: amount, remaining: amount });
    } else if (row.direction === 'credit' && row.reason === 'withdrawal_reversal') {
      const source = lots.get(id(row.sourceTransaction));
      if (source) source.remaining = Math.min(source.original, source.remaining + amount);
    } else if (row.direction === 'debit') {
      let spend = amount;
      const allocations = [];
      for (const [lotId, lot] of lots) {
        const used = Math.min(spend, lot.remaining);
        if (used > 0) { allocations.push({ lotId, used, restored: 0 }); lot.remaining -= used; spend -= used; }
        if (!spend) break;
      }
      if (row.order) {
        const key = id(row.order), order = orders.get(key) || { amount: 0, refunded: 0, allocations: [] };
        order.amount += amount; order.allocations.push(...allocations); orders.set(key, order);
      }
    } else if (row.direction === 'credit' && row.reason === 'refund' && row.order) {
      const order = orders.get(id(row.order));
      if (!order) continue; // COD refunds and unlinked legacy credits have no refundable top-up source.
      order.refunded = Math.min(order.amount, order.refunded + amount);
      for (const allocation of order.allocations) {
        const target = Math.min(allocation.used, Math.floor(allocation.used * order.refunded / order.amount));
        const restored = target - allocation.restored;
        const lot = lots.get(allocation.lotId);
        if (lot && restored > 0) lot.remaining = Math.min(lot.original, lot.remaining + restored);
        allocation.restored = target;
      }
    }
  }
  let budget = Math.max(0, cents(balance));
  return [...lots.values()].map(({ row, remaining }) => {
    const available = Math.min(remaining, budget); budget -= available;
    return { sourceTransactionId: id(row._id), amount: Number(row.amount), available: available / 100,
      paymentId: row.razorpayPaymentId, paymentMethod: row.paymentMethod || 'original payment method',
      createdAt: row.postedAt || row.createdAt };
  }).filter(lot => lot.available > 0);
}

function positiveMoney(value) {
  if (!['number', 'string'].includes(typeof value) || !/^\d+(\.\d{1,2})?$/.test(String(value))) {
    throw Object.assign(new Error('Enter a valid amount with at most two decimal places'), { statusCode: 400 });
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 1 || amount > 100000) {
    throw Object.assign(new Error('Enter an amount between ₹1 and ₹100000'), { statusCode: 400 });
  }
  return cents(amount) / 100;
}
module.exports = { refundableTopups, positiveMoney };
