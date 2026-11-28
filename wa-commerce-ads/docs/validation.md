> **Language:** **English** | [简体中文](validation.zh-CN.md)

# HL Ads Add-on Validation

## Verified

- Local tests cover raw-body webhook signatures, event deduplication, CAPI delivery retries, banners, ROI reporting, read-only MCP forwarding, and operator approval workflows.
- Simulated CTWA attribution verified that post-activation resolution releases a single conversion for the same event ID with zero duplicate website conversions.
- Isolated Meta test assets verified website CAPI Test Events, website event delivery, Marketing API read-only queries, and an authorized ad set daily-budget update.
- Linux containers with an isolated HTTPS tunnel verified cold startup, Banner CORS, signed webhooks, and admin access controls.

## Pending External Acceptance

- End-to-end live CTWA test ad click, checkout, and same-number WhatsApp activation to verify a single business-messaging conversion in Meta Events Manager.
- Live pause and status readback against an authorized published test Ad object (the approval workflow itself is already verified against a controlled mock stub).

Run `npm ci`, `npm run typecheck`, and `npm test` inside `wa-commerce-ads/` to replay local verification. Tokens, datasets, and ad assets required for live tests are supplied separately by the target deployment environment. [Ads Add-on Guide](../README.md)
