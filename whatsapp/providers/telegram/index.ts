import { constantTimeEqual, isValidChannelRecipient, objectRecord, parseWebhookBody, postJson, stringValue, unixSecondsToIso } from "../shared.ts";
import { WebhookError, type ProviderOptions, type TelegramConfig, type TelegramProvider } from "../types.ts";

export function createTelegramProvider(config: TelegramConfig, options: ProviderOptions = {}): TelegramProvider {
  const identity = { provider: "telegram_bot" as const, accountId: config.botToken.split(":")[0] };
  return {
    ...identity,
    verifyWebhook(headers, rawBody) {
      const secret = headers.get("x-telegram-bot-api-secret-token");
      if (!secret || !config.webhookSecret || !constantTimeEqual(secret, config.webhookSecret)) throw new WebhookError(403);
      const payload = parseWebhookBody(rawBody);
      const root = objectRecord(payload);
      if (!root || !Number.isSafeInteger(root.update_id) || Number(root.update_id) < 0) throw new WebhookError(400);
      return payload;
    },
    normalizeWebhook(payload) {
      const root = objectRecord(payload);
      const message = objectRecord(root?.message);
      const chat = objectRecord(message?.chat);
      const from = objectRecord(message?.from);
      const text = stringValue(message?.text);
      const time = unixSecondsToIso(message?.date);
      if (!root || !Number.isSafeInteger(root.update_id) || Number(root.update_id) < 0 || chat?.type !== "private" ||
          !Number.isSafeInteger(chat.id) || Number(chat.id) <= 0 || !text || !time) return [];
      const username = typeof from?.username === "string" && /^[A-Za-z0-9_]{1,32}$/.test(from.username) ? `@${from.username}` : undefined;
      return [{ ...identity, type: "inbound_text", messageId: `update:${root.update_id}`, text,
        occurredAt: time, senderE164: `tg:${chat.id}`, ...(username ? { senderDisplay: username } : {}) }];
    },
    async send(request) {
      if (request.accountId !== identity.accountId || !isValidChannelRecipient(identity.provider, request.toE164)) {
        return { status: "permanent_rejection", errorCode: "INVALID_REQUEST" };
      }
      const text = request.message.type === "text" ? request.message.text : `Your order #${request.message.orderNumber} is confirmed. Thank you for your purchase.`;
      if (!text.trim()) return { status: "permanent_rejection", errorCode: "INVALID_REQUEST" };
      const chatId = request.toE164.slice(3);
      const result = await postJson(options, `https://api.telegram.org/bot${config.botToken}/sendMessage`, {}, { chat_id: chatId, text });
      if ("result" in result) return result.result;
      const { response, payload } = result;
      const body = objectRecord(payload);
      if (response.ok && body?.ok === true) {
        const id = objectRecord(body.result)?.message_id;
        if (Number.isSafeInteger(id) && Number(id) > 0) return { status: "accepted", providerMessageId: `${chatId}:${id}` };
        return { status: "unknown", errorCode: "MISSING_MESSAGE_ID" };
      }
      if (response.status === 429) {
        const seconds = objectRecord(body?.parameters)?.retry_after;
        const retryAfterAt = typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
          ? new Date((options.now?.() ?? Date.now()) + seconds * 1000).toISOString() : undefined;
        return { status: "retryable_rejection", errorCode: "HTTP_429", ...(retryAfterAt ? { retryAfterAt } : {}) };
      }
      if (response.status === 400 || response.status === 403 || response.status === 401) return { status: "permanent_rejection", errorCode: `HTTP_${response.status}` };
      return { status: "unknown", errorCode: `HTTP_${response.status}` };
    },
  };
}
