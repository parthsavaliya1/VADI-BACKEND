const mongoose = require('mongoose');
const Order = require('../models/Orders');
const Product = require('../models/Product');
const Driver = require('../models/Driver');
const handover = require('./deliveryHandover');
const fail = (message, statusCode = 409) => { throw Object.assign(new Error(message), { statusCode }); };
const labels = { pickup_pending: 'Awaiting pickup assignment', pickup_assigned: 'Pickup scheduled', collected: 'Collected from customer', received: 'Received at VADI', inspected: 'Inspection complete', replacement_ready: 'Replacement packed', out_for_delivery: 'Replacement out for delivery', completed: 'Completed' };
function createReturnFulfillment({ Order, Product, Driver, startSession, handover }) {
  function publicData(order, role) {
    const request = order.returnRequest;
    if (request?.status !== 'approved') return null;
    const raw = request.fulfillment?.toObject ? request.fulfillment.toObject() : { ...request.fulfillment };
    const value = { ...raw, stage: raw.stage || 'pickup_pending', version: raw.version || 0 };
    value.label = labels[value.stage];
    value.amountPayable = 0;
    if (!value.replacement?.reference) delete value.replacement;
    if (role === 'customer' && ['pickup_assigned', 'out_for_delivery'].includes(value.stage) && value.codeCipher) value.confirmationCode = handover.decryptHandoverCode(value.codeCipher);
    delete value.codeCipher; delete value.wrongAttempts;
    if (role === 'customer') value.history = (value.history || []).map(({ stage, at }) => ({ stage, at, label: labels[stage] }));
    return value;
  }
  async function act({ id, actor, action, version, driverId, note = '', restock = false, code }) {
    if (!mongoose.isObjectIdOrHexString(id)) fail('Invalid order ID', 400);
    if (!Number.isSafeInteger(version) || version < 0) fail('Refresh this return before continuing', 400);
    if (typeof note !== 'string' || note.length > 1000 || typeof restock !== 'boolean') fail('Invalid inspection details', 400);
    if (!['admin', 'driver'].includes(actor.role) || actor.demo) fail('Live staff access required', 403);
    const session = await startSession(); let wrongCode = false;
    try {
      await session.withTransaction(async () => {
        wrongCode = false;
        const order = await Order.findById(id).select('+returnRequest.fulfillment.codeCipher').session(session);
        if (!order) fail('Order not found', 404);
        if (order.returnRequest?.status !== 'approved') fail('Approve the return before arranging pickup');
        const f = order.returnRequest.fulfillment || {};
        const stage = f.stage || 'pickup_pending';
        if ((f.version || 0) !== version) fail('This return changed. Refresh and try again');
        const admin = actor.role === 'admin';
        const pickupActor = admin || String(f.pickupDriver?.id) === actor.id;
        const deliveryActor = admin || String(f.deliveryDriver?.id) === actor.id;
        const replacements = (order.returnRequest.items || []).filter(item => item.action === 'replace');
        const patch = {}; let next = stage;
        if (action === 'assign_pickup' || action === 'assign_delivery') {
          if (!admin) fail('Admin access required', 403);
          const pickup = action === 'assign_pickup';
          if (!(pickup ? ['pickup_pending', 'pickup_assigned'] : ['replacement_ready', 'out_for_delivery']).includes(stage)) fail('Assignment is unavailable at this stage');
          if (!mongoose.isObjectIdOrHexString(driverId)) fail('Select active staff', 400);
          const driver = await Driver.findOne({ _id: driverId, isActive: true, isDemo: { $ne: true } }).session(session);
          if (!driver) fail('Select active staff', 400);
          patch[pickup ? 'pickupDriver' : 'deliveryDriver'] = { id: driver._id, name: driver.name, phone: driver.phone };
          next = pickup ? 'pickup_assigned' : 'out_for_delivery';
          patch.codeCipher = handover.encryptHandoverCode(handover.generateHandoverCode()); patch.wrongAttempts = 0;
        } else if (action === 'collect' || action === 'deliver') {
          const pickup = action === 'collect';
          if (stage !== (pickup ? 'pickup_assigned' : 'out_for_delivery')) fail('This handover is not ready');
          if (!(pickup ? pickupActor : deliveryActor)) fail('This task is assigned to another staff member', 403);
          if ((f.wrongAttempts || 0) >= 5) fail('Code locked. Ask admin to reassign staff to reset the code');
          if (!/^\d{6}$/.test(String(code || '')) || !handover.codesEqualTimingSafe(code, handover.decryptHandoverCode(f.codeCipher))) {
            const result = await Order.updateOne({ _id: id, 'returnRequest.fulfillment.version': version }, { $inc: { 'returnRequest.fulfillment.wrongAttempts': 1 } }, { session });
            if (!result.modifiedCount) fail('This return changed. Refresh and try again');
            wrongCode = true; return;
          }
          next = pickup ? 'collected' : 'completed'; patch.codeCipher = null;
        } else if (action === 'receive') {
          if (!admin) fail('Admin access required', 403);
          if (stage !== 'collected') fail('Staff must confirm collection first');
          next = 'received';
        } else if (action === 'inspect') {
          if (!admin) fail('Admin access required', 403);
          if (stage !== 'received' || note.trim().length < 5) fail('Receive the goods and enter an inspection note first');
          if (restock && !order.returnRequest.restocked) {
            const returned = order.returnRequest.items?.length ? order.returnRequest.items : order.items;
            for (const item of returned) {
              const line = order.items.find(line => String(line.variantId) === String(item.variantId));
              if (!line) fail('Returned pack is missing');
              const result = await Product.updateOne({ _id: line.product, 'variants._id': line.variantId }, { $inc: { 'variants.$.stock': item.quantity } }, { session });
              if (!result.matchedCount) fail('Cannot restock a removed pack. Inspect without restocking');
            }
          }
          patch.inspectionNote = note.trim(); patch.restocked = Boolean(restock || order.returnRequest.restocked);
          next = replacements.length ? 'inspected' : 'completed';
        } else if (action === 'pack_replacement') {
          if (!admin) fail('Admin access required', 403);
          if (stage !== 'inspected' || !replacements.length) fail('Inspect the returned replacement items first');
          const items = [];
          for (const item of replacements) {
            const line = order.items.find(line => String(line.variantId) === String(item.variantId));
            if (!line || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > line.quantity) fail('Invalid replacement item');
            const result = await Product.updateOne({ _id: line.product, variants: { $elemMatch: { _id: line.variantId, stock: { $gte: item.quantity } } } }, { $inc: { 'variants.$.stock': -item.quantity } }, { session });
            if (!result.modifiedCount) fail(`Insufficient replacement stock for ${line.productName}`);
            items.push({ product: line.product, variantId: line.variantId, productName: line.productName, quantity: item.quantity });
          }
          patch.replacement = { reference: `RPL-${order.orderNumber || order._id}`, items, amountPayable: 0, createdAt: new Date() };
          next = 'replacement_ready';
        } else fail('Unknown return action', 400);
        const update = Object.fromEntries(Object.entries({ ...patch, stage: next }).map(([key, value]) => [`returnRequest.fulfillment.${key}`, value]));
        if (action === 'inspect' && patch.restocked) update['returnRequest.restocked'] = true;
        const result = await Order.updateOne({ _id: id, 'returnRequest.status': 'approved', $or: [{ 'returnRequest.fulfillment.version': version }, ...(version === 0 ? [{ 'returnRequest.fulfillment.version': { $exists: false } }] : [])] }, {
          $set: update, $inc: { 'returnRequest.fulfillment.version': 1 }, $push: { 'returnRequest.fulfillment.history': { stage: next, action, at: new Date(), actor: actor.id, role: actor.role, note: note.trim() } },
        }, { session, runValidators: true });
        if (!result.modifiedCount) fail('This return changed. Refresh and try again');
      });
      if (wrongCode) fail('Incorrect confirmation code', 400);
      return publicData(await Order.findById(id), actor.role);
    } finally { await session.endSession(); }
  }
  return { act, publicData };
}
module.exports = { labels, createReturnFulfillment, ...createReturnFulfillment({ Order, Product, Driver, startSession: () => mongoose.startSession(), handover }) };
