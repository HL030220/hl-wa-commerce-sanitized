> **Language:** **English** | [简体中文](../../wa_commerce_ai_agent_spec_1.md)

# `wa-commerce-ai` Development Specification (Coding Agent Specification)

> **Note**: This document is the original v1 architecture and coding specification. During subsequent implementation, the commerce system was branded **HL**, dual WhatsApp adapters (Meta Cloud API + Evolution API), Stripe online payment reconciliation, WhatsApp number-ownership activation, and an optional Ads Add-on were added. Refer to the [root README](../../README.md) for current production runtime details.

This specification is written for AI coding agents and full-stack engineers to build an **"E-Commerce Storefront + WhatsApp AI Automation Closed-Loop System"** portfolio project from scratch. It validates two core engineering capabilities: **independently architecting an extensible commerce stack** and **production-grade WhatsApp automation operations**.

## 1. Project Goals & Technology Stack

### 1.1 Core Business Closed Loops

The system must run 4 end-to-end flows and boot cleanly via Docker Compose locally or on a single VPS:

1. **WhatsApp AI Shopping Assistant & Order Lookup (Inbound)**: Customers ask on WhatsApp about products, inventory, pricing, or order status; the AI Agent queries live commerce APIs and can generate a **one-click prefilled checkout link**.
2. **Order Lifecycle Notifications (Outbound)**: When an order is placed or fulfilled, the commerce backend publishes events to the automation engine to send WhatsApp order confirmations and shipping updates automatically.
3. **Abandoned Cart Recovery (Recovery)**: A scheduled job scans expired unpaid carts and sends LLM-crafted personalized reminders with cart recovery links.
4. **Production Maintenance & Protection (Maintenance)**: Implements idempotent message deduplication, human-handoff AI muting, disconnect alerting, and outbound rate limiting.

### 1.2 Technology Stack Matrix

| Layer | Component | Role & Rationale | Official Reference |
| --- | --- | --- | --- |
| Commerce Backend (Primary) | Medusa v2 (Node.js / TypeScript) | Headless commerce framework with modular architecture and event subscribers suited to decoupled automation | [Medusa GitHub](https://github.com/medusajs/medusa) / [Events & Subscribers](https://docs.medusajs.com/learn/fundamentals/events-and-subscribers) |
| Commerce Backend (Lightweight Alternative) | EverShop (TypeScript / React / GraphQL) | Optional fallback for 2–3 day timelines, reusing the same n8n and Evolution API flows via webhooks/extensions | [EverShop GitHub](https://github.com/evershopcommerce/evershop) |
| Storefront | Next.js (App Router) | Displays products, recovers carts via URL parameters, and collects WhatsApp phone numbers during checkout | [Medusa Next.js Storefront](https://github.com/medusajs/medusa-starter-default) |
| AI Orchestration & Workflows | n8n (Self-hosted) | Handles bidirectional webhooks, runs AI Agent nodes, schedules jobs and retries, and exports versioned JSON workflows | [n8n GitHub](https://github.com/n8n-io/n8n) / [AI Agent Node Docs](https://docs.n8n.io/integrations/builtin/cluster-nodes/root-nodes/n8n-nodes-langchain.agent) |
| WhatsApp Gateway | Evolution API v2 | Open-source WhatsApp REST API gateway supporting multi-instance QR pairing, webhook events, and messaging | [Evolution API GitHub](https://github.com/evolution-foundation/evolution-api) / [Evolution Manager](https://github.com/evolution-foundation/evolution-manager-v2) |
| Data & State Layer | PostgreSQL 16 + Redis 7 | PostgreSQL stores business data and workflow state; Redis backs the event bus, conversation memory, dedup locks, and handoff mute state | — |

> **Execution Constraint for Coding Agents**: Unless otherwise instructed, strictly implement the **Medusa v2** primary stack. All code must use strict TypeScript with zero hardcoded API keys, phone numbers, or secrets.

## 2. Repository Directory Layout (Monorepo)

Initialize the repository with a clear structure so reviewers can immediately locate architecture, source code, and operations manuals:

```text
wa-commerce-ai/
├── docker-compose.yml                  # Full infrastructure & application orchestration
├── .env.example                        # Environment variable template with detailed comments
├── Makefile                            # Convenience shortcuts (up/down/seed/bootstrap/logs)
├── scripts/
│   ├── init-postgres-dbs.sql           # Creates isolated medusa / evolution / n8n databases on boot
│   └── bootstrap-evolution.sh          # Idempotently creates WA instance, webhook & auth header
├── commerce/                           # Medusa v2 backend service
│   ├── medusa-config.ts                # Configures Postgres, Redis Event Module & CORS
│   └── src/
│       ├── api/
│       │   ├── store/ai/
│       │   │   ├── products/route.ts   # Compact product & inventory search API for n8n AI Agent
│       │   │   └── quick-cart/route.ts # Creates cart from variant_id & quantity, returns recovery URL
│       │   └── admin/abandoned-carts/route.ts # Queried by n8n abandoned-cart recovery scheduler
│       ├── subscribers/
│       │   ├── order-placed-wa.ts      # Listens to order.placed and pushes to n8n
│       │   └── fulfillment-created-wa.ts # Listens to fulfillment creation and pushes to n8n
│       ├── utils/
│       │   ├── phone.ts                # Phone normalization & E.164 standardization
│       │   └── n8n-client.ts           # Webhook client with timeout, exponential backoff & auth header
│       └── scripts/
│           └── seed.ts                 # Seeds Malaysia (MYR / RM) region and 6–8 demo SKUs
├── storefront/                         # Next.js storefront
│   └── src/app/
│       ├── cart/recover/page.tsx       # Reads ?cart_id=, restores session, redirects to checkout
│       └── checkout/                   # Checkout form with WhatsApp phone validation & guidance
├── n8n-workflows/                      # Versioned n8n workflow JSON exports
│   ├── 01-wa-ai-sales-agent.json
│   ├── 02-order-status-notifier.json
│   ├── 03-abandoned-cart-recovery.json
│   └── 04-wa-health-monitor.json
├── docs/
│   ├── architecture.md                 # Mermaid architecture and sequence diagrams
│   └── troubleshooting.md              # Disconnect recovery, anti-ban throttling & webhook runbook
└── README.md                           # Recruiter-facing bilingual / English primary README
```

## 3. Infrastructure & Environment Contracts

### 3.1 Docker Compose Topology

All services share a custom bridge network `wa_commerce_net` so internal webhook traffic stays private without public internet round-trips.

| Service | Image / Build Source | Internal Port | Host Mapping | Persistent Volume / Dependencies |
| --- | --- | --- | --- | --- |
| `postgres` | `postgres:16-alpine` | `5432` | `5432:5432` | Mounts `pg_data` and `./scripts/init-postgres-dbs.sql:/docker-entrypoint-initdb.d/init.sql`; `pg_isready` healthcheck |
| `redis` | `redis:7-alpine` | `6379` | `6379:6379` | Runs with `--appendonly yes`, mounts `redis_data`; `redis-cli ping` healthcheck |
| `medusa` | `./commerce/Dockerfile` | `9000` | `9000:9000` | `depends_on: postgres (healthy), redis (healthy)` |
| `storefront` | `./storefront/Dockerfile` | `3000` | `3000:3000` | `depends_on: medusa` |
| `evolution-api` | Official Evolution API v2 image | `8080` | `8080:8080` | Mounts instance store volume; `depends_on: postgres (healthy), redis (healthy)` |
| `n8n` | `docker.n8n.io/n8nio/n8n:latest` | `5678` | `5678:5678` | Mounts `n8n_data`; `depends_on: postgres (healthy), redis (healthy)` |

### 3.2 Data Isolation Conventions

- **PostgreSQL logical database isolation**: `init-postgres-dbs.sql` creates `medusa_db`, `evolution_db`, and `n8n_db` separately; services must never share schemas.
- **Redis DB isolation**:
  - `DB 0`: Medusa Redis Event Module and cache
  - `DB 1`: Evolution API sessions and cache
  - `DB 2`: n8n business state (idempotent dedup locks, human-handoff switches, conversation memory, abandoned-cart reminder ledger)

### 3.3 Required Environment Variables (`.env.example`)

| Variable | Service | Description & Example |
| --- | --- | --- |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` | Postgres | Database admin credentials |
| `REDIS_URL` | Shared | `redis://redis:6379` (append `/0`, `/1`, `/2` per service as needed) |
| `MEDUSA_BACKEND_URL` | Medusa / Storefront / n8n | Internal `http://medusa:9000`; external demo `http://localhost:9000` |
| `STOREFRONT_PUBLIC_URL` | Medusa / n8n | Base URL for customer checkout links, e.g. `http://localhost:3000` |
| `MEDUSA_PUBLISHABLE_API_KEY` | Storefront / n8n | Medusa Store API publishable key |
| `MEDUSA_INTERNAL_API_KEY` | Medusa / n8n | Protects internal automation routes such as `/admin/abandoned-carts` |
| `N8N_WEBHOOK_BASE_URL` | Medusa / Evolution | Internal `http://n8n:5678/webhook` |
| `N8N_MEDUSA_SECRET` | Medusa / n8n | Shared secret sent in `X-Medusa-Webhook-Secret` |
| `EVOLUTION_API_URL` | n8n / scripts | Internal `http://evolution-api:8080` |
| `EVOLUTION_API_KEY` | Evolution / n8n | Global Evolution API authentication key |
| `EVOLUTION_INSTANCE_NAME` | Evolution / n8n | Default `wa-commerce-main` |
| `EVOLUTION_WEBHOOK_SECRET` | Evolution / n8n | Custom webhook verification header `X-Evolution-Secret` |
| `LLM_API_KEY` / `LLM_MODEL` | n8n | Model credentials and model identifier for AI Agent nodes |
| `ALERT_WEBHOOK_URL` | n8n | Disconnect alert destination (Telegram Bot / Slack / Email) |

## 4. Module Specifications

### 4.1 Commerce Backend (`commerce/` — Medusa v2)

#### A. Phone Normalization Utility (`src/utils/phone.ts`)

Evolution API v2 expects digits-only international numbers (country code included, no `+`, spaces, or hyphens), e.g. Malaysian number `60123456789` (see [Evolution API client spec](https://packagist.org/packages/happones/laravel-evolution-client)).

- Input `+60 12-345 6789` → Output `60123456789`
- Input `012-3456789` (with `DEFAULT_COUNTRY_CODE=60`) → Strip leading `0`, prepend `60`, output `60123456789`
- If cleaned length is `< 9` or `> 15` digits, return `null`, log a warning, and skip sending.

#### B. Order & Fulfillment Subscribers (`src/subscribers/`)

Following [Medusa Events and Subscribers](https://docs.medusajs.com/learn/fundamentals/events-and-subscribers), export a default async handler (`{ event, container }`) and a `config` object:

1. `order-placed-wa.ts`: Subscribes to `order.placed` ([Medusa Events Reference](https://docs.medusajs.com/resources/events-reference)).
2. `fulfillment-created-wa.ts`: Subscribes to fulfillment/shipment creation events (`shipment.created` or `order.fulfillment_created` depending on the installed Medusa v2 version).

**Unified JSON Payload Contract Pushed to n8n**:

```json
{
  "event": "order.placed",
  "event_id": "evt_ord_01J...",
  "timestamp": "2026-11-23T01:00:00.000Z",
  "order": {
    "id": "order_01J...",
    "display_id": 1024,
    "currency_code": "myr",
    "total": 189.00,
    "customer_name": "Wei Ming",
    "whatsapp_number": "60123456789",
    "items": [
      { "title": "Heavyweight Cotton Hoodie (Black / M)", "quantity": 1, "unit_price": 189.00 }
    ],
    "tracking_number": null,
    "order_url": "http://localhost:3000/order/confirmed/order_01J..."
  }
}
```

- **HTTP Client Requirements (`src/utils/n8n-client.ts`)**:
  - Always include `X-Medusa-Webhook-Secret: ${process.env.N8N_MEDUSA_SECRET}` and `Content-Type: application/json`.
  - 5-second timeout; retry up to 3 times with exponential backoff (`1s → 2s → 4s`) on `5xx` or timeouts; log structured errors on exhaustion and **never block or roll back the primary checkout transaction**.

#### C. Custom APIs for AI Agent & Abandoned-Cart Jobs (`src/api/`)

1. `GET /store/ai/products?q=<keyword>&limit=5`
   - Compact response to minimize LLM tokens: `product_id`, `title`, `description_short`, `variants: [{ variant_id, title, sku, price_myr, inventory_quantity, in_stock }]`, `product_url`.
2. `POST /store/ai/quick-cart`
   - Input: `{ "items": [{ "variant_id": "variant_...", "quantity": 1 }], "whatsapp_number": "60123456789" }`
   - Behavior: Creates a Medusa cart linked to the MYR region with `metadata.whatsapp_number` and returns `{ "cart_id": "cart_...", "checkout_url": "${STOREFRONT_PUBLIC_URL}/cart/recover?cart_id=cart_..." }`.
3. `GET /admin/abandoned-carts?min_age_minutes=120&max_age_minutes=1440`
   - Auth: Validates `X-Internal-Api-Key`.
   - Behavior: Returns unconverted carts with line items and non-empty `metadata.whatsapp_number` or `shipping_address.phone`.

#### D. Demo Seed Data (`src/scripts/seed.ts`)

- Initializes the `Malaysia (MYR)` sales region and default shipping option.
- Seeds 6–8 realistic demo products with size/color variants and explicit stock counts (including at least one variant with `inventory_quantity: 0` to demonstrate out-of-stock handling).

### 4.2 Storefront (`storefront/` — Next.js)

- **One-Click Cart Recovery (`/cart/recover`)**: Reads `cart_id` from the URL, validates the cart against the backend, stores it in the browser session, and redirects to `/checkout`. Displays a friendly fallback page if the cart is expired or completed.
- **Checkout WhatsApp Phone Collection**: Clearly labels `WhatsApp Number (for order updates)`, performs client validation on submit, and writes both shipping phone and `metadata.whatsapp_number`.

### 4.3 WhatsApp Gateway (Evolution API)

Provide an idempotent `scripts/bootstrap-evolution.sh`:

1. Check if instance `${EVOLUTION_INSTANCE_NAME}` exists; create it if missing.
2. Register the webhook targeting `${N8N_WEBHOOK_BASE_URL}/evolution-inbound`:
   - Subscribe only to `MESSAGES_UPSERT` and `CONNECTION_UPDATE`.
   - **Security Check**: Because Evolution API does not natively HMAC-sign webhooks, configure custom header `X-Evolution-Secret: ${EVOLUTION_WEBHOOK_SECRET}` and verify it strictly at the n8n entrypoint.
3. Output QR-code instructions or the Management UI URL for pairing a test handset.

### 4.4 n8n Automation Workflows (`n8n-workflows/`)

Export all workflows as clean JSON (stripping real credential IDs in favor of environment variables or placeholder credential names).

#### Workflow 1: `01-wa-ai-sales-agent.json` (AI Shopping & Order Lookup)

1. **Webhook Trigger**: `POST /webhook/evolution-inbound`.
2. **Auth & Event Guard (IF Node)**:
   - Verify `x-evolution-secret === $env.EVOLUTION_WEBHOOK_SECRET`.
   - Route `CONNECTION_UPDATE` to Workflow 4; allow only `MESSAGES_UPSERT`.
   - Drop `data.key.fromMe === true` (loop prevention), group chats (`@g.us`), and broadcasts (`@broadcast`).
3. **Redis Idempotent Dedup Lock (Redis DB 2)**:
   - Atomically set `wa:dedup:{messageId}` = `1` with `NX` + `EX 86400`.
   - If the key already exists, terminate silently with HTTP 200.
4. **Human-Handoff Check & Trigger (Redis + Code Node)**:
   - Match handoff keywords (`人工`, `客服`, `投诉`, `退款`, `human`, `agent`, `refund`).
   - On match: set `wa:handoff:{phone}` (TTL `7200` seconds), send a fixed handoff confirmation, notify operators, and stop.
   - If `wa:handoff:{phone}` already exists: terminate silently so AI stays muted.
5. [**AI Agent Node**](https://docs.n8n.io/integrations/builtin/cluster-nodes/root-nodes/n8n-nodes-langchain.agent):
   - **Memory**: Redis Chat Memory keyed by `wa:memory:{phone}` (last 10 turns, TTL 24h).
   - **Tools (HTTP Request Tool)**:
     - `search_products`: `GET /store/ai/products?q={{keyword}}`
     - `create_checkout_link`: `POST /store/ai/quick-cart`
     - `lookup_order`: Verifies `display_id` + sender `whatsapp_number` ownership before returning order and fulfillment status.
   - **System Prompt Guardrails**:
     - Quote prices and stock strictly from live `search_products` responses; never hallucinate SKUs or prices.
     - Clearly state when a variant has zero stock and recommend in-stock alternatives.
     - Call `create_checkout_link` and send the checkout URL once the buyer confirms variant and quantity.
     - Keep replies mobile-friendly (3–4 short paragraphs max) and match the customer's language (English / Chinese / Malay).
6. **Anti-Ban Delay & Send (Wait + HTTP Request)**:
   - Wait a randomized `1.5–3` seconds before calling the Evolution send-text endpoint.

#### Workflow 2: `02-order-status-notifier.json` (Order & Fulfillment Notifications)

1. **Webhook Trigger**: `POST /webhook/medusa-events`.
2. **Secret Verification**: Check `x-medusa-webhook-secret`.
3. **Redis Idempotency Lock**: `wa:order_notified:{order.id}:{event}` (`NX` + `EX 604800`, 7 days).
4. **Switch Routing**:
   - `order.placed` → Compose order confirmation with order number, items, MYR total, and order URL.
   - `order.fulfillment_created` / `shipment.created` → Compose shipping update with tracking number.
5. **Evolution Send Node**: `Retry on Fail` enabled (3 attempts, 5-second interval).

#### Workflow 3: `03-abandoned-cart-recovery.json` (Abandoned Cart Recovery)

1. **Schedule Trigger**: Every 30 minutes.
2. **HTTP Request**: `GET /admin/abandoned-carts?min_age_minutes=120&max_age_minutes=1440`.
3. **Split In Batches + Redis Dedup**: Check and set `wa:cart_reminded:{cart_id}` (TTL `604800` seconds).
4. **LLM Node**: Generate a concise, natural 2-sentence reminder with `${STOREFRONT_PUBLIC_URL}/cart/recover?cart_id={cart_id}`.
5. **Throttled Send**: Fixed 5-second `Wait` between messages to avoid rate-limit risk.

#### Workflow 4: `04-wa-health-monitor.json` (Disconnect Alerting)

1. **Webhook / Sub-workflow Trigger**: Receives `CONNECTION_UPDATE` events.
2. **State Check**: When `state === "close"` (non-voluntary logout), throttle via `wa:alert:disconnect` (TTL `900` seconds).
3. **Alert Dispatch**: Post instance name, disconnect timestamp, and troubleshooting link to `${ALERT_WEBHOOK_URL}`.

## 5. Production Operations & Redis Key Specification

Explicitly document and enforce all runtime safeguards:

| Redis Key (DB 2) | Purpose | Write Policy | Recommended TTL |
| --- | --- | --- | --- |
| `wa:dedup:{messageId}` | Prevent duplicate replies on Evolution retries | `SET ... NX EX` | 24 hours (`86400s`) |
| `wa:handoff:{phone}` | Mute AI auto-replies during human takeover | `SET ... EX` | 2 hours (`7200s`) |
| `wa:memory:{phone}` | Multi-turn AI Agent context | n8n Redis Memory | 24 hours (`86400s`) |
| `wa:order_notified:{orderId}:{event}` | Idempotent order notification guard | `SET ... NX EX` | 7 days (`604800s`) |
| `wa:cart_reminded:{cartId}` | Single-shot abandoned cart reminder guard | `SET ... NX EX` | 7 days (`604800s`) |
| `wa:alert:disconnect` | Throttle disconnect alerts | `SET ... NX EX` | 15 minutes (`900s`) |

## 6. Phased Development Checklist & Acceptance Criteria

Proceed sequentially across all 5 phases, passing each phase's acceptance criteria before advancing:

### Phase 1: Infrastructure & Database Isolation

- **Tasks**: Create `docker-compose.yml`, `.env.example`, `Makefile`, and `scripts/init-postgres-dbs.sql`.
- **Acceptance**: `docker compose up -d postgres redis evolution-api n8n` brings all 4 containers to `healthy`/`running`, with `medusa_db`, `evolution_db`, and `n8n_db` confirmed in PostgreSQL.

### Phase 2: Medusa Backend & Seed Data

- **Tasks**: Initialize `commerce/`, configure the Redis Event Module, write `seed.ts`, custom `/store/ai/*` and `/admin/abandoned-carts` endpoints, and `order-placed-wa.ts`.
- **Acceptance**:
  - `curl http://localhost:9000/store/ai/products?q=hoodie` returns compact JSON with accurate stock.
  - `curl -X POST http://localhost:9000/store/ai/quick-cart` returns a valid `cart_id` and `checkout_url`.
  - Test checkout sends the contracted JSON with `X-Medusa-Webhook-Secret` to the n8n test webhook.

### Phase 3: Next.js Storefront & Cart Recovery

- **Tasks**: Initialize `storefront/`, implement `/cart/recover?cart_id=...`, and add checkout WhatsApp phone validation.
- **Acceptance**: Opening a Phase 2 `checkout_url` directly displays the prefilled cart and completes test checkout without manual cart additions.

### Phase 4: Evolution API Bootstrap & 4 n8n Workflows

- **Tasks**: Write `scripts/bootstrap-evolution.sh` and 4 importable JSON workflows under `n8n-workflows/`.
- **Acceptance**:
  - Replaying the same `MESSAGES_UPSERT` event twice produces 1 reply and 1 silent dedup drop.
  - Sending a human-handoff keyword mutes AI for subsequent product inquiries.
  - Querying an out-of-stock variant explicitly reports out-of-stock without hallucinating stock.
  - End-to-end flow: WhatsApp inquiry → checkout link → web order → automated WhatsApp order confirmation.

### Phase 5: Operations Runbook & High-Impact README

- **Tasks**: Write `docs/architecture.md`, `docs/troubleshooting.md`, and the root `README.md`.
- **Required README Sections**:
  1. One-line business value proposition + demo GIF/video script (split screen: WhatsApp + storefront checkout).
  2. Mermaid system architecture diagram.
  3. 3-step local startup (`cp .env.example .env` → `docker compose up -d` → import workflows & pair device).
  4. **Production & Maintenance**: Deduplication, webhook header auth, human handoff, disconnect alerting, and throttling.
  5. **Architecture Trade-offs**: Comparing Evolution API (zero template approval, rapid iteration) vs. official WhatsApp Cloud API (high-throughput compliance) and migration path.
