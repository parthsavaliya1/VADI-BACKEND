const mongoose = require("mongoose");

const WalletTransactionSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    direction: {
      type: String,
      enum: ["credit", "debit"],
      required: true,
    },
    reason: {
      type: String,
      enum: ["topup", "order", "refund", "referral", "withdrawal", "withdrawal_reversal"],
      required: true,
    },
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
    },
    razorpayOrderId: String,
    razorpayPaymentId: {
      type: String,
      unique: true,
      sparse: true,
    },
    balanceAfter: Number,
    balanceBefore: Number,
    postedAt: Date,
    completedAt: Date,
    paymentMethod: String,
    destination: { type: String, enum: ['original', 'wallet'] },
    sourceTransaction: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction' },
    relatedTransaction: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction' },
    sourcePaymentId: String,
    sourceOrderId: String,
    refundReceipt: String,
    refundId: String,
    bankReference: String,
    fundsRestored: { type: Boolean, default: false },
    message: String,
    lastError: String,
    gatewayReceipt: String,
    operationKey: String,
    nextCheckAt: Date,
    watchUntil: Date,
    leaseUntil: { type: Date, default: () => new Date(0) },
    leaseToken: String,
    status: {
      type: String,
      enum: ["pending", "paid", "processing", "failed", "cancelled"],
      default: "paid",
    },
  },
  { timestamps: true },
);

WalletTransactionSchema.index({ operationKey: 1 }, { unique: true, sparse: true });
WalletTransactionSchema.index({ user: 1, createdAt: -1, _id: -1 });
WalletTransactionSchema.index({ reason: 1, status: 1, nextCheckAt: 1 });
WalletTransactionSchema.index({ razorpayOrderId: 1 }, { sparse: true });
module.exports = mongoose.model("WalletTransaction", WalletTransactionSchema);
