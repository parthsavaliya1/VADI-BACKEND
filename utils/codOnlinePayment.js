const mongoose = require('mongoose');
const Razorpay = require('razorpay');
const { createCodOnlineService } = require('./codOnlineService');
let client;
const gateway = () => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) return null;
  return client ||= new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
};
module.exports = createCodOnlineService({ mongoose, gateway,
  Order: require('../models/Orders'), Payment: require('../models/Payment'), Attempt: require('../models/CodOnlineAttempt'),
  keyId: () => process.env.RAZORPAY_KEY_ID,
  verify: require('./verifyCapturedPayment'), refund: require('./razorpayRefund').ensureOriginalRefund,
  settle: require('./commission').settleOrderCommission, notify: require('./orderNotify').notifyUser,
});
