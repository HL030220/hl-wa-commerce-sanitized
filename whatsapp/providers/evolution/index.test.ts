import { test } from "node:test";
import assert from "node:assert/strict";
import { createEvolutionProvider } from "./index.ts";
import { evolutionWebhookSample as sample } from "./fixtures.ts";
import { WebhookError } from "../types.ts";

const config = { url: "http://gateway:8080/", apiKey: "api-key", instance: "demo-wa", webhookSecret: "secret" };
const headers = new Headers({ "x-wa-webhook-secret": "secret" });
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const provider = createEvolutionProvider(config);

test("先认证密钥，再校验实例和正文", () => {
  assert.deepEqual(provider.verifyWebhook(headers, bytes(sample)), sample);
  assert.throws(() => provider.verifyWebhook(new Headers(), new TextEncoder().encode("{")), (e: unknown) => e instanceof WebhookError && e.status === 403);
  assert.throws(() => provider.verifyWebhook(headers, bytes({ ...sample, instance: "other" })), (e: unknown) => e instanceof WebhookError && e.status === 403);
  assert.throws(() => provider.verifyWebhook(headers, new TextEncoder().encode("{")), (e: unknown) => e instanceof WebhookError && e.status === 400);
});

test("已知事件结构错误返回 400，非文本和其他事件仍可过滤", () => {
  for (const input of [
    { ...sample, data: {} },
    { ...sample, data: { ...sample.data, messageTimestamp: null } },
    { ...sample, event: "messages.update", data: { status: "READ" } },
    { ...sample, event: "connection.update", data: {} },
    { ...sample, data: [sample.data, null] },
  ]) {
    assert.throws(() => provider.verifyWebhook(headers, bytes(input)),
      (e: unknown) => e instanceof WebhookError && e.status === 400);
  }
  const nonText = { ...sample, data: { ...sample.data, message: { imageMessage: {} } } };
  assert.deepEqual(provider.normalizeWebhook(provider.verifyWebhook(headers, bytes(nonText))), []);
  const otherEvent = { ...sample, event: "contacts.update", data: {} };
  assert.deepEqual(provider.normalizeWebhook(provider.verifyWebhook(headers, bytes(otherEvent))), []);
});

test("入站消息及可信身份，过滤本方、群组和广播", () => {
  assert.deepEqual(provider.normalizeWebhook(sample), [{ provider: "evolution", accountId: "demo-wa", type: "inbound_text", messageId: "message-123", text: "查询订单", occurredAt: "2026-01-02T03:04:05.000Z", senderE164: "+60123456789" }]);
  const update = (key: object) => ({ ...sample.data, key: { ...sample.data.key, ...key } });
  const input = { ...sample, data: [update({ fromMe: true }), update({ remoteJid: "123@g.us" }), update({ remoteJid: "status@broadcast" }), update({ remoteJid: "9988@lid" }), update({ remoteJid: "9988@lid", remoteJidAlt: "60123456789@s.whatsapp.net" })] };
  const events = provider.normalizeWebhook(input);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { provider: "evolution", accountId: "demo-wa", type: "inbound_text", messageId: "message-123", text: "查询订单", occurredAt: "2026-01-02T03:04:05.000Z", senderE164: null, senderReference: "9988@lid", handoffReason: "unverified_sender" });
  assert.equal(events[1].type === "inbound_text" && events[1].senderE164, "+60123456789");
  assert.deepEqual(provider.normalizeWebhook({ ...sample, instance: "other" }), []);
});

test("扁平回执和连接状态只使用实际事件时间", () => {
  const root = { instance: "demo-wa", event: "messages.update", date_time: "2026-01-02T03:04:05Z", data: [
    { keyId: "out-1", fromMe: true, remoteJid: "60123456789@s.whatsapp.net", status: "DELIVERY_ACK" },
    { keyId: "in-1", fromMe: false, remoteJid: "60123456789@s.whatsapp.net", status: "READ" },
    { keyId: "group-1", fromMe: true, remoteJid: "123@g.us", status: "READ" },
  ] };
  assert.deepEqual(provider.normalizeWebhook(root), [{ provider: "evolution", accountId: "demo-wa", type: "message_status", providerMessageId: "out-1", status: "delivered", occurredAt: "2026-01-02T03:04:05.000Z" }]);
  assert.deepEqual(provider.normalizeWebhook({ ...root, date_time: undefined }), []);
  assert.deepEqual(provider.normalizeWebhook({ ...root, event: "connection.update", data: { state: "open" } }), [{ provider: "evolution", accountId: "demo-wa", type: "connection_status", status: "connected", occurredAt: "2026-01-02T03:04:05.000Z" }]);
  assert.deepEqual(provider.normalizeWebhook({ ...root, event: "connection.update", data: { state: "refused" } }), [{ provider: "evolution", accountId: "demo-wa", type: "connection_status", status: "disconnected", occurredAt: "2026-01-02T03:04:05.000Z" }]);
  assert.deepEqual(provider.normalizeWebhook({ ...root, event: "connection.update", data: { state: "toString" } }), []);
  const update = root.data[0];
  assert.deepEqual(provider.normalizeWebhook({ ...root, data: { ...update, status: "constructor" } }), []);
  assert.deepEqual(provider.normalizeWebhook({ ...root, data: { ...update, status: "PLAYED" } }), [{ provider: "evolution", accountId: "demo-wa", type: "message_status", providerMessageId: "out-1", status: "read", occurredAt: "2026-01-02T03:04:05.000Z" }]);
});

test("订单确认及文本发送的载荷和响应", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher: typeof fetch = async (url, init) => { calls.push({ url: String(url), init }); return Response.json({ key: { id: "sent-1" } }); };
  const client = createEvolutionProvider(config, { fetch: fetcher });
  const base = { accountId: "demo-wa", toE164: "+60123456789", attemptId: "attempt-1" };
  assert.deepEqual(await client.send({ ...base, message: { type: "order_confirmation", orderNumber: "42" } }), { status: "accepted", providerMessageId: "sent-1" });
  assert.equal(calls[0].url, "http://gateway:8080/message/sendText/demo-wa");
  assert.equal(new Headers(calls[0].init?.headers).get("apikey"), "api-key");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { number: "60123456789", text: "Your order #42 is confirmed. Thank you for your purchase." });
  await client.send({ ...base, message: { type: "text", text: "Hello" } });
  assert.equal(JSON.parse(String(calls[1].init?.body)).text, "Hello");
});

test("模糊响应不能自动重发", async () => {
  const request = { accountId: "demo-wa", toE164: "+60123456789", attemptId: "a", message: { type: "text" as const, text: "Hello" } };
  for (const status of [400, 429, 500]) {
    const client = createEvolutionProvider(config, { fetch: async () => Response.json({}, { status }) });
    assert.deepEqual(await client.send(request), { status: "unknown", errorCode: `HTTP_${status}` });
  }
  const noId = createEvolutionProvider(config, { fetch: async () => Response.json({}) });
  assert.deepEqual(await noId.send(request), { status: "unknown", errorCode: "MISSING_MESSAGE_ID" });
  const unauthorized = createEvolutionProvider(config, { fetch: async () => Response.json({}, { status: 401 }) });
  assert.deepEqual(await unauthorized.send(request), { status: "permanent_rejection", errorCode: "HTTP_401" });
});
