import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { lockConversation, type MuteCache } from "./conversations.ts";
import { transaction } from "./db.ts";
import type { InboundTextEvent } from "./providers/types.ts";
import { isValidChannelRecipient } from "./providers/shared.ts";
import { cancelQueuedAi, enqueueConversationText } from "./queue.ts";

export const handoffText = "You have been connected to a human support agent. Please wait a moment, or leave a message describing your issue. To return to self-service order lookup at any time, reply \"0\" or \"AI\".";
export const defaultCloseReason = "Operator resumed AI handling via support console";

export type InboundRecord = {
  id: string;
  conversation_key: string;
  normalized_payload: InboundTextEvent;
};

export type HandoffSummary = { category: string; summary: string; sentiment?: string; relatedOrderNumber?: string; eligibility?: string; suggestedAction?: string };

export function formatInternalNote(provider: InboundTextEvent["provider"], reason: string, details?: HandoffSummary) {
  return [
    `Channel: ${provider === "telegram_bot" ? "Telegram" : "WhatsApp"}`,
    `Category: ${details?.category || reason}`,
    `Related order: ${details?.relatedOrderNumber || "Not provided"}`,
    `Eligibility: ${details?.eligibility || "Not determined"}`,
    `Customer request: ${details?.summary || "Customer requires human assistance."}`,
    `Sentiment: ${details?.sentiment || "Not assessed"}`,
    `Suggested action: ${details?.suggestedAction || "Review the conversation and assist the customer."}`,
  ].join("\n");
}

export async function openHandoff(client: PoolClient, record: InboundRecord, reason: string, details?: HandoffSummary) {
  const key = record.conversation_key;
  const { rows: [state] } = await client.query<{ version: string }>(
    `UPDATE wa_conversations SET version = version + 1, reconcile_mute_at = clock_timestamp(),
       order_miss_count = 0, last_order_miss_at = NULL
     WHERE conversation_key = $1 RETURNING version`, [key],
  );
  const id = randomUUID();
  await client.query(
    `INSERT INTO wa_handoffs (id, conversation_key, status, version, reason, trigger_event_id)
     VALUES ($1, $2, 'open', $3, $4, $5)`, [id, key, state.version, reason, record.id],
  );
  await cancelQueuedAi(client, key, "human_handoff");
  const event = record.normalized_payload;
  const note = formatInternalNote(event.provider, reason, details);
  await client.query(
    `INSERT INTO wa_admin_actions (actor_id, action, target_id, idempotency_key, request_fingerprint, reason, result, evidence)
     VALUES ('system:handoff', 'handoff_note', $1, $2, $3, $4, $5, $6)`,
    [id, `inbound:${record.id}`, createHash("sha256").update(note).digest("hex"), `Automatic handoff: ${reason}`,
      { status: 200, body: { id } }, { support_note: note }],
  );
  if (event.senderE164 && isValidChannelRecipient(event.provider, event.senderE164)) {
    await enqueueConversationText(client, {
      kind: "handoff_confirmation", businessKey: `handoff_confirmation:${id}`, conversationKey: key,
      provider: event.provider, accountId: event.accountId, recipientE164: event.senderE164, text: handoffText,
    });
  }
}

type Handoff = { id: string; conversation_key: string; status: string; trigger_event_id: string };
type HandoffAction = { action: "reply"; reason: string; text: string }
  | { action: "close"; reason: string; supportNote?: string }
  | { action: "note"; supportNote: string };
type Result = { status: number; body: Record<string, unknown> };
const reject = (status: number, error: string): Result => ({ status, body: { error } });
const columns = `h.id, h.conversation_key, h.status, h.reason, h.version,
  h.opened_at, h.closed_at, h.closed_by, e.provider, e.account_id`;
const closedResult = (id: string): Result => ({ status: 200, body: { id, status: "closed" } });

// 备注跟随会话。旧版客服台将手填的关闭备注存为审计原因，默认关闭原因和自动关闭不参与。
const latestSupportNote = `
  SELECT CASE WHEN a.evidence ? 'support_note' THEN a.evidence->>'support_note' ELSE a.reason END AS text,
    a.actor_id, a.created_at
  FROM wa_handoffs history JOIN wa_admin_actions a ON a.target_id = history.id
  WHERE history.conversation_key = h.conversation_key
    AND a.action IN ('handoff_note', 'handoff_close')
    AND a.result->>'status' = '200'
    AND (a.action = 'handoff_note' OR (a.action = 'handoff_close' AND history.closed_by = a.actor_id
      AND (a.evidence ? 'support_note' OR a.reason <> '${defaultCloseReason}')))
  ORDER BY (a.actor_id <> 'system:handoff') DESC, a.created_at DESC, a.target_id DESC, a.actor_id DESC, a.idempotency_key DESC LIMIT 1`;

async function closeHandoff(
  client: PoolClient, id: string, conversationKey: string, closedBy: string, timeoutEventId?: string,
) {
  await client.query(
    `UPDATE wa_handoffs SET status = 'closed', closed_at = clock_timestamp(), closed_by = $2 WHERE id = $1`,
    [id, closedBy],
  );
  const { rows: [state] } = await client.query<{ version: string }>(
    `UPDATE wa_conversations c SET version = c.version + 1, reconcile_mute_at = clock_timestamp(),
       order_miss_count = 0, last_order_miss_at = NULL,
       last_closed_at = GREATEST(c.last_closed_at, COALESCE(e.received_at - interval '1 microsecond', h.closed_at))
     FROM wa_handoffs h LEFT JOIN wa_webhook_events e ON e.id = $3
     WHERE h.id = $2 AND c.conversation_key = $1 RETURNING c.version`,
    [conversationKey, id, timeoutEventId ?? null],
  );
  await cancelQueuedAi(client, conversationKey, "conversation_version_changed");
  return state.version;
}

// 调用方持有会话锁。按入库时间计算静默时长，避免 worker 积压让活跃接管提前关闭。
export async function recoverHandoff(client: PoolClient, event: InboundRecord, command: boolean, idleMinutes: number) {
  if (!command && idleMinutes === 0) return;
  const { rows: [handoff] } = await client.query<{ id: string }>(
    `SELECT h.id FROM wa_handoffs h JOIN wa_webhook_events incoming ON incoming.id = $2
     WHERE h.conversation_key = $1 AND h.status = 'open' AND h.trigger_event_id < incoming.id
       AND ($3::boolean OR incoming.received_at >=
       GREATEST(h.opened_at,
         (SELECT max(n.created_at) FROM wa_notifications n WHERE n.conversation_key = $1
            AND n.kind = 'agent_reply' AND n.created_at >= h.opened_at),
         (SELECT max(e.received_at) FROM wa_webhook_events e WHERE e.conversation_key = $1
            AND e.type = 'inbound_text' AND e.id < incoming.id))
       + $4::int * interval '1 minute')`,
    [event.conversation_key, event.id, command, idleMinutes],
  );
  if (!handoff) return;
  const actor = command ? "customer:self_service" : "system:idle_timeout";
  const reason = command ? "Customer sent self-resume command" : "Handoff idle timeout elapsed";
  const version = await closeHandoff(
    client, handoff.id, event.conversation_key,
    command ? "customer_self_service" : "system_idle_timeout", command ? undefined : event.id,
  );
  await client.query(
    `INSERT INTO wa_admin_actions (actor_id, action, target_id, idempotency_key, request_fingerprint, reason, result)
     VALUES ($1, 'handoff_close', $2, $3, $4, $5, $6)`,
    [actor, handoff.id, `inbound:${event.id}`, createHash("sha256").update(reason).digest("hex"), reason, closedResult(handoff.id)],
  );
  return version;
}

export async function listHandoffs(pool: Pool, status: string, limit: number, offset: number, channel = "all"): Promise<Result> {
  const { rows } = await pool.query(
    `SELECT ${columns},
       CASE WHEN e.provider = 'telegram_bot' AND e.normalized_payload->>'senderE164' ~ '^tg:[1-9][0-9]*$'
         THEN concat_ws(' · ', NULLIF(e.normalized_payload->>'senderDisplay', ''), 'tg:****' || right(e.normalized_payload->>'senderE164', 4))
       WHEN e.normalized_payload->>'senderE164' ~ '^[+][1-9][0-9]{6,14}$'
         THEN left(e.normalized_payload->>'senderE164', 3) || '******' || right(e.normalized_payload->>'senderE164', 4)
       END AS recipient_hint, latest.preview AS last_message_preview,
       COALESCE(note.text <> '', false) AS has_support_note
     FROM wa_handoffs h JOIN wa_webhook_events e ON e.id = h.trigger_event_id
     LEFT JOIN LATERAL (
       SELECT left(normalized_payload->>'text', 60) AS preview FROM wa_webhook_events
       WHERE conversation_key = h.conversation_key AND type = 'inbound_text' ORDER BY id DESC LIMIT 1
     ) latest ON true
     LEFT JOIN LATERAL (${latestSupportNote}) note ON true
     WHERE ($1 = 'all' OR h.status = $1)
       AND ($4 = 'all' OR ($4 = 'whatsapp' AND e.provider IN ('meta_cloud', 'evolution')) OR e.provider = $4)
     ORDER BY h.opened_at DESC, h.id DESC LIMIT $2 OFFSET $3`, [status, limit, offset, channel],
  );
  return { status: 200, body: { handoffs: rows } };
}

export async function getHandoff(pool: Pool, id: string, limit: number, offset: number): Promise<Result> {
  return transaction(pool, async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: [handoff] } = await client.query<Handoff>(
      `SELECT ${columns}, CASE WHEN note.text <> '' THEN to_jsonb(note) END AS support_note
       FROM wa_handoffs h JOIN wa_webhook_events e ON e.id = h.trigger_event_id
       LEFT JOIN LATERAL (${latestSupportNote}) note ON true WHERE h.id = $1`, [id],
    );
    if (!handoff) return reject(404, "Handoff not found");
    const { rows: messages } = await client.query(
      `SELECT * FROM (
         SELECT 'inbound' AS direction, id::text, type AS kind, normalized_payload->>'text' AS text,
           status, NULL::text AS last_error_code, received_at AS at
         FROM wa_webhook_events WHERE conversation_key = $1 AND type = 'inbound_text'
         UNION ALL
         SELECT 'outbound', id::text, kind, payload->>'text', status, last_error_code, created_at
         FROM wa_notifications WHERE conversation_key = $1
       ) messages ORDER BY at DESC, direction, id DESC LIMIT $2 OFFSET $3`, [handoff.conversation_key, limit, offset],
    );
    const { rows: audit } = await client.query(
      `SELECT actor_id, action, reason, result, created_at FROM wa_admin_actions
       WHERE target_id = $1 AND action IN ('handoff_reply', 'handoff_close', 'handoff_note') ORDER BY created_at, actor_id, idempotency_key`, [id],
    );
    return { status: 200, body: { ...handoff, messages, audit } };
  });
}

export async function applyHandoffAction(pool: Pool, mute: MuteCache, id: string, actorId: string, key: string, input: HandoffAction, telegramEnabled = true) {
  const action = `handoff_${input.action}`;
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const committed = await transaction(pool, async (client) => {
    const { rows: [target] } = await client.query<Handoff>("SELECT conversation_key FROM wa_handoffs WHERE id = $1", [id]);
    if (!target) return { result: reject(404, "Handoff not found") };
    const conversationKey = target.conversation_key;
    await lockConversation(client, conversationKey);
    const { rows: [handoff] } = await client.query<Handoff>("SELECT * FROM wa_handoffs WHERE id = $1", [id]);
    const scope = [actorId, action, id, key];
    const { rows: [previous] } = await client.query<{ request_fingerprint: string; result: Result }>(
      `SELECT request_fingerprint, result FROM wa_admin_actions
       WHERE actor_id = $1 AND action = $2 AND target_id = $3 AND idempotency_key = $4`, scope,
    );
    if (previous) return { result: previous.request_fingerprint === fingerprint ? previous.result
      : reject(409, "Idempotency key was used with a different request") };

    let result: Result;
    let syncKey: string | undefined;
    if (input.action === "note") {
      result = { status: 200, body: { id } };
    } else if (handoff.status !== "open") {
      result = reject(409, "Handoff is closed");
    } else if (input.action === "close") {
      await closeHandoff(client, id, conversationKey, actorId);
      syncKey = conversationKey;
      result = closedResult(id);
    } else {
      const { rows: [trigger] } = await client.query<InboundRecord>(
        "SELECT normalized_payload FROM wa_webhook_events WHERE id = $1", [handoff.trigger_event_id],
      );
      const peer = trigger.normalized_payload;
      if (peer.provider === "telegram_bot" && !telegramEnabled) {
        result = reject(409, "Telegram channel is currently disabled");
      } else if (!peer.senderE164 || !isValidChannelRecipient(peer.provider, peer.senderE164)) {
        result = reject(409, "No verified recipient for this conversation");
      } else {
        const actionKey = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
        const taskId = await enqueueConversationText(client, {
          kind: "agent_reply", businessKey: `agent_reply:${actionKey}`, conversationKey,
          provider: peer.provider, accountId: peer.accountId, recipientE164: peer.senderE164, text: input.text,
        });
        result = { status: 202, body: { taskId, status: "pending" } };
      }
    }
    const supportNote = input.action === "reply" ? undefined : input.supportNote;
    const reason = input.action === "note"
      ? (input.supportNote ? "Operator saved internal note" : "Operator cleared internal note") : input.reason;
    await client.query(
      `INSERT INTO wa_admin_actions (actor_id, action, target_id, idempotency_key, request_fingerprint, reason, result, evidence, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp())`,
      [...scope, fingerprint, reason, result, supportNote === undefined ? null : { support_note: supportNote }],
    );
    return { result, syncKey };
  });
  if (committed.syncKey) await mute.sync(committed.syncKey).catch(() => undefined);
  return committed.result;
}
