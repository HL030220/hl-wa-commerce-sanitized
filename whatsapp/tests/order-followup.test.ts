import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { test, type TestContext } from "node:test";
import { Pool } from "pg";
import { createCommerceClient } from "../commerce.ts";
import { createMuteCache } from "../conversations.ts";
import { createPostgresWebhookStore } from "../db.ts";
import { defaultCloseReason, handoffText } from "../handoffs.ts";
import { createClassifier, createInbound, resumeText } from "../inbound.ts";
import { createNotificationServer } from "../notification-api.ts";
import { createProviderRegistry } from "../providers/factory.ts";
import { createQueue } from "../queue.ts";
import { createQueueRedis, createSendLock } from "../send-lock.ts";
import { createWebhookServer, webhookPaths } from "../webhooks.ts";
import { startMockGateway } from "./mock-gateway.ts";

const database = process.env.WA_TEST_DATABASE_URL;
const redisUrl = process.env.WA_TEST_REDIS_URL;
const skip = !database || !redisUrl ? "需要 WA_TEST_DATABASE_URL 和 WA_TEST_REDIS_URL" : false;
const owner = "+60123456789";
const other = "+60123456780";
const question = "你好，帮我查一下订单进度。";
const promptText = "Please provide your order number, e.g. #123.";
const englishShippingQuestions = [
  "where is my package",
  "hello where is my order?",
  "hello where is my package？",
  "hello,when will my package arrive?",
  "Hi there， can you track my parcel?",
  "What's the status of my shipment?",
  "When is my order arriving?",
];

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function checkOrderFollowup(t: TestContext, channel: "evolution" | "meta_cloud", orderNumber: string, answer: string) {
  const url = new URL(database!);
  assert.ok([url, new URL(redisUrl!)].every(value => ["127.0.0.1", "localhost"].includes(value.hostname)));
  const schema = `wa_followup_${randomUUID().replaceAll("-", "")}`;
  const adminPool = new Pool({ connectionString: url.href });
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: url.href });
  const redis = createQueueRedis(redisUrl!);
  redis.on("error", () => {});
  const servers: Server[] = [];
  const gateway = await startMockGateway();
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await gateway.close();
    redis.disconnect();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await adminPool.end();
  });
  await adminPool.query(`CREATE SCHEMA ${schema}`);
  await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));

  const classified: string[] = [];
  const queried: { orderNumber: string; senderE164: string }[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    response.setHeader("content-type", "application/json");
    if (request.url === "/classify") {
      classified.push(body.text);
      if (englishShippingQuestions.includes(body.text) || /^where is order\b/i.test(body.text)) {
        response.writeHead(503).end();
        return;
      }
      // 重现裸单号交给分类器时返回非法意图的真机故障。
      const complete = /^查询订单 #(\d+)$/.exec(body.text);
      if (complete) {
        await handler.lookup(body.taskToken, { orderNumber: complete[1] });
        response.end(JSON.stringify({ intent: "lookup_order" }));
      } else response.end(JSON.stringify({ intent: body.text === question ? "ask_order_number" : "unrelated" }));
    } else if (request.url === "/internal/commerce/order-lookups") {
      queried.push(body);
      if (body.orderNumber === orderNumber && body.senderE164 === owner) {
        response.end(JSON.stringify({ orderNumber, orderStatus: "pending", fulfillmentStatus: "not_fulfilled" }));
      } else response.writeHead(404).end();
    } else response.writeHead(404).end();
  });
  servers.push(upstream);
  const upstreamOrigin = await listen(upstream);
  const commerce = createCommerceClient(upstreamOrigin, randomUUID());
  const workflow = createClassifier(`${upstreamOrigin}/classify`, randomUUID());
  const secret = randomUUID();
  const metaAccount = "12345";
  const registry = createProviderRegistry({
    WA_PROVIDER: channel, WA_EVOLUTION_URL: gateway.url, WA_EVOLUTION_API_KEY: "test-api-key",
    WA_EVOLUTION_INSTANCE: "test-followup", WA_EVOLUTION_WEBHOOK_SECRET: secret,
    WA_META_GRAPH_VERSION: "v26.0", WA_META_APP_SECRET: secret, WA_META_VERIFY_TOKEN: randomUUID(),
    WA_META_ACCESS_TOKEN: "mock-token", WA_META_PHONE_NUMBER_ID: metaAccount, WA_META_ORDER_TEMPLATE_NAME: "order_confirmation",
    WA_META_ORDER_TEMPLATE_LANGUAGE: "zh_CN",
  }, { fetch: gateway.localFetch });
  const mute = createMuteCache(pool, redis);
  let gatewayResult: (() => Promise<void>) | undefined;
  const queue = createQueue(pool, registry, createSendLock(redis), { afterGatewayResult: () => gatewayResult?.() ?? Promise.resolve() });
  const handler = createInbound(pool, mute, commerce.lookupOrder, workflow);
  const webhook = createWebhookServer(registry.active, createPostgresWebhookStore(pool));
  const operator = randomUUID();
  const nextOperator = randomUUID();
  const management = createNotificationServer({ pool, queue, commerce, internalToken: randomUUID(), inbound: handler, mute,
    operators: [
      { id: "test-agent", token: operator, permissions: ["handoffs:read", "handoffs:write"] },
      { id: "next-agent", token: nextOperator, permissions: ["handoffs:read"] },
    ],
  });
  servers.push(webhook, management);
  const callback = `${await listen(webhook)}${webhookPaths[channel]}`;
  const handoffs = `${await listen(management)}/admin/whatsapp/handoffs`;

  async function receive(sender: string, text: string, id = randomUUID()) {
    const phone = sender.slice(1);
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify(channel === "meta_cloud" ? {
      object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
        messaging_product: "whatsapp", metadata: { phone_number_id: metaAccount },
        messages: [{ id, from: phone, type: "text", timestamp: String(timestamp), text: { body: text } }],
      } }] }],
    } : {
      event: "messages.upsert", instance: "test-followup",
      data: { key: { id, remoteJid: `${phone}@s.whatsapp.net`, fromMe: false }, messageTimestamp: timestamp,
        message: { conversation: text } },
    });
    const headers = new Headers();
    if (channel === "meta_cloud") headers.set("x-hub-signature-256", `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
    else headers.set("x-wa-webhook-secret", secret);
    const result = await fetch(callback, { method: "POST", headers, body });
    assert.equal(result.status, 200);
    return id;
  }

  async function initiate(sender: string) {
    const id = await receive(sender, question);
    assert.equal(await handler.runOnce(), true);
    return id;
  }

  async function sent(sender: string, text: string) {
    const before = gateway.requests.length;
    assert.equal(await queue.runOnce(), true);
    assert.equal(gateway.requests.length, before + 1);
    const payload = gateway.requests.at(-1)?.body;
    assert.equal(payload?.to ?? payload?.number, sender.slice(1));
    const content = payload?.text;
    const actual = typeof content === "string" ? content : (content as { body?: string } | undefined)?.body;
    assert.equal(actual, text);
    assert.doesNotMatch(actual ?? "", /[\u4e00-\u9fff]/);
  }

  async function event(id: string) {
    return (await pool.query(
      `SELECT e.status, e.processing_reason, e.processing_attempts, t.order_number, t.result->>'status' AS result
       FROM wa_webhook_events e LEFT JOIN wa_ai_tasks t ON t.event_id = e.id
       WHERE e.normalized_payload->>'messageId' = $1`, [id],
    )).rows[0];
  }

  async function inactive(sender: string, reason = "order_followup_without_prompt") {
    const before = [classified.length, queried.length, gateway.requests.length];
    const id = await receive(sender, answer);
    assert.equal(await handler.runOnce(), true);
    assert.deepEqual(await event(id), { status: "processed", processing_reason: reason, processing_attempts: 0, order_number: null, result: null });
    assert.equal(await queue.runOnce(), false);
    assert.deepEqual([classified.length, queried.length, gateway.requests.length], before);
  }

  const statusText = `Order #${orderNumber} status: Pending. Fulfillment status: Not yet shipped.`;
  const retryText = (number: string) => `We could not verify order #${number} for this WhatsApp number. If there was a typo, please reply with the correct order number (e.g. #123); if you need human assistance, reply "human agent". If this is your order, please complete WhatsApp activation on your order confirmation page first.`;
  await t.test(`A 在追问刚抵达时只回 ${answer}，查单成功并跳过分类器`, async () => {
    await initiate(owner);
    assert.deepEqual(classified, [question]);
    assert.deepEqual(queried, []);
    // 网关已收到追问时马上回信，模拟发送结果还未写入数据库的时序。
    let processing: Promise<boolean> | undefined;
    let id: string | undefined;
    gatewayResult = async () => {
      id = await receive(owner, answer);
      processing = handler.runOnce();
    };
    await sent(owner, promptText);
    gatewayResult = undefined;
    assert.equal(await processing, true);
    assert.ok(id);
    await sent(owner, statusText);
    assert.deepEqual(classified, [question]);
    assert.deepEqual(queried, [{ orderNumber, senderE164: owner }]);
    assert.deepEqual(await event(id), { status: "processed", processing_reason: "lookup_order", processing_attempts: 1, order_number: orderNumber, result: "matched" });
  });

  await t.test("B 的续答沿用 B 的可信号码，回复不包含订单状态", async () => {
    await initiate(owner);
    await sent(owner, promptText);
    await inactive(other);
    await initiate(other);
    await sent(other, promptText);
    const before = classified.length;
    const id = await receive(other, answer);
    assert.equal(await handler.runOnce(), true);
    await sent(other, retryText(orderNumber));
    assert.equal(classified.length, before);
    assert.deepEqual(queried.at(-1), { orderNumber, senderE164: other });
    assert.deepEqual(await event(id), { status: "processed", processing_reason: "order_retry_prompt", processing_attempts: 1, order_number: orderNumber, result: "unavailable" });
  });

  await t.test("错号可纠正，越权三次转人工，自救并使用新版本续答", async () => {
    const wrong = await receive(owner, "查询订单 #999999");
    assert.equal(await handler.runOnce(), true);
    await sent(owner, retryText("999999"));
    assert.equal((await event(wrong)).processing_reason, "order_retry_prompt");
    const before = classified.length;
    await receive(owner, answer);
    assert.equal(await handler.runOnce(), true);
    await sent(owner, statusText);
    assert.equal(classified.length, before);
    const state = await pool.query(`SELECT order_miss_count, last_order_miss_at FROM wa_conversations c JOIN wa_webhook_events e USING (conversation_key) WHERE e.normalized_payload->>'messageId' = $1`, [wrong]);
    assert.deepEqual(state.rows[0], { order_miss_count: 0, last_order_miss_at: null });

    // 另一号码此前已失败一次，接着验证相同提示和阈值。
    const second = await receive(other, answer);
    assert.equal(await handler.runOnce(), true);
    await sent(other, retryText(orderNumber));
    assert.equal((await event(second)).processing_reason, "order_retry_prompt");
    const third = await receive(other, answer);
    assert.equal(await handler.runOnce(), true);
    await sent(other, handoffText);
    assert.equal((await event(third)).processing_reason, "order_unavailable");
    const handoff = (await pool.query(`SELECT h.id, h.conversation_key, c.version FROM wa_handoffs h JOIN wa_conversations c USING (conversation_key) WHERE h.status = 'open' AND h.reason = 'order_unavailable'`)).rows[0];
    assert.ok(handoff);
    assert.equal(await redis.get(`wa:handoff:${handoff.conversation_key}`), handoff.version);
    const ordinary = await receive(other, "刚才 AI 怎么了，运费 0 元？");
    assert.equal(await handler.runOnce(), true);
    assert.equal((await event(ordinary)).processing_reason, "human_handoff");
    assert.equal(await queue.runOnce(), false);
    const list = await fetch(handoffs, { headers: { authorization: `Bearer ${operator}` } });
    assert.equal(list.status, 200);
    const { handoffs: [entry] } = await list.json();
    assert.equal(entry.id, handoff.id);
    assert.equal(entry.recipient_hint, "+60******6780");
    assert.equal(entry.last_message_preview, "刚才 AI 怎么了，运费 0 元？");
    const resumed = await receive(other, "「AI」");
    assert.equal(await handler.runOnce(), true);
    assert.equal((await event(resumed)).processing_reason, "self_service_resumed");
    assert.equal(await redis.get(`wa:handoff:${handoff.conversation_key}`), null);
    const closed = (await pool.query(`SELECT h.status, h.closed_by, c.version, a.actor_id, a.reason FROM wa_handoffs h JOIN wa_conversations c USING (conversation_key) JOIN wa_admin_actions a ON a.target_id = h.id AND a.action = 'handoff_close' WHERE h.id = $1`, [handoff.id])).rows[0];
    assert.equal(closed.status, "closed");
    assert.equal(closed.closed_by, "customer_self_service");
    assert.equal(BigInt(closed.version), BigInt(handoff.version) + 1n);
    assert.equal(closed.actor_id, "customer:self_service");
    assert.equal(closed.reason, "Customer sent self-resume command");
    await sent(other, resumeText);
    await receive(other, "「AI」", resumed);
    assert.equal(await handler.runOnce(), false);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM wa_admin_actions WHERE target_id = $1 AND actor_id = 'customer:self_service'`, [handoff.id])).rows[0].count, 1);
    const version = (await pool.query(`SELECT n.conversation_version FROM wa_notifications n JOIN wa_webhook_events e ON n.business_key = 'ai_reply:' || e.id::text WHERE e.normalized_payload->>'messageId' = $1`, [resumed])).rows[0].conversation_version;
    assert.equal(version, closed.version);
    const classifications = classified.length;
    await receive(other, answer);
    assert.equal(await handler.runOnce(), true);
    await sent(other, retryText(orderNumber));
    assert.equal(classified.length, classifications);
  });

  await t.test("订单未匹配计数在 15 分钟后重新累计", async () => {
    const key = (await pool.query(
      `SELECT conversation_key FROM wa_webhook_events WHERE normalized_payload->>'senderE164' = $1 LIMIT 1`, [other],
    )).rows[0].conversation_key;
    await pool.query(
      `UPDATE wa_conversations SET order_miss_count = 2, last_order_miss_at = clock_timestamp() - interval '16 minutes'
       WHERE conversation_key = $1`, [key],
    );
    const id = await receive(other, `查询订单 #${orderNumber}`);
    assert.equal(await handler.runOnce(), true);
    assert.equal((await event(id)).processing_reason, "order_retry_prompt");
    const { rows: [state] } = await pool.query(
      `SELECT order_miss_count, last_order_miss_at >= clock_timestamp() - interval '15 minutes' AS recent
       FROM wa_conversations WHERE conversation_key = $1`, [key],
    );
    assert.deepEqual(state, { order_miss_count: 1, recent: true });
    await sent(other, retryText(orderNumber));
  });

  await t.test("静默超时后当条完整查单继续分类，旧接管写入审计", async () => {
    await receive(owner, "我要转人工客服。");
    assert.equal(await handler.runPriority(), true);
    await sent(owner, handoffText);
    const handoff = (await pool.query(`SELECT id, conversation_key FROM wa_handoffs WHERE status = 'open' AND reason = 'human_requested'`)).rows[0];
    const reply = await fetch(`${handoffs}/${handoff.id}/reply`, { method: "POST", headers: {
      authorization: `Bearer ${operator}`, "idempotency-key": randomUUID(), "content-type": "application/json",
    }, body: JSON.stringify({ reason: "测试最近客服活动", text: "An agent is looking into your request." }) });
    assert.equal(reply.status, 202);
    await sent(owner, "An agent is looking into your request.");
    await pool.query(`UPDATE wa_handoffs SET opened_at = clock_timestamp() - interval '31 minutes' WHERE id = $1`, [handoff.id]);
    await pool.query(`UPDATE wa_webhook_events SET received_at = clock_timestamp() - interval '31 minutes' WHERE conversation_key = $1`, [handoff.conversation_key]);
    const active = await receive(owner, "客服仍在处理吗？");
    assert.equal(await handler.runOnce(), true);
    assert.equal((await event(active)).processing_reason, "human_handoff");
    assert.equal(await queue.runOnce(), false);
    await pool.query(`UPDATE wa_notifications SET created_at = clock_timestamp() - interval '31 minutes' WHERE conversation_key = $1 AND kind = 'agent_reply'`, [handoff.conversation_key]);
    await pool.query(`UPDATE wa_webhook_events SET received_at = clock_timestamp() - interval '31 minutes' WHERE normalized_payload->>'messageId' = $1`, [active]);
    const before = classified.length;
    const id = await receive(owner, `查询订单 #${orderNumber}`);
    assert.equal(await handler.runOnce(), true);
    await sent(owner, statusText);
    assert.equal((await event(id)).processing_reason, "lookup_order");
    assert.equal(classified.length, before + 1);
    assert.equal(await redis.get(`wa:handoff:${handoff.conversation_key}`), null);
    const closed = (await pool.query(`SELECT h.closed_by, a.actor_id FROM wa_handoffs h JOIN wa_admin_actions a ON a.target_id = h.id AND a.action = 'handoff_close' WHERE h.id = $1`, [handoff.id])).rows[0];
    assert.deepEqual(closed, { closed_by: "system_idle_timeout", actor_id: "system:idle_timeout" });
  });

  await t.test("客户发送 0 自救后，未发出的恢复提示不能触发裸单号续答", async () => {
    await receive(owner, "human agent");
    assert.equal(await handler.runPriority(), true);
    await sent(owner, handoffText);
    await receive(owner, "0");
    assert.equal(await handler.runOnce(), true);
    const early = await receive(owner, answer);
    assert.equal(await handler.runOnce(), true);
    assert.equal((await event(early)).processing_reason, "order_followup_without_prompt");
    await sent(owner, resumeText);
    // 上一条入站已经消费追问，需再次自救才能获得新的有效追问。
    await inactive(owner);
    await receive(owner, "agent");
    assert.equal(await handler.runPriority(), true);
    await sent(owner, handoffText);
    await receive(owner, "0");
    assert.equal(await handler.runOnce(), true);
    await sent(owner, resumeText);
    const before = classified.length;
    await receive(owner, answer);
    assert.equal(await handler.runOnce(), true);
    await sent(owner, statusText);
    assert.equal(classified.length, before);
  });

  await t.test("人工接管时只入库，关闭后旧追问失效", async () => {
    await receive(owner, "我要转人工客服。");
    assert.equal(await handler.runPriority(), true);
    await sent(owner, handoffText);
    await inactive(owner, "human_handoff");
    const headers = { authorization: `Bearer ${operator}` };
    const list = await fetch(handoffs, { headers });
    assert.equal(list.status, 200);
    const { id } = (await list.json()).handoffs.find((entry: { reason: string }) => entry.reason === "human_requested");
    const closed = await fetch(`${handoffs}/${id}/close`, { method: "POST", headers: { ...headers, "idempotency-key": randomUUID() },
      body: JSON.stringify({ reason: "测试完成" }),
    });
    assert.equal(closed.status, 200);
    await inactive(owner);
    await initiate(owner);
    await sent(owner, promptText);
    const before = classified.length;
    await receive(owner, answer);
    assert.equal(await handler.runOnce(), true);
    await sent(owner, statusText);
    assert.equal(classified.length, before);
  });

  await t.test("内部备注跨接管保存，同事能读到，其他客户和对外消息不包含备注", async () => {
    const reader = { authorization: `Bearer ${nextOperator}` };
    const writer = { authorization: `Bearer ${operator}` };
    const detail = async (id: string) => {
      const response = await fetch(`${handoffs}/${id}`, { headers: reader });
      assert.equal(response.status, 200);
      return response.json();
    };
    const post = (id: string, action: string, body: object, headers = writer, key = randomUUID()) =>
      fetch(`${handoffs}/${id}/${action}`, {
        method: "POST", headers: { ...headers, "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(body),
      });
    const readList = async (status: string) => (await (await fetch(`${handoffs}?status=${status}`, { headers: reader })).json()).handoffs;
    const closed = await readList("closed");
    const oldId = closed.find((entry: { reason: string }) => entry.reason === "human_requested").id;
    const otherId = closed.find((entry: { recipient_hint: string }) => entry.recipient_hint === "+60******6780").id;
    assert.equal((await detail(oldId)).support_note.text, "测试完成");
    const otherNote = (await detail(otherId)).support_note;
    assert.equal(otherNote.actor_id, "system:handoff");
    assert.match(otherNote.text, /^Channel: WhatsApp\nCategory: order_verification_failed/);

    const open = async () => {
      await receive(owner, "human agent");
      assert.equal(await handler.runPriority(), true);
      await sent(owner, handoffText);
      const [entry] = await readList("open");
      return entry;
    };
    const entry = await open();
    assert.notEqual(entry.id, oldId);
    assert.equal(entry.has_support_note, true);
    assert.equal((await detail(entry.id)).support_note.text, "测试完成");

    const supportNote = "待核对付款\n请联系客户确认";
    const writesBefore = gateway.requests.length;
    assert.equal((await post(entry.id, "note", { supportNote }, reader)).status, 403);
    assert.equal((await post(entry.id, "note", { supportNote: "a".repeat(501) })).status, 400);
    const key = randomUUID();
    assert.equal((await post(entry.id, "note", { supportNote }, writer, key)).status, 200);
    assert.equal((await post(entry.id, "note", { supportNote }, writer, key)).status, 200);
    assert.equal((await post(entry.id, "note", { supportNote: "其他内容" }, writer, key)).status, 409);
    const saved = await detail(entry.id);
    assert.equal(saved.support_note.text, supportNote);
    assert.equal(saved.support_note.actor_id, "test-agent");
    assert.ok(saved.support_note.created_at);
    assert.ok(saved.messages.every((message: { text: string }) => message.text !== supportNote));
    assert.equal(await queue.runOnce(), false);
    assert.equal(gateway.requests.length, writesBefore);

    const draft = "付款已核对，等待仓库发货";
    assert.equal((await post(entry.id, "close", { reason: defaultCloseReason, supportNote: draft })).status, 200);
    assert.equal((await post(entry.id, "close", { reason: defaultCloseReason, supportNote: "关闭失败的备注" })).status, 409);
    const reopened = await open();
    assert.notEqual(reopened.id, entry.id);
    assert.equal(reopened.has_support_note, true);
    assert.equal((await detail(reopened.id)).support_note.text, draft);
    assert.deepEqual((await detail(otherId)).support_note, otherNote);
    assert.equal((await post(reopened.id, "close", { reason: defaultCloseReason })).status, 200);
    assert.equal((await detail(reopened.id)).support_note.text, draft);
    assert.equal((await post(reopened.id, "note", { supportNote: "" })).status, 200);
    assert.equal((await detail(oldId)).support_note, null);
    assert.equal((await readList("closed")).find((item: { id: string }) => item.id === reopened.id).has_support_note, false);
  });

  await t.test("未发出、已消费或已过期的追问不能触发续答", async () => {
    await inactive(owner);
    await initiate(owner);
    const early = await receive(owner, answer);
    await sent(owner, promptText);
    const before = [classified.length, queried.length, gateway.requests.length];
    assert.equal(await handler.runOnce(), true);
    assert.equal((await event(early)).processing_reason, "order_followup_without_prompt");
    assert.deepEqual([classified.length, queried.length, gateway.requests.length], before);

    const promptId = await initiate(owner);
    await sent(owner, promptText);
    const aged = await pool.query(
      `UPDATE wa_notification_history h SET created_at = clock_timestamp() - interval '16 minutes'
       FROM wa_notifications n JOIN wa_webhook_events e ON n.business_key = 'ai_reply:' || e.id::text
       WHERE h.notification_id = n.id AND h.status = 'dispatching' AND e.normalized_payload->>'messageId' = $1`, [promptId],
    );
    assert.equal(aged.rowCount, 1);
    await inactive(owner);
  });

  await t.test("英文查单无需分类器，缺单号追问并按可信号码校验归属", async () => {
    const before = classified.length;
    const lookupsBefore = queried.length;
    for (const question of ["where is order?", ...englishShippingQuestions]) {
      const questionId = await receive(owner, question);
      assert.equal(await handler.runOnce(), true);
      await sent(owner, promptText);
      assert.equal((await event(questionId)).processing_reason, "ask_order_number");
    }
    assert.equal(queried.length, lookupsBefore);

    const followupId = await receive(owner, answer);
    assert.equal(await handler.runOnce(), true);
    await sent(owner, statusText);
    assert.equal((await event(followupId)).result, "matched");

    const lookupId = await receive(owner, `where is order #${orderNumber}`);
    assert.equal(await handler.runOnce(), true);
    await sent(owner, statusText);
    assert.equal((await event(lookupId)).result, "matched");

    const etaId = await receive(owner, `Hello, when will my package #${orderNumber} arrive?`);
    assert.equal(await handler.runOnce(), true);
    await sent(owner, statusText);
    assert.equal((await event(etaId)).result, "matched");

    const otherId = await receive(other, `Hi, where is my parcel #${orderNumber}?`);
    assert.equal(await handler.runOnce(), true);
    await sent(other, retryText(orderNumber));
    assert.equal((await event(otherId)).result, "unavailable");
    assert.deepEqual(queried.slice(lookupsBefore).map(({ senderE164 }) => senderE164), [owner, owner, owner, other]);
    assert.ok(queried.slice(lookupsBefore).every(query => query.orderNumber === orderNumber));
    assert.equal(classified.length, before);
    const open = await pool.query("SELECT 1 FROM wa_handoffs WHERE status = 'open'");
    assert.equal(open.rowCount, 0);
  });

  await t.test("问候回复英文开场白，接受单号续答并保留人工接管", async () => {
    const before = classified.length;
    const greeting = await receive(owner, "hello");
    assert.equal(await handler.runOnce(), true);
    await sent(owner, 'Hi! Welcome to HL. To check your order, reply with your order number (e.g. #123). For help from our team, reply "human agent".');
    assert.equal((await event(greeting)).processing_reason, "greeting");

    const lookupId = await receive(owner, answer);
    assert.equal(await handler.runOnce(), true);
    await sent(owner, statusText);
    assert.equal((await event(lookupId)).result, "matched");
    assert.deepEqual(queried.at(-1), { orderNumber, senderE164: owner });

    const handoffId = await receive(owner, "Hi, where is my package? I need a human agent");
    assert.equal(await handler.runPriority(), true);
    await sent(owner, handoffText);
    assert.equal((await event(handoffId)).processing_reason, "human_requested");
    const muted = await receive(owner, "Hello! 👋");
    assert.equal(await handler.runOnce(), true);
    assert.equal((await event(muted)).processing_reason, "human_handoff");
    assert.equal(await queue.runOnce(), false);
    const mutedLookup = await receive(owner, "hello,when will my package arrive?");
    assert.equal(await handler.runOnce(), true);
    assert.equal((await event(mutedLookup)).processing_reason, "human_handoff");
    assert.equal(await queue.runOnce(), false);
    assert.equal(classified.length, before);
  });
}

test("Evolution 半角井号续答使用会话状态和可信发信号码", { skip },
  t => checkOrderFollowup(t, "evolution", "3", "#3"));
test("Meta 全角井号续答使用会话状态和可信发信号码", { skip },
  t => checkOrderFollowup(t, "meta_cloud", "1", "＃1"));

