const express = require('express');
const mongoose = require('mongoose');
const { authenticate } = require('../middleware/sessionAuth');
const Order = require('../models/Orders');
const service = require('../utils/returnFulfillment');
const router = express.Router();
router.use(authenticate);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const allowed = (order, auth) => auth.role === 'admin' || (auth.role === 'customer' && String(order.user) === auth.id) ||
  (auth.role === 'driver' && [order.returnRequest?.fulfillment?.pickupDriver?.id, order.returnRequest?.fulfillment?.deliveryDriver?.id].some(id => String(id) === auth.id));
router.get('/assigned', async (req, res) => {
  if (req.auth.role !== 'driver' || req.auth.demo) return res.status(403).json({ success: false, message: 'Live staff access required' });
  try {
    const data = await Order.find({ 'returnRequest.status': 'approved', $or: [
      { 'returnRequest.fulfillment.pickupDriver.id': req.auth.id, 'returnRequest.fulfillment.stage': { $in: ['pickup_assigned', 'collected'] } },
      { 'returnRequest.fulfillment.deliveryDriver.id': req.auth.id, 'returnRequest.fulfillment.stage': 'out_for_delivery' },
    ] }).select('orderNumber address returnRequest').sort({ updatedAt: -1 }).limit(100).lean();
    res.json({ success: true, data: data.map(order => ({ _id: order._id, orderNumber: order.orderNumber, address: order.address?.snapshot, items: order.returnRequest.items, fulfillment: service.publicData(order, 'driver') })) });
  } catch { res.status(500).json({ success: false, message: 'Could not load return tasks' }); }
});
router.get('/:id', async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid order ID' });
  try {
    const order = await Order.findById(req.params.id).select('+returnRequest.fulfillment.codeCipher');
    if (!order || !allowed(order, req.auth)) return res.status(404).json({ success: false, message: 'Order not found' });
    res.json({ success: true, data: service.publicData(order, req.auth.role) });
  } catch { res.status(500).json({ success: false, message: 'Could not load return tracking' }); }
});
router.post('/:id/action', async (req, res) => {
  try {
    const data = await service.act({ id: req.params.id, actor: req.auth, action: req.body.action, version: req.body.version,
      driverId: req.body.driverId, note: req.body.note, restock: req.body.restock, code: req.body.code });
    res.json({ success: true, data });
  } catch (error) { res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : 'Could not update return. Refresh and retry.' }); }
});
module.exports = router;
