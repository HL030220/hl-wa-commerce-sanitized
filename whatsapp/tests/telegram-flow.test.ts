import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { createActivationEnvelope } from "../activation-envelope.ts";
import { createAgent, type Tools } from "../ai/agent.ts";
import { createRag } from "../ai/rag.ts";
import { createMuteCache } from "../conversations.ts";
import { createPostgresWebhookStore } from "../db.ts";
import { createInbound } from "../inbound.ts";
import { createNotificationServer } from "../notification-api.ts";
import { createProviderRegistry } from "../providers/factory.ts";
import { createQueue } from "../queue.ts";
import { createSendLock } from "../send-lock.ts";
import { createWebhookServer } from "../webhooks.ts";

const database = process.env.WA_TEST_DATABASE_URL;
const redisUrl = process.env.WA_TEST_REDIS_URL;
const skip = !database || !redisUrl ? "需要 WA_TEST_DATABASE_URL 和 WA_TEST_REDIS_URL" : false;

test("Telegram 从鉴权回调经过防重、核验、人工接管和发送队列", { skip }, async t => {
  const schema = `wa_tg_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: database });
  const pool = new Pool({ connectionString: database, options: `-c search_path=${schema}` });
  // 隔离并行测试中不同 PostgreSQL schema 的发送锁和会话缓存。
  const redis = new Redis(redisUrl!, { keyPrefix: `${schema}:`, maxRetriesPerRequest: 0 });
  redis.on("error", () => {});
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    redis.disconnect();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
  const outgoing: { chat_id: string; text: string }[] = [];
  const providers = createProviderRegistry({ WA_PROVIDER: "evolution", WA_EVOLUTION_URL: "http://localhost:3005",
    WA_EVOLUTION_API_KEY: "fixture-key", WA_EVOLUTION_INSTANCE: "fixture", WA_EVOLUTION_WEBHOOK_SECRET: "fixture-secret",
    WA_TELEGRAM_BOT_TOKEN: "100:TestOnlyTokenPlaceholder", WA_TELEGRAM_WEBHOOK_SECRET: "telegram-fixture-secret",
  }, { fetch: async (_url, init) => {
    outgoing.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: { message_id: outgoing.length } });
  } });
  const envelope = createActivationEnvelope("fixture-activation-secret");
  const mute = createMuteCache(pool, redis);
  const queue = createQueue(pool, providers, createSendLock(redis));
  const activationToken = "t".repeat(43);
  const bound = new Set<string>();
  const order = { orderNumber: "38", orderStatus: "pending", fulfillmentStatus: "not_fulfilled", paymentStatus: "captured", totalMyr: 43,
    items: [{ title: "Ipoh White Coffee", quantity: 1 }] };
  let beginProduct!: () => void;
  const beganProduct = new Promise<void>(resolve => { beginProduct = resolve; });
  let completeProduct!: () => void;
  const deferredProduct = new Promise<void>(resolve => { completeProduct = resolve; });
  const tools: Tools = {
    async searchProducts() { beginProduct(); await deferredProduct; return []; },
    async createCheckoutLink() { return null; },
    async lookupOrderSecure({ address }, number, verification) {
      return number === "38" && (bound.has(address) || verification === "buyer@example.invalid") ? order : null;
    },
    async activateTelegram({ address }, token) {
      if (token !== activationToken) return null;
      bound.add(address);
      return { orderNumber: "38", orderId: "order_fixture" };
    },
  };
  const handler = createInbound(pool, mute, async () => null, undefined, {
    activationEnvelope: envelope, agent: createAgent(tools, createRag()), handoffIdleMinutes: 0,
  });
  const telegram = providers.get("telegram_bot");
  assert.ok(telegram);
  const webhook = createWebhookServer(telegram, createPostgresWebhookStore(pool, envelope));
  const support = (telegramEnabled: boolean) => createNotificationServer({ pool, queue, mute, telegramEnabled, internalToken: "fixture-service-token", operators: [
    { id: "fixture-operator", token: "fixture-support-token", permissions: ["handoffs:read", "handoffs:write"] },
  ], commerce: { confirmation: async () => null, page: async () => [] } });
  const listen = async (server: typeof webhook) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}`;
  };
  const webhookUrl = `${await listen(webhook)}/webhooks/telegram`;
  const consoleUrl = `${await listen(support(true))}/admin/whatsapp/handoffs`;
  const disabledConsoleUrl = `${await listen(support(false))}/admin/whatsapp/handoffs`;
  let updateId = 0;
  async function receive(chatId: number, text: string, id = ++updateId, secret = "telegram-fixture-secret") {
    const response = await fetch(webhookUrl, { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify({ update_id: id,
      message: { date: Math.floor(Date.now() / 1000), text, chat: { type: "private", id: chatId }, from: { username: "fixture_buyer" } } }) });
    return { status: response.status, id };
  }
  const headers = { authorization: "Bearer fixture-support-token" };
  const operatorReply = (id: string, action: "close" | "reply" | "note", data: object, origin = consoleUrl) => fetch(`${origin}/${id}/${action}`, { method: "POST",
    headers: { ...headers, "idempotency-key": randomUUID(), "content-type": "application/json" }, body: JSON.stringify(data) });
  const send = async (chat: number, expected: RegExp) => {
    assert.equal(await queue.runOnce(), true);
    assert.equal(outgoing.at(-1)?.chat_id, String(chat));
    assert.match(outgoing.at(-1)!.text, expected);
  };
  const run = async (chat: number, text: string, expected: RegExp) => {
    assert.equal((await receive(chat, text)).status, 200);
    assert.equal(await handler.runOnce(), true);
    await send(chat, expected);
  };

  assert.equal((await receive(101, "/start", ++updateId, "wrong")).status, 403);
  const start = await receive(101, "/start");
  assert.equal(start.status, 200);
  assert.equal((await receive(101, "/start", start.id)).status, 200);
  assert.equal(await handler.runOnce(), true, JSON.stringify((await pool.query("SELECT status, event_key FROM wa_webhook_events")).rows));
  await send(101, /HL AI Concierge.*#DEMO101/);
  assert.equal(await handler.runOnce(), false);
  assert.equal(await queue.runOnce(), false);
  const event = (await pool.query("SELECT event_key, conversation_key FROM wa_webhook_events")).rows;
  assert.equal(event.length, 1);
  assert.equal(event[0].conversation_key, "telegram_bot:100:tg:101");
  assert.match(event[0].event_key, /update:/);

  await run(101, `/start act_${activationToken}`, /HL order #38 is confirmed/);
  await send(101, /linked to this Telegram chat/);
  await run(101, "#38", /MYR 43\.00[\s\S]*address change or cancellation/);
  await run(202, "/start ord_38", /last 4 digits/);
  await run(202, "incorrect@example.invalid", /^We could not verify/);
  await run(202, "1857", /^We could not verify/);
  await run(202, "+60110000000", /connected to a human support agent/);
  const none = await (await fetch(`${consoleUrl}?channel=whatsapp`, { headers })).json();
  assert.equal(none.handoffs.length, 0);
  const { handoffs: [entry] } = await (await fetch(`${consoleUrl}?channel=telegram_bot`, { headers })).json();
  assert.match(entry.recipient_hint, /fixture_buyer.*tg:/);
  const detail = await (await fetch(`${consoleUrl}/${entry.id}`, { headers })).json();
  assert.match(detail.support_note.text, /^Channel: Telegram\nCategory: order_verification_failed\nRelated order: 38/);
  assert.doesNotMatch(JSON.stringify(detail), /incorrect@example\.invalid|60110000000|1857/);
  const stored = JSON.stringify((await pool.query("SELECT normalized_payload FROM wa_webhook_events")).rows);
  assert.doesNotMatch(stored, new RegExp(`${activationToken}|incorrect@example\\.invalid|60110000000|1857|activationEnvelope|verificationEnvelope`));
  const quiet = await receive(202, "Recommend tea");
  await handler.runOnce();
  assert.equal(await queue.runOnce(), false);
  assert.equal((await pool.query("SELECT processing_reason FROM wa_webhook_events WHERE normalized_payload->>'messageId' = $1", [`update:${quiet.id}`])).rows[0].processing_reason, "human_handoff");
  assert.equal((await operatorReply(entry.id, "reply", { reason: "Fixture reply", text: "Our team is reviewing the request." })).status, 202);
  await send(202, /Our team is reviewing/);
  assert.equal((await fetch(`${disabledConsoleUrl}/${entry.id}`, { headers })).status, 200);
  const pendingCount = async () => (await pool.query("SELECT count(*) FROM wa_notifications")).rows[0].count;
  const beforeDisabledReply = await pendingCount();
  const disabledReply = await operatorReply(entry.id, "reply", { reason: "Fixture reply", text: "Should not be sent." }, disabledConsoleUrl);
  assert.equal(disabledReply.status, 409);
  assert.deepEqual(await disabledReply.json(), { error: "Telegram channel is currently disabled" });
  assert.equal(await pendingCount(), beforeDisabledReply);
  assert.equal((await operatorReply(entry.id, "note", { supportNote: "Fixture history note" }, disabledConsoleUrl)).status, 200);
  const historical = await (await fetch(`${disabledConsoleUrl}/${entry.id}`, { headers })).json();
  assert.equal(historical.support_note.text, "Fixture history note");
  assert.equal((await operatorReply(entry.id, "close", { reason: "Fixture resume" }, disabledConsoleUrl)).status, 200);
  await run(202, "#DEMO101", /Sample order/);

  const working = await receive(101, "Recommend coffee");
  const waiting = handler.runOnce();
  await beganProduct;
  await receive(101, "My mug arrived broken");
  assert.equal(await handler.runPriority(), true);
  completeProduct();
  await waiting;
  await send(101, /connected to a human support agent/);
  assert.equal(await queue.runOnce(), false);
  const stale = await pool.query("SELECT processing_reason FROM wa_webhook_events WHERE normalized_payload->>'messageId' = $1", [`update:${working.id}`]);
  assert.equal(stale.rows[0].processing_reason, "stale_ai_reply");
  await run(101, "AI", /HL AI Concierge is ready again/);
});
