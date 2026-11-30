import { test } from "node:test";
import assert from "node:assert/strict";
import { createTelegramProvider } from "./index.ts";
import { isValidChannelRecipient } from "../shared.ts";

const config = { botToken: "123:token", webhookSecret: "secret" };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const update = { update_id: 12, message: { text: "/start storefront", date: 1700000000, chat: { id: 987, type: "private" }, from: { username: "visitor" } } };

test("Telegram 校验密钥并将私聊消息按更新编号规范化", () => {
  const provider = createTelegramProvider(config);
  assert.throws(() => provider.verifyWebhook(new Headers(), encode(update)), { status: 403 });
  const payload = provider.verifyWebhook(new Headers({ "x-telegram-bot-api-secret-token": "secret" }), encode(update));
  assert.deepEqual(provider.normalizeWebhook(payload), [{ provider: "telegram_bot", accountId: "123", type: "inbound_text", messageId: "update:12", text: "/start storefront", occurredAt: "2023-11-14T22:13:20.000Z", senderE164: "tg:987", senderDisplay: "@visitor" }]);
  assert.deepEqual(provider.normalizeWebhook({ ...update, message: { ...update.message, chat: { id: 987, type: "group" } } }), []);
  assert.equal(isValidChannelRecipient("telegram_bot", "tg:987"), true);
  assert.equal(isValidChannelRecipient("telegram_bot", "+60123456789"), false);
  assert.equal(isValidChannelRecipient("meta_cloud", "tg:987"), false);
});

test("Telegram 发送消息并按会话隔离编号及分类网关拒绝", async () => {
  let response = new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
  const provider = createTelegramProvider(config, { fetch: async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), { chat_id: "987", text: "Hello" });
    return response;
  }, now: () => 1700000000000 });
  const request = { accountId: "123", toE164: "tg:987", message: { type: "text" as const, text: "Hello" }, attemptId: "attempt" };
  assert.deepEqual(await provider.send(request), { status: "accepted", providerMessageId: "987:42" });
  response = new Response(JSON.stringify({ parameters: { retry_after: 10 } }), { status: 429 });
  assert.deepEqual(await provider.send(request), { status: "retryable_rejection", errorCode: "HTTP_429", retryAfterAt: "2023-11-14T22:13:30.000Z" });
  response = new Response("{}", { status: 403 });
  assert.deepEqual(await provider.send(request), { status: "permanent_rejection", errorCode: "HTTP_403" });
});
