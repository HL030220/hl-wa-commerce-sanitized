> **Language:** **English** | [简体中文](../../stage5/独立复现.md)

# Stage 5 Independent Reproduction

Executed on 2026-11-23 in an isolated local Windows simulation environment: PostgreSQL 17.9 with a fresh data directory on port `25432`, Redis 8.10.3 with an isolated data directory on port `26379`, HL on `19000`, Next.js on `13000`, Stage 3 tests using `19012` and `19020–19022`, and Stage 4 tests using `19040–19044`. All listeners bound to localhost, using mock gateways, a mock classifier, and synthetic data with zero outbound requests to live gateways. Each test created and dropped an isolated PostgreSQL schema.

## Fresh Database & Orders

Following the "Running Natively Without Docker" section of the final README with isolated DB/Redis URLs, random tokens (`>= 32` characters), and custom ports:

```powershell
npm ci --include=dev --prefix commerce
npm run build --prefix commerce
npm ci --include=dev --prefix storefront
npm run build --prefix storefront
# Run db:migrate, seed, and admin user creation in commerce/ per README, then start both services.
node --env-file=<local-test-env-file> whatsapp/tests/commerce-e2e.ts
```

Dependency installs, builds, migrations, seeding, and admin user creation all succeeded, with both the storefront homepage and `/app` returning HTTP `200`. `commerce-e2e.ts` exited `0`: Meta order #1 and Evolution order #2 matched HL Admin IDs, each hit the mock gateway once, and both reached `delivered`; order #3 returned `503` on subscription enqueue and recovered via reconciliation with 1 send; opted-out order #4 triggered 0 sends.

## Channel Switching & Faults

```powershell
# WA_TEST_DATABASE_URL and WA_TEST_REDIS_URL point to isolated local instances.
node whatsapp/tests/stage5-switch-e2e.ts
npm --prefix whatsapp run typecheck
npm --prefix whatsapp test
node --test n8n-workflows/order-lookup.test.cjs
```

`stage5-switch-e2e.ts` exited `0`: a job was queued on Meta, provider switched to Evolution, re-enqueueing the same order returned the original job ID, and a new order created a new job. Workers called the legacy Meta mock gateway and new Evolution mock gateway once each; admin detail HTTP confirmed the legacy job's original provider/account/status, and processing the legacy delivery receipt moved it to `delivered` with zero extra sends. WhatsApp typecheck passed, all 24 WhatsApp tests passed with 0 skipped (concurrency, rate limits, duplicate resends, dropped responses, process crashes, lock expiry, out-of-order receipts), and 3 workflow logic tests passed.

## Secure Order Lookup & Human Handoff

With the workflow imported into isolated n8n 2.48.7, test credentials bound, local mock classifier running, and a live test order in HL:

```powershell
node --env-file=<local-test-env-file> --env-file=<n8n-test-env-file> whatsapp/tests/inbound-e2e.ts
```

Exited `0`, recording 13 mock gateway requests on Meta and 13 on Evolution covering natural-language lookup, phone ownership, wrong/forged numbers, missing/unknown orders, refunds and complaints, classifier/commerce outages, muting, support replies, post-close recovery, and late/prepared AI reply cancellation.

## External Checks

Docker Compose v5.8.0 passed `--profile whatsapp config --quiet` during this Windows-only run; full Linux container empty-volume cold start and live Meta/Evolution handset verification were subsequently executed and recorded in the [Unified Acceptance Ledger](../v1-p0-acceptance-ledger.md).
