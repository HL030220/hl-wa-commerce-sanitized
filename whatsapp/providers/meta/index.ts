import { createHmac } from "node:crypto";
import { WebhookError } from "../types.ts";
import type { CtwaReferral, MetaConfig, MetaWhatsAppProvider, ProviderOptions, SendRequest, SendResult, WebhookEvent } from "../types.ts";
import { constantTimeEqual, getRetryAfterAt, isE164, objectRecord, parseWebhookBody, postJson, stringValue, unixSecondsToIso } from "../shared.ts";

function changes(payload: unknown, accountId: string): Record<string, unknown>[] {
  const root = objectRecord(payload);
  if (!root || root.object !== "whatsapp_business_account" || !Array.isArray(root.entry)) throw new WebhookError(400);
  const values: Record<string, unknown>[] = [];
  for (const entry of root.entry) {
    const record = objectRecord(entry);
    if (!record || !Array.isArray(record.changes)) throw new WebhookError(400);
    for (const item of record.changes) {
      const change = objectRecord(item);
      if (!change || typeof change.field !== "string") throw new WebhookError(400);
      if (change.field !== "messages") continue;
      const value = objectRecord(change.value);
      if (!value) throw new WebhookError(400);
      const metadata = objectRecord(value.metadata);
      if (!metadata || typeof metadata.phone_number_id !== "string") throw new WebhookError(400);
      if (metadata.phone_number_id !== accountId) throw new WebhookError(403);
      if ((value.messages !== undefined && !Array.isArray(value.messages)) ||
          (value.statuses !== undefined && !Array.isArray(value.statuses))) {
        throw new WebhookError(400);
      }
      values.push(value);
    }
  }
  return values;
}

function adReferral(value: unknown): CtwaReferral | undefined {
  const referral = objectRecord(value);
  if (referral?.source_type !== "ad") return;
  const { ctwa_clid, source_id } = referral;
  if (typeof ctwa_clid === "string" && /^[A-Za-z0-9_./+=-]{1,512}$/.test(ctwa_clid) &&
      typeof source_id === "string" && /^\d{1,32}$/.test(source_id)) return { ctwa_clid, source_id };
}

function normalize(payload: unknown, accountId: string): WebhookEvent[] {
  const events: WebhookEvent[] = [];
  for (const value of changes(payload, accountId)) {
    for (const raw of (value.messages as unknown[] | undefined) ?? []) {
      const message = objectRecord(raw);
      if (!message) throw new WebhookError(400);
      if (message.group_id != null || message.recipient_type === "group") continue;
      const referral = adReferral(message.referral);
      if (message.type !== "text" && !referral) continue;
      const id = stringValue(message.id);
      const text = stringValue(objectRecord(message.text)?.body);
      const occurredAt = unixSecondsToIso(message.timestamp);
      if (message.type === "text" && (!id || !text || !occurredAt)) throw new WebhookError(400);
      const from = stringValue(message.from);
      const display = stringValue(objectRecord(value.metadata)?.display_phone_number);
      const ownNumber = display && /^[+\d\s().-]+$/.test(display) ? display.replace(/\D/g, "") : undefined;
      if (from && (from.includes("@") || from === accountId || from === ownNumber)) continue;
      const sender = from && /^\d+$/.test(from) ? `+${from}` : undefined;
      if (message.type !== "text") {
        if (id && occurredAt && sender && isE164(sender) && referral) {
          events.push({ provider: "meta_cloud", accountId, type: "ctwa_referral", messageId: id, occurredAt, senderE164: sender, referral });
        }
        continue;
      }
      if (!id || !text || !occurredAt) continue;
      const base = { provider: "meta_cloud" as const, accountId, type: "inbound_text" as const, messageId: id, text, occurredAt };
      if (sender && isE164(sender)) events.push({ ...base, senderE164: sender, ...(referral ? { referral } : {}) });
      else {
        const messageReference = stringValue(message.from_user_id);
        const contacts = Array.isArray(value.contacts) ? value.contacts.map(objectRecord).filter(Boolean) : [];
        const matchingReferences = contacts
          .filter(contact => from && contact?.wa_id === from)
          .map(contact => stringValue(contact?.user_id))
          .filter((reference): reference is string => reference !== undefined);
        const uniqueReferences = [...new Set(matchingReferences)];
        const reference = messageReference ?? (uniqueReferences.length === 1 ? uniqueReferences[0] : undefined);
        events.push({ ...base, senderE164: null, handoffReason: "unverified_sender", ...(reference ? { senderReference: reference } : {}) });
      }
    }
    for (const raw of (value.statuses as unknown[] | undefined) ?? []) {
      const status = objectRecord(raw);
      if (!status) throw new WebhookError(400);
      if (status.group_id != null || status.recipient_type === "group") continue;
      if (!["sent", "delivered", "read", "failed"].includes(String(status.status))) continue;
      const id = stringValue(status.id);
      const occurredAt = unixSecondsToIso(status.timestamp);
      if (!id || !occurredAt) throw new WebhookError(400);
      const attemptId = stringValue(status.biz_opaque_callback_data);
      const error = Array.isArray(status.errors) ? objectRecord(status.errors[0]) : undefined;
      const code = error && (typeof error.code === "number" || typeof error.code === "string") ? String(error.code) : undefined;
      events.push({ provider: "meta_cloud", accountId, type: "message_status", providerMessageId: id, status: status.status as "sent" | "delivered" | "read" | "failed", occurredAt, ...(attemptId ? { attemptId } : {}), ...(code ? { errorCode: code } : {}) });
    }
  }
  return events;
}

export function createMetaProvider(config: MetaConfig, options: ProviderOptions = {}): MetaWhatsAppProvider {
  return {
    provider: "meta_cloud", accountId: config.phoneNumberId,
    verifyChallenge(query) {
      const challenge = query.get("hub.challenge");
      if (query.getAll("hub.mode").length !== 1 || query.getAll("hub.verify_token").length !== 1 ||
          query.getAll("hub.challenge").length !== 1 || query.get("hub.mode") !== "subscribe" ||
          !constantTimeEqual(query.get("hub.verify_token") ?? "", config.verifyToken) || !challenge) {
        throw new WebhookError(403);
      }
      return challenge;
    },
    verifyWebhook(headers, rawBody) {
      const signature = headers.get("x-hub-signature-256") ?? "";
      const expected = `sha256=${createHmac("sha256", config.appSecret).update(rawBody).digest("hex")}`;
      if (!/^sha256=[a-f0-9]{64}$/.test(signature) || !constantTimeEqual(signature, expected)) throw new WebhookError(403);
      const payload = parseWebhookBody(rawBody);
      changes(payload, config.phoneNumberId);
      return payload;
    },
    normalizeWebhook(payload) { return normalize(payload, config.phoneNumberId); },
    async send(request: SendRequest): Promise<SendResult> {
      if (request.accountId !== config.phoneNumberId || !isE164(request.toE164) || !stringValue(request.attemptId)) return { status: "permanent_rejection", errorCode: "invalid_request" };
      let content: Record<string, unknown>;
      if (request.message.type === "text") {
        const now = (options.now ?? Date.now)();
        const last = Date.parse(request.lastCustomerMessageAt ?? "");
        if (!Number.isFinite(last) || last > now || now - last >= 24 * 60 * 60 * 1000) return { status: "permanent_rejection", errorCode: "outside_customer_service_window" };
        if (!stringValue(request.message.text)) return { status: "permanent_rejection", errorCode: "invalid_request" };
        content = { type: "text", text: { body: request.message.text } };
      } else {
        if (!stringValue(request.message.orderNumber)) return { status: "permanent_rejection", errorCode: "invalid_request" };
        content = { type: "template", template: { name: config.orderTemplateName, language: { code: config.orderTemplateLanguage }, components: [{ type: "body", parameters: [{ type: "text", text: request.message.orderNumber }] }] } };
      }
      const result = await postJson(options, `https://graph.facebook.com/${encodeURIComponent(config.graphVersion)}/${encodeURIComponent(config.phoneNumberId)}/messages`, { Authorization: `Bearer ${config.accessToken}` }, { messaging_product: "whatsapp", recipient_type: "individual", to: request.toE164.slice(1), biz_opaque_callback_data: request.attemptId, ...content });
      if ("result" in result) return result.result;
      const { response, payload } = result;
      const record = objectRecord(payload);
      if (response.ok) {
        const first = Array.isArray(record?.messages) ? objectRecord(record.messages[0]) : undefined;
        const id = stringValue(first?.id);
        return id && /^wamid\.[A-Za-z0-9_+\/=-]+$/.test(id) ? { status: "accepted", providerMessageId: id } : { status: "unknown", errorCode: "missing_message_id" };
      }
      const error = objectRecord(record?.error);
      const code = error && (typeof error.code === "number" || typeof error.code === "string") ? String(error.code) : `http_${response.status}`;
      const throttled = response.status >= 400 && response.status < 500 &&
        ["4", "80007", "130429", "131056"].includes(code);
      if (response.status === 429 || throttled) {
        const retryAfterAt = getRetryAfterAt(response, (options.now ?? Date.now)());
        return { status: "retryable_rejection", errorCode: code, ...(retryAfterAt ? { retryAfterAt } : {}) };
      }
      if (response.status === 408) return { status: "unknown", errorCode: code };
      if (response.status >= 400 && response.status < 500) return { status: "permanent_rejection", errorCode: code };
      return { status: "unknown", errorCode: code };
    },
  };
}
