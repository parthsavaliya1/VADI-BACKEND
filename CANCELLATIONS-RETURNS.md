# Customer cancellation, returns and refunds

In **My Orders**, open **Open details** before the order is out for delivery. Enter a reason and confirm cancellation. The tracking screen also offers cancellation. Once out for delivery, cancellation is blocked; after delivery, eligible goods can be returned instead.

In **My Orders → Open details**, request a return within 24 hours of delivery. Select Refund or Replace for each item, choose quantities, describe the issue and confirm that the original packaging is unopened with seals intact. A request does not itself pay a refund. Admin reviews the goods and approves or rejects it under Admin → Returns. Returned orders remain visible under the Returned filter with their refund summary.

## Refund destinations

| Payment | Cancellation before out-for-delivery | Approved return |
| --- | --- | --- |
| Unpaid COD | No refund needed | No refund if cash was never collected |
| Online, including COD converted to online | Full paid total to original payment method | Approved product refund to original payment method |
| VADI wallet/balance | Full paid total credited back to VADI wallet | Approved product refund to VADI wallet |
| Already collected COD | Full paid total to VADI wallet if cancellation is still eligible | Approved product refund to VADI wallet |

Cancellations refund the full order total including delivery charges. Returns preserve the existing policy: delivery charges are not refundable; product refunds account for quantities and discounts, and replacement items receive no cash refund. Replacement approval opens a tracked pickup and replacement workflow linked to the original order.

## Reliability and history

- Cancellation stops the order and restores available inventory inside a database transaction. Repeated requests do not restore inventory or refund wallet money twice. Missing deleted product packs are recorded for admin reconciliation and do not strand a customer's money.
- Paid online cancellation creates a durable refund operation tied to the original payment. Until the gateway confirms processing, it remains pending and does not fall back to wallet credit. Failed or uncertain refunds remain visible for support reconciliation.
- Online checkout is reconciled before cancellation. An outstanding authorization cannot be treated as either a paid refund or a safely abandoned checkout.
- The backend resumes pending cancellation and approved-return refunds every minute, with signed refund webhooks enabling earlier reconciliation. It never automatically approves a new return request.
- Cancellation and return refunds appear in Wallet History. Original-payment refunds say wallet balance unchanged; wallet refunds show an actual credit and the balance after posting. Delayed refunds from closed COD online checkouts are also included.
- Seller credits are reversed on cancellation, and commission settlement now shares transactional order updates so cancelled orders cannot receive new seller credit.

Deploy/restart backend and admin, and release the updated mobile app. MongoDB transactions require a replica set/Atlas, as in the existing order workflows. Use the existing Razorpay credentials and configure signed `refund.processed`/`refund.failed` events at `/payments/webhook/razorpay`. Verify the flows in Razorpay test mode before production; automated tests mock provider/database responses and do not move real money.

## Pickup and replacement workflow

Admin → Returns defaults to active requests, including approved pickups and replacements until completion. Open an approved request, assign active pickup staff, and ask the customer to open the original order tracking screen. Existing approved requests can also start this workflow without a migration.

Staff see tasks in the web My Deliveries page and the mobile Delivery staff home. Verify the customer's pickup code after collecting the goods. Admin then records receipt at VADI, enters an inspection result, and optionally restocks only goods suitable for resale. Damaged goods remain excluded from sellable stock.

For replacement items, Reserve stock & pack replacement creates one linked RPL reference with selected quantities and ₹0 payable. Stock reservation is transactional; shortages roll back the entire reservation. Assign replacement delivery staff. The customer receives a fresh in-app delivery confirmation code. Staff verifies it after package handover. Refund-only pickups finish after inspection.

The replacement is a shipment record embedded in the original return, not a second sale or payment. It creates no wallet credit, cash collection, seller settlement or new invoice. The original invoice remains downloadable after a full return. Admin and customer screens refresh every 10 seconds while active. Reassignment resets locked codes; five incorrect attempts lock handover until admin reassigns.

GET /after-sales/:orderId provides owner-only customer tracking, admin tracking, or assigned-staff tracking. Only the customer receives the confirmation code. POST /after-sales/:orderId/action requires a current version and staff/admin authorization. GET /after-sales/assigned lists staff tasks. All transitions record actor and timestamp. No changes are made to live order data by automated tests.
