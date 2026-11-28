> **Language:** **English** | [简体中文](../../stage5/启动与排障.md)

# Startup & Troubleshooting

## Fresh-Database Startup

Requires Docker Engine capable of running Linux containers, Docker Compose, and PowerShell 7. Run commands from the repository root. "Fresh database" means starting with brand-new Compose project volumes rather than deleting existing data—isolate test runs by setting a distinct `COMPOSE_PROJECT_NAME`. First boot runs migrations and demo seeding automatically. Preserve the generated `.env` and volumes so database passwords and checkout signing secrets stay consistent across restarts.

```powershell
if (-not (Test-Path .env)) {
    $localConfig = Get-Content -Raw .env.example
    foreach ($name in 'POSTGRES_PASSWORD', 'JWT_SECRET', 'COOKIE_SECRET', 'STOREFRONT_SESSION_SECRET', 'CHECKOUT_SIGNING_SECRET') {
        $secret = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
        $localConfig = $localConfig -replace "(?m)^$name=\r?$", "$name=$secret"
    }
    Set-Content -LiteralPath .env -Value $localConfig -Encoding utf8
}
```

In `.env`, set `WHATSAPP_COMPOSE_URL=http://whatsapp:9012`, generate independent random tokens for `WA_INTERNAL_TOKEN` and `COMMERCE_INTERNAL_TOKEN`, and configure `WA_PROVIDER` plus all credentials for the active provider. For AI order lookup, also configure private `WA_N8N_WEBHOOK_URL`, an independent `WA_N8N_WEBHOOK_TOKEN`, and operator permissions. Never commit secrets to Git. Refer to `.env.example` and `compose.yaml` for authoritative variables and defaults; Compose injects internal Postgres, Redis, and service URLs automatically. Omitting `--profile whatsapp` starts only the commerce stack without WhatsApp services.

Inside Compose, HL connects to the bundled PostgreSQL container over the private project network with `sslmode=disable`. Empty-volume migrations, link syncing, and seeding use a 20-minute healthcheck `start_period`, and storefront/WhatsApp start as soon as the probe succeeds (each with a 2-minute `start_period` and 15-second probe timeout). For external PostgreSQL servers, configure connection strings and TLS parameters as required by that database.

```powershell
docker compose --profile whatsapp config --quiet
docker compose --profile whatsapp up --build -d --wait
docker compose ps
docker compose exec commerce npm --prefix /app run hl -- --built user -e admin@example.test -p '<replace-with-local-admin-password>'
```

Create an admin user once per fresh database. Access the storefront at `http://localhost:3000` and HL Admin at `http://localhost:9000/app`. `docker compose down` stops containers while retaining named volumes. Cold-start verification results are tracked in the acceptance records.

## Channels & Workflows

- **Meta**: Configure `WA_META_GRAPH_VERSION`, `WA_META_APP_SECRET`, `WA_META_VERIFY_TOKEN`, `WA_META_ACCESS_TOKEN`, `WA_META_PHONE_NUMBER_ID`, `WA_META_ORDER_TEMPLATE_NAME`, and `WA_META_ORDER_TEMPLATE_LANGUAGE`. Your public HTTPS reverse proxy must forward only `/webhooks/whatsapp/meta` while preserving raw request body bytes. The order-confirmation template must be approved with `{{1}}` as the order number.
- **Evolution**: Configure `WA_EVOLUTION_URL`, `WA_EVOLUTION_API_KEY`, `WA_EVOLUTION_INSTANCE`, and `WA_EVOLUTION_WEBHOOK_SECRET`, and configure the independent auth header on the paired instance's private webhook. See [README](../../../README.md#whatsapp-service) for the JSON payload. Compose binds webhook ports to host loopback; cross-host access requires controlled private-network ingress.
- **n8n**: Compose does not bundle n8n, the classifier proxy, or Evolution. Follow the [n8n Workflow Guide](../../../n8n-workflows/README.md) to import `order-lookup.json` into n8n 2.48.7, configure the classifier proxy and fixed WhatsApp lookup endpoint, bind Header Auth, and publish. Point WhatsApp to the production `/webhook/wa-order-lookup` path using a hostname reachable from inside the WhatsApp container (do not mistakenly use container-local `127.0.0.1`).

After changing `WA_PROVIDER`, recreate the `whatsapp` service. Drain or note in-flight jobs beforehand and keep the previous channel's full configuration, account, and webhook listener intact so late delivery receipts still correlate. Existing jobs and their retries stay on the provider and account captured at enqueue time while new orders route to the new provider; duplicate events and reconciliation share the original business key. Do not treat old jobs as recovered while the old provider is unavailable—restore that provider first.

After updating `.env`, apply the switch in an active Compose project with:

```powershell
docker compose --profile whatsapp up -d --wait --no-deps --force-recreate whatsapp
```

See [Stage 5 Acceptance Record](acceptance-record.md#live-handset-and-container-verification) for verification steps. For native runs, restart WhatsApp with the updated settings against the same PostgreSQL and Redis instances.

## Troubleshooting & Replays

Start with `docker compose ps` and `docker compose logs commerce storefront whatsapp` (redact sensitive values before sharing). Check Docker Engine availability, port conflicts, required environment variables, healthchecks, and database connectivity—validating `compose config` alone does not guarantee cold-start success. If order lookup fails, verify the n8n workflow is published, webhook tokens match, and container-to-n8n and n8n-to-WhatsApp URLs are reachable (classifier or lookup errors automatically escalate to human handoff). Meta text replies are bounded by the 24-hour customer service window; wait for a new customer message before sending a fresh agent reply. For failed or `unknown` deliveries, see [Resend & Resolution Steps](resend-and-resolution.md).

Local regressions require dedicated test PostgreSQL and Redis instances: set `WA_TEST_DATABASE_URL` and `WA_TEST_REDIS_URL`, then run `npm --prefix whatsapp run typecheck` and `npm --prefix whatsapp test` (verify 0 skipped tests, as integration suites skip when test URLs are unset). Full storefront and inbound replay instructions, ports, and fault cases are documented in [Stage 3 Acceptance Record](../stage3/acceptance-record.md) and [Stage 4 Acceptance Record](../stage4/acceptance-record.md). Mock gateways and mock classifiers do not substitute for live handset delivery evidence.

With the same two test URLs configured, run `node whatsapp/tests/stage5-switch-e2e.ts` from the repository root to verify post-switch legacy job queries, previous-provider receipt correlation, new-provider sends, and same-order deduplication. [Independent Reproduction](independent-reproduction.md)

## Stripe Payment Incident Troubleshooting & Reconciliation

When `CHECKOUT_PAYMENT_MODE=stripe` is active and you encounter webhook outages, abandoned payment redirects, failed order creation (e.g., insufficient inventory), or failed native refund compensation, use authenticated HL Admin credentials against the reconciliation API:

- List open incidents: `GET /admin/payment-reconciliation/incidents?status=open` (shows `detected`, `retrying_order`, `refund_pending`, `refund_failed`, `manual_review`, and counts).
- Inspect an incident timeline: `GET /admin/payment-reconciliation/incidents/{id}`.
- Trigger an immediate bidirectional scan and recovery: `POST /admin/payment-reconciliation/run` (e.g., `{"lookbackSeconds":3600,"graceSeconds":0}`).
- Manually retry refund or order creation (requires `Idempotency-Key` header): `POST /admin/payment-reconciliation/incidents/{id}/retry-refund` or `/retry-order` with `{"reason":"explanation"}`.
- Resolve manually with external proof: `POST /admin/payment-reconciliation/incidents/{id}/resolve`. See [Stripe Payment Reconciliation & Exception Handling](../stripe-payment-reconciliation.md) for the full state machine and sandbox replay commands.
