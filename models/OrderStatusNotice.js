const mongoose = require('mongoose');

// One durable, replaceable pending notice per order; no delivery codes are stored here.
const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
  lastStatus: { type: String, default: null },
  lastCodeVersion: { type: String, default: '' },
  pending: {
    version: String,
    status: String,
    dueAt: Date,
  },
  leaseUntil: { type: Date, default: () => new Date(0) },
  leaseToken: String,
}, { timestamps: true });
schema.index({ 'pending.dueAt': 1, leaseUntil: 1 });
module.exports = mongoose.model('OrderStatusNotice', schema);
