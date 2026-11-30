import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { readConversation, withConversationDispatch } from "./conversations.ts";
import { onConnectionTransaction, transaction } from "./db.ts";
import type { ProviderRegistry } from "./providers/factory.ts";
import { isValidChannelRecipient } from "./providers/shared.ts";
import type { OutboundMessage, ProviderName, SendResult } from "./providers/types.ts";
import { processReceipts } from "./receipts.ts";
import type { SendLock } from "./send-lock.ts";

export const notificationStatuses = ["pending", "sending", "retry_wait", "accepted", "delivered", "failed", "unknown", "canceled"] as const;
export type NotificationStatus = typeof notificationStatuses[number];

export type Notification = {
  id: string;
  kind: string;
  business_key: string;
  conversation_key: string | null;
  conversation_version: string | null;
  provider: ProviderName;
  account_id: string;
  recipient_e164: string;
  payload: OutboundMessage;
  status: NotificationStatus;
  send_cycle: number;
  attempt_count: number;
  active_attempt_id: string | null;
  retryable: boolean;
};

export type Attempt = {
  id: string;
  notification_id: string;
  send_cycle: number;
  status: string;
  provider_message_id: string | null;
  last_receipt_at: Date | null;
};

export type QueueOptions = {
  leaseMs?: number;
  retryDelaysMs?: readonly number[];
  afterPrepared?: (attemptId: string) => Promise<void>;
  afterDispatching?: (attemptId: string) => Promise<void>;
  afterGatewayResult?: (attemptId: string) => Promise<void>;
};

export type ConfirmationData = { orderNumber: string; recipientE164: string };

export function orderReference(orderId: string) {
  return createHash("sha256").update(orderId).digest("hex").slice(0, 16);
}

export async function writeHistory(
  client: PoolClient, id: string, attemptId: string | null, status: string, reason: string,
) {
  await client.query(
    "INSERT INTO wa_notification_history (notification_id, attempt_id, status, reason) VALUES ($1, $2, $3, $4)",
    [id, attemptId, status, reason],
  );
}

export type ConversationText = {
  kind: "ai_reply" | "handoff_confirmation" | "agent_reply" | "telegram_order_confirmation";
  businessKey: string;
  conversationKey: string;
  version?: string;
  provider: ProviderName;
  accountId: string;
  recipientE164: string;
  text: string;
};

export async function enqueueConversationText(client: PoolClient, message: ConversationText) {
  if (!isValidChannelRecipient(message.provider, message.recipientE164)) throw new Error("Invalid channel recipient");
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO wa_notifications (id, kind, business_key, conversation_key, conversation_version, provider, account_id,
       recipient_e164, payload, status, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', clock_timestamp())
     ON CONFLICT (business_key) DO NOTHING RETURNING id`,
    [randomUUID(), message.kind, message.businessKey, message.conversationKey, message.version ?? null,
      message.provider, message.accountId, message.recipientE164, { type: "text", text: message.text }],
  );
  if (rows[0]) {
    await writeHistory(client, rows[0].id, null, "pending", `${message.kind}_enqueued`);
    return rows[0].id;
  }
  const { rows: [existing] } = await client.query<{ id: string }>("SELECT id FROM wa_notifications WHERE business_key = $1", [message.businessKey]);
  return existing.id;
}

export async function updateNotification(
  client: PoolClient,
  task: Notification,
  status: NotificationStatus,
  reason: string,
  options: { code?: string; next?: Date; retryable?: boolean; attemptId?: string | null; historyAttemptId?: string } = {},
) {
  const attemptId = options.attemptId === undefined ? task.active_attempt_id : options.attemptId;
  await client.query(
    `UPDATE wa_notifications SET status = $2, next_attempt_at = $3, active_attempt_id = $4,
       lease_expires_at = NULL, retryable = $5, last_error_code = $6, updated_at = clock_timestamp()
     WHERE id = $1`,
    [task.id, status, options.next ?? null, attemptId, options.retryable ?? false, options.code ?? null],
  );
  if (task.status !== status) await writeHistory(client, task.id, options.historyAttemptId ?? task.active_attempt_id, status, reason);
}

export async function messageIdAvailable(client: PoolClient, task: Notification, attemptId: string, messageId: string) {
  const scope = JSON.stringify([task.provider, task.account_id, messageId]);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scope]);
  const { rowCount } = await client.query(
    `SELECT 1 FROM wa_send_attempts WHERE provider = $1 AND account_id = $2
       AND provider_message_id = $3 AND id <> $4`,
    [task.provider, task.account_id, messageId, attemptId],
  );
  return rowCount === 0;
}

async function recoverExpired(pool: Pool) {
  await transaction(pool, async (client) => {
    const { rows } = await client.query<Notification>(
      `SELECT * FROM wa_notifications WHERE status = 'sending' AND lease_expires_at <= clock_timestamp()
       ORDER BY lease_expires_at, id LIMIT 32 FOR UPDATE SKIP LOCKED`,
    );
    for (const task of rows) {
      const attempt = (await client.query<Attempt>("SELECT * FROM wa_send_attempts WHERE id = $1", [task.active_attempt_id])).rows[0];
      if (attempt?.status === "prepared") {
        await client.query("UPDATE wa_send_attempts SET status = 'abandoned', finished_at = clock_timestamp(), error_code = 'prepared_lease_expired' WHERE id = $1", [attempt.id]);
        await updateNotification(client, task, "pending", "prepared_lease_expired", { next: new Date(), attemptId: null });
        continue;
      }
      if (attempt?.status === "dispatching") {
        await client.query("UPDATE wa_send_attempts SET status = 'unknown', finished_at = clock_timestamp(), error_class = 'unknown', error_code = 'dispatch_lease_expired' WHERE id = $1", [attempt.id]);
      }
      await updateNotification(client, task, "unknown", "dispatch_lease_expired", { code: "dispatch_lease_expired" });
    }
  });
}

async function claim(pool: Pool, id: string, leaseMs: number) {
  return transaction(pool, async (client) => {
    const attemptId = randomUUID();
    const task = (await client.query<Notification>(
      `UPDATE wa_notifications SET status = 'sending', active_attempt_id = $2, attempt_count = attempt_count + 1,
         lease_expires_at = clock_timestamp() + $3::int * interval '1 millisecond',
         next_attempt_at = NULL, retryable = false, updated_at = clock_timestamp()
       WHERE id = $1 AND status IN ('pending','retry_wait') AND next_attempt_at <= clock_timestamp()
       RETURNING *`,
      [id, attemptId, leaseMs],
    )).rows[0];
    if (!task) return;
    await client.query(
      `INSERT INTO wa_send_attempts (id, notification_id, send_cycle, attempt_no, status, provider, account_id)
       VALUES ($1, $2, $3, $4, 'prepared', $5, $6)`,
      [attemptId, id, task.send_cycle, task.attempt_count, task.provider, task.account_id],
    );
    await writeHistory(client, id, attemptId, "sending", "claimed");
    await writeHistory(client, id, attemptId, "prepared", "attempt_prepared");
    return { task, attemptId };
  });
}

async function cancelAi(client: PoolClient, task: Notification, code: string) {
  if (task.status === "sending") {
    await client.query(
      `UPDATE wa_send_attempts SET status = 'canceled', error_code = $2, finished_at = clock_timestamp()
       WHERE id = $1 AND status = 'prepared'`, [task.active_attempt_id, code],
    );
  }
  await updateNotification(client, task, "canceled", code, { code });
}

export async function cancelQueuedAi(client: PoolClient, conversationKey: string, code: string) {
  const { rows } = await client.query<Notification>(
    `SELECT n.* FROM wa_notifications n WHERE n.conversation_key = $1 AND n.kind = 'ai_reply' AND (
       n.status IN ('pending', 'retry_wait') OR (n.status = 'sending' AND EXISTS (
         SELECT 1 FROM wa_send_attempts a WHERE a.id = n.active_attempt_id AND a.status = 'prepared'
       ))
     ) ORDER BY n.id FOR UPDATE OF n`, [conversationKey],
  );
  for (const task of rows) await cancelAi(client, task, code);
}

async function beginDispatch(client: PoolClient, id: string, attemptId: string) {
    const { rows: [task] } = await client.query<Notification>(
      `SELECT * FROM wa_notifications WHERE id = $1 AND active_attempt_id = $2
         AND status = 'sending' AND lease_expires_at > clock_timestamp() FOR UPDATE`,
      [id, attemptId],
    );
    if (!task) return;
    if (task.kind === "ai_reply") {
      if (!task.conversation_key) {
        await cancelAi(client, task, "missing_conversation");
        return;
      }
      const state = await readConversation(client, task.conversation_key);
      if (state.muted || state.version !== task.conversation_version) {
        await cancelAi(client, task, state.muted ? "human_handoff" : "conversation_version_changed");
        return;
      }
    }
    let lastCustomerMessageAt: string | undefined;
    if (task.provider === "meta_cloud" && task.payload.type === "text") {
      const { rows: [recent] } = await client.query<{ occurred_at: string }>(
        `SELECT normalized_payload->>'occurredAt' AS occurred_at FROM wa_webhook_events
         WHERE type = 'inbound_text' AND conversation_key = $1 AND provider = $2 AND account_id = $3
           AND normalized_payload->>'senderE164' = $4
           AND (normalized_payload->>'occurredAt')::timestamptz <= clock_timestamp()
         ORDER BY (normalized_payload->>'occurredAt')::timestamptz DESC LIMIT 1`,
        [task.conversation_key, task.provider, task.account_id, task.recipient_e164],
      );
      lastCustomerMessageAt = recent?.occurred_at;
    }
    const result = await client.query(
      "UPDATE wa_send_attempts SET status = 'dispatching' WHERE id = $1 AND status = 'prepared'",
      [attemptId],
    );
    if (!result.rowCount) return;
    await writeHistory(client, id, attemptId, "dispatching", "attempt_dispatching");
    return { lastCustomerMessageAt };
}

async function finishDispatch(client: PoolClient, id: string, attemptId: string, outcome: SendResult, retryDelaysMs: readonly number[]) {
  const task = (await client.query<Notification>("SELECT * FROM wa_notifications WHERE id = $1 FOR UPDATE", [id])).rows[0];
  const attempt = (await client.query<Attempt>("SELECT * FROM wa_send_attempts WHERE id = $1", [attemptId])).rows[0];
  const active = task.active_attempt_id === attemptId;
  const recoverable = attempt?.status === "unknown" && active && task.status === "unknown" && outcome.status === "accepted";
  if (!attempt || (attempt.status !== "dispatching" && !recoverable)) return;

  let result = outcome;
  if (result.status === "accepted" && (
    !result.providerMessageId || !(await messageIdAvailable(client, task, attemptId, result.providerMessageId))
  )) {
    result = { status: "unknown", errorCode: "invalid_or_duplicate_message_id" };
  }
  const retryAfter = result.status === "retryable_rejection" && result.retryAfterAt
    ? Date.parse(result.retryAfterAt)
    : NaN;
  await client.query(
    `UPDATE wa_send_attempts SET status = $2, provider_message_id = $3, error_class = $4,
       error_code = $5, retry_after_at = $6, finished_at = clock_timestamp() WHERE id = $1`,
    [attemptId, result.status, result.status === "accepted" ? result.providerMessageId : attempt.provider_message_id,
      result.status === "accepted" ? null : result.status, result.status === "accepted" ? null : result.errorCode,
      Number.isFinite(retryAfter) ? new Date(retryAfter) : null],
  );
  if (!active || (task.status !== "sending" && !recoverable)) return;
  if (result.status === "accepted") {
    await updateNotification(client, task, "accepted", "gateway_accepted");
    return;
  }
  if (result.status === "unknown") {
    await updateNotification(client, task, "unknown", "gateway_result_unknown", { code: result.errorCode });
    return;
  }
  if (result.status === "retryable_rejection") {
    const { rows: [count] } = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM wa_send_attempts
       WHERE notification_id = $1 AND send_cycle = $2 AND status = 'retryable_rejection'`,
      [id, task.send_cycle],
    );
    const delay = retryDelaysMs[count.count - 1];
    if (delay !== undefined) {
      const next = new Date(Math.max(Date.now() + delay, Number.isFinite(retryAfter) ? retryAfter : 0));
      await updateNotification(client, task, "retry_wait", "gateway_retryable_rejection", { next, code: result.errorCode });
      return;
    }
  }
  await updateNotification(client, task, "failed", result.status === "permanent_rejection" ? "gateway_permanent_rejection" : "retry_budget_exhausted", {
    code: result.errorCode, retryable: true,
  });
}

export function createQueue(pool: Pool, providers: ProviderRegistry, lock: SendLock, options: QueueOptions = {}) {
  const leaseMs = options.leaseMs ?? 30_000;
  const retryDelaysMs = options.retryDelaysMs ?? [5_000, 30_000, 120_000];

  return {
    async findOrder(orderId: string): Promise<string | undefined> {
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM wa_notifications WHERE business_key = $1", [`order_confirmation:${orderId}`]);
      return rows[0]?.id;
    },
    async enqueue(orderId: string, data: ConfirmationData): Promise<string> {
      const businessKey = `order_confirmation:${orderId}`;
      const { provider, accountId } = providers.active;
      const payload: OutboundMessage = { type: "order_confirmation", orderNumber: data.orderNumber };
      return transaction(pool, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO wa_notifications (id, kind, business_key, order_id, order_ref, provider, account_id, recipient_e164, payload, status, next_attempt_at)
           VALUES ($1, 'order_confirmation', $2, $3, $4, $5, $6, $7, $8, 'pending', clock_timestamp())
           ON CONFLICT (business_key) DO NOTHING RETURNING id`,
          [randomUUID(), businessKey, orderId, orderReference(orderId), provider, accountId, data.recipientE164, payload],
        );
        if (rows[0]) {
          await writeHistory(client, rows[0].id, null, "pending", "order_enqueued");
          return rows[0].id;
        }
        const existing = await client.query<{ id: string }>("SELECT id FROM wa_notifications WHERE business_key = $1", [businessKey]);
        return existing.rows[0].id;
      });
    },
    async runOnce(): Promise<boolean> {
      await recoverExpired(pool);
      const { rows } = await pool.query<Pick<Notification, "id" | "business_key">>(
        `SELECT id, business_key FROM wa_notifications WHERE status IN ('pending','retry_wait')
           AND next_attempt_at <= clock_timestamp() ORDER BY next_attempt_at, id LIMIT 32`,
      );
      for (const candidate of rows) {
        const token = await lock.acquire(candidate.business_key, leaseMs);
        if (!token) continue;
        try {
          const claimed = await claim(pool, candidate.id, leaseMs);
          if (!claimed) continue;
          const { task, attemptId } = claimed;
          await options.afterPrepared?.(attemptId);
          const dispatch = async (connection?: PoolClient) => {
            const run = <T>(work: (client: PoolClient) => Promise<T>) => connection
              ? onConnectionTransaction(connection, work) : transaction(pool, work);
            const prepared = await run((client) => beginDispatch(client, task.id, attemptId));
            if (!prepared) return false;
            await options.afterDispatching?.(attemptId);
            const provider = providers.forAccount({ provider: task.provider, accountId: task.account_id });
            const result: SendResult = provider
              ? await provider.send({ attemptId, accountId: task.account_id, toE164: task.recipient_e164,
                message: task.payload, lastCustomerMessageAt: prepared.lastCustomerMessageAt,
              }).catch((): SendResult => ({ status: "unknown", errorCode: "provider_send_exception" }))
              : { status: "permanent_rejection", errorCode: "original_provider_unavailable" };
            await options.afterGatewayResult?.(attemptId);
            // 单号续答领取同一把会话锁，确保它能看到刚发出追问的发送结果。
            await run((client) => finishDispatch(client, task.id, attemptId, result, retryDelaysMs));
            return true;
          };
          const sent = task.kind === "ai_reply" && task.conversation_key
            ? await withConversationDispatch(pool, task.conversation_key, dispatch)
            : await dispatch();
          if (sent) return true;
        } finally {
          await lock.release(candidate.business_key, token).catch(() => {
            console.error("Unable to release WhatsApp send lock");
          });
        }
      }
      return false;
    },
    processReceipts: () => processReceipts(pool),
    providerAvailable: (task: Pick<Notification, "provider" | "account_id">) =>
      Boolean(providers.forAccount({ provider: task.provider, accountId: task.account_id })),
  };
}

export type Queue = ReturnType<typeof createQueue>;
