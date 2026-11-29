> **Language:** **English** | [简体中文](../../开发进度.md)

# HL Development Progress

## v1 P0

Core storefront, test checkout, WhatsApp notifications, phone-number ownership activation, secure order lookup, and human handoff are complete. Linux empty-volume cold startup, live handset flows for Meta and Evolution, delivery-failure recovery, and dual-channel switching all have recorded acceptance evidence. [Unified Acceptance Ledger](v1-p0-acceptance-ledger.md)

Stripe sandbox verification passed for FPX and GrabPay redirects as well as scheduled payment reconciliation for missing-order recovery and full refunds. The redesigned storefront passed desktop and mobile simulation regressions, and the live catalog was verified. [Acceptance Summary](stage5/acceptance-record.md)

## Optional Ads Add-on

Attribution capture, signed webhooks, storefront banners, ROI reporting, and operator approval controls are implemented. Live CTWA ad clicks and live Ad pause execution remain pending authorized test ad assets. [Ads Add-on Validation](../../wa-commerce-ads/docs/validation.md)

## HL Branding

The storefront, admin console, and user-facing documentation uniformly adopt the **HL** brand. Third-party dependency packages and upstream runtime entrypoints retain their upstream names.

## Replay Entrypoints

Start with the local checks in [Startup & Troubleshooting](stage5/startup-and-troubleshooting.md), then select the acceptance suite matching your active payment and messaging channels. Use isolated test data and server-side configuration when replaying before public release.

## 2026-11-28 · WhatsApp English Self-Service & Standalone Support Login

- **Completed items**: Common English greetings return a welcome reply guiding customers to check an order or request a human agent. Common English order-status queries verify order ownership against the authenticated sender number and prompt when the order number is omitted. The support console uses independent operator credentials (username + password) followed by verification of the existing operator token, while HL Admin keeps its own admin email/password login. The support console expands the chat pane and auto-refreshes every 4 seconds while preserving unsent drafts and scroll position when reviewing history.
- **Acceptance evidence**: Dual-channel local regressions cover English greetings, order lookup, phone mismatches, and human handoff. Support console regressions cover two-step login, permissions, logout, and in-browser auto-refresh. Deployment checks confirm unauthenticated browsers reach each login page while admin APIs reject anonymous access. [Verification Details](stage5/acceptance-record.md#2026-11-28--whatsapp-english-self-service-and-support-console-re-verification)
- **Pending items**: The Meta English utility template `hl_order_confirmation_en` (`en_US`) was submitted on November 28 with status `PENDING`. It was approved and enabled in production on November 29. Live handset re-verification of English greetings, order lookup, and support console inbound refresh remains pending.
- **Next step**: Once the template is approved, update the target environment's template name and language and verify live handset delivery with a new authorized test order.
