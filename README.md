> **Language:** **English** | [简体中文](README.zh-CN.md)

# HL · WhatsApp Commerce Demo

Stage 1 delivers the Malaysian storefront, test checkout, and HL Admin. The HL commerce service reuses an open-source commerce framework for products, inventory, carts, shipping, system payment, and order workflows. This project implements the Next.js storefront UI, MYR seed data, and checkout validation and persistence for phone numbers and WhatsApp order-notification opt-in. Stage 2 adds Meta Cloud API and Evolution API adapters with persistent webhooks. Stage 3 connects storefront order events, missed-order reconciliation, and order-confirmation delivery to a durable queue with query, resolution, and resend APIs. Stage 4 implements secure order lookup, human handoff, and support-agent operations.

## Delivery & Acceptance Guide

- [Fresh-Database Startup, Configuration, Channel Switching & Troubleshooting](docs/en/stage5/startup-and-troubleshooting.md)
- [Failed & Unknown Delivery Resolution and Resend Steps](docs/en/stage5/resend-and-resolution.md)
- [Two-Minute Demo Script](docs/en/stage5/two-minute-demo-script.md)
- [v1 P0 Acceptance Ledger](docs/en/v1-p0-acceptance-ledger.md) · [Stage 5 Acceptance Record & Fault Replays](docs/en/stage5/acceptance-record.md) · [Independent Reproduction Record](docs/en/stage5/independent-reproduction.md) · [Development Progress](docs/en/development-progress.md)

See the acceptance ledger for the current Stage 5 status. Full natural-language order lookup and live channels require configuring n8n, a classification service, and a WhatsApp gateway separately.

## Public Deployment

Deploy from a pinned commit of this repository. Docker Compose binds application ports to host loopback by default. On a Linux host, place an HTTPS reverse proxy in front of the storefront and only the active provider webhooks, keeping all other ports on loopback or a private network. [Docker Compose in production](https://docs.docker.com/compose/how-tos/production/)

| Entrypoint | Deployment Configuration |
| --- | --- |
| Storefront | Proxy the storefront domain to local port `3000`, set `HL_LOCAL_HTTP=false`, and update `STORE_CORS`, `ADMIN_CORS`, and `AUTH_CORS` to match the real HTTPS origins. The reverse proxy should overwrite forwarded protocol and host headers. |
| Stripe | Expose `/hooks/payment/stripe_stripe` to local port `9000` only when Stripe is enabled. |
| Meta | Expose `/webhooks/whatsapp/meta` to local port `9010` only when Meta is enabled, preserving the raw request body bytes. |
| Telegram (Optional) | Expose `POST /webhooks/telegram` to local port `9013` only when the optional Telegram channel is enabled; leave unexposed when disabled. |
| Admin & Infrastructure | Access HL Admin, the HL Support Console, Evolution webhooks, n8n, PostgreSQL, and Redis over localhost, a private network, or access-controlled entrypoints. |

Derive server-specific configuration from `.env.example` and inject production secrets through the server environment or a secret manager. Verify checkout, webhooks, reconciliation, and notifications first with a Stripe sandbox and authorized test numbers. The default startup script runs the demo seed; adjust the seed data and deployment workflow for real products, shipping, and live payments before taking real orders.

## Local Startup

When upgrading an existing deployment, update external settings to `HL_LOCAL_HTTP`, `HL_BACKEND_URL`, and `HL_PUBLISHABLE_KEY` with their existing values, then rebuild and restart the storefront and commerce services. Because the admin entrypoint `index.html` is loaded into memory at startup, replacing static files inside a running container has no effect—you must rebuild or restart the `commerce` container to serve new assets. For routine restarts or UI-only updates on an existing production database, set `HL_RUN_MIGRATIONS=false` and `HL_RUN_SEED=false` in `.env` to avoid re-running migrations and demo seeding on every boot; run them explicitly as one-off commands when schema or seed changes are required. When demo seeding is enabled on startup, it also updates the framework's default store name.

Ensure you have Docker and Docker Compose capable of running Linux containers. Generate a local `.env` file from the repository root with PowerShell 7, and keep it across restarts so the database password and checkout signing secret remain consistent.

```powershell
if (-not (Test-Path .env)) {
    $localConfig = Get-Content -Raw .env.example
    foreach ($name in 'POSTGRES_PASSWORD', 'JWT_SECRET', 'COOKIE_SECRET', 'STOREFRONT_SESSION_SECRET', 'CHECKOUT_SIGNING_SECRET') {
        $secret = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
        $localConfig = $localConfig -replace "(?m)^$name=\r?$", "$name=$secret"
    }
    Set-Content -LiteralPath .env -Value $localConfig -Encoding utf8
}
docker compose up --build -d --wait
```

Create an admin account once per new database, replacing the placeholder password with your own local password.

```powershell
docker compose exec commerce npm --prefix /app run hl -- --built user -e admin@example.test -p '<replace-with-local-admin-password>'
```

Open the [Storefront](http://localhost:3000) and [HL Admin](http://localhost:9000/app) in a browser. Database migrations and demo seeding run automatically on first start. Next.js calls the Store API over the internal address, and the seed writes the publishable key to a shared volume. Inspect startup issues with `docker compose ps` and `docker compose logs commerce storefront`. Stop local services with `docker compose down`; data persists in Compose named volumes.

### Running Natively Without Docker

You can also run the applications directly against existing PostgreSQL and Redis instances. In the HL PowerShell session, set `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `COOKIE_SECRET`, and `CHECKOUT_SIGNING_SECRET` (at least 32 characters) using a dedicated empty database. Run the following commands from the repository root:

```powershell
$env:STOREFRONT_KEY_FILE = Join-Path ([System.IO.Path]::GetTempPath()) 'wa-commerce-demo-key'
$env:HL_LOCAL_HTTP = 'true'
$env:ADMIN_CORS = 'http://localhost:9000,http://127.0.0.1:9000'
$env:AUTH_CORS = $env:ADMIN_CORS
Set-Location commerce
npm ci --include=dev
npm run build
$env:NODE_ENV = 'production'
npm run hl -- --built db:migrate
npm run hl -- --built seed
npm run hl -- --built user -e admin@example.test -p '<replace-with-local-admin-password>'
npm run hl -- --built start --host 127.0.0.1
```

In a second PowerShell session from the repository root, start the storefront. Set `STOREFRONT_SESSION_SECRET` (at least 32 characters; falls back to `COOKIE_SECRET` of length `>= 32` if omitted) and `HL_LOCAL_HTTP`:

```powershell
$env:STOREFRONT_KEY_FILE = Join-Path ([System.IO.Path]::GetTempPath()) 'wa-commerce-demo-key'
$env:HL_BACKEND_URL = 'http://127.0.0.1:9000'
$env:HL_LOCAL_HTTP = 'true'
$env:STOREFRONT_SESSION_SECRET = '<replace-with-random-secret-at-least-32-chars>'
Set-Location storefront
npm ci --include=dev
npm run build
node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3000
```

## Stage 1 Acceptance

1. Add any product in the storefront and proceed to the cart and checkout. Enter a Malaysian shipping address and local test phone number `012-345 6789`, opt in to WhatsApp order updates, and submit the demo test payment.
2. Note the order number on the confirmation page, then open the matching order under **Orders** in HL Admin to verify the order number and MYR total.
3. Query PostgreSQL for the same `display_id` (replace `1` with your actual order number) to confirm E.164 normalization and the boolean opt-in value:

```powershell
docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

```sql
SELECT display_id,
       currency_code,
       metadata->>'checkout_phone_e164' = '+60123456789' AS phone_is_e164,
       metadata->'whatsapp_opt_in' AS whatsapp_opt_in
FROM "order"
WHERE display_id = 1 AND deleted_at IS NULL;
```

Local demo orders use the system test payment provider with no third-party payment credentials required. Orders placed without checking opt-in still succeed with JSON boolean `whatsapp_opt_in = false`. Stage 1 acceptance covers persistence of these order fields.

### Malaysian Online Payments

The default `CHECKOUT_PAYMENT_MODE=demo` is intended for local demos and P0 regression testing. To validate online payments in an isolated environment, set `CHECKOUT_PAYMENT_MODE=stripe` and configure `STRIPE_API_KEY`, `STRIPE_PUBLISHABLE_KEY`, and `STRIPE_WEBHOOK_SECRET` from the same Malaysian Stripe merchant account (starting with test keys). The startup seed switches the Malaysia region to Stripe on both fresh and existing databases; for standalone deployments, run `npm run seed` after loading the configuration.

1. Confirm that FPX and GrabPay are enabled in the Stripe Dashboard. Checkout creates an MYR payment session offering FPX, credit/debit cards, and GrabPay.
2. Forward Stripe events over public HTTPS to HL's `/hooks/payment/stripe_stripe`, subscribe to `payment_intent.succeeded`, and place the endpoint signing secret in `STRIPE_WEBHOOK_SECRET`. For local sandboxes, use Stripe CLI forwarding (Compose binds port `9000` to localhost by default).
3. Test all three payment methods in sandbox mode—including failed retries, redirect returns, and buyers closing the browser after payment without returning to the storefront. Verify the Stripe payment status, HL order number, payment state, and authorized WhatsApp order confirmation. Switch to live keys and the live webhook signing secret before production launch.
4. **Continuous Reconciliation & Incident Recovery Loop**: When `CHECKOUT_PAYMENT_MODE=stripe`, the HL scheduled job (default every minute via `STRIPE_RECONCILE_CRON=*/1 * * * *`) and real-time checkout completion hook track every "paid on Stripe, missing order in HL" transaction in `stripe_payment_incidents`: when webhooks drop while the session is still valid, reconciliation completes the order to `order_created`; on insufficient inventory, checkout validation failure, duplicate charges, or prior refund compensation attempts, the incident is locked one-way onto the refund track, executing full refunds with deterministic idempotency keys and backoff retries until `refunded`, or escalating to `manual_review` after max retries for authenticated admins via `/admin/payment-reconciliation/*`. See [Stripe Payment Reconciliation & Exception Handling](docs/en/stripe-payment-reconciliation.md).

[FPX](https://docs.stripe.com/payments/fpx) · [GrabPay](https://docs.stripe.com/payments/grabpay) · [Stripe Payment Reconciliation & Exception Handling](docs/en/stripe-payment-reconciliation.md)

## Optional Add-on: Telegram Omnichannel AI Support

> **Disabled by default (Optional)**: `TELEGRAM_BOT_TOKEN` and `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME` are left blank by default. When blank, the system **automatically and silently disables Telegram** (logs `Telegram channel: disabled` on startup, skips the Telegram webhook listener, hides the storefront floating widget, omits Telegram from checkout and the order confirmation page, hides the support console channel selector, and ignores any leftover `TELEGRAM_WEBHOOK_SECRET`), running purely in **Commerce + WhatsApp** mode.

Because Meta WhatsApp Cloud API test numbers limit recipient allowlists to 5 numbers, this optional add-on provides a zero-allowlist Telegram Bot channel plugged into the exact same PostgreSQL inbound deduplication, conversation-version locking, AI + local hybrid RAG engine, durable delivery queue, and `HL Support Console` used by Meta Cloud API and Evolution API.

```mermaid
flowchart LR
    WA[Meta Cloud / Evolution] --> In[Authenticated Inbound & Dedup]
    TG["Telegram Bot (Optional)"] -.-> In
    In --> Core[Conversation State & AI Orchestrator]
    Core --> Knowledge[Local English RAG Knowledge Base]
    Core --> HL[HL Live Catalog, Cart Claim & Secure Lookup]
    Core --> Console[HL Support Console]
    Core --> Queue[Durable Delivery Queue]
    Console --> Queue
    Queue --> WA
    Queue -.-> TG
```

| Environment variable | Runtime value & optional behavior |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Optional Telegram Bot API token (legacy alias `WA_TELEGRAM_BOT_TOKEN`). Leave blank to silently disable the Telegram listener and activation endpoint; `WA_PROVIDER` continues selecting the active WhatsApp channel (`meta_cloud` or `evolution`). |
| `TELEGRAM_WEBHOOK_SECRET` | `secret_token` registered with Telegram `setWebhook` (legacy alias `WA_TELEGRAM_WEBHOOK_SECRET`), verified in constant time against `X-Telegram-Bot-Api-Secret-Token`. |
| `WA_TELEGRAM_WEBHOOK_HOST`, `WA_TELEGRAM_WEBHOOK_PORT` | Defaults to `127.0.0.1:9013` natively; inside Compose binds `0.0.0.0:9013` while publishing only to host loopback. |
| `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME` | Optional bot username without `@` (legacy alias `TG_BOT_USERNAME`), read at runtime by the storefront. Leaving it blank or omitting the backend token hides both the floating widget and the confirmation-page Telegram option. |
| `TG_WIDGET_SUBTEXT` | Optional single-line micro-label (max 36 chars) below the floating button; blank by default. Recreate the container to apply changes without rebuilding the image. |
| `HL_STOREFRONT_URL` | Browser-reachable storefront origin (default `http://localhost:3000`) used to build single-use prefilled shopping bag claim links. |
| `GEMINI_API_KEY` | Optional Google Gemini API key (compatible with `AI_API_KEY` / `AI_BASE_URL`). When set, defaults to `gemini-3.5-flash-lite` and `gemini-embedding-2` for hybrid RAG embeddings, reranking, and grounded reply composition; leave blank for 100% offline deterministic + BM25 execution. |
| `GEMINI_MODEL`, `GEMINI_EMBEDDING_MODEL` | Optional model overrides (compatible with `AI_MODEL`, `AI_EMBEDDING_MODEL`). External AI timeouts or errors degrade seamlessly to local retrieval. |

To enable, create a bot via `@BotFather`, populate the variables above, proxy public HTTPS `POST /webhooks/telegram` to local port `9013`, and call Telegram `setWebhook` with the matching `secret_token` and `allowed_updates: ["message"]`. To unplug Telegram at any time, clear `TELEGRAM_BOT_TOKEN` and `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME` and recreate the services (historical Telegram handoffs remain viewable, annotatable, and closable in the console, while `Send reply` safely returns `409 Telegram channel is currently disabled` without enqueueing dead jobs).

1. **Floating Concierge & Dual-Channel Confirmation**: When enabled, the storefront displays an English concierge card with an inline SVG QR code and context-aware deep links (`storefront`, `prod_<handle>`, `ord_<orderNumber>`). When notifications are opted in at checkout, the confirmation page offers both **WhatsApp** and **Telegram** buttons and desktop QR codes so buyers can choose their preferred app (omitted entirely when notifications are not opted in).
2. **Pre-Sales, Local RAG & Single-Use Cart Claim**: Includes an English Markdown knowledge base (`whatsapp/knowledge/*.md`) covering Malaysian shipping, returns/refunds, and brewing guides for all 12 products; queries live HL prices and stock (recommending in-stock category alternatives when out of stock), recognizes English/Chinese/Malay quantity words (e.g., `buy two ipoh white coffee`), and issues 30-minute single-use `/cart/claim?token=...` links that mint an encrypted `HttpOnly` `sf_cart` cookie without exposing raw `cart_id`.
3. **Three-Tier Secure Order Lookup & AI Eval Suite**: Supports the read-only public sample order `#DEMO101`, direct lookup on bound chats, and unbound verification via checkout email, full phone number, or last 4 digits (auto-escalating with a structured English Internal Note after `WA_ORDER_MISS_THRESHOLD` misses). Run the evaluation suite below to verify pre-sales, RAG grounding, multilingual boundaries, order authorization, and Prompt Injection guardrails (38/38 passing):

```powershell
npm --prefix whatsapp run eval:ai
npm --prefix whatsapp run eval:ai -- --mock-model
npm --prefix whatsapp run eval:ai -- --external
```

[Local Eval Report (中文)](docs/ai-eval-report.md) · [Mock-Model Eval Report (中文)](docs/ai-eval-report-mock-model.md)

## Optional Add-on: Ads & Attribution

Advertising attribution is disabled by default, and ads service failures are isolated from the storefront. To enable it, deploy the `wa-commerce-ads/` directory in this repository, set `STOREFRONT_ORIGIN` to the storefront's HTTPS origin, and generate an independent shared webhook secret. [Ads Add-on Guide](wa-commerce-ads/README.md)

| Environment variable | Runtime value |
| --- | --- |
| `ADS_WEBHOOK_URL` | Ads service `/webhooks/orders` URL reachable from Commerce. Its presence enables storefront attribution and Meta referral capture in WhatsApp. |
| `ADS_WEBHOOK_SECRET` | Shared webhook secret. Commerce sends `X-Ads-Webhook-Secret` and `X-Ads-Signature` when configured. |
| `NEXT_PUBLIC_ADS_API_URL` | Browser-reachable `/api/banners` URL. Leave it empty when building the image and inject it when running the storefront container. The server reads it at runtime. The homepage requests `placement=home_top` and expects `image_url`, `alt`, and optional `link_url`, or HTTP `204` for an empty placement. |

Set the variables in the root `.env` and recreate Commerce and the storefront. Recreate the `whatsapp` service too if the profile is enabled. For native deployments, set the webhook URL and secret in Commerce, the webhook URL and Banner API URL in the storefront, and the webhook URL in WhatsApp. Use the same `WA_PROVIDER` setting in Commerce and WhatsApp. To unplug the service, clear the three advertising values and restart the same processes.

Attribution uses the **storefront-side last click**. The browser session keeps the latest visit with attribution parameters. The first millisecond timestamp for the current `fbclid` is reused on repeat visits with that ID. Orders persist the attribution in `metadata.attribution`. `total` is in the order currency's major unit and `items_count` sums line quantities. The optional phone hash uses SHA-256 of the E.164 digits, encoded as lowercase hex. Plaintext phone, email and address fields are excluded from the payload.

Website events optionally carry `order.client_user_agent`. The storefront server reads the checkout request header, removes non-printable characters and limits the value to 512 ASCII characters. Meta Cloud API advertising referrals come from signed inbound messages for the same account and sender as the verified activation. Commerce adds `ctwa_clid` and `source_id` to order attribution and uses the verified WhatsApp phone hash for that Purchase. Meta activation can resolve the initial `order.ctwa_status: "pending"` to `"resolved"` under the same event ID. Update the ads receiver before deploying this version of Commerce so it can validate the additional v1 fields.

```json
{
  "schema_version": 1,
  "event": "order.placed",
  "event_id": "order.placed:order_example",
  "timestamp": "2026-11-27T00:00:00.000Z",
  "order": {
    "id": "order_example",
    "display_id": 1024,
    "currency_code": "myr",
    "total": 33,
    "items_count": 2,
    "client_user_agent": "ExampleBrowser/1.0",
    "attribution": {"utm_source":"meta","utm_campaign":"cny","fbclid":"example","fbclid_ts":"1795737600000"}
  },
  "customer": {"phone_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
}
```

`X-Ads-Signature` uses `t=<Unix seconds>,v1=<lowercase HMAC-SHA256 hex>`. The HMAC key is the shared secret and its input is `t + "." + rawBody`, using the exact serialized body sent over HTTP. The receiver can deduplicate by `event_id`.

Commerce logs a warning on delivery failure and continues order processing. The webhook times out after three seconds and is attempted once. The Banner API times out after 1.5 seconds, at which point the placement stays hidden. Tests cover disabled configuration, payload privacy and signatures, and independent WhatsApp processing during HTTP errors and timeouts. [Commerce tests](commerce/tests/order-placed-ads.test.cjs) · [Storefront tests](storefront/tests/bff-security.test.mts) · [Order and WhatsApp smoke test](whatsapp/tests/commerce-e2e.ts)

## Storefront BFF & Store API Contract

Browsers only call same-origin, ID-less semantic routes on Next.js (`/api/*`) and never store or transmit `cart_id`, `payment_collection_id`, or `order_id`. The BFF derives independent keys via HKDF-SHA256 from `STOREFRONT_SESSION_SECRET` (falling back to `COOKIE_SECRET` of length `>= 32` when unset), manages `HttpOnly; SameSite=Lax; Path=/api` cookies `sf_cart` and `sf_wa_act` with `AES-256-GCM` (binding the cookie name as AAD), and enforces same-origin and JSON `Content-Type` guards on all mutating routes. Over the private network, the HL Store API checks both `x-publishable-api-key` and per-cart `X-Cart-Secret` (`X-Order-Activation-Secret` for activation routes), stripping recipient PII while retaining metadata and `payment_sessions.data`.

| Stage | BFF Route | Internal HL Path & Credentials |
| --- | --- | --- |
| Catalog | `GET /api/catalog` | Resolves the Malaysia MYR region server-side, then requests `GET /store/products?region_id=…&fields=+variants.calculated_price` |
| Payment Config | `GET /api/checkout/config` | `GET /store/checkout-payment` |
| Cart | `GET /api/cart`, `POST /api/cart/items`, `PATCH/DELETE /api/cart/items/[itemId]` | First add-to-cart calls `POST /store/carts`, reads `x-cart-secret`, and sets `sf_cart`; subsequent requests send `X-Cart-Secret` to `/store/carts/:id*` and return only a sanitized `PublicCartDTO` |
| Checkout Details & Shipping | `POST /api/checkout/details` | Sends `X-Cart-Secret` to `POST /store/carts/:id/checkout-details` and `GET /store/shipping-options?cart_id=…` |
| Payment Session | `POST /api/checkout/payment-session` | Sends `X-Cart-Secret` to attach the shipping method, ensure a payment collection, and create a `pp_system_default` or `pp_stripe_stripe` session (Stripe mode returns a single-use `clientSecret`) |
| Complete Order | `POST /api/checkout/complete` | Sends `X-Cart-Secret` to `POST /store/carts/:id/complete`; initial completion locks `wa_browser_secret_hash`, rotates `x-wa-activation-secret` into the `sf_wa_act` cookie, and clears `sf_cart` |
| Number Activation | `GET/POST /api/order/wa-activation`, `POST /api/order/wa-activation/confirm` | Uses `sf_wa_act` with `X-Order-Activation-Secret` to proxy `/store/carts/:id/wa-activation*` |
| Optional Telegram Config, Activation & Cart Claim | `GET /api/support-config`, `POST /api/order/telegram-activation`, `POST /api/cart/claim` | Serves runtime widget settings (blank when Telegram is disabled); uses `sf_wa_act` to issue `/store/carts/:id/telegram-activation` tokens; exchanges single-use `token` via `/internal/commerce/ai/cart-claims` into an encrypted `sf_cart` cookie |

Phone numbers accept Malaysian local formats or international `+` formats; the backend persists E.164 `checkout_phone_e164` and JSON boolean `whatsapp_opt_in` in order metadata. On cart completion, the backend validates the cart-bound signature and phone number to guarantee the fields originated from the checkout endpoint. Billing address reuses the shipping address.

### WhatsApp Number Activation

Set `WHATSAPP_BUSINESS_E164` in the root `.env` to the active channel's business phone number (and inject it when running HL natively). Update it whenever switching channels.

Check out as usual with notifications opted in. Using the `sf_wa_act` session, the order confirmation page issues an **Open WhatsApp** link, desktop QR code, and 24-hour verification code. The buyer sends the prefilled message from their own WhatsApp account. If the sender number matches the checkout number, activation completes immediately; if it differs, the buyer returns to the same browser's confirmation page to confirm rebinding. Order confirmations are queued only after activation, and self-service lookup accepts only activated numbers. Legacy orders with only a checkout phone number cannot use self-service lookup. [WhatsApp Number Activation Design](docs/en/whatsapp-number-activation.md)

Run the local regression suite from the repository root. WhatsApp tests require isolated `WA_TEST_DATABASE_URL` and `WA_TEST_REDIS_URL` values, and the two end-to-end scripts require running HL and storefront instances with mock gateways and test credentials:

```powershell
Push-Location commerce
node -r ts-node/register --test tests/order-lookups.test.cjs tests/wa-confirmation.test.cjs tests/checkout-payment.test.cjs tests/wa-activation.test.cjs tests/cart-ownership.test.cjs tests/stripe-reconciliation.test.cjs
npx tsc --noEmit
Pop-Location
npm --prefix whatsapp run typecheck
npm --prefix whatsapp test
npm --prefix storefront test
npm --prefix storefront run build
node whatsapp/tests/commerce-e2e.ts
node whatsapp/tests/inbound-e2e.ts
```

## WhatsApp Service

Requires Node.js 24.12.0, PostgreSQL, and Redis. Configure `WA_DATABASE_URL`, `WA_REDIS_URL`, and the active channel according to `.env.example`. Startup and migration scripts load the root `.env`, with process environment variables taking precedence. When both providers are fully configured, both webhooks listen simultaneously; order notifications and admin APIs run on a separate private port (`127.0.0.1:9012` by default).

Generate two distinct random tokens for `WA_INTERNAL_TOKEN` and `COMMERCE_INTERNAL_TOKEN` and configure matching values in both HL and WhatsApp. For native runs, set `WHATSAPP_INTERNAL_URL=http://127.0.0.1:9012` in HL and point `COMMERCE_INTERNAL_URL` in WhatsApp to HL. Before starting listeners, WhatsApp initializes its reconciliation checkpoint; to backfill from a specific timestamp prior to deployment, set `WA_RECONCILE_FROM` to a UTC ISO timestamp before first boot.

```powershell
npm ci --prefix whatsapp
npm --prefix whatsapp run db:migrate
npm --prefix whatsapp start
```

With Docker Compose, populate the provider and internal tokens in `.env`, set `WHATSAPP_COMPOSE_URL=http://whatsapp:9012`, and run `docker compose --profile whatsapp up --build -d --wait`. Compose initializes the WhatsApp tables and binds all three ports to host loopback. Expose only the Meta webhook path on a public proxy; the Evolution container calls its webhook over the private network.

| Channel | Webhook | Test Setup |
| --- | --- | --- |
| Meta Cloud API | `GET/POST /webhooks/whatsapp/meta`, default `127.0.0.1:9010` | Configure the Meta App, App Secret, Verify Token, Access Token, and test Phone Number ID. Forward this path via public HTTPS while preserving raw body bytes, subscribe to `messages`, and register recipient test numbers. |
| Evolution API v2.3.7 | `POST /webhooks/whatsapp/evolution`, default `127.0.0.1:9011` | Pair a dedicated test number with a `WHATSAPP-BAILEYS` instance reachable over the private network. For cross-container or cross-host setups, set `WA_EVOLUTION_WEBHOOK_HOST` to a private interface reachable from Evolution. |

Configure the Meta order-confirmation template with a single positional body parameter `{{1}}` for the order number—for example, `Your order #{{1}} is confirmed. Thank you for your purchase.`—and set `WA_META_ORDER_TEMPLATE_NAME` and `WA_META_ORDER_TEMPLATE_LANGUAGE` (e.g., `en` or `en_US`) to the approved template. Send an inbound message from a registered test number to verify the signed `occurredAt`, test a plain text reply within the 24-hour customer service window, then send a template with a demo order number and correlate the WAMID, `attemptId`, status receipts, and phone delivery. [Meta Webhook Verification](https://developers.facebook.com/docs/graph-api/webhooks/getting-started) · [Meta Messages API](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/message-api) · [Meta Status Webhooks](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status/)

The HL English order-confirmation template is named `hl_order_confirmation_en`, language `en_US`, category `UTILITY`, body `Your HL order #{{1}} is confirmed. Thank you for your purchase.` Update the template name and language after Meta approval; existing approved templates may remain active while approval is pending. Number-verification replies are sent directly by the application using its own copy.

For Evolution, call `POST /webhook/set/{instance}` with the instance API key using the payload below, replacing the URL with an Evolution-reachable private endpoint and injecting an independent `WA_EVOLUTION_WEBHOOK_SECRET`. Verify inbound delivery from a test phone, then send a text message and an order-confirmation message and correlate `key.id`, delivery receipts, and handset receipt. [Evolution v2.3.7 Webhook Schema](https://github.com/evolution-foundation/evolution-api/blob/2.3.7/src/api/integrations/event/webhook/webhook.schema.ts) · [Evolution Send Text API](https://github.com/evolution-foundation/docs-evolution/blob/main/v2/api-reference/message-controller/send-text.mdx)

```json
{
  "webhook": {
    "enabled": true,
    "url": "http://whatsapp-private:9011/webhooks/whatsapp/evolution",
    "headers": { "x-wa-webhook-secret": "<independent-webhook-secret>" },
    "byEvents": false,
    "base64": false,
    "events": ["MESSAGES_UPSERT", "MESSAGES_UPDATE", "CONNECTION_UPDATE"]
  }
}
```

Run a live send test from the repository root with the script below. Replace `WA_TEST_TO_E164` with an authorized recipient test number. For plain text (`text`) on Meta, also set `WA_TEST_LAST_INBOUND_AT` to the UTC timestamp of a signed inbound message from that number. For order confirmations (`order_confirmation`), set `WA_TEST_ORDER_NUMBER` to a demo order number. Override `WA_PROVIDER` in the process environment to test switching providers:

```powershell
$env:WA_TEST_TO_E164 = '<recipient-test-number-E164>'
$env:WA_TEST_MESSAGE_KIND = 'order_confirmation'
$env:WA_TEST_ORDER_NUMBER = '<demo-order-number>'
@'
import { randomUUID } from "node:crypto";
import { createProviderRegistry } from "./whatsapp/providers/factory.ts";
const provider = createProviderRegistry().active;
const message = process.env.WA_TEST_MESSAGE_KIND === "text"
  ? { type: "text", text: "WhatsApp channel test" }
  : { type: "order_confirmation", orderNumber: process.env.WA_TEST_ORDER_NUMBER };
const attemptId = randomUUID();
const result = await provider.send({
  accountId: provider.accountId,
  toE164: process.env.WA_TEST_TO_E164,
  message,
  attemptId,
  lastCustomerMessageAt: process.env.WA_TEST_LAST_INBOUND_AT,
});
console.log({ provider: provider.provider, attemptId, ...result });
if (result.status !== "accepted") process.exitCode = 1;
'@ | node --env-file=.env --input-type=module
```

After receiving `accepted`, verify delivery receipts and handset delivery. When switching `WA_PROVIDER`, keep the previous provider's full configuration and webhook listener active so late receipts continue to correlate. New orders use the active provider while existing jobs retain their persisted provider and account; duplicate events and reconciliation share the original job.

### Stage 3 Operations & Fault Recovery

Configure `WA_ADMIN_OPERATORS_JSON` as a JSON array where every operator has an independent random token of at least 32 characters. Legacy token-only private deployments can authenticate directly with `Authorization: Bearer <token>`. Once `passwordHash` is configured for operators, the admin API requires a session issued after completing two-step sign-in.

```json
[{"id":"demo-operator","token":"<operator-independent-random-token>","permissions":["notifications:read","notifications:write"]}]
```

| Action | Endpoint & Request |
| --- | --- |
| List | `GET /admin/whatsapp/notifications` with optional filters `status`, `provider`, `orderRef`, `from`, `to`, `limit`, and `offset` (date range is half-open `[from, to)`). |
| Detail | `GET /admin/whatsapp/notifications/{id}` returning attempts, provider message IDs, status history, and audit entries. |
| Retry | `POST /admin/whatsapp/notifications/{id}/retry` with JSON `{"reason":"Fixed template configuration"}`. Only retryable failed jobs re-enter the queue. |
| Resolve | `POST /admin/whatsapp/notifications/{id}/resolve` with `reason`, `outcome` (`accepted`, `delivered`, `not_sent`, or `not_delivered`), and `evidence`. |

Mutating admin requests require an `Idempotency-Key` header; replaying the same request by the same operator returns the original result. For `unknown` jobs, inspect `active_attempt_id` from the detail response and verify against provider logs first. Evidence fields include `source` (`gateway_record` or `recipient_verification`), a traceable `reference`, `attemptId`, and `providerMessageId` where required by the outcome. The service validates state, evidence, and existing message IDs, persisting the resolution atomically with the status change. Keep jobs in `unknown` if evidence is missing, and call retry only after resolving an unconfirmed attempt as `not_sent` or `not_delivered`.

### Stage 3 Local Simulation Acceptance

Run the following against a dedicated test PostgreSQL database and Redis instance (`WA_TEST_DATABASE_URL` and `WA_TEST_REDIS_URL`); queue integration tests create an isolated test schema and exercise both real adapters against a local mock gateway while counting actual HTTP calls:

```powershell
npm --prefix whatsapp run typecheck
npm --prefix whatsapp test
```

End-to-end acceptance runs against live HL and Next.js instances. Point the test HL instance's `WHATSAPP_INTERNAL_URL` to `http://127.0.0.1:19012` (where the test script hosts its event proxy). Default URLs are `http://127.0.0.1:19000` (HL) and `http://127.0.0.1:13000` (storefront), overridable via `WA_TEST_COMMERCE_URL` and `WA_TEST_STOREFRONT_URL`, along with internal service tokens and admin credentials (`WA_TEST_ADMIN_EMAIL`, `WA_TEST_ADMIN_PASSWORD`). `commerce-e2e.ts` validates test checkout, activation-code issuance, signed inbound activation, order lookup, simulated confirmation delivery, and an opted-out control order across both channels. `inbound-e2e.ts` verifies post-activation lookup, human handoff, and recovery (also requires `WA_TEST_N8N_TOKEN`). [Development Progress](docs/en/development-progress.md)

### Stage 4 Order Lookup & Human Handoff

Common greetings such as `hello` or `hi` receive an English welcome reply guiding customers to enter an order number or request a human agent. Common English order-tracking queries (e.g., `where is order?`, `where is order #123`) are handled directly: when an order number is present, the service checks activated ownership in HL using the verified inbound sender number; when missing, it prompts for the order number. Refunds, complaints, and explicit human-agent requests trigger immediate handoff.

All other natural-language messages are classified via n8n. Import and publish the workflow per the n8n guide and configure `WA_N8N_WEBHOOK_URL` and an independent `WA_N8N_WEBHOOK_TOKEN`. Classification or lookup service errors fall back safely to human handoff. [n8n Workflow Guide](n8n-workflows/README.md)

### Lookup Error Tolerance & Self-Service Recovery

Buyer-facing WhatsApp auto-replies and Evolution order-confirmation copy are uniformly in English (while inbound keyword matching continues to recognize English, Chinese, and common Malay inputs). Non-existent orders, unactivated orders, and phone mismatches all return the same generic unverified prompt so order existence is never leaked. The first two misses prompt the customer to correct the number, and a third consecutive miss triggers human handoff (customers can also reply `human agent`, `agent`, or `人工` anytime to escalate immediately). Miss counts accumulate within a 15-minute sliding window and reset on timeout or a successful lookup. Within 15 minutes of a welcome message, successful activation, order-number prompt, retry prompt, or self-service resume confirmation, customers can reply with a bare `#123` or full-width `＃123` directly into the restricted lookup API.

While in human handoff, customers may continue leaving messages or reply `0` or `AI` alone to return to self-service lookup. After 30 minutes of inactivity by default, the next customer message automatically closes the stale handoff and continues normal processing. Both customer messages and agent replies refresh activity timestamps.

| Variable | Default | Purpose |
| --- | --- | --- |
| `WA_ORDER_MISS_THRESHOLD` | `3` | Consecutive unverified lookups before handoff (positive integer). Set to `1` to escalate on the first miss. |
| `WA_HANDOFF_IDLE_MINUTES` | `30` | Inactivity timeout in minutes before automatic recovery (non-negative integer). Set to `0` to disable idle auto-recovery while keeping customer commands and manual agent close. |

For native upgrades, run `npm --prefix whatsapp run db:migrate` before restarting WhatsApp. With Compose, rebuild the `whatsapp` service using the startup command above; migrations run automatically on boot. See [Handoff Recovery & Order Retry Design](docs/en/handoff-recovery-and-order-retry.md).

### Private Web Support Console

Open the [WhatsApp Support Console](http://127.0.0.1:9012/admin/whatsapp/ui), sign in first with your operator `id` and password (`Continue`), then submit the operator's token (`Verify token and sign in`). The support console manages credentials independently from HL Admin, which uses its own admin email and password.

Generate a password hash in Bash using the command below (minimum 15 characters, hidden input). Add it as `passwordHash` on each operator entry in `WA_ADMIN_OPERATORS_JSON` while keeping the original `token` and `permissions`. Once two-step sign-in is enabled, every operator must have a `passwordHash`. Wrap the entire JSON array in single quotes inside `.env` so `$` characters in the hash are preserved verbatim, then recreate the WhatsApp service.

```bash
read -rsp 'WhatsApp password: ' wa_support_password
printf '\n'
printf '%s\n' "$wa_support_password" | node whatsapp/admin-auth.ts
unset wa_support_password
```

After passing step 1, the operator's token must be submitted within 5 minutes (single attempt—any mismatch restarts at step 1). Passing both steps issues an 8-hour browser tab session. Clicking `Sign out` immediately revokes the session, and rotating credentials or removing an operator invalidates prior sessions. Serve the private admin port behind HTTPS when accessed remotely.

Configure your reverse proxy to route support console pages and support admin APIs to the WhatsApp service ahead of generic commerce `/admin` routes while forwarding commerce login and admin APIs to HL. Proxy only required paths and preserve application-layer authentication and permission checks.

The console auto-refreshes every 4 seconds by default while preserving unsent drafts and scroll position when reading message history. Click `Refresh` to jump to the latest message.

- **Human Handoffs tab**: Review queued conversations, delivery states, and audit trails. Press `Enter` or click `Send reply` to send, `Ctrl+Enter` for a newline, or `Unmute & Resume AI` to close the handoff.
- **Notifications & Retries tab**: Filter notification jobs by status. Requeue retryable failed jobs with `Retry delivery`, or resolve `unknown` jobs by submitting an outcome and traceable evidence via `Submit resolution` (gated by `notifications:read` and `notifications:write`).

Support operators receive `handoffs:read` and/or `handoffs:write` via `WA_ADMIN_OPERATORS_JSON`. When two-step login is active, present the support session token as the Bearer credential for admin APIs. Mutating requests require `Idempotency-Key` to deduplicate retries.

| Action | Endpoint & Request |
| --- | --- |
| List | `GET /admin/whatsapp/handoffs` (defaults to open handoffs; supports `status=open\|closed\|all`, `limit`, `offset`). |
| Detail | `GET /admin/whatsapp/handoffs/{id}` showing conversation messages, delivery statuses, and audit history. |
| Reply | `POST /admin/whatsapp/handoffs/{id}/reply` with JSON `{"text":"Hello, let me help you with your request.","reason":"Follow up on customer request"}`. Returns the queued delivery job ID. |
| Close | `POST /admin/whatsapp/handoffs/{id}/close` with JSON `{"reason":"Resolved"}`. Subsequent messages return to AI self-service. |

Meta text replies remain subject to the 24-hour customer service window. If the window has closed, the message detail displays a failed status with reason `outside_customer_service_window`; once the customer sends a new message, the agent can submit a fresh reply. See [Stage 4 Acceptance Record](docs/en/stage4/acceptance-record.md) for dual-channel local test results.

## Pinned Versions

| Component | Version |
| --- | --- |
| Node.js / npm | `24.12.0` / `11.6.2` |
| HL Commerce Framework Dependency | `2.23.0` |
| Next.js / React | `16.4.6` / `19.2.9` |
| PostgreSQL / Redis | `17.9` / `8.10.3` |
| n8n / Evolution API / Meta Graph API | `2.48.7` / `v2.3.7` / `v26.0` |

Exact application dependency locks are maintained in each service's npm lockfile; n8n, Evolution API, and Meta Graph API versions are pinned in `.env.example`. [Next.js Release Notes](https://github.com/vercel/next.js/releases/tag/v16.4.6) · [n8n Image Tag](https://hub.docker.com/r/n8nio/n8n/tags?name=2.48.7) · [Evolution API Release](https://github.com/evolution-foundation/evolution-api/releases/tag/2.3.7) · [Meta Graph API Versions](https://developers.facebook.com/docs/graph-api/changelog/versions/)
