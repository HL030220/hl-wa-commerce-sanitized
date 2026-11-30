import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ActivationInboundEvent, createActivationEnvelope } from "./activation-envelope.ts";
import { handoffNote, type Agent, type AgentResult, type HandoffNote } from "./ai/agent.ts";
import { isOrderNumber, type OrderSummary, type ActivationResult } from "./commerce.ts";
import { lockConversation, readConversation, recordOrderMiss, resetOrderMisses, type MuteCache } from "./conversations.ts";
import { transaction } from "./db.ts";
import { openHandoff, recoverHandoff, type InboundRecord } from "./handoffs.ts";
import { isGreeting, isSelfResumeCommand, parseActivationToken, parseEnglishOrderQuery, ruleHandoffReason } from "./inbound-rules.ts";
import { isE164, isValidChannelRecipient, objectRecord } from "./providers/shared.ts";
import type { CtwaReferral } from "./providers/types.ts";
import { enqueueConversationText } from "./queue.ts";

type Intent = "lookup_order" | "ask_order_number" | "handoff";
type Lookup = ({ status: "matched" } & OrderSummary) | { status: "unavailable" | "error" };
type Classifier = (task: { taskId: string; text: string; taskToken: string }) => Promise<Intent>;
type Context = { version: string; productHandle?: string; pendingOrder?: string | null; verifiedOrder?: { number: string; eligibility: string } };
type Claimed = InboundRecord & { normalized_payload: ActivationInboundEvent; version: string; owner: string; token: string; orderNumber?: string; context?: Context };
type LookupOrder = (orderNumber: string, senderE164: string) => Promise<OrderSummary | null>;
type Activation = { consume: (token: string, senderE164: string, referral?: CtwaReferral) => Promise<ActivationResult>; enqueueConfirmation: (id: string) => Promise<unknown> };
type ActivationEnvelope = ReturnType<typeof createActivationEnvelope>;
type InboundSettings = { orderMissThreshold?: number; handoffIdleMinutes?: number; activation?: Activation; activationEnvelope?: ActivationEnvelope; agent?: Agent };
export const defaultOrderMissThreshold = 3;
export const defaultHandoffIdleMinutes = 30;

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const intentTimeoutMs = 22_000;
const leaseMs = 45_000;
const orderNumberPrompt = "Please provide your order number, e.g. #123.";
const welcomeText = 'Hi! Welcome to HL. To check your order, reply with your order number (e.g. #123). For help from our team, reply "human agent".';
export const resumeText = "You are back in self-service order lookup mode. Please send your order number (e.g. #123) to check its status, or reply \"human agent\" if you need assistance from our team.";

export function createClassifier(endpoint: string, webhookToken: string): Classifier {
  const url = URL.parse(endpoint);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error("Invalid WA_N8N_WEBHOOK_URL");
  }
  return async (task) => {
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(intentTimeoutMs),
      headers: { authorization: `Bearer ${webhookToken}`, "content-type": "application/json" },
      body: JSON.stringify(task),
    });
    if (!response.ok) throw new Error("AI workflow unavailable");
    const body = objectRecord(await response.json());
    const intent = body?.intent;
    if (intent !== "lookup_order" && intent !== "ask_order_number" && intent !== "handoff") {
      throw new Error("Invalid AI workflow result");
    }
    return intent;
  };
}

async function processed(client: PoolClient, id: string, reason: string) {
  await client.query(
    `UPDATE wa_webhook_events SET status = 'processed', processing_reason = $2, processing_token = NULL,
       lease_expires_at = NULL, normalized_payload = normalized_payload - 'activationEnvelope' - 'verificationEnvelope' WHERE id = $1`, [id, reason],
  );
  await client.query("UPDATE wa_ai_tasks SET token_hash = NULL WHERE event_id = $1", [id]);
}

async function hasOrderPrompt(client: PoolClient, event: InboundRecord & { version: string }) {
  // 只接受上一条入站所触发、且确实交给网关的追问或激活指引。
  const { rowCount } = await client.query(
    `SELECT 1 FROM (
       SELECT id, processing_reason FROM wa_webhook_events
       WHERE conversation_key = $1 AND type = 'inbound_text' AND id < $2
       ORDER BY id DESC LIMIT 1
     ) previous
     JOIN wa_notifications n ON n.business_key = 'ai_reply:' || previous.id::text
     JOIN wa_notification_history h ON h.notification_id = n.id AND h.attempt_id = n.active_attempt_id
     JOIN wa_webhook_events incoming ON incoming.id = $2
     WHERE previous.processing_reason IN ('greeting', 'ask_order_number', 'order_retry_prompt', 'self_service_resumed', 'wa_activation_verified')
       AND n.conversation_version = $3
       AND n.status IN ('accepted', 'delivered') AND h.status = 'dispatching'
       AND h.created_at <= incoming.received_at AND h.created_at + interval '15 minutes' > clock_timestamp()
     LIMIT 1`, [event.conversation_key, event.id, event.version],
  );
  return Boolean(rowCount);
}

async function queueAiReply(client: PoolClient, event: InboundRecord, version: string, text: string, reason: string) {
  const { senderE164, provider, accountId } = event.normalized_payload;
  if (senderE164 && isValidChannelRecipient(provider, senderE164)) {
    await enqueueConversationText(client, {
      kind: "ai_reply", businessKey: `ai_reply:${event.id}`, conversationKey: event.conversation_key, version,
      provider, accountId, recipientE164: senderE164, text,
    });
  }
  await processed(client, event.id, reason);
}

async function claim(pool: Pool, mute: MuteCache, priorityOnly: boolean, idleMinutes: number, activation?: Activation, activationEnvelope?: ActivationEnvelope) {
  // 普通消息保持会话顺序。退款、投诉和明确转人工可在上一条消息等待 AI 时立即接管。
  const { rows: [candidate] } = await pool.query<InboundRecord>(
    `SELECT e.id, e.conversation_key FROM wa_webhook_events e WHERE e.type = 'inbound_text' AND (
       (e.status = 'pending' AND e.next_attempt_at <= clock_timestamp())
       OR (e.status = 'processing' AND e.lease_expires_at <= clock_timestamp())
     ) AND (NOT $1::boolean OR e.rule_handoff_reason IS NOT NULL)
     AND (e.rule_handoff_reason IS NOT NULL OR NOT EXISTS (
       SELECT 1 FROM wa_webhook_events older WHERE older.type = 'inbound_text'
         AND older.conversation_key = e.conversation_key AND older.id < e.id
         AND older.status IN ('pending', 'processing')
     )) ORDER BY (e.rule_handoff_reason IS NOT NULL) DESC, e.id LIMIT 1`, [priorityOnly],
  );
  if (!candidate) return;
  return transaction(pool, async (client): Promise<{ task?: Claimed; sync?: string; confirmOrderId?: string }> => {
    const key = candidate.conversation_key;
    await lockConversation(client, key);
    await client.query("INSERT INTO wa_conversations (conversation_key) VALUES ($1) ON CONFLICT DO NOTHING", [key]);
    const { rows: [event] } = await client.query<InboundRecord & { normalized_payload: ActivationInboundEvent; version: string; before_close: boolean; processing_attempts: number; context?: Context }>(
      `SELECT e.id, e.conversation_key, e.normalized_payload, e.processing_attempts, c.version,
         CASE WHEN c.ai_context_until > clock_timestamp() AND c.ai_context->>'version' = c.version::text THEN c.ai_context END AS context,
         COALESCE(e.received_at <= c.last_closed_at, false) AS before_close
       FROM wa_webhook_events e JOIN wa_conversations c ON c.conversation_key = e.conversation_key
       WHERE e.id = $1 AND ((e.status = 'pending' AND e.next_attempt_at <= clock_timestamp())
         OR (e.status = 'processing' AND e.lease_expires_at <= clock_timestamp())) FOR UPDATE OF e`, [candidate.id],
    );
    if (!event) return {};
    if (event.before_close) {
      await processed(client, event.id, "human_handoff");
      return {};
    }
    const payload: ActivationInboundEvent = event.normalized_payload;
    const telegram = payload.provider === "telegram_bot";
    const activationToken = telegram ? null : payload.activationEnvelope ? activationEnvelope?.open(payload) : parseActivationToken(payload.text);
    const sender = payload.senderE164;
    if (!telegram && (activationToken || payload.activationEnvelope) && activation && sender && isE164(sender)) {
      const muted = await mute.isMuted(client, key, event.version);
      const { rows: [count] } = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM wa_webhook_events WHERE conversation_key = $1
         AND processing_reason IN ('wa_activation_invalid', 'wa_activation_expired')
         AND received_at >= clock_timestamp() - interval '1 hour'`, [key],
      );
      if (count.count >= 5) {
        await processed(client, event.id, "wa_activation_throttled");
        return { sync: muted ? key : undefined };
      }
      const failure = { result: "error" as const };
      let referral: CtwaReferral | undefined;
      if (activationToken && payload.provider === "meta_cloud" && process.env.ADS_WEBHOOK_URL?.trim()) {
        const messageTime = Math.min(Date.now(), Date.parse(payload.occurredAt));
        if (Number.isFinite(messageTime)) {
          // Match the signed provider, business account and sender through the existing conversation key.
          const { rows: [latest] } = await client.query<{ referral: CtwaReferral }>(
            `SELECT normalized_payload->'referral' AS referral FROM wa_webhook_events
             WHERE conversation_key = $1 AND provider = 'meta_cloud' AND normalized_payload ? 'referral'
               AND normalized_payload->>'occurredAt' BETWEEN $2 AND $3
             ORDER BY normalized_payload->>'occurredAt' DESC, id DESC LIMIT 1`,
            [key, new Date(messageTime - 7 * 86_400_000).toISOString(), new Date(messageTime).toISOString()],
          );
          referral = latest?.referral;
        }
      }
      const outcome = activationToken ? await activation.consume(activationToken, sender, referral).catch(() => failure) : failure;
      const number = "orderNumber" in outcome ? outcome.orderNumber : undefined;
      const messages = {
        verified: `Your number is confirmed! WhatsApp updates and self-service lookup are now enabled for order #${number}, and your order confirmation will arrive shortly. You can reply with your order number (e.g. #${number}) anytime to check its status.`,
        already_verified: `Order #${number} is already linked to this number. No further verification is needed.`,
        mismatch_pending: "Verification received. This WhatsApp number differs from the phone number entered at checkout. Please return to the order confirmation page to confirm whether to use this number for updates.",
        expired: "This verification code has expired. Please return to the order confirmation page to refresh and resend.",
        invalid: "This verification code is invalid or has already been used. Please return to the order confirmation page to get a new code.",
        error: "Unable to complete verification right now. Please resend the same message in a moment.",
      };
      const reason = `wa_activation_${outcome.result}`;
      if (muted) await processed(client, event.id, reason);
      else await queueAiReply(client, event, event.version, messages[outcome.result], reason);
      return { sync: muted ? key : undefined, confirmOrderId: (outcome.result === "verified" || outcome.result === "already_verified") && "orderId" in outcome ? outcome.orderId : undefined };
    }
    let sync: string | undefined;
    if (await mute.isMuted(client, key, event.version)) {
      const { text, senderE164 } = event.normalized_payload;
      const command = Boolean(senderE164 && isValidChannelRecipient(payload.provider, senderE164) && isSelfResumeCommand(text));
      const version = await recoverHandoff(client, event, command, idleMinutes);
      if (!version) {
        await processed(client, event.id, "human_handoff");
        return {};
      }
      if (command) {
        const confirmation = telegram ? "HL AI Concierge is ready again. Ask about products, store policies or an order. Try #DEMO101 for a sample order." : resumeText;
        await queueAiReply(client, event, version, confirmation, "self_service_resumed");
        return { sync: key };
      }
      event.version = version;
      event.context = undefined;
      sync = key;
    }
    const rule = ruleHandoffReason(event.normalized_payload);
    const reason = rule ?? (event.processing_attempts >= 2 ? "ai_lease_exhausted" : null);
    if (reason) {
      await openHandoff(client, event, reason, contextualNote(handoffNote(reason), payload.text, event.context));
      await processed(client, event.id, reason);
      return { sync: key };
    }
    const text = event.normalized_payload.text;
    if (isGreeting(text) && !telegram) {
      await queueAiReply(client, event, event.version, welcomeText, "greeting");
      return { sync };
    }
    const orderQuery = parseEnglishOrderQuery(text);
    if (!telegram && orderQuery && !orderQuery.orderNumber) {
      await queueAiReply(client, event, event.version, orderNumberPrompt, "ask_order_number");
      return { sync };
    }
    const bareNumber = /^[#＃]\s*(\d+)$/.exec(text.trim())?.[1];
    const followupNumber = bareNumber?.replace(/^0+/, "");
    if (!telegram && followupNumber !== undefined && (!isOrderNumber(followupNumber) || !await hasOrderPrompt(client, event))) {
      await processed(client, event.id, "order_followup_without_prompt");
      return { sync };
    }
    const owner = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const { rows: [{ lease_expires_at: expires }] } = await client.query<{ lease_expires_at: Date }>(
      `UPDATE wa_webhook_events SET status = 'processing', processing_token = $2, processing_attempts = processing_attempts + 1,
         lease_expires_at = clock_timestamp() + $3::int * interval '1 millisecond' WHERE id = $1 RETURNING lease_expires_at`,
      [event.id, owner, leaseMs],
    );
    await client.query(
      `INSERT INTO wa_ai_tasks (event_id, token_hash, version, expires_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, version = EXCLUDED.version,
         expires_at = EXCLUDED.expires_at, order_number = NULL, result = NULL`, [event.id, tokenHash(token), event.version, expires],
    );
    return { task: { ...event, owner, token, orderNumber: orderQuery?.orderNumber ?? followupNumber }, sync };
  });
}

function contextualNote(note: HandoffNote, text: string, context?: Context) {
  const number = /[#＃]\s*([1-9]\d{0,9})\b/.exec(text)?.[1] ?? note.relatedOrderNumber;
  const verified = context?.verifiedOrder;
  if (verified && (!number || verified.number === number)) return { ...note, relatedOrderNumber: verified.number, eligibility: verified.eligibility };
  if (number) return { ...note, relatedOrderNumber: number, eligibility: "Order ownership and eligibility were not verified." };
  return note;
}

const orderStatuses: Record<string, string> = {
  pending: "Pending", completed: "Completed", canceled: "Canceled", archived: "Archived", draft: "Draft",
  requires_action: "Requires action",
};
const fulfillmentStatuses: Record<string, string> = {
  not_fulfilled: "Not yet shipped", partially_fulfilled: "Partially prepared", fulfilled: "Prepared for shipping",
  partially_shipped: "Partially shipped", shipped: "Shipped", partially_delivered: "Partially delivered", delivered: "Delivered", canceled: "Delivery canceled",
};

function replyText(result: OrderSummary) {
  const status = orderStatuses[result.orderStatus] ?? "Unavailable";
  const logistics = result.fulfillmentStatus && fulfillmentStatuses[result.fulfillmentStatus];
  return `Order #${result.orderNumber} status: ${status}.${logistics ? ` Fulfillment status: ${logistics}.` : ""}`;
}

async function finish(pool: Pool, task: Claimed, intent: Intent | null, missThreshold: number, agentResult?: AgentResult) {
  return transaction(pool, async (client) => {
    await lockConversation(client, task.conversation_key);
    const { rowCount } = await client.query(
      `SELECT id FROM wa_webhook_events WHERE id = $1 AND processing_token = $2
       AND lease_expires_at > clock_timestamp() FOR UPDATE`, [task.id, task.owner],
    );
    if (!rowCount) return false;
    const state = await readConversation(client, task.conversation_key);
    if (state.muted || state.version !== task.version) {
      await processed(client, task.id, "stale_ai_reply");
      return false;
    }
    if (agentResult?.type === "handoff") {
      await openHandoff(client, task, agentResult.reason, contextualNote(agentResult.note, task.normalized_payload.text, task.context));
      await processed(client, task.id, agentResult.reason);
      return true;
    }
    if (agentResult?.type === "reply") {
      if (agentResult.verificationFailed && await recordOrderMiss(client, task.conversation_key) >= missThreshold) {
        const reason = "order_verification_failed";
        await openHandoff(client, task, reason, { ...handoffNote(reason), relatedOrderNumber: agentResult.pendingOrder ?? undefined });
        await processed(client, task.id, reason);
        return true;
      }
      if (agentResult.verifiedOrder) await resetOrderMisses(client, task.conversation_key);
      const { productHandle, pendingOrder, verifiedOrder, confirmation } = agentResult;
      if (productHandle || pendingOrder !== undefined || verifiedOrder) {
        await client.query(
          `UPDATE wa_conversations SET ai_context = $2, ai_context_until = clock_timestamp() + interval '15 minutes' WHERE conversation_key = $1`,
          [task.conversation_key, { ...task.context, version: task.version, productHandle: productHandle ?? task.context?.productHandle,
            pendingOrder: pendingOrder === undefined ? task.context?.pendingOrder : pendingOrder, verifiedOrder: verifiedOrder ?? task.context?.verifiedOrder }],
        );
      }
      const { provider, accountId, senderE164 } = task.normalized_payload;
      if (confirmation && provider === "telegram_bot" && senderE164 && isValidChannelRecipient(provider, senderE164)) {
        await enqueueConversationText(client, {
          kind: "telegram_order_confirmation", businessKey: `telegram_order_confirmation:${accountId}:${confirmation.key}`,
          conversationKey: task.conversation_key, provider, accountId, recipientE164: senderE164, text: confirmation.text,
        });
      }
      await queueAiReply(client, task, task.version, agentResult.text, agentResult.reason);
      return false;
    }
    const { rows: [lookup] } = await client.query<{ result: Lookup | null; order_number: string | null }>(
      "SELECT result, order_number FROM wa_ai_tasks WHERE event_id = $1 FOR UPDATE", [task.id],
    );
    const result = lookup?.result;
    const event = task.normalized_payload;
    const verifiedSender = event.senderE164 && isE164(event.senderE164);
    if (verifiedSender && intent === "ask_order_number" && !result) {
      await queueAiReply(client, task, task.version, orderNumberPrompt, intent);
      return false;
    }
    if (verifiedSender && intent === "lookup_order" && result?.status === "matched") {
      await resetOrderMisses(client, task.conversation_key);
      await queueAiReply(client, task, task.version, replyText(result), intent);
      return false;
    }
    if (verifiedSender && intent === "lookup_order" && result?.status === "unavailable" && lookup?.order_number) {
      const misses = await recordOrderMiss(client, task.conversation_key);
      if (misses < missThreshold) {
        const text = `We could not verify order #${lookup.order_number} for this WhatsApp number. If there was a typo, please reply with the correct order number (e.g. #123); if you need human assistance, reply "human agent". If this is your order, please complete WhatsApp activation on your order confirmation page first.`;
        await queueAiReply(client, task, task.version, text, "order_retry_prompt");
        return false;
      }
    }
    const reason = result?.status === "error" ? "order_lookup_error" : !intent ? "ai_unavailable"
      : intent === "handoff" ? "ai_handoff" : result?.status === "unavailable" ? "order_unavailable" : "ai_invalid_result";
    const note = reason === "order_unavailable" ? handoffNote("order_verification_failed") : handoffNote(reason);
    if (lookup?.order_number) note.relatedOrderNumber = lookup.order_number;
    await openHandoff(client, task, reason, contextualNote(note, event.text, task.context));
    await processed(client, task.id, reason);
    return true;
  });
}

export function createInbound(pool: Pool, mute: MuteCache, lookupOrder: LookupOrder, classifier?: Classifier, {
  orderMissThreshold = defaultOrderMissThreshold, handoffIdleMinutes = defaultHandoffIdleMinutes, activation, activationEnvelope, agent,
}: InboundSettings = {}) {
  async function runOnce(priorityOnly = false) {
    const claimResult = await claim(pool, mute, priorityOnly, handoffIdleMinutes, activation, activationEnvelope);
    if (!claimResult) return false;
    if (claimResult.sync) await mute.sync(claimResult.sync).catch(() => undefined);
    if (claimResult.confirmOrderId && activation) await activation.enqueueConfirmation(claimResult.confirmOrderId).catch(() => undefined);
    const task = claimResult.task;
    if (!task) return true;
    const payload = task.normalized_payload;
    let agentResult: AgentResult | undefined;
    if (agent && payload.senderE164 && isValidChannelRecipient(payload.provider, payload.senderE164)) {
      // 使用可信入站事件的稳定标识，跨进程重试复用同一个副作用请求。
      const requestId = tokenHash(JSON.stringify([payload.provider, payload.accountId, payload.messageId, payload.senderE164]));
      agentResult = await agent({ provider: payload.provider, accountId: payload.accountId, address: payload.senderE164,
        text: payload.text, requestId, productHandle: task.context?.productHandle, pendingOrder: task.context?.pendingOrder ?? undefined,
        activationToken: payload.activationEnvelope ? activationEnvelope?.open(payload) ?? undefined : undefined,
        verification: payload.verificationEnvelope ? activationEnvelope?.open(payload, payload.verificationEnvelope) ?? undefined : undefined,
      });
    }
    let intent: Intent | null | undefined;
    if (agentResult && agentResult.type !== "pass") {
      const opened = await finish(pool, task, null, orderMissThreshold, agentResult);
      if (opened) await mute.sync(task.conversation_key).catch(() => undefined);
      return true;
    } else if (task.orderNumber) {
      await lookup(task.token, { orderNumber: task.orderNumber });
      intent = "lookup_order";
    } else {
      intent = await classifier?.({ taskId: task.id, text: task.normalized_payload.text, taskToken: task.token }).catch(() => null);
    }
    const opened = await finish(pool, task, intent ?? null, orderMissThreshold);
    if (opened) await mute.sync(task.conversation_key).catch(() => undefined);
    return true;
  }

  async function lookup(token: string, body: Record<string, unknown> | undefined) {
    const error = (status: number, message: string) => ({ status, body: { error: message } });
    if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) return error(401, "Task authentication required");
    if (!body || Object.keys(body).length !== 1 || !isOrderNumber(body.orderNumber)) return error(400, "An order number is required");
    const orderNumber = body.orderNumber;
    return transaction(pool, async (client) => {
      const { rows: [task] } = await client.query<InboundRecord & { order_number: string | null; result: Lookup | null }>(
        `SELECT e.id, e.conversation_key, e.normalized_payload, t.order_number, t.result
         FROM wa_ai_tasks t JOIN wa_webhook_events e ON e.id = t.event_id
         JOIN wa_conversations c ON c.conversation_key = e.conversation_key
         WHERE t.token_hash = $1 AND t.expires_at > clock_timestamp() AND e.status = 'processing'
           AND e.lease_expires_at > clock_timestamp() AND c.version = t.version
         FOR UPDATE OF t`, [tokenHash(token)],
      );
      if (!task) return error(401, "Task authentication required");
      if (task.order_number !== null && task.order_number !== orderNumber) return error(409, "The task is bound to another order number");
      if (task.result) return { status: 200, body: task.result };

      const sender = task.normalized_payload.senderE164;
      let result: Lookup = { status: "unavailable" };
      if (sender && isE164(sender)) {
        try {
          const summary = await lookupOrder(orderNumber, sender);
          if (summary) result = { status: "matched", ...summary };
        } catch {
          result = { status: "error" };
        }
      }
      const { rowCount } = await client.query(
        `UPDATE wa_ai_tasks t SET order_number = $2, result = $3 FROM wa_conversations c
         WHERE t.event_id = $1 AND c.conversation_key = $4 AND c.version = t.version
           AND t.expires_at > clock_timestamp()`, [task.id, orderNumber, result, task.conversation_key],
      );
      return rowCount ? { status: 200, body: result } : error(401, "Task authentication required");
    });
  }

  return { runOnce, runPriority: () => runOnce(true), lookup };
}
