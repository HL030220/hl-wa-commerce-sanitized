> **Language:** **English** | [简体中文](../Stripe支付对账与异常处理方案.md)

# Stripe Online Payment Reconciliation & Exception Handling

## 1. Background & Root Causes

In `CHECKOUT_PAYMENT_MODE=stripe` mode, checkout uses automatic capture (`capture_method: "automatic"`) across Malaysian cards, FPX online banking, and GrabPay. Auditing the HL v2 (`2.23.0`) checkout workflows (`completeCartWorkflow`, `processPaymentWorkflow`, and `compensatePaymentIfNeededStep`) identified three failure modes that leave **"Stripe captured, no order in HL"** without automated recovery:

1. **Webhook Outage with Abandoned Browser**: The buyer completes payment at the bank/wallet (Stripe `PaymentIntent.status = "succeeded"`), closes the tab without calling `/api/checkout/complete`, and Stripe webhook delivery fails due to network or tunnel disruption. Locally, `payment_session` stays `pending` with no `payment` row and no order.
2. **Pre-Authorization Failure Skipping Native Refund Compensation**: The browser calls `completeCartWorkflow` before a delayed webhook arrives, and a step prior to `authorizePaymentSessionStep` (such as `reserveInventoryStep` out-of-stock or checkout validation) throws. Because no local `payment` record exists yet, `compensatePaymentIfNeededStep` sees an empty `paymentSession.payment?.captured_at` and skips refunding even though Stripe already captured funds.
3. **Unretried Refund Compensation Failures**: When a local `captured` payment exists and rollback triggers `refundPaymentAndRecreatePaymentSessionWorkflow`, if Stripe fails the refund due to timeout, rate limit (`429`), upstream `5xx`, or insufficient balance, `PaymentModuleService.refundPayment` soft-deletes the `failed` refund row and `compensatePaymentIfNeededStep` only logs `logger.error` with no persistent incident queue or backoff retries.

---

## 2. Closed-Loop Architecture & State Machine

A four-layer safeguard is built entirely inside `commerce/` so Stripe secret keys and payment ledgers never leave the commerce service:

1. **Real-Time Exception Hook (`commerce/src/api/middlewares.ts`)**: Whenever `POST /store/carts/:id/complete` returns a non-order response (`type: "cart"` or HTTP `>= 400`), a non-blocking check immediately inspects and reconciles the cart's associated Stripe PaymentIntent.
2. **Background Bidirectional Reconciliation (`commerce/src/jobs/stripe-payment-reconcile.ts`)**: Runs every minute by default (`STRIPE_RECONCILE_CRON`):
   - **Source A (Stripe Authoritative Ledger Scan)**: Advances a persisted cursor with an overlapping lookback window (default 24h lookback, 45s grace period on newly succeeded intents to avoid racing normal checkout) scanning `paymentIntents.list` for `status = "succeeded"` intents with `metadata.session_id`, catching total webhook outages.
   - **Source B (HL Local High-Risk Scan)**: Scans due open rows in `stripe_payment_incidents` plus orphan `payment` rows not linked to any valid `order_cart` (including transactions with soft-deleted `failed` refunds).
3. **Mutually Exclusive Terminal States & Idempotent Fund-Safety Guardrails (`commerce/src/lib/stripe-reconciliation.ts`)**:
   - **Single Job & Single Ledger**: Consolidates into one scheduled job `stripe-payment-reconcile` (with `skipIfRunning` single-instance mutex), one real-time hook, and one admin route set backed by the single authoritative ledger `stripe_payment_incidents` (idempotently merging legacy `payment_reconciliation_case` tables when present).
   - **Dual Anti-Concurrent-Order Protection (Distributed Lock + Persisted Cart Refund Lock)**: Refund execution holds the exact same `cart_id` distributed lock used by `completeCartWorkflow` and writes a protected `payment_reconciliation_refund_locked_at` marker to the unconverted cart's `metadata`, which `validate-checkout.ts` permanently enforces to block late webhook replays or duplicate completion attempts. If an order ever appears unexpectedly after refund, the incident moves to `manual_review` (`order_created_after_refund`) without silent overwrite.
   - **Shared-Sandbox Isolation**: Any Stripe `PaymentIntent` with no matching local `payment_session`, `payment`, or incident row is treated as belonging to another isolated environment (`ignored`) and never refunded.
   - **One-Way Refund Track & Deterministic Evolving Idempotency Keys**: Once a transaction triggers refund compensation, its cart is completed by another payment (duplicate charge), its payment session is replaced/soft-deleted, or order creation fails for deterministic business reasons (e.g., insufficient stock), `resolution_target` locks one-way to `refund`. Refunds use the deterministic idempotency key `stripe_reconcile_refund:{paymentIntentId}:r{amountRefunded}:f{terminalFailedRefundCount}`—strictly reusing the same key across ambiguous timeouts/`503` responses to prevent double refunds, while advancing to a new key once partial refunds or terminal `failed`/`canceled` Stripe refund objects are confirmed.
   - **Authoritative Refund Closure**: After either the HL refund helper or a direct Stripe refund call returns, the service paginates Stripe's refund list and marks `refunded` only when cumulative `succeeded` refunds reach the captured amount. In-flight Stripe refunds stay `refund_pending`; failed or short refunds move to `refund_failed` with backoff retries until `manual_review`. Imported legacy refunded rows also pass through verification.

```mermaid
stateDiagram-v2
    [*] --> detected: Stripe succeeded with no HL order
    detected --> order_created: Valid session & stock/validation pass; completeCartWorkflow succeeds
    detected --> retrying_order: Transient order creation error (below retry cap)
    retrying_order --> order_created: Backoff order retry succeeds
    retrying_order --> refund_pending: Order retries exhausted or non-fulfillable error; lock refund track
    detected --> refund_pending: Out of stock / invalid data / superseded session / duplicate charge / prior failed refund
    refund_pending --> refunded: Idempotent full refund confirmed (amount_refunded == amount_captured)
    refund_pending --> refund_failed: Stripe refund failed or short amount; schedule backoff retry
    refund_failed --> refunded: Auto backoff retry or admin retry-refund succeeds
    refund_failed --> manual_review: Consecutive auto refund failures hit limit (default 6)
    manual_review --> refunded: Operator runs retry-refund or resolves with refund proof
    manual_review --> resolved: Operator submits traceable external resolution reference
```

---

## 3. Database Schema

Initialized idempotently in the `commerce` PostgreSQL database by `ensureStripeReconciliationSchema` during seeding and reconciliation startup:

| Table | Key Columns & Unique Constraints | Purpose |
| --- | --- | --- |
| `stripe_payment_reconcile_checkpoint` | `consumer PRIMARY KEY`, `last_stripe_created_gte`, `last_run_at`, `last_finished_at`, `last_error` | Stores the incremental Stripe ledger scan cursor and last run status |
| `stripe_payment_incidents` | `id PRIMARY KEY`, `payment_intent_id UNIQUE`, `payment_session_id`, `payment_collection_id`, `payment_id`, `cart_id`, `order_id`, `order_display_id`, `refund_id`, `currency_code`, `amount_captured`, `amount_refunded`, `status`, `resolution_target`, `order_attempt_count`, `refund_attempt_count`, `next_attempt_at`, `failure_code`, `last_error`, `resolved_at` | One authoritative record per "paid, no order" transaction tracked to `order_created`, `refunded`, or `resolved` |
| `stripe_payment_incident_events` | `id`, `incident_id`, `actor_type`, `actor_id`, `action`, `from_status`, `to_status`, `idempotency_key`, `request_fingerprint`, `reason`, `details`; unique `(actor_id, action, incident_id, idempotency_key)` for admin writes | Full lifecycle audit trail and admin write idempotency (same key with different payload returns `409`) |

---

## 4. Admin Incident Queue & Operations API

All routes live under the HL Admin prefix, require authenticated admin credentials (Bearer JWT, Admin Session, or Secret API Key), and respond with `Cache-Control: no-store`:

| Method & Path | Description & Parameters |
| --- | --- |
| `GET /admin/payment-reconciliation/incidents` | Lists incidents and per-status counts. Supports `status` (`open`, a specific status, or `all`), `paymentIntentId`, `cartId`, `limit`, and `offset`. |
| `GET /admin/payment-reconciliation/incidents/:id` | Returns incident details and the full `events` audit timeline. |
| `POST /admin/payment-reconciliation/run` | Triggers an immediate scan and recovery pass. Optional body `{ paymentIntentId?, cartId?, lookbackSeconds?, graceSeconds? }` (manual runs default `graceSeconds: 0`). |
| `POST /admin/payment-reconciliation/incidents/:id/retry-order` | Requires `Idempotency-Key` header and `{ reason }`. Allowed only when `resolution_target != 'refund'` and non-terminal; returns `409` once locked to refund. |
| `POST /admin/payment-reconciliation/incidents/:id/retry-refund` | Requires `Idempotency-Key` header and `{ reason }`. Executes an immediate full refund using the deterministic idempotency key for open `refund_failed` or `manual_review` incidents. |
| `POST /admin/payment-reconciliation/incidents/:id/resolve` | Requires `Idempotency-Key` header and `{ outcome, reference, reason, orderId?, refundId? }`. Manually closes an incident with a traceable external reference (e.g., Stripe Dashboard refund ID). |

---

## 5. Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `STRIPE_RECONCILE_CRON` | `*/1 * * * *` | Cron schedule for the HL background reconciliation job (active only when `CHECKOUT_PAYMENT_MODE=stripe`) |
| `STRIPE_RECONCILE_LOOKBACK_SECONDS` | `86400` | Initial or full-backfill Stripe lookback window in seconds (default 24 hours) |
| `STRIPE_RECONCILE_OVERLAP_SECONDS` | `3600` | Cursor overlap lookback window in seconds to catch delayed async payment methods |
| `STRIPE_RECONCILE_GRACE_SECONDS` | `45` | Grace period in seconds before reconciling brand-new captures |
| `STRIPE_RECONCILE_MAX_ORDER_ATTEMPTS` | `2` | Maximum automatic order-creation retries for transient errors before switching to full refund |
| `STRIPE_RECONCILE_MAX_REFUND_ATTEMPTS` | `6` | Maximum automatic refund retries with backoff (30s → 30m) before escalating to `manual_review` |

---

## 6. Automated & Live Stripe Sandbox Recovery Verification (2026-11-26)

### 6.1 Replay Commands

```powershell
# 1. Unit & fault-injection regression suite (no external database required)
Push-Location commerce
npx tsc --noEmit
node -r ts-node/register --test tests/stripe-reconciliation.test.cjs
npm run build
Pop-Location

# 2. Isolated PostgreSQL 17.9 + Redis 8.10.3 + compiled HL + live Stripe sandbox 3-scenario recovery E2E
node commerce/tests/stripe-reconciliation-sandbox-e2e.cjs
```

### 6.2 Redacted Malaysian Stripe Sandbox Results (Single-Job Build Verification)

Assertions confirmed `src/jobs` in the compiled HL artifact contains only one job (`stripe-payment-reconcile.js`):

| Scenario | Redacted PaymentIntent / Cart | Injected Fault & Intermediate State | Final State & Verification |
| --- | --- | --- | --- |
| 1. Total webhook outage & closed tab | `pi_3Ufz...1Jz2L4` / `cart_01...NK8S6X` | Webhook withheld, `/complete` not called; local `order = 0`, `payment_session = pending` | Reconciler detected payment and recovered `order_created` (`#1`, MYR 33.00), `payment_collection = completed`, Stripe `amount_refunded = 0` |
| 2. Stripe captured, HL order creation fails | `pi_3Ufz...8zxQ72` / `cart_01...2GWD0B` | Stock set to `0` after `succeeded` capture (`3300`); `/complete` failed on insufficient inventory | Real-time hook wrote `payment_reconciliation_refund_locked_at` and issued full refund `re_3Ufz...gZh3Gs` (`3300`) to `refunded`; restoring stock and retrying `/complete` remained blocked with zero orders |
| 3. Order failure + initial refund failure recovery | `pi_3Ufz...BIGlgu` / `cart_01...4AAQPQ` | Out-of-stock order failure + gateway `503` injected on first refund; admin `status=open` listed `refund_failed` (Stripe `amount_refunded = 0`) | After gateway recovery, `/admin/payment-reconciliation/incidents/:id/retry-refund` reused the deterministic idempotency key to issue `re_3Ufz...FZ1v0q` (`3300`); same-key replay returned `200`, altered payload returned `409`, exactly `1` Stripe refund created, `open = 0` |
