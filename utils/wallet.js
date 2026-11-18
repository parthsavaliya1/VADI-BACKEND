const mongoose = require('mongoose');
const Wallet = require('../models/Wallet');
const WalletTransaction = require('../models/WalletTransaction');

async function atomic(session, work) {
  if (session) return work(session);
  const owned = await mongoose.startSession();
  try { let result; await owned.withTransaction(async () => { result = await work(owned); }); return result; }
  finally { await owned.endSession(); }
}
async function ensureWallet(userId, session) {
  try {
    return await Wallet.findOneAndUpdate({ user: userId }, { $setOnInsert: { user: userId, balance: 0 } },
      { new: true, upsert: true, session: session || null });
  } catch (error) {
    if (error.code !== 11000 || session) throw error;
    return Wallet.findOne({ user: userId });
  }
}
function money(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0.01 || !Number.isSafeInteger(Math.round(value * 100)) || Math.abs(value * 100 - Math.round(value * 100)) > 0.000001) {
    throw Object.assign(new Error('Wallet amount must be positive'), { statusCode: 400 });
  }
  return Math.round(value * 100) / 100;
}
async function creditWallet({ userId, amount, reason, razorpayPaymentId, razorpayOrderId, orderId, session, operationKey }) {
  const credit = money(amount);
  return atomic(session, async activeSession => {
    const wallet = await ensureWallet(userId, activeSession);
    if (razorpayPaymentId || operationKey) {
      const existing = await WalletTransaction.findOne(razorpayPaymentId ? { razorpayPaymentId, status: 'paid' } : { operationKey }).session(activeSession);
      if (existing) {
        if (String(existing.user) !== String(userId)) throw Object.assign(new Error('Wallet payment belongs to another account'), { statusCode: 403 });
        return Number(wallet.balance);
      }
    }
    const before = Number(wallet.balance), after = Math.round((before + credit) * 100) / 100;
    const updated = await Wallet.findOneAndUpdate({ _id: wallet._id, balance: before }, { $set: { balance: after } }, { new: true, session: activeSession });
    if (!updated) throw Object.assign(new Error('Wallet changed; try again'), { statusCode: 409 });
    await WalletTransaction.create([{ user: userId, amount: credit, direction: 'credit', reason, order: orderId,
      razorpayOrderId, razorpayPaymentId, operationKey, balanceBefore: before, balanceAfter: after, status: 'paid', postedAt: new Date() }], { session: activeSession });
    return after;
  });
}
async function debitWallet({ userId, amount, orderId, session }) {
  const charge = money(amount);
  return atomic(session, async activeSession => {
    const wallet = await Wallet.findOne({ user: userId }).session(activeSession);
    const before = Number(wallet?.balance || 0);
    if (!wallet || before < charge) throw Object.assign(new Error(`Wallet balance is ₹${before}. Add ₹${Math.ceil(charge - before)} to pay with wallet.`), { statusCode: 402 });
    const after = Math.round((before - charge) * 100) / 100;
    const updated = await Wallet.findOneAndUpdate({ _id: wallet._id, balance: before }, { $set: { balance: after } }, { new: true, session: activeSession });
    if (!updated) throw Object.assign(new Error('Wallet changed; try again'), { statusCode: 409 });
    await WalletTransaction.create([{ user: userId, amount: charge, direction: 'debit', reason: 'order', order: orderId,
      balanceBefore: before, balanceAfter: after, status: 'paid', postedAt: new Date() }], { session: activeSession });
    return after;
  });
}
module.exports = { ensureWallet, creditWallet, debitWallet, atomic };
