import { WebhookError, type EvolutionConfig, type EvolutionWhatsAppProvider, type ProviderOptions, type SendRequest, type SendResult, type WebhookEvent } from "../types.ts";
import { constantTimeEqual, isE164, objectRecord, parseWebhookBody, postJson, stringValue, unixSecondsToIso } from "../shared.ts";

function eventTime(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function phoneFromJid(value: unknown): string | undefined {
  const jid = stringValue(value);
  const match = jid?.match(/^(\d{1,15})@s\.whatsapp\.net$/);
  const phone = match ? `+${match[1]}` : undefined;
  return phone && isE164(phone) ? phone : undefined;
}

function isIndividualJid(value: unknown): value is string {
  return typeof value === "string" && /^(?:\d+@s\.whatsapp\.net|\d+@lid)$/.test(value);
}

function validateEventData(event: string, value: unknown): void {
  const knownEvent = event.toLowerCase().replaceAll("_", ".");
  if (!["messages.upsert", "messages.update", "connection.update"].includes(knownEvent)) return;
  const entries = Array.isArray(value) ? value : [value];
  for (const entry of entries) {
    const data = objectRecord(entry);
    if (!data) throw new WebhookError(400);
    if (knownEvent === "messages.upsert") {
      const key = objectRecord(data.key);
      if (!key || !stringValue(key.id) || !stringValue(key.remoteJid) || typeof key.fromMe !== "boolean") {
        throw new WebhookError(400);
      }
      if (!objectRecord(data.message) || !unixSecondsToIso(data.messageTimestamp)) throw new WebhookError(400);
    } else if (knownEvent === "messages.update") {
      if (!stringValue(data.keyId) || !stringValue(data.remoteJid) || typeof data.fromMe !== "boolean" || !stringValue(data.status)) {
        throw new WebhookError(400);
      }
    } else if (!stringValue(data.state)) {
      throw new WebhookError(400);
    }
  }
}

const messageStatuses = new Map<string, "sent" | "delivered" | "read" | "failed">([
  ["SERVER_ACK", "sent"], ["DELIVERY_ACK", "delivered"], ["READ", "read"],
  ["PLAYED", "read"], ["ERROR", "failed"],
]);
const connectionStates = new Map<string, "connected" | "connecting" | "disconnected">([
  ["open", "connected"], ["connecting", "connecting"],
  ["close", "disconnected"], ["refused", "disconnected"],
]);

export function createEvolutionProvider(config: EvolutionConfig, options: ProviderOptions = {}): EvolutionWhatsAppProvider {
  const identity = { provider: "evolution" as const, accountId: config.instance };
  return {
    ...identity,
    verifyWebhook(headers, rawBody) {
      const secret = headers.get("x-wa-webhook-secret");
      if (!secret || !config.webhookSecret || !constantTimeEqual(secret, config.webhookSecret)) throw new WebhookError(403);
      const payload = parseWebhookBody(rawBody);
      const record = objectRecord(payload);
      if (!record || typeof record.instance !== "string") throw new WebhookError(400);
      if (record.instance !== config.instance) throw new WebhookError(403);
      if (typeof record.event !== "string" || !objectRecord(record.data) && !Array.isArray(record.data)) throw new WebhookError(400);
      validateEventData(record.event, record.data);
      return payload;
    },
    normalizeWebhook(payload) {
      const root = objectRecord(payload);
      if (!root || root.instance !== config.instance || typeof root.event !== "string") return [];
      const entries = Array.isArray(root.data) ? root.data : [root.data];
      const events: WebhookEvent[] = [];
      const event = root.event.toLowerCase().replaceAll("_", ".");
      for (const item of entries) {
        const data = objectRecord(item);
        if (!data) continue;
        if (event === "messages.upsert") {
          const key = objectRecord(data.key);
          const message = objectRecord(data.message);
          const jid = key?.remoteJid;
          const id = stringValue(key?.id);
          const time = unixSecondsToIso(data.messageTimestamp);
          const text = stringValue(message?.conversation) ?? stringValue(objectRecord(message?.extendedTextMessage)?.text);
          if (!key || key.fromMe !== false || !isIndividualJid(jid) || !id || !time || !text) continue;
          const phone = phoneFromJid(jid) ?? (jid.endsWith("@lid") ? phoneFromJid(key.remoteJidAlt) : undefined);
          if (phone) events.push({ ...identity, type: "inbound_text", messageId: id, text, occurredAt: time, senderE164: phone });
          else events.push({ ...identity, type: "inbound_text", messageId: id, text, occurredAt: time, senderE164: null, senderReference: jid, handoffReason: "unverified_sender" });
        } else if (event === "messages.update") {
          const id = stringValue(data.keyId);
          const time = eventTime(root.date_time);
          const status = typeof data.status === "string" ? messageStatuses.get(data.status) : undefined;
          if (data.fromMe === true && isIndividualJid(data.remoteJid) && id && time && status) events.push({ ...identity, type: "message_status", providerMessageId: id, status, occurredAt: time });
        } else if (event === "connection.update") {
          const time = eventTime(root.date_time);
          const status = typeof data.state === "string" ? connectionStates.get(data.state) : undefined;
          if (time && status) events.push({ ...identity, type: "connection_status", status, occurredAt: time });
        }
      }
      return events;
    },
    async send(request: SendRequest): Promise<SendResult> {
      if (request.accountId !== config.instance || !isE164(request.toE164)) return { status: "permanent_rejection", errorCode: "INVALID_REQUEST" };
      const text = request.message.type === "text" ? request.message.text : `Your order #${request.message.orderNumber} is confirmed. Thank you for your purchase.`;
      if (!text.trim() || request.message.type === "order_confirmation" && !request.message.orderNumber.trim()) return { status: "permanent_rejection", errorCode: "INVALID_REQUEST" };
      const result = await postJson(options, `${config.url.replace(/\/+$/, "")}/message/sendText/${encodeURIComponent(config.instance)}`, { apikey: config.apiKey }, { number: request.toE164.slice(1), text });
      if ("result" in result) return result.result;
      const { response, payload } = result;
      if (response.ok) {
        const id = stringValue(objectRecord(objectRecord(payload)?.key)?.id);
        return id ? { status: "accepted", providerMessageId: id } : { status: "unknown", errorCode: "MISSING_MESSAGE_ID" };
      }
      if (response.status === 401 || response.status === 403) return { status: "permanent_rejection", errorCode: `HTTP_${response.status}` };
      return { status: "unknown", errorCode: `HTTP_${response.status}` };
    },
  };
}
