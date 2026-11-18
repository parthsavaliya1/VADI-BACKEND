const mongoose = require('mongoose');
const Razorpay = require('razorpay');
const Wallet = require('../models/Wallet');
const Txn = require('../models/WalletTransaction');
const { ensureWallet } = require('./wallet');
const { createWalletRefundService } = require('./walletRefundService');
const { createWalletTopupService } = require('./walletTopupService');
let client;
const gateway = () => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) return null;
  return client ||= new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
};
const deps = { mongoose, Wallet, Txn, gateway, ensureWallet };
const refunds = createWalletRefundService({ ...deps, notify: require('./orderNotify').notifyUser });
const topups = createWalletTopupService({ ...deps, keyId: () => process.env.RAZORPAY_KEY_ID, verify: require('./verifyCapturedPayment') });
module.exports = { refunds, topups,
  async webhook(payload) {
    const refund = payload?.payload?.refund?.entity;
    if (refund?.id) {
      const receipt = typeof refund.receipt === 'string' && /^wallet_[a-f0-9]{24}$/i.test(refund.receipt) ? refund.receipt : null;
      const row = await Txn.findOne({ reason: 'withdrawal', ...(receipt
        ? { $or: [{ refundId: refund.id }, { refundReceipt: receipt }] } : { refundId: refund.id }) }).lean();
      if (row) { await refunds.process(row._id); return true; }
    }
    return topups.webhook(payload?.payload?.payment?.entity);
  },
  async runDue() { await Promise.all([topups.runDue(), refunds.runDue()]); },
};
