> **Language:** **English** | [简体中文](../接管恢复与单号容错改进方案.md)

# WhatsApp Lookup Error Tolerance, Self-Service Recovery & Lightweight Support Console (Design Proposal)

> **Document Type**: Post-P0 enhancement design and implementation plan (implemented and subsequently unified to English buyer/operator copy; see [root README](../../README.md#lookup-error-tolerance--self-service-recovery)).  
> **Baseline**: [v1 P0 Acceptance Ledger](v1-p0-acceptance-ledger.md) passed and closed; this enhancement preserves existing ownership verification, idempotent queues, and dual-channel contracts.  
> **Related Files**: [Project Rules](../../AGENTS.md) · [v1 Development Specification](v1-spec.md) · [Development Progress](development-progress.md)

---

## 1. Problem Background & Root Causes

Real-world usage and live handset demos surfaced three compounding interaction deadlocks:

1. **Control-Plane Misalignment (n8n Is Stateless)**:  
   [order-lookup.json](../../n8n-workflows/order-lookup.json) acts purely as a stateless intent classifier; conversation mute and handoff state live entirely inside `whatsapp/`'s PostgreSQL (`wa_conversations`, `wa_handoffs`) and Redis (`wa:handoff:{conversation_key}`).
2. **Zero-Tolerance Lockout on Typo**:  
   In [inbound.ts](../../whatsapp/inbound.ts), a single `unavailable` lookup (even a one-digit typo) immediately opened `openHandoff(..., "order_unavailable")` and permanently muted the conversation.
3. **No Customer Self-Recovery & CLI-Only Agent Unmute**:  
   - **Customer side**: Once `wa_handoffs.status = 'open'`, subsequent messages—including corrected order numbers—were silently swallowed by `mute.isMuted` (`human_handoff`, zero replies) with neither a resume keyword nor an idle timeout.
   - **Operator side**: Closing a handoff required sending a CLI HTTP request to `POST /admin/whatsapp/handoffs/{id}/close` ([handoffs.ts](../../whatsapp/handoffs.ts)) with a Bearer token and `Idempotency-Key`, with no built-in visual console.

---

## 2. Three-Layer Closed-Loop Solution

Implemented entirely inside `whatsapp/` with zero n8n workflow changes required:

1. **3-Strike Error Tolerance**: On `unavailable`, the first 2 misses return a generic retry prompt without opening a handoff or muting, keeping the 15-minute bare-number follow-up window active; only a 3rd consecutive miss escalates to human handoff.
2. **Customer Self-Recovery (Resume Command + Idle Auto-Expire)**: Handoff confirmations tell buyers they can reply `0` or `AI` to return to self-service. While muted, exact self-resume commands close the handoff immediately; after prolonged inactivity (default 30 minutes), the next customer message automatically closes the stale handoff and continues processing.
3. **Built-In Zero-Dependency Web Support Console**: Serves a single-page console at `GET /admin/whatsapp/ui` on the private admin port so operators can inspect queued conversations, read message history, send replies, click **Unmute & Resume AI**, and manage Stage 3 notification retries/resolutions.

```mermaid
stateDiagram-v2
    [*] --> SelfService: Normal self-service mode
    SelfService --> RetryPrompt: Lookup unavailable (miss 1 or 2)
    RetryPrompt --> SelfService: Valid order number within 15m matches
    RetryPrompt --> HumanHandoff: 3rd consecutive unavailable (anti-enumeration)
    SelfService --> HumanHandoff: Refund / complaint / explicit human / AI or upstream error
    HumanHandoff --> SelfService: 1. Customer replies 0 or AI
    HumanHandoff --> SelfService: 2. Idle timeout elapsed (default 30m) + new customer message
    HumanHandoff --> SelfService: 3. Operator clicks Unmute & Resume AI in Support Console
```

---

## 3. Technical Design & Contract Changes

### 3.1 Schema & Environment Extensions

Extended idempotently in [schema.sql](../../whatsapp/schema.sql) via `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` so repeated `npm --prefix whatsapp run db:migrate` runs stay idempotent:

- **New columns on `wa_conversations`**:
  - `order_miss_count integer NOT NULL DEFAULT 0`: Consecutive lookup misses within the active conversation cycle.
  - `last_order_miss_at timestamptz`: Timestamp of the most recent lookup miss (drives the 15-minute sliding window reset).
- **Environment variables (safe defaults preserve existing `.env` setups)**:
  - `WA_ORDER_MISS_THRESHOLD`: Consecutive misses before handoff (positive integer, default `3`; set to `1` to restore single-miss escalation).
  - `WA_HANDOFF_IDLE_MINUTES`: Inactivity minutes before auto-recovery (non-negative integer, default `30`; set to `0` to disable idle auto-recovery).

### 3.2 Module 1: 3-Strike Tolerance & Anti-Enumeration Guardrails (`whatsapp/inbound.ts`)

1. **Unchanged Security Invariants**:
   - Trusted sender identity comes exclusively from verified inbound `senderE164`; phone numbers forged in message text are ignored.
   - Non-existent orders and orders belonging to another phone continue returning identical unverified copy so order existence is never disclosed.
   - Upstream errors (`result.status === "error"`) still trigger `openHandoff(..., "order_lookup_error")` immediately without incrementing customer miss counts.
2. **Counting & Branching (inside `finish()` under `lockConversation`)**:
   - On `intent === "lookup_order"` and `result?.status === "matched"`: reset `order_miss_count = 0, last_order_miss_at = NULL`.
   - On `intent === "lookup_order"` and `result?.status === "unavailable"`:
     - If `last_order_miss_at` is null or older than `clock_timestamp() - interval '15 minutes'`, treat base count as `0`.
     - Compute `nextCount = baseCount + 1`:
       - **When `nextCount < WA_ORDER_MISS_THRESHOLD` (misses 1–2)**: update `order_miss_count` and `last_order_miss_at`, do **not** open a handoff, enqueue a retry prompt `ai_reply`, and mark `processing_reason = 'order_retry_prompt'`.
       - **When `nextCount >= WA_ORDER_MISS_THRESHOLD` (miss 3)**: reset counters and call `openHandoff(client, task, "order_unavailable")` with Redis mute sync.
3. **Bare Order-Number Follow-Up Linkage**:
   - Expand `hasOrderPrompt()` in [inbound.ts](../../whatsapp/inbound.ts) so `previous.processing_reason` accepts `IN ('greeting', 'ask_order_number', 'order_retry_prompt', 'self_service_resumed', 'wa_activation_verified')`, letting customers reply `#2` or `＃2` within 15 minutes without invoking n8n.

### 3.3 Module 2: In-Chat Customer Self-Recovery (`whatsapp/handoffs.ts`, `whatsapp/inbound.ts`)

1. **Handoff Confirmation Copy (`handoffText`)**:
   - Informs buyers they can continue leaving messages or reply `0` or `AI` anytime to return to self-service lookup. Delivered as standard text across both Meta Cloud API and Evolution API without extra template approvals.
2. **Self-Resume Command Matching (`isSelfResumeCommand`)**:
   - Pure helper in [inbound-rules.ts](../../whatsapp/inbound-rules.ts) that trims surrounding whitespace and common punctuation (`「」『』"'。.!！`) and performs a case-insensitive **exact full-message match** against: `0`, `ai`, `bot`, `menu`, `自助`, `自助查单`, `恢复`, `恢复ai`, `恢复自助`, `取消人工`, `退出人工`.
   - *False-positive prevention*: Substring matching is forbidden so conversational sentences mentioning "AI" or "0" never accidentally exit human support.
3. **Self-Resume Transition (inside `claim()` under conversation lock)**:
   - When muted (`status = 'open'`) and `!event.before_close` and `isSelfResumeCommand(text)` matches:
     1. Close the open handoff (`closed_by = 'customer_self_service'`).
     2. Increment `wa_conversations.version`, update `last_closed_at` and `reconcile_mute_at`, and reset `order_miss_count = 0, last_order_miss_at = NULL`.
     3. Cancel stale queued AI jobs via `cancelQueuedAi(client, key, "conversation_version_changed")`.
     4. Record a `wa_admin_actions` audit entry (`actor_id = 'customer:self_service'`, `action = 'handoff_close'`, `idempotency_key = 'inbound:' || event.id`).
     5. Enqueue the self-service resume confirmation under the incremented `version`.
     6. Mark the inbound event `processed` with `processing_reason = 'self_service_resumed'` (opening the 15-minute bare-number follow-up window) and return `{ sync: key }` to clear Redis mute immediately.
4. **Lazy Idle-Timeout Recovery**:
   - When muted, `!event.before_close`, not a resume command, and `WA_HANDOFF_IDLE_MINUTES > 0`:
     - Compute `last_active_at` as the max of `handoff.opened_at`, latest `agent_reply` since opening, and the previous inbound event's `received_at`.
     - If `event.received_at - last_active_at >= WA_HANDOFF_IDLE_MINUTES minutes`, auto-close with `closed_by = 'system_idle_timeout'`, increment `version`, reset miss counts, write an audit entry (`actor_id = 'system:idle_timeout'`), keep `last_closed_at` strictly before `event.received_at` so the triggering message is not dropped, and continue normal claiming in the same transaction followed by `mute.sync(key)`.

### 3.4 Module 3: Built-In Lightweight Support Console (`whatsapp/admin-ui.ts` + `notification-api.ts`)

Served directly from the private WhatsApp admin port (`http://127.0.0.1:9012`) with zero external build tooling or HL container changes:

1. **Routing & Security**:
   - `GET /admin/whatsapp/ui` serves a self-contained HTML page with inline CSS and native ES Module JS (zero external CDN dependencies).
   - Sends strict headers: `Content-Security-Policy: default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'` and `Cache-Control: no-store`.
   - **XSS Guardrail**: All database-sourced messages, reasons, and error codes render via DOM `textContent` only—never `innerHTML`.
   - **Authentication**: The HTML shell contains no sensitive data. Operators authenticate via the support login flow (subsequently upgraded to two-step password + operator token sign-in; see [root README](../../README.md#private-web-support-console)) and call same-origin `/admin/whatsapp/handoffs*` and `/admin/whatsapp/notifications*` endpoints.
2. **Handoff List Readability ([handoffs.ts](../../whatsapp/handoffs.ts))**:
   - Adds non-breaking read-only fields `recipient_hint` (masked E.164 such as `+60******6789`) and `last_message_preview` (first 60 characters of the latest inbound message).
3. **Core Interactions**:
   - **Tab 1 · Human Handoffs**: Filter by `open` / `closed` / `all`, auto-refresh every 4 seconds, view channel badge, masked phone, reason label, wait duration, chronological message bubbles with delivery state (highlighting `outside_customer_service_window`), internal handoff notes, reply composer, and one-click **Unmute & Resume AI** with automatic `crypto.randomUUID()` `Idempotency-Key`.
   - **Tab 2 · Notifications & Retries**: Filter by status (`failed`, `unknown`, etc.), one-click **Retry delivery** for retryable failed jobs, and an evidence resolution form for `unknown` jobs.

### 3.5 Optional Extension (Non-Blocking): Built-In Classifier Fallback

An optional `WA_CLASSIFIER_MODE=n8n | builtin` mode may be introduced in the future for local demos without an n8n container. Keeping the default `n8n` mode requires zero edits to `n8n-workflows/`.

---

## 4. Parallel Execution Split (Per `AGENTS.md`)

Executed per [AGENTS.md](../../AGENTS.md) using **GPT-6.1 Terra (High reasoning)**:

| Role | Scope & File Ownership | Prerequisites & Deliverables |
| --- | --- | --- |
| **Primary Agent** | 1. Lock shared contracts (schema delta, `processing_reason` values, `handoffText`, `listHandoffs` fields).<br>2. Update `whatsapp/schema.sql`, `whatsapp/conversations.ts`, `whatsapp/inbound-rules.ts`, `whatsapp/inbound.ts`, `whatsapp/handoffs.ts`.<br>3. Integrate routes, run full regressions, and update docs. | Finalize shared types and contracts before fanning out sub-agents A and B. |
| **Sub-Agent A · Support Console UI** | Create `whatsapp/admin-ui.ts`, mount `GET /admin/whatsapp/ui` in `whatsapp/notification-api.ts`, and add `whatsapp/admin-ui.test.ts`. | Zero external deps, strict CSP, `textContent`-only rendering, automatic `Idempotency-Key` on all writes. |
| **Sub-Agent B · Regressions & New Tests** | Adapt existing tests to the new default threshold and add tests under `whatsapp/tests/` for 3-strike tolerance, bare follow-up, `0`/`AI` self-resume, long-sentence false-positive protection, idle auto-recovery, and unauthorized-phone blocking. | Full green `npm --prefix whatsapp run typecheck` and `npm --prefix whatsapp test` with zero skipped tests. |

---

## 5. Regression Impact & Acceptance Checklist

### 5.1 Existing Test Adaptations

Stage 4 tests (e.g., [inbound-e2e.ts](../../whatsapp/tests/inbound-e2e.ts) and unit tests) previously asserted legacy `handoffText` literals and single-miss `order_unavailable` escalation. Tests were updated to align with the shared `handoffText` constant and verify 2 retry prompts followed by escalation on the 3rd consecutive miss under default `WA_ORDER_MISS_THRESHOLD=3`.

### 5.2 Required Acceptance Criteria

1. **Error-Recovery Loop**: Buyer sends `#999` → receives retry prompt without muting → replies `#2` directly → returns order status without calling n8n and resets `order_miss_count` to `0`.
2. **Anti-Enumeration Protection**: Customer B queries Customer A's `#2` three times → misses 1–2 return generic unverified prompts (zero data leakage); miss 3 opens `order_unavailable` handoff and mutes.
3. **Self-Resume Command**: While muted, ordinary messages stay muted and sentences mentioning "AI" do not falsely resume; sending `0` or `AI` alone closes handoff, clears Redis mute, sends confirmation, and allows `#2` immediately afterward.
4. **Idle Timeout Recovery**: After exceeding the configured idle threshold, the next customer message auto-closes the handoff (`system_idle_timeout`) and completes lookup normally.
5. **Support Console Operations**: Opening `http://127.0.0.1:9012/admin/whatsapp/ui` lets authenticated operators inspect handoffs, reply, and click **Unmute & Resume AI** with complete audit trails.
6. **Documentation Handoff**: Update [README.md](../../README.md) and [Development Progress](development-progress.md) with console usage, configuration defaults, and evidence.
