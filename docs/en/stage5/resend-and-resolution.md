> **Language:** **English** | [简体中文](../../stage5/补发步骤.md)

# Failed, Unknown & Resend Operations

Admin APIs are private-network only. Configure independent tokens with `notifications:read` and `notifications:write` permissions in `WA_ADMIN_OPERATORS_JSON`, and never record Bearer tokens or real phone numbers in logs or tickets. Replace placeholders below with actual values; generate a fresh `Idempotency-Key` for every new business action, and reuse the exact same key and body when retrying an identical HTTP request.

```powershell
$base = 'http://127.0.0.1:9012'
$headers = @{ Authorization = 'Bearer <operator-token>' }
Invoke-RestMethod "$base/admin/whatsapp/notifications?status=failed" -Headers $headers
$id = '<job-id>'
Invoke-RestMethod "$base/admin/whatsapp/notifications/$id" -Headers $headers
```

Inspect the job details, attempts, failure reasons, receipts, and audit history first, and confirm the job's original provider and account are healthy. For deterministically `failed` retryable jobs, fix the underlying issue and submit a retry (note that Meta text messages failing due to an expired 24-hour customer service window must wait for a new customer message and a fresh agent reply). Active, accepted, delivered, and `unknown` jobs cannot be retried directly.

```powershell
$writeHeaders = @{ Authorization = 'Bearer <operator-token>'; 'Idempotency-Key' = '<unique-action-key>' }
$body = @{ reason = 'Fixed underlying delivery issue' } | ConvertTo-Json
Invoke-RestMethod "$base/admin/whatsapp/notifications/$id/retry" -Method Post -Headers $writeHeaders -ContentType 'application/json' -Body $body
```

`unknown` means it cannot be determined whether the provider received or sent the message; automatic resending is forbidden. Cross-check `active_attempt_id`, provider, account, timestamps, and provider message ID against provider logs (and the test handset if needed). Leave the job `unknown` if evidence is insufficient. If provider logs confirm acceptance or delivery, resolve as `accepted` or `delivered` (do not resend). If confirmed unsent or undelivered, resolve as `not_sent` or `not_delivered` first, then invoke `/retry`. The example below illustrates resolving a confirmed unsent attempt using gateway evidence (provide `providerMessageId` when resolving as `accepted` or `delivered`):

```powershell
$resolveHeaders = @{ Authorization = 'Bearer <operator-token>'; 'Idempotency-Key' = '<unique-resolve-key>' }
$body = @{
    reason = 'Confirmed request was never dispatched to provider'
    outcome = 'not_sent'
    evidence = @{ source = 'gateway_record'; reference = '<traceable-gateway-record-ref>'; attemptId = '<active_attempt_id>' }
} | ConvertTo-Json -Depth 4
Invoke-RestMethod "$base/admin/whatsapp/notifications/$id/resolve" -Method Post -Headers $resolveHeaders -ContentType 'application/json' -Body $body
```

Resolution outcomes and evidence are persisted atomically in the audit trail alongside the status update. HTTP `409` indicates invalid state, conflicting idempotency key, or missing evidence—re-read the job detail and diagnose rather than rotating the key to bypass validation. After resending, re-verify attempt counts, status, and provider receipts with redacted evidence (provider acceptance alone does not equal handset delivery). See [Stage 3 Acceptance Record](../stage3/acceptance-record.md) for fault-injection call counts and state histories.
