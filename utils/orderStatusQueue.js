const { randomUUID } = require('node:crypto');
const STATUS_DELAY_MS = 30_000;
const RETRY_DELAY_MS = 30_000;
const STATUS_ORDER = ['placed', 'confirmed', 'packed', 'shipped', 'out_for_delivery', 'delivered'];

function isCorrection(previous, current) {
  return STATUS_ORDER.includes(previous) && STATUS_ORDER.includes(current) &&
    STATUS_ORDER.indexOf(current) < STATUS_ORDER.indexOf(previous);
}

function createOrderStatusQueue({ Job, Order, send, now = () => new Date(), uuid = randomUUID }) {
  async function enqueue(order, status, extra = {}) {
    if (!order?._id || !order.user) return;
    const pending = { version: uuid(), status, dueAt: new Date(+now() + STATUS_DELAY_MS) };
    const update = {
      $set: { pending },
      $setOnInsert: { lastStatus: extra.previousStatus || null, lastCodeVersion: '', leaseUntil: new Date(0) },
    };
    try {
      await Job.updateOne({ _id: order._id }, update, { upsert: true });
    } catch (error) {
      // Concurrent first updates may both try to insert the same order job.
      if (error.code !== 11000) throw error;
      await Job.updateOne({ _id: order._id }, { $set: { pending } });
    }
  }

  async function runDue() {
    // Bound each sweep so unrelated background tasks still get time to run.
    for (let count = 0; count < 100; count++) {
      const time = now();
      const token = uuid();
      const job = await Job.findOneAndUpdate({
        'pending.dueAt': { $lte: time }, leaseUntil: { $lte: time },
      }, { $set: { leaseToken: token, leaseUntil: new Date(+time + 120_000) } },
      { new: true, sort: { 'pending.dueAt': 1 } }).lean();
      if (!job) break;
      const version = job.pending.version;
      const versionFilter = { _id: job._id, leaseToken: token, 'pending.version': version };
      try {
        const order = await Order.findById(job._id).select('+deliveryHandoverCipher').lean();
        // A newer status update may have replaced this job while it was being claimed.
        const current = await Job.findOne(versionFilter).lean();
        if (!current) continue;
        if (!order || order.status !== job.pending.status) {
          await Job.updateOne(versionFilter, { $unset: { pending: 1 } });
          continue;
        }
        const codeVersion = order.status === 'out_for_delivery'
          ? String(order.deliveryHandoverGeneratedAt ? +new Date(order.deliveryHandoverGeneratedAt) : '') : '';
        const unchanged = job.lastStatus === order.status &&
          (order.status !== 'out_for_delivery' || job.lastCodeVersion === codeVersion);
        if (!unchanged) {
          await send(order, order.status, {
            correction: isCorrection(job.lastStatus, order.status),
            deliveryKey: `${job._id}:${version}`,
          });
          // Preserve any newer pending change, but remember what the customer just received.
          await Job.updateOne({ _id: job._id, leaseToken: token }, {
            $set: { lastStatus: order.status, lastCodeVersion: codeVersion },
          });
        }
        await Job.updateOne(versionFilter, { $unset: { pending: 1 } });
      } catch (error) {
        console.error('[orderStatusQueue] delivery failed:', error.message);
        // Keep the job durable; retry after a short backoff rather than looping immediately.
        await Job.updateOne(versionFilter, { $set: { 'pending.dueAt': new Date(+now() + RETRY_DELAY_MS) } });
      } finally {
        await Job.updateOne({ _id: job._id, leaseToken: token }, {
          $set: { leaseUntil: new Date(0) }, $unset: { leaseToken: 1 },
        });
      }
    }
  }
  return { enqueue, runDue };
}

module.exports = { createOrderStatusQueue, isCorrection, STATUS_DELAY_MS };
