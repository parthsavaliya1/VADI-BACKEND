const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  amount: { type: Number, required: true }, // integer paise, always from the saved order
  state: { type: String, enum: ['active', 'cancelled', 'paid', 'refund_pending', 'refunded'], default: 'active' },
  gatewayOrderId: { type: String, unique: true, sparse: true },
  gatewayPaymentId: String,
  creationStartedAt: Date,
  refundId: String,
  settlementDone: { type: Boolean, default: false },
  nextCheckAt: { type: Date, default: Date.now },
  watchUntil: { type: Date, required: true },
  leaseUntil: { type: Date, default: () => new Date(0) },
  leaseToken: String,
  lastError: String,
}, { timestamps: true });
schema.index({ state: 1, nextCheckAt: 1 });
module.exports = mongoose.model('CodOnlineAttempt', schema);
