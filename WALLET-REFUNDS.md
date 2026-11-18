# Wallet top-ups, refunds and history

Users can request **Return unused top-up** from Wallet. This refunds the selected verified deposit to its original payment method. A card top-up returns to that card; a UPI/bank top-up returns through the original payment source. The app does not ask for another bank account.

## Funding and balance protection

- Only captured payments credit wallet top-ups. Signature, gateway order, currency, amount and customer ownership are verified. Top-ups completed while the app is closed are reconciled by signed webhooks and the backend worker.
- A refund request reserves the amount from spendable wallet balance in a transaction and records a debit immediately. Checkout spending and refund requests update the same wallet document, preventing double spending.
- The operation has a persistent request ID, source top-up, original payment ID, gateway receipt and refund ID. Retrying after a lost response reconciles that operation; it does not create another refund or debit.
- Unknown or timed-out gateway responses remain pending, with funds reserved. A provider-confirmed failed refund restores the balance once and creates a separate credit entry. A successful refund does not debit the wallet a second time.
- Refund eligibility follows the ledger's top-up funding lots in posting order. Rewards and cash-order refunds are not refundable top-up deposits. When an order originally paid from wallet is refunded to wallet, its original top-up-funded share becomes refundable again, up to the actual returned amount.
- Legacy entries with no verified gateway payment reference cannot be refunded automatically. Legacy unlinked credits are labelled Wallet credit; existing records are preserved.

## History

History includes top-ups awaiting confirmation, completed deposits, order spending, wallet refunds, original-method order refunds, top-up refund requests and completions, confirmed failures, restoration credits and referral rewards. Rows show amount, status, date, order reference, balance after posting where applicable, refund ID, payment reference and bank reference when provided. Original-method order refunds say Wallet balance unchanged. Load more history retrieves older records; nothing is silently discarded after 100 entries. The updated app requests `paginate=true`; older apps retain the original array response containing posted wallet movements.

## Operations

Deploy/restart the backend and release the updated mobile app. Existing wallet data remains supported; optional schema fields and indexes are added at startup. A MongoDB replica set/Atlas is required for transactions, as in the existing order/return workflows.

Use the existing Razorpay environment variables. Configure `/payments/webhook/razorpay` for `payment.captured`, `payment.authorized`, `payment.failed`, `refund.processed` and `refund.failed`, with `RAZORPAY_WEBHOOK_SECRET` signing. Uncaptured authorizations never count as wallet deposits. The backend also checks pending operations every minute. Test-mode verification is required before production rollout; automated tests use simulated gateway/database responses and do not move real money.

Verify: unused and partially spent top-ups; wallet-order partial returns; rewards/non-top-up credits; concurrent spending/refund; repeated requests; gateway timeouts; delayed capture; pending/failed/processed refunds; history beyond one page. Do not clear reserved funds manually after an uncertain gateway result. Reconcile using Check status or investigate the gateway refund reference.

Provider references: [normal refunds return to the original payment method](https://github.com/razorpay/markdown-docs/blob/master/payments/refunds/normal.md), [refund API and statuses](https://github.com/razorpay/markdown-docs/blob/master/api/refunds.md).
