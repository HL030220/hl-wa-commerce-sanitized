> **Language:** **English** | [简体中文](<../../v1 P0 验收台账.md>)

# HL v1 P0 Acceptance Ledger

All 14 initial P0 required checks and 3 WhatsApp number-activation checks have passed. The table below summarizes historical acceptance outcomes as a baseline for post-deployment replays.

| Check ID | Outcome |
| --- | --- |
| ENV-01 | Default Docker Compose passed build, migrations, seeding, and test checkout on Linux with fresh empty volumes. |
| LOCAL-01, LOCAL-02 | Local fault-injection regressions, primary workflows, n8n workflow import, and end-to-end integration passed. |
| META-01 to META-05 | Live Meta handset inbound, plain text, opt-in gating, order template, order lookup, and human handoff passed. |
| EVO-01 to EVO-05 | Live Evolution handset pairing, messaging, order confirmation, handoff, connection status webhooks, and opted-out control order passed. |
| SWITCH-01 | Dual-channel provider switching, late receipt correlation on the previous provider, and duplicate-order protection passed. |
| ACT-01 to ACT-03 | Same-number activation, mismatched-number rebinding, and ownership enforcement passed on both channels. |

## Production Verification Checklist

- Replay the complete end-to-end flow using the production domain, payment webhooks, and authorized WhatsApp numbers.
- Verify historical Stripe refunds in production (isolated sandboxes have already verified scheduled reconciliation, order recovery, and full refunds).
- Live CTWA attribution and live ad pausing belong to the optional Ads Add-on acceptance scope. [Ads Add-on Validation](../../wa-commerce-ads/docs/validation.md)

[Stage 5 Acceptance Summary](stage5/acceptance-record.md) · [Independent Reproduction](stage5/independent-reproduction.md)

### 2026-11-28 Public WhatsApp Self-Service & Support Console

- `LOCAL-01`, `META-01`, `META-03`, `META-04`: English greetings and common order queries route through self-service; local regressions across Meta and Evolution cover ownership verification and human escalation. Two-step support console login, permission checks, and chat auto-refresh were verified. The Meta English order-confirmation template was submitted on November 28 and enabled in production after approval on November 29. Handset delivery on a fresh authorized test order is still pending. [Session Evidence](stage5/acceptance-record.md#2026-11-28--whatsapp-english-self-service-and-support-console-re-verification)
