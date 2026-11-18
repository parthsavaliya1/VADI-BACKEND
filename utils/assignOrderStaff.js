const mongoose = require('mongoose');
const Order = require('../models/Orders');
const Driver = require('../models/Driver');

function fail(message, statusCode) { throw Object.assign(new Error(message), { statusCode }); }
async function assignOrderStaff({ orderId, driverId, currentDriverId, adminId }) {
  if (!mongoose.isObjectIdOrHexString(orderId)) fail('Invalid order ID', 400);
  if (!mongoose.isObjectIdOrHexString(driverId)) fail('Choose a valid staff member', 400);
  if (currentDriverId !== undefined && currentDriverId !== null && !mongoose.isObjectIdOrHexString(currentDriverId)) {
    fail('Invalid current assignment. Refresh this order.', 400);
  }
  const order = await Order.findById(orderId).select('status assignedDriver deliveryHandoverVerifiedAt payment.cashCollectionStarted');
  if (!order) fail('Order not found', 404);
  if (!['placed', 'confirmed', 'packed', 'shipped', 'out_for_delivery'].includes(order.status)) {
    fail('Staff can only be assigned to an open order', 409);
  }
  if (order.deliveryHandoverVerifiedAt) fail('Delivery is already verified. Refresh this order.', 409);
  if (order.payment?.cashCollectionStarted) fail('Resolve or release cash collection before reassigning staff', 409);
  const previousDriverId = order.assignedDriver ? String(order.assignedDriver) : null;
  if (currentDriverId !== undefined && currentDriverId !== previousDriverId) {
    fail('The assignment changed while you were editing. Refresh this order.', 409);
  }
  const driver = await Driver.findOne({ _id: driverId, isActive: true, isDemo: { $ne: true } })
    .select('_id name phone isActive').lean();
  if (!driver) fail('Choose an active staff member. Review accounts cannot handle live orders.', 400);
  if (previousDriverId !== String(driver._id)) {
    const updated = await Order.findOneAndUpdate({
      _id: orderId, status: order.status, assignedDriver: order.assignedDriver || null,
      deliveryHandoverVerifiedAt: null, 'payment.cashCollectionStarted': { $ne: true },
    }, {
      $set: { assignedDriver: driver._id, driverLocation: null },
      $push: { assignmentHistory: { from: order.assignedDriver || null, to: driver._id,
        assignedBy: adminId, assignedAt: new Date() } },
    }, { new: true, runValidators: true });
    if (!updated) fail('The order changed while you were assigning staff. Refresh and try again.', 409);
  }
  return { assignedDriver: { _id: driver._id, name: driver.name, phone: driver.phone, isActive: driver.isActive } };
}
module.exports = { assignOrderStaff };
