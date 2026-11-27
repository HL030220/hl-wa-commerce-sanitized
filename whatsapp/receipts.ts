import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.ts";
import { messageIdAvailable, updateNotification, type Attempt, type Notification } from "./queue.ts";
import type { MessageStatusEvent } from "./providers/types.ts";

export const uuidPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

async function matchReceipt(client: PoolClient, event: MessageStatusEvent) {
  const attemptId = event.provider === "meta_cloud" && event.attemptId && uuidPattern.test(event.attemptId) ? event.attemptId : null;
  const { rows } = await client.query<Attempt>(
    `SELECT * FROM wa_send_attempts
     WHERE provider = $1 AND account_id = $2 AND (provider_message_id = $3 OR id = $4::uuid)`,
    [event.provider, event.accountId, event.providerMessageId, attemptId],
  );
  if (rows.length > 1) return "ignored";
  const match = rows[0];
  if (!match) return "awaiting_match";
  if (attemptId && match.id !== attemptId.toLowerCase()) return "ignored";
  const task = (await client.query<Notification>("SELECT * FROM wa_notifications WHERE id = $1 FOR UPDATE", [match.notification_id])).rows[0];
  const attempt = (await client.query<Attempt>("SELECT * FROM wa_send_attempts WHERE id = $1", [match.id])).rows[0];
  if (!attempt || ["prepared", "abandoned", "canceled"].includes(attempt.status)) return "ignored";
  if (attempt.provider_message_id && attempt.provider_message_id !== event.providerMessageId) return "ignored";
  if (!attempt.provider_message_id && !await messageIdAvailable(client, task, attempt.id, event.providerMessageId)) return "ignored";
  return { task, attempt };
}

async function applyReceipt(client: PoolClient, task: Notification, attempt: Attempt, event: MessageStatusEvent) {
  const delivered = event.status === "delivered" || event.status === "read";
  if (attempt.status === "delivered") return;
  const stale = attempt.last_receipt_at && Date.parse(event.occurredAt) < attempt.last_receipt_at.getTime();
  if (!delivered && stale) return;
  if (event.status === "sent" && ["failed", "permanent_rejection", "retryable_rejection"].includes(attempt.status)) return;

  // Meta 的已验签失败回执带明确供应商错误。Evolution 的 ERROR 留待核对。
  const certainFailure = event.status === "failed" && event.provider === "meta_cloud" && Boolean(event.errorCode);
  const status = delivered ? "delivered" : event.status === "sent" ? "accepted" : certainFailure ? "failed" : "unknown";
  const code = event.status === "failed" ? event.errorCode ?? "gateway_failure_unverified" : null;
  await client.query(
    `UPDATE wa_send_attempts SET status = $2, provider_message_id = $3,
       last_receipt_at = GREATEST(last_receipt_at, $4::timestamptz), error_code = $5, error_class = $6,
       finished_at = COALESCE(finished_at, clock_timestamp()) WHERE id = $1`,
    [attempt.id, status, event.providerMessageId, event.occurredAt, code, code ? status : null],
  );
  if (task.status === "delivered") return;
  if (delivered) {
    if (task.active_attempt_id && task.active_attempt_id !== attempt.id) {
      await client.query(
        `UPDATE wa_send_attempts SET status = 'canceled', finished_at = clock_timestamp(), error_code = 'earlier_attempt_delivered'
         WHERE id = $1 AND status = 'prepared'`,
        [task.active_attempt_id],
      );
    }
    await updateNotification(client, task, "delivered", "receipt_delivered", {
      attemptId: attempt.id, historyAttemptId: attempt.id,
    });
    return;
  }
  if (task.active_attempt_id !== attempt.id || !["sending", "unknown", "accepted"].includes(task.status)) return;
  await updateNotification(client, task, status, `receipt_${event.status}`, { retryable: certainFailure, code: code ?? undefined });
}

export async function processReceipts(pool: Pool): Promise<number> {
  let processed = 0;
  for (let index = 0; index < 32; index++) {
    const found = await transaction(pool, async (client) => {
      const { rows: [row] } = await client.query<{ id: string; normalized_payload: MessageStatusEvent }>(
        `SELECT id, normalized_payload FROM wa_webhook_events
         WHERE type = 'message_status' AND status IN ('pending', 'awaiting_match')
           AND next_attempt_at <= clock_timestamp() ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      );
      if (!row) return false;
      const event = row.normalized_payload;
      const match = await matchReceipt(client, event);
      let eventStatus: string = "processed";
      if (typeof match === "string") eventStatus = match;
      else await applyReceipt(client, match.task, match.attempt, event);
      await client.query(
        `UPDATE wa_webhook_events SET status = $2,
           next_attempt_at = CASE WHEN $2 = 'awaiting_match' THEN clock_timestamp() + interval '5 seconds' ELSE next_attempt_at END
         WHERE id = $1`,
        [row.id, eventStatus],
      );
      return true;
    });
    if (!found) break;
    processed++;
  }
  return processed;
}
