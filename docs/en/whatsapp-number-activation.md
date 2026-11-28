> **Language:** **English** | [简体中文](../WhatsApp号码激活方案.md)

# WhatsApp Number Ownership Activation

## Background & Customer Flow

Checkout normalizes phone numbers and persists a signed opt-in flag, yet a typo in the phone number can still pass format and signature validation. To prove number ownership, buyers open WhatsApp from the order confirmation page (or scan the desktop QR code) and send a prefilled verification message after checkout. Order confirmations and self-service order lookup unlock only after activation.

```mermaid
sequenceDiagram
    actor Buyer
    participant Storefront as Storefront BFF
    participant HL
    participant WhatsApp as WhatsApp Service
    Buyer->>Storefront: Complete checkout with opt-in checked
    Storefront->>HL: Complete cart with X-Cart-Secret; issue activation secret once
    HL-->>Storefront: Return one-time x-wa-activation-secret; BFF sets sf_wa_act cookie
    Storefront->>HL: Issue verification code with X-Order-Activation-Secret
    HL-->>Storefront: Return wa.me link, QR code, and verification code
    Buyer->>WhatsApp: Send prefilled message from buyer's WhatsApp number
    WhatsApp->>HL: Verify webhook signature; submit code and senderE164
    alt Sender matches checkout number
        HL-->>WhatsApp: Verified
        WhatsApp->>WhatsApp: Enqueue order confirmation and chat reply
    else Different number
        HL-->>WhatsApp: Pending buyer rebind confirmation
        WhatsApp-->>Buyer: Prompt buyer to return to order confirmation page
        Storefront->>HL: Poll pending rebind state with X-Order-Activation-Secret
        alt Buyer confirms rebinding
            Buyer->>Storefront: Confirm
            Storefront->>HL: accept=true (with X-Order-Activation-Secret)
            HL->>WhatsApp: Enqueue order confirmation (reconciliation recovers failures)
        else Buyer cancels rebinding
            Buyer->>Storefront: Cancel
            Storefront->>HL: accept=false, then reissue new code
        end
    end
```

| State | Trigger | Next State |
| --- | --- | --- |
| Unactivated (`none`) | Eligible order; storefront POST issues code | `pending` |
| Pending (`pending`) | Valid code sent from checkout number | `verified` |
| Pending (`pending`) | Valid code sent from a different number | `mismatch_pending` |
| Mismatch Pending (`mismatch_pending`) | Original checkout session accepts rebind | `verified` |
| Mismatch Pending (`mismatch_pending`) | Original checkout session cancels rebind | `pending` (invalidates old code; storefront reissues) |
| Expired (`expired`) | Pending or mismatch code older than 24 hours | Storefront POST reissues → `pending` |
| Verified (`verified`) | Same number resends prior code | Stays `verified`; idempotently re-enqueues confirmation under same business key |
| Not Eligible (`not_eligible`) | Opt-in unchecked or invalid checkout signature | Not issued |

`none`, `expired`, and `not_eligible` are computed query responses; the database only stores `pending`, `mismatch_pending`, and `verified`.

## Data & Security Rules

| Order Metadata Key | Contents |
| --- | --- |
| `wa_binding_state` | Binding status (omitted when unactivated) |
| `wa_activation_token_hash` | Hex SHA-256 digest of the canonical 16-character uppercase hyphenless code |
| `wa_activation_expires_at` | ISO timestamp 24 hours after issuance |
| `wa_pending_sender_e164` | Sender number awaiting rebind confirmation |
| `wa_verified_e164` | Verified WhatsApp sender number |
| `wa_verified_at` | UTC ISO timestamp captured immediately before committing binding |
| `wa_browser_secret_hash` | Write-once SHA-256 digest of the browser activation secret generated at order completion |

- Codes encode 10 random bytes into 16 Crockford Base32 characters displayed in four groups of four. Reissuing overwrites the previous digest. Once bound, the old code only allows the same number to retry enqueueing order confirmation and cannot rebind.
- Initial cart completion (`POST /store/carts/:id/complete`) writes `wa_browser_secret_hash` once inside a row-locked transaction and delivers `x-wa-activation-secret` to the Next.js BFF, which encrypts it with `AES-256-GCM` (AAD `"sf_wa_act"`) into a 24-hour `HttpOnly` cookie `sf_wa_act`. Issuance, status polling, and rebind confirmation require both the original `cart_id` and `X-Order-Activation-Secret`; missing or mismatched credentials return `404 { message: "Order not found" }` so leaking `cart_id`, display order number, or `order_id` alone cannot issue or rebind. Activation responses send `Cache-Control: no-store` and mask phone numbers to country code plus last four digits (e.g., `+60 ••• 6789`). Clients cannot write internal activation fields through cart routes, and core order/cart Store APIs strip those fields.
- Checkout signatures always bind the original checkout number, `cart_id`, and opt-in flag. Binding relies strictly on the provider-authenticated E.164 sender number. Issuance, consumption, and rebinding acquire PostgreSQL row locks and merge JSONB metadata.
- Only the code hash is persisted on orders. Signed inbound events temporarily encrypt the code while awaiting workers and strip the encrypted envelope upon completion. The support console displays redacted message text, and neither logs nor n8n receive activation codes. After 5 invalid or expired attempts per conversation within 1 hour, attempt 6 onward is silently rate-limited. Binding and confirmation enqueueing still work during human handoff while chat replies stay muted.

## APIs

| Request | Response |
| --- | --- |
| `GET /store/carts/:id/wa-activation` | `200 { state, orderNumber, maskedCheckoutE164, maskedSenderE164?, maskedVerifiedE164? }`. Returns `{ state: "not_eligible" }` if ineligible, or `404 { message: "Order not found" }` if no unique order matches. |
| `POST /store/carts/:id/wa-activation` | On issuance: `200 { state: "pending", orderNumber, code, waLink, qrDataUrl, expiresAt }`. Returns the GET shape if already verified or awaiting non-expired rebind, or `503 { message: "WhatsApp activation is not available" }` if business E.164 is unconfigured. |
| `POST /store/carts/:id/wa-activation/confirm`, `{ accept: boolean }` | `200 { state: "verified" \| "pending", orderNumber, maskedCheckoutE164, maskedVerifiedE164? }`. Returns `409 { message: "Activation cannot be confirmed" }` if not confirmable, or `400 { message: "Invalid request" }` on bad payload. |
| `POST /internal/commerce/wa-activations/consume`, `{ token, senderE164 }` | Service-token authenticated. Canonical token must be 16 uppercase characters. Known outcomes return `200 { result, orderId?, orderNumber? }` (`verified`, `already_verified`, `mismatch_pending`, `expired`, `invalid`). Bad input returns `400`; auth failure returns `401`. |
| `GET /internal/commerce/orders/:id/wa-confirmation` | Returns `eligible: true` only when opted in, checkout signature is valid, and number is activated; `recipientE164` uses the verified number. |
| `POST /internal/commerce/order-lookups`, `{ orderNumber, senderE164 }` | Matches verified numbers only; returns `404` on mismatch. Success returns `orderNumber`, `orderStatus`, and `fulfillmentStatus`. |
| `GET /internal/commerce/orders/wa-reconcile`, `from`, `before`, `cursorCreatedAt?`, `cursorOrderId?`, `limit?` | Scans `[from, before)` ordered by `(verified_at, id)`; retains `orders[].createdAt` field name carrying the 6-decimal activation timestamp. |
| `POST /internal/order-confirmations`, `{ orderId }` | WhatsApp internal queue entrypoint. Returns `202` on enqueue/dedup hit for activated orders, or `200 skipped` if ineligible. |

Next.js proxies activation endpoints through ID-less routes `/api/order/wa-activation` and `/api/order/wa-activation/confirm` by decrypting `sf_wa_act` and forwarding `X-Order-Activation-Secret`. The confirmation page triggers issuance on mount and polls every 3 seconds for up to 15 minutes while waiting for verification or rebinding. Set `WHATSAPP_BUSINESS_E164` to the active provider's business number.

## Web & Chat Copy

| Web Scenario | Copy |
| --- | --- |
| Prefilled message | `Activate WhatsApp updates for order #N. Code: XXXX-XXXX-XXXX-XXXX` |
| Pending | `Get order updates on WhatsApp`, `Open WhatsApp`, `Your code: XXXX-XXXX-XXXX-XXXX`, `This code expires in 24 hours. Send the prefilled message without editing the code.` |
| QR code | `QR code to open WhatsApp`, `Scan with your phone to open WhatsApp` |
| Expired | `This code has expired.`, `Get a new code` |
| Mismatch pending | `Your WhatsApp number {maskedSender} differs from checkout number {maskedCheckout}. Use this WhatsApp number for order updates?`, `Confirm`, `Cancel` |
| Verified | `WhatsApp updates are on for {masked}. You can now check your order status on WhatsApp.` |
| Request error | `We couldn't set up WhatsApp updates right now. Please refresh the page to try again.` |

| Chat Outcome | Reply |
| --- | --- |
| `verified` | `Your number is confirmed! WhatsApp updates and self-service lookup are now enabled for order #N, and your order confirmation will arrive shortly. You can reply with your order number (e.g. #N) anytime to check its status.` |
| `already_verified` | `Order #N is already linked to this number. No further verification is needed.` |
| `mismatch_pending` | `Verification received. This WhatsApp number differs from the phone number entered at checkout. Please return to the order confirmation page to confirm whether to use this number for updates.` |
| `expired` | `This verification code has expired. Please return to the order confirmation page to refresh and resend.` |
| `invalid` | `This verification code is invalid or has already been used. Please return to the order confirmation page to get a new code.` |
| `error` | `Unable to complete verification right now. Please resend the same message in a moment.` |

## Compatibility & Verification

Legacy orders and pending orders are ineligible for self-service lookup, and opted-in orders enter the confirmation queue only after activation. Reconciliation keeps the `createdAt` response field and cursor parameter names while shifting their semantics to activation time; actual outbound delivery continues following queue channel-selection rules.

| Verification Layer | Covered Scenarios |
| --- | --- |
| HL automated tests | Code encoding, reissuance invalidation, signature & opt-in checks, expiration, concurrent row locks, all consume branches, rebind accept/cancel, sensitive-field stripping, legacy order exclusion, reconciliation cursor & microsecond handling |
| WhatsApp automated tests | Bypassing classifier for codes, muting, rate limiting, sender identity checks, upstream errors, idempotent confirmation enqueueing, inbound code redaction & cleanup |
| Live HL + mock gateways | Checkout, code issuance & signed inbound activation, post-activation lookup, simulated confirmation send/delivery, and opted-out control order |
| Web build & static checks | Next.js production build, English UI copy checks, zero activation codes in logs |

Live handset checks ACT-01, ACT-02, and ACT-03 verify same-number activation, handset delivery, and lookup on Meta and Evolution, plus cross-number rebinding where the bound number succeeds and the old number is rejected. [Unified Acceptance Ledger](v1-p0-acceptance-ledger.md#production-verification-checklist)
