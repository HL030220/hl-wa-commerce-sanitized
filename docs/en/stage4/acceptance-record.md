> **Language:** **English** | [简体中文](../../stage4/验收记录.md)

# Stage 4 Local Acceptance

Executed locally using HL 2.23.0, PostgreSQL 17.9, Redis 8.10.3, and n8n 2.48.7. The workflow was imported via CLI, bound to a Header Auth credential, and published. Both WhatsApp adapters processed authenticated simulated webhooks and delivered outbound HTTP requests to a local mock gateway. n8n ran real webhook and HTTP tool nodes against a reproducible local mock classifier.

## Dual-Channel Test Cases

| Scenario | Local Results Across Meta Cloud API & Evolution API |
| --- | --- |
| Natural-language order lookup | Verified sender number matched order ownership and returned order status plus fulfillment status; duplicate webhooks persisted only one inbound record. |
| Wrong number & forged phone in body | Another number querying the order, or embedding the real owner's phone in message text, was verified strictly against the gateway sender number; both received the same generic handoff reply. |
| Missing order number & unknown order | Missing number prompted for an order number without calling HL; unknown order returned the same generic handoff reply. |
| Refunds, complaints & service outages | Refunds and complaints triggered rule-based handoff; HTTP `503` from either the mock classifier or HL escalated to the handoff queue. |
| Muting & Redis cache rebuild | Messages during handoff were persisted with zero workflow or gateway calls; deleting the Redis mute key still kept the conversation muted from PostgreSQL and rebuilt the cache. |
| In-flight workflow & outbound attempts | Opening and closing handoff while a workflow request was paused invalidated the old task token and discarded the late result. Pausing an attempt at `prepared` and opening handoff marked both job and attempt `canceled`, with zero gateway calls after closing handoff. |
| Support reply & recovery | Operators inspected the queue and sent exactly one reply on the original provider; replaying the same `Idempotency-Key` reused the job while mutating the payload returned `409`. Closing recorded an audit entry and restored self-service lookup for subsequent messages. |
| Private API authorization | n8n rejected requests without Header Auth; support endpoints enforced operator permissions; the workflow webhook token could not call the lookup tool; extra identity fields were rejected, each task could query only one order number, and handoff invalidated stale task tokens. |

Each channel recorded 13 mock gateway HTTP requests covering standard replies, handoff confirmations, and one support-agent reply. Evidence comes from assertions and output of [inbound-e2e.ts](../../../whatsapp/tests/inbound-e2e.ts), with phone numbers, credentials, and message IDs redacted.

## Replay Instructions

1. Start local HL, PostgreSQL, and Redis with a completed storefront test order carrying a checkout phone number. Export `WA_TEST_DATABASE_URL`, `WA_TEST_REDIS_URL`, `WA_INTERNAL_TOKEN`, `COMMERCE_INTERNAL_TOKEN`, `WA_TEST_ORDER_NUMBER`, and `WA_TEST_OWNER_E164` (HL defaults to `http://127.0.0.1:19000`, overridable via `WA_TEST_COMMERCE_URL`).
2. Start `node n8n-workflows/mock-classifier.cjs`. Import [order-lookup.json](../../../n8n-workflows/order-lookup.json) into local n8n 2.48.7, point the classifier node to `http://127.0.0.1:19043/v1/chat/completions` and the lookup tool node to `http://127.0.0.1:19042/internal/ai/order-lookups`, bind the test token, and publish. Set `WA_TEST_N8N_URL` and `WA_TEST_N8N_TOKEN` accordingly.
3. Run `node whatsapp/tests/inbound-e2e.ts` from the repository root (binds local ports `19040`, `19041`, `19042` and creates/drops an isolated PostgreSQL schema). Run `npm --prefix whatsapp run typecheck`, `npm --prefix whatsapp test`, and `node --test n8n-workflows/order-lookup.test.cjs` to re-verify types, queue regressions, and workflow logic.

## External Verification Notes

Live handset verification for natural-language lookup, phone mismatch/forgery blocking, handoff muting, support replies, and recovery on both Meta and Evolution requires public HTTPS Meta webhooks, a paired private Evolution instance, authorized test handsets, and a live classification service, recorded separately in Stage 5 with redacted session evidence, provider receipts, and handset confirmation.
