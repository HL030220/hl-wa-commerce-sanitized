> **Language:** **English** | [简体中文](../../stage3/验收记录.md)

# Stage 3 Local Simulation Acceptance

Executed on 2026-11-23 on local Windows using PostgreSQL 17.9, Redis 8.10.3, HL 2.23.0, and Next.js 16.4.6. The real Meta and Evolution adapters sent HTTP requests to a local mock gateway. Call counts reflect actual requests received by the mock gateway, and statuses come from PostgreSQL. Internal order IDs, phone numbers, and service credentials are omitted.

## Storefront to Simulated Delivery

After configuring the test database, Redis, internal service tokens, and admin test credentials, `node whatsapp/tests/commerce-e2e.ts` ran from the repository root and exited `0`. Each order completed test payment via the Next.js Store API and was verified via the HL Admin API. The same process switched providers and submitted authenticated simulated receipts through each webhook entrypoint.

| Scenario | Storefront Order | Admin Order | Actual Gateway Calls | Result |
| --- | --- | --- | ---: | --- |
| Meta template | #2 | #2, MYR | 1 | Template included #2; correlated receipt reached `delivered` |
| Evolution copy | #3 | #3, MYR | 1 | Message included #3; correlated receipt reached `delivered` |
| Evolution missed-order reconcile | #4 | #4, MYR | 1 | Enqueue request returned `503`; reconciliation recovered order after restart with #4 and reached `delivered` |
| Opted-out order | #5 | Completed test order | 0 | Event returned `200 skipped`; zero delivery jobs created |

The persisted state history for the first three orders was `pending → sending → prepared → dispatching → accepted → delivered` (`prepared` and `dispatching` are attempt stages recorded alongside logs).

## Delivery Faults

With `WA_TEST_DATABASE_URL` and `WA_TEST_REDIS_URL` set, `npm --prefix whatsapp test` passed 24 tests with 0 failures and 0 skipped. The table below summarizes actual gateway call counts and persisted states from [queue-integration.test.ts](../../../whatsapp/tests/queue-integration.test.ts) (routine claim steps omitted):

| Fault Scenario | Actual Gateway Calls | Persisted States & Verified Behavior |
| --- | ---: | --- |
| 12 concurrent duplicate events + 12 concurrent workers | 1 | `pending → accepted`. HTTP enqueue returned the same job ID and matched the same business key across provider switch. |
| Deterministic rate limit exhausting retries, followed by concurrent resends | 5 | `pending → retry_wait → retry_wait → retry_wait → failed → pending → accepted`. First 4 calls hit rate limits; 5th was the single resend; 8 identical idempotency keys returned the same result. |
| Evolution drops response after accepting request | 1 | `pending → unknown → accepted`. Resolving without evidence or resending returned `409`; resolving with gateway evidence transitioned to `accepted` with total calls still 1. |
| Child worker crashes at `prepared` | 1 | `pending → sending → prepared → pending → sending → prepared → dispatching → accepted`. Lock/lease expired, job requeued, single request sent on recovery. |
| Child worker crashes after committing `dispatching` and before sending | 1 | `pending → unknown → failed → pending → accepted`. Entered `unknown` with 0 calls; after resolving `not_sent`, concurrent resends sent exactly 1 call. |
| Child worker crashes after gateway acceptance and before local write-back | 1 | `pending → sending → prepared → dispatching → unknown`. Remained pending manual verification after lease expiry with zero automatic resend. |
| Meta early, duplicate, and out-of-order receipts | 1 | `pending → sending → prepared → dispatching → delivered`. Matched delivery via attempt ID before gateway response persistence; late `sent` preserved `delivered`. |
| Evolution early delivery receipt | 1 | Stored as `awaiting_match`; once send response persisted the provider message ID, correlation promoted `accepted` to `delivered`. |
| Late delivery from a historical attempt | 1 | `pending → accepted → failed → pending → delivered`. Queued resend did not hit the gateway. |

Redis lock-expiry tests also verified that releasing an expired token never deletes a new owner's lock. Reconciliation pagination tests injected a mid-page failure across 51 simulated orders sharing the exact same microsecond, verifying cursor preservation, job ID reuse on replay, and complete two-page catch-up by timestamp and order ID.

## Additional Checks

- `npm --prefix commerce run build` passed; `node -r ts-node/register --test tests/wa-confirmation.test.cjs` passed 4 tests.
- `npm --prefix whatsapp run db:migrate` and `npm --prefix whatsapp run typecheck` passed.
- `docker compose --profile whatsapp config --quiet` passed (Compose cold start recorded separately in Stage 5).
- Live handset receipt for Meta and Evolution was subsequently verified in Stage 5.
