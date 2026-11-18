# Online payment for existing COD orders

Customers can open My Orders, expand an unpaid COD order, and choose Pay online. The order tracking screen offers the same action. The amount comes from the saved order, not the cart or submitted client amount. A successful captured payment updates the existing order and payment record; it does not create another order, reserve stock again, or reset delivery progress.

While checkout is active, cash collection and delivery completion are blocked. After an abandoned or failed checkout, Keep COD asks Razorpay for the payment state before releasing cash collection. An authorization alone is not a paid order; it remains pending until capture is confirmed. Customers can resume checkout or check payment after restarting the app.

Before accepting cash, staff must check payment and choose Start cash collection. This reserves cash collection and blocks online checkout. Staff can release that reservation only when no cash was collected. Cash is recorded when delivery is confirmed, or through the existing admin COD collection endpoint. Admin order details contain the same payment check and cash reservation controls. Staff reassignment is blocked while cash collection is reserved.

Payment attempts and reconciliation state are stored in MongoDB. The backend reconciles pending attempts every minute and recovers a timed-out Razorpay order creation using its unique receipt. Closed checkouts are watched for delayed payments for seven days; signed webhooks can reconcile them beyond that window. A captured payment from a closed checkout is refunded to its original payment method rather than overwriting a later cash or online payment. Pending or uncertain refunds remain recorded for retry; no wallet credit is substituted.

## Deployment and verification

- Deploy the backend and admin panel, then release the updated mobile app (or an applicable compatible app update).
- Use a MongoDB replica set/Atlas deployment: order/payment changes use transactions, as existing order and return workflows do.
- Configure the existing `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` environment variables. Never put the secret in the app.
- Configure the Razorpay webhook URL as `https://<backend-host>/payments/webhook/razorpay` and subscribe to `payment.captured`, `payment.authorized`, and `payment.failed`. Webhook signing must use `RAZORPAY_WEBHOOK_SECRET`.
- Verify in Razorpay test mode: successful payment; failed/dismissed checkout; a payment completed while the app is closed; cash-first and online-first attempts; delayed capture after Keep COD; and delayed refund reconciliation. Automated tests mock the gateway and database; no live payment is made by those tests.
- Original-method return refunds remain available for converted orders. Customers can now cancel eligible paid orders before out-for-delivery, with a recorded full original-payment refund. See CANCELLATIONS-RETURNS.md.
- Do not manually clear payment attempt or cash reservation fields to resolve an uncertain transaction. Use Check payment/Keep COD or the staff cash reservation controls.

API references: [Razorpay order lookup by receipt](https://github.com/razorpay/razorpay-node/blob/master/documents/order.md), [payment states and capture](https://github.com/razorpay/markdown-docs/blob/master/api/payments.md), and [refund APIs](https://github.com/razorpay/markdown-docs/blob/master/api/refunds.md).

Run backend regression tests with `npm run test:release`. Type-check the mobile app with `npm run typecheck` and the admin panel with `npx tsc --noEmit --incremental false`.
