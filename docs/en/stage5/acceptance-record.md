> **Language:** **English** | [简体中文](../../stage5/验收记录.md)

# Stage 5 Acceptance Record

## Local P0 & Channel Switching

Default Docker Compose completed builds, database migrations, demo seeding, and checkout verification for all three applications on Linux with empty volumes. Storefront and HL Admin displayed the identical demo order. Simulated channels verified opt-in gating, concurrent deduplication, missed-order reconciliation, rate-limit retries, `unknown` resolution, human handoff, and recovery. [Independent Reproduction](independent-reproduction.md) · [Local Simulation Fault Results](../stage3/acceptance-record.md#delivery-faults) · [Order Lookup & Handoff](../stage4/acceptance-record.md)

## Live Handset and Container Verification

Historical live handset acceptance on Meta and Evolution verified opted-in order confirmations, opted-out control orders, number activation, order-lookup ownership checks, support replies, and provider switching. After switching, legacy jobs kept correlating receipts on the previous provider while new jobs routed to the active provider, preserving duplicate-order protection. After deploying to a new domain or live channels, replay verification per [README](../../../README.md).

## Stripe Scheduled Reconciliation

In an isolated sandbox, the scheduled job completed missing orders for paid valid carts and issued full refunds for non-fulfillable cases. FPX and GrabPay payment redirects were also verified on fresh carts. Production environments should separately confirm live webhooks and historical refund records. [Stripe Payment Reconciliation](../stripe-payment-reconciliation.md)

## Fault Replays

Configure isolated PostgreSQL and Redis test URLs and run `npm --prefix whatsapp test` to verify concurrency deduplication, rate limiting, dropped responses, worker crashes, out-of-order receipts, and resends. Always verify provider records for `unknown` jobs before acting per [Resend & Resolution Steps](resend-and-resolution.md).

[Unified Acceptance Ledger](../v1-p0-acceptance-ledger.md) · [Stage 1 Storefront Confirmation Screenshot](../../stage1/商城确认.png) · [Stage 1 DB Verification](../stage1/database-verification.txt)

## 2026-11-28 · WhatsApp English Self-Service and Support Console Re-Verification

- **Self-service lookup**: Both Meta and Evolution covered English greetings, missing-order prompts, direct order lookup, bare order-number follow-ups, ownership verification, explicit human escalation, and handoff muting. Common greetings and English order queries continue working natively even without an active classifier service.
- **Accounts & permissions**: `npm --prefix whatsapp test` passed 53 tests with 0 skipped against isolated PostgreSQL and Redis, alongside WhatsApp typecheck and 4 n8n workflow logic tests—covering operator password auth, one-time challenges, legacy operator tokens, full sessions, permission enforcement, and logout. Deployment verification confirmed separate login pages for support and commerce admin with anonymous API requests rejected.
- **Chat pane & auto-refresh**: Desktop and mobile browser simulations verified the updated chat layout, 4-second polling, draft preservation, history scroll-position retention, and manual refresh jump-to-latest. Live handset inbound refresh remains queued for production verification.
- **Order-confirmation template**: Meta English utility template `hl_order_confirmation_en` (`en_US`) accepts a single order-number body parameter. Meta approved it on November 29. Production now uses the approved template, and the live container passed a simulated send. Meta delivery receipts and handset delivery on a fresh authorized test order are still pending.
