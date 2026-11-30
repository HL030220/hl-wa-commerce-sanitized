import { createHash } from "node:crypto";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import type { ActivationInboundEvent, createActivationEnvelope } from "./activation-envelope.ts";
import { telegramStart, verificationValue } from "./ai/agent.ts";
import { parseActivationToken, ruleHandoffReason } from "./inbound-rules.ts";
import { isE164, isValidChannelRecipient } from "./providers/shared.ts";
import type { WebhookEvent } from "./providers/types.ts";
import type { WebhookStore } from "./webhooks.ts";

export function createWebhookPool(timeouts: Pick<PoolConfig, "connectionTimeoutMillis" | "statement_timeout"> = {}) {
  const connectionString = process.env.WA_DATABASE_URL?.trim();
  if (!connectionString) throw new Error("Missing WA_DATABASE_URL");
  const url = URL.parse(connectionString);
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("Invalid WA_DATABASE_URL");
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3_000, statement_timeout: 5_000, ...timeouts });
  pool.on("error", () => console.error("WhatsApp webhook database connection failed"));
  return pool;
}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    return await onConnectionTransaction(client, work, () => { broken = true; });
  } finally {
    client.release(broken);
  }
}

export async function onConnectionTransaction<T>(
  client: PoolClient, work: (client: PoolClient) => Promise<T>, onBroken: () => void = () => {},
): Promise<T> {
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(onBroken);
    throw error;
  }
}

function eventKey(event: WebhookEvent): string {
  if (event.type === "inbound_text" && event.provider === "telegram_bot") return event.messageId;
  switch (event.type) {
    case "inbound_text":
    case "ctwa_referral":
      return JSON.stringify([event.type, event.messageId]);
    case "message_status":
      return JSON.stringify([event.type, event.providerMessageId, event.status, event.occurredAt]);
    case "connection_status":
      return JSON.stringify([event.type, event.status, event.occurredAt]);
  }
}

function conversationKey(event: WebhookEvent): string | null {
  if (event.type !== "inbound_text" && event.type !== "ctwa_referral") return null;
  if (event.provider === "telegram_bot" && event.senderE164 && isValidChannelRecipient(event.provider, event.senderE164)) {
    return `${event.provider}:${event.accountId}:${event.senderE164}`;
  }
  const peer = event.senderE164 !== null
    ? ["phone", event.senderE164]
    : event.senderReference
      ? ["unverified", event.senderReference]
      : ["message", event.messageId];
  return createHash("sha256")
    .update(JSON.stringify([event.provider, event.accountId, ...peer]))
    .digest("hex");
}

export function createPostgresWebhookStore(pool: Pool, activationEnvelope?: ReturnType<typeof createActivationEnvelope>): WebhookStore {
  return {
    async persist(events) {
      const adsEnabled = Boolean(process.env.ADS_WEBHOOK_URL?.trim());
      const rows = events.filter(event => adsEnabled || event.type !== "ctwa_referral").map((event) => {
        let payload: WebhookEvent = event;
        if (event.type === "inbound_text") {
          const inbound = { ...event };
          if (!adsEnabled && "referral" in inbound) delete inbound.referral;
          payload = inbound;
          if (inbound.provider === "telegram_bot") {
            const start = telegramStart(inbound.text);
            const token = /^\/start(?:@[a-z0-9_]+)?\s+act_/i.test(inbound.text.trim()) ? start?.slice(4) ?? "invalid" : null;
            const verification = verificationValue(inbound.text);
            if (token || verification) {
              const protectedEvent: ActivationInboundEvent = { ...inbound, text: token ? "/start act_[redacted]" : "[Telegram verification details]" };
              if (inbound.senderE164 && isValidChannelRecipient(inbound.provider, inbound.senderE164) && activationEnvelope) {
                if (token) protectedEvent.activationEnvelope = activationEnvelope.seal(inbound, token);
                else if (verification) protectedEvent.verificationEnvelope = activationEnvelope.seal(inbound, verification);
              }
              payload = protectedEvent;
            }
          }
          const token = inbound.provider !== "telegram_bot" && activationEnvelope && parseActivationToken(inbound.text);
          if (token) {
            // 待处理事件保留加密口令，客服界面只读取脱敏文本。
            const protectedEvent: ActivationInboundEvent = { ...inbound, text: "[WhatsApp activation code]" };
            if (inbound.senderE164 && isE164(inbound.senderE164)) protectedEvent.activationEnvelope = activationEnvelope?.seal(inbound, token);
            payload = protectedEvent;
          }
        }
        return {
          provider: event.provider,
          account_id: event.accountId,
          event_key: eventKey(event),
          type: event.type,
          conversation_key: conversationKey(event),
          rule_handoff_reason: payload.type === "inbound_text" ? ruleHandoffReason(payload) : null,
          status: payload.type === "ctwa_referral" ? "processed" : "pending",
          normalized_payload: payload,
        };
      });
      await pool.query(
        `INSERT INTO wa_webhook_events (provider, account_id, event_key, type, conversation_key, rule_handoff_reason, normalized_payload, status)
         SELECT provider, account_id, event_key, type, conversation_key, rule_handoff_reason, normalized_payload, status
         FROM jsonb_to_recordset($1::jsonb) AS batch(
           provider text, account_id text, event_key text, type text, conversation_key text, rule_handoff_reason text, normalized_payload jsonb, status text
         )
         ON CONFLICT (provider, account_id, event_key) DO NOTHING`,
        [JSON.stringify(rows)],
      );
    },
  };
}
