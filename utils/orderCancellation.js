const { createOrderCancellationService } = require('./orderCancellationService');
module.exports = createOrderCancellationService({ mongoose: require('mongoose'), Order: require('../models/Orders'),
  Payment: require('../models/Payment'), Product: require('../models/Product'), SellerLedger: require('../models/SellerLedger'),
  creditWallet: require('./wallet').creditWallet, refund: require('./razorpayRefund').ensureOriginalRefund,
  resolveOnlineAttempt: args => require('./codOnlinePayment').customer('cancel', args),
  notify: require('./orderNotify').notifyOrderStatus,
});
