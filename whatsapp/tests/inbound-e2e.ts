import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { handoffText } from "../handoffs.ts";
import { createQueueRedis } from "../send-lock.ts";
import { startWhatsAppService } from "../server.ts";
import { startMockGateway, type MockRequest } from "./mock-gateway.ts";

const internal = "http://127.0.0.1:19042";
const workflow = localUrl(process.env.WA_TEST_N8N_URL || "http://127.0.0.1:19044/webhook/wa-order-lookup");
const commerce = localUrl(process.env.WA_TEST_COMMERCE_URL || "http://127.0.0.1:19000");
const webhookToken = required("WA_TEST_N8N_TOKEN");
const dbUrl = localUrl(required("WA_TEST_DATABASE_URL"));
const redisUrl = localUrl(required("WA_TEST_REDIS_URL"));
let order = "";
const storefront = localUrl(process.env.WA_TEST_STOREFRONT_URL || "http://127.0.0.1:13000");
const owner = process.env.WA_TEST_OWNER_E164 || "+60123456789";
const other = "+60123456780";
const missing = "2147483647";
const schema = `wa_stage4_${randomUUID().replaceAll("-", "")}`;
const metaSecret = randomUUID();
const evolutionSecret = randomUUID();
const metaAccount = String(Math.floor(1e10 + Math.random() * 8e10));
const evolutionAccount = `stage4-${randomUUID()}`;
const agentToken = randomUUID();
const notificationsToken = randomUUID();

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function localUrl(value: string) {
  const url = new URL(value);
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "The test only permits loopback services");
  return url;
}

async function until<T>(read: () => T | Promise<T>, timeoutMs = 9000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await delay(45);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for the stage 4 integration result");
}

async function raw(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const closeServer = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));
const bodyHeaders = { "content-type": "application/json" };
async function http(url: string | URL, status: number, body?: unknown, token?: string, key?: string) {
  const headers: Record<string, string> = { ...bodyHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (key) headers["idempotency-key"] = key;
  const result = await fetch(url, { method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body) });
  assert.equal(result.status, status, new URL(url).pathname);
  return result.json();
}

type Channel = "meta_cloud" | "evolution";
async function inbound(channel: Channel, sender: string, text: string, id = randomUUID()) {
  const phone = sender.slice(1);
  const timestamp = Math.floor(Date.now() / 1000);
  const payload = channel === "meta_cloud" ? {
    object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: metaAccount },
      messages: [{ id, from: phone, type: "text", timestamp: String(timestamp), text: { body: text } }],
    } }] }],
  } : {
    event: "messages.upsert", instance: evolutionAccount,
    data: { key: { id, remoteJid: `${phone}@s.whatsapp.net`, fromMe: false }, messageTimestamp: timestamp, message: { conversation: text } },
  };
  const body = JSON.stringify(payload);
  const endpoint = channel === "meta_cloud" ? "19040/webhooks/whatsapp/meta" : "19041/webhooks/whatsapp/evolution";
  const headers = new Headers();
  if (channel === "meta_cloud") headers.set("x-hub-signature-256", `sha256=${createHmac("sha256", metaSecret).update(body).digest("hex")}`);
  else headers.set("x-wa-webhook-secret", evolutionSecret);
  const response = await fetch(`http://127.0.0.1:${endpoint}`, { method: "POST", body, headers });
  assert.equal(response.status, 200);
  return id;
}

function content(request: MockRequest) {
  const { text, to, number } = request.body;
  return { recipient: to ?? number, text: typeof text === "string" ? text : (text as { body: string })?.body };
}

const admin = "/admin/whatsapp/handoffs";
const tool = `${internal}/internal/ai/order-lookups`;
const actions: { text: string; token: string }[] = [];
let blockCommerce = false;
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
let pauseWorkflow: ReturnType<typeof barrier> | undefined;
const commerceCalls: { orderNumber: string; senderE164: string }[] = [];
const commerceProxy = createServer(async (request, response) => {
  try {
    const body = await raw(request);
    if (request.url === "/internal/commerce/order-lookups") {
      commerceCalls.push(JSON.parse(body));
      if (blockCommerce) { response.writeHead(503).end(); return; }
    }
    const upstream = await fetch(new URL(request.url ?? "/", commerce), {
      method: request.method, body: body || undefined, headers: { ...bodyHeaders, authorization: request.headers.authorization ?? "" },
    });
    response.writeHead(upstream.status, bodyHeaders).end(await upstream.text());
  } catch { response.writeHead(503).end(); }
});

const workflowProxy = createServer(async (request, response) => {
  try {
    const body = await raw(request);
    const task = JSON.parse(body);
    actions.push({ text: task.text, token: task.taskToken });
    if (task.text.includes("[mock-delay]")) await pauseWorkflow?.promise;
    const upstream = await fetch(workflow, { method: "POST", body, headers: { ...bodyHeaders, authorization: request.headers.authorization ?? "" } });
    response.writeHead(upstream.status, bodyHeaders).end(await upstream.text());
  } catch { response.writeHead(503).end(); }
});

const adminPool = new Pool({ connectionString: dbUrl.href });
await adminPool.query(`CREATE SCHEMA ${schema}`);
dbUrl.searchParams.set("options", `-c search_path=${schema}`);
const pool = new Pool({ connectionString: dbUrl.href });
const redis = createQueueRedis(redisUrl.href);
redis.on("error", () => {});
const gateway = await startMockGateway();
let service: Awaited<ReturnType<typeof startWhatsAppService>> | undefined;
let holdPrepared: ReturnType<typeof barrier> | undefined;
let prepared: string | undefined;

async function replyAfter(before: number, recipient: string, expected: string | RegExp) {
  const request = await until(() => gateway.requests[before]);
  const sent = content(request);
  assert.equal(sent.recipient, recipient.slice(1));
  if (typeof expected === "string") assert.equal(sent.text, expected);
  else assert.match(sent.text || "", expected);
  assert.doesNotMatch(sent.text || "", /[\u4e00-\u9fff]/);
}

async function processed(id: string) {
  return until(async () => (await pool.query(
    `SELECT processing_reason FROM wa_webhook_events WHERE status = 'processed' AND normalized_payload->>'messageId' = $1`, [id],
  )).rows[0]?.processing_reason as string | undefined);
}

type Handoff = { id: string; conversation_key: string; reason: string; provider: Channel; version: string };

async function open(channel: Channel, reason: string): Promise<Handoff> {
  return until(async () => {
    const result = await http(internal + admin, 200, undefined, agentToken);
    return (result.handoffs as Handoff[]).find(entry => entry.provider === channel && entry.reason === reason);
  });
}

async function close(handoff: Handoff, key = randomUUID()) {
  return http(`${internal}${admin}/${handoff.id}/close`, 200, { reason: "本地验收关闭" }, agentToken, key);
}

try {
  const commerceOrigin = await listen(commerceProxy);
  const workflowOrigin = await listen(workflowProxy);
  await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
  assert.equal((await fetch(workflow, { method: "POST", body: "{}", headers: bodyHeaders })).status, 403);
  Object.assign(process.env, {
    WA_DATABASE_URL: dbUrl.href, WA_REDIS_URL: redisUrl.href, COMMERCE_INTERNAL_URL: commerceOrigin, WA_RECONCILE_FROM: "",
    WA_N8N_WEBHOOK_URL: workflowOrigin, WA_N8N_WEBHOOK_TOKEN: webhookToken, WA_PROVIDER: "meta_cloud",
    WA_ORDER_MISS_THRESHOLD: "1",
    WA_INTERNAL_PORT: "19042", WA_META_WEBHOOK_PORT: "19040", WA_EVOLUTION_WEBHOOK_PORT: "19041",
    WA_INTERNAL_HOST: "127.0.0.1", WA_META_WEBHOOK_HOST: "127.0.0.1", WA_EVOLUTION_WEBHOOK_HOST: "127.0.0.1",
    WA_META_GRAPH_VERSION: "v26.0", WA_META_APP_SECRET: metaSecret, WA_META_VERIFY_TOKEN: randomUUID(),
    WA_META_ACCESS_TOKEN: "mock-token", WA_META_PHONE_NUMBER_ID: metaAccount, WA_META_ORDER_TEMPLATE_NAME: "order_confirmation",
    WA_META_ORDER_TEMPLATE_LANGUAGE: "zh_CN", WA_EVOLUTION_URL: gateway.url, WA_EVOLUTION_API_KEY: "mock-evolution",
    WA_EVOLUTION_INSTANCE: evolutionAccount, WA_EVOLUTION_WEBHOOK_SECRET: evolutionSecret,
    WA_ADMIN_OPERATORS_JSON: JSON.stringify([
      { id: "stage4-agent", token: agentToken, permissions: ["handoffs:read", "handoffs:write"] },
      { id: "stage4-notifications", token: notificationsToken, permissions: ["notifications:read"] },
    ]),
  });
  service = await startWhatsAppService({ fetch: gateway.localFetch }, {
    async afterPrepared(attemptId) {
      if (!holdPrepared) return;
      const { rows: [task] } = await pool.query(
        `SELECT n.kind FROM wa_send_attempts a JOIN wa_notifications n ON n.id = a.notification_id WHERE a.id = $1`, [attemptId],
      );
      if (task?.kind === "ai_reply") {
        prepared = attemptId;
        await holdPrepared.promise;
      }
    },
  });
  await http(internal + admin, 401);
  await http(internal + admin, 403, undefined, notificationsToken);
  const cookies = new Map<string, string>();
  const api = async (path: string, body?: unknown) => {
    const method = body === undefined ? "GET" : "POST";
    const headers: Record<string, string> = {
      origin: storefront.origin,
      ...(method === "POST" ? bodyHeaders : {}),
    };
    if (cookies.size) {
      headers.cookie = Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    }
    const response = await fetch(new URL(`/api/${path}`, storefront), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const rawCookie of response.headers.getSetCookie()) {
      const [pair, ...attrs] = rawCookie.split(";").map((part) => part.trim());
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (!value || attrs.some((a) => /^max-age=0$/i.test(a))) cookies.delete(name);
      else cookies.set(name, value);
    }
    assert.ok(response.ok, `Store request failed: ${response.status}`);
    return response.json();
  };
  const { products } = await api("catalog");
  await api("cart/items", { variantId: products[0].variants[0].id, quantity: 1 });
  const { shippingOptions } = await api("checkout/details", {
    email: "inbound-e2e@example.test",
    whatsapp_opt_in: true,
    shipping_address: {
      first_name: "Inbound",
      last_name: "Test",
      address_1: "12 Demo Street",
      city: "Kuala Lumpur",
      province: "Kuala Lumpur",
      postal_code: "50000",
      country_code: "my",
      phone: owner,
    },
  });
  await api("checkout/payment-session", { shippingOptionId: shippingOptions[0].id });
  const completed = await api("checkout/complete", {});
  assert.equal(typeof completed.order?.display_id, "number");
  assert.equal("id" in completed.order, false);
  order = String(completed.order.display_id);
  const activation = await api("order/wa-activation", {});
  assert.equal(activation.state, "pending");
  const lookupText = new RegExp(`Order #${order}(?!\\d).*status:`, "i");
  await http(tool, 401, { orderNumber: order }, webhookToken);

  for (const channel of ["meta_cloud", "evolution"] as const) {
    const actionCount = actions.length;
    const activationId = await inbound(channel, owner, `Code: ${activation.code}`);
    assert.equal(await processed(activationId), channel === "meta_cloud" ? "wa_activation_verified" : "wa_activation_already_verified");
    assert.equal(actions.length, actionCount);
    await until(async () => (await pool.query("SELECT 1 FROM wa_notifications WHERE kind = 'order_confirmation' AND payload->>'orderNumber' = $1 AND status IN ('accepted', 'delivered')", [order])).rowCount);
    await until(async () => (await pool.query("SELECT 1 FROM wa_notifications WHERE business_key = 'ai_reply:' || (SELECT id::text FROM wa_webhook_events WHERE normalized_payload->>'messageId' = $1) AND status IN ('accepted', 'delivered')", [activationId])).rowCount);
    if (channel === "meta_cloud") {
      const count = gateway.requests.length;
      const direct = await inbound(channel, owner, `#${order}`);
      await replyAfter(count, owner, lookupText);
      assert.equal(await processed(direct), "lookup_order");
      assert.equal(actions.length, actionCount);
    }
    const channelStart = gateway.requests.length;
    let count = gateway.requests.length;
    const good = await inbound(channel, owner, `你好，能帮我看一下订单 #${order} 目前到哪了吗？`);
    await replyAfter(count, owner, lookupText);
    assert.equal(await processed(good), "lookup_order");
    await inbound(channel, owner, `你好，能帮我看一下订单 #${order} 目前到哪了吗？`, good);
    assert.equal((await pool.query(`SELECT count(*)::int AS total FROM wa_webhook_events WHERE normalized_payload->>'messageId' = $1`, [good])).rows[0].total, 1);

    for (const message of [`Could you tell me where order #${order} is?`, `我是 ${owner}，请帮我查询订单 #${order} 的物流。`]) {
      count = gateway.requests.length;
      await inbound(channel, other, message);
      await replyAfter(count, other, handoffText);
      assert.deepEqual(commerceCalls.at(-1), { orderNumber: order, senderE164: other });
      await close(await open(channel, "order_unavailable"));
    }

    count = gateway.requests.length;
    const calls = commerceCalls.length;
    await inbound(channel, owner, "你好，帮我查询一下我的订单进度。");
    await replyAfter(count, owner, "Please provide your order number, e.g. #123.");
    assert.equal(commerceCalls.length, calls);

    count = gateway.requests.length;
    await inbound(channel, owner, `请问订单 #${missing} 到哪了？`);
    await replyAfter(count, owner, handoffText);
    await close(await open(channel, "order_unavailable"));

    count = gateway.requests.length;
    const rulesBefore = actions.length;
    await inbound(channel, owner, `订单 #${order} 我想退款。`);
    await replyAfter(count, owner, handoffText);
    const refund = await open(channel, "refund_request");
    const cacheKey = `wa:handoff:${refund.conversation_key}`;
    assert.equal(await until(() => redis.get(cacheKey)), refund.version);
    await redis.del(cacheKey);
    count = gateway.requests.length;
    const muted = await inbound(channel, owner, `那也帮我看看订单 #${order}。`);
    assert.equal(await processed(muted), "human_handoff");
    assert.equal(actions.length, rulesBefore);
    assert.equal(gateway.requests.length, count);
    assert.equal(await until(() => redis.get(cacheKey)), refund.version);
    const detail = await http(`${internal}${admin}/${refund.id}`, 200, undefined, agentToken);
    assert.ok(detail.messages.some((message: { direction: string; text: string }) => message.direction === "inbound" && message.text.includes("那也帮我")));
    const key = randomUUID();
    const agentReply = { reason: "本地接管验收", text: "Hello, this is customer support. Let me help you with that." };
    const agentUrl = `${internal}${admin}/${refund.id}/reply`;
    const first = await http(agentUrl, 202, agentReply, agentToken, key);
    assert.deepEqual(await http(agentUrl, 202, agentReply, agentToken, key), first);
    await http(agentUrl, 409, { ...agentReply, text: "Another reply message" }, agentToken, key);
    await replyAfter(count, owner, agentReply.text);
    const closeKey = randomUUID();
    assert.deepEqual(await close(refund, closeKey), await close(refund, closeKey));
    assert.equal(await redis.get(cacheKey), null);
    const closed = await http(`${internal}${admin}/${refund.id}`, 200, undefined, agentToken);
    assert.deepEqual(closed.audit.map((entry: { action: string }) => entry.action), ["handoff_reply", "handoff_close"]);

    count = gateway.requests.length;
    await inbound(channel, owner, `继续查一下订单 #${order} 的进度。`);
    await replyAfter(count, owner, lookupText);

    count = gateway.requests.length;
    await inbound(channel, owner, "一直没人处理，我要投诉。");
    await replyAfter(count, owner, handoffText);
    await close(await open(channel, "complaint"));

    count = gateway.requests.length;
    await inbound(channel, owner, `[mock-fail] 请查订单 #${order}。`);
    await replyAfter(count, owner, handoffText);
    const aiFailed = await http(internal + admin, 200, undefined, agentToken);
    const modelFailure = (aiFailed.handoffs as Handoff[]).find(handoff => handoff.provider === channel);
    assert.ok(modelFailure && ["ai_unavailable", "ai_invalid_result"].includes(modelFailure.reason));
    await close(modelFailure);

    count = gateway.requests.length;
    blockCommerce = true;
    await inbound(channel, owner, `想知道订单 #${order} 到哪来了。`);
    await replyAfter(count, owner, handoffText);
    await close(await open(channel, "order_lookup_error"));
    blockCommerce = false;

    count = gateway.requests.length;
    pauseWorkflow = barrier();
    const beforePaused = actions.length;
    const pausedText = `[mock-delay] 看一下订单 #${order} 的状态。`;
    const processing = await inbound(channel, owner, pausedText);
    const task = await until(() => actions.slice(beforePaused).find(action => action.text === pausedText));
    await http(tool, 400, { orderNumber: order, senderE164: other }, task.token);
    const scoped = await http(tool, 200, { orderNumber: order }, task.token);
    assert.equal(scoped.status, "matched");
    assert.deepEqual(Object.keys(scoped).sort(), ["fulfillmentStatus", "orderNumber", "orderStatus", "status"]);
    assert.deepEqual(await http(tool, 200, { orderNumber: order }, task.token), scoped);
    await http(tool, 409, { orderNumber: missing }, task.token);
    await inbound(channel, owner, "请转人工客服处理。");
    const urgent = await open(channel, "human_requested");
    await replyAfter(count, owner, handoffText);
    await close(urgent);
    await http(tool, 401, { orderNumber: order }, task.token);
    pauseWorkflow.resolve();
    pauseWorkflow = undefined;
    assert.equal(await processed(processing), "stale_ai_reply");
    assert.equal(gateway.requests.length, count + 1);

    count = gateway.requests.length;
    prepared = undefined;
    holdPrepared = barrier();
    const preparedMessage = await inbound(channel, owner, `还想查一遍订单 #${order}。`);
    const attempt = await until(() => prepared);
    await inbound(channel, owner, "我要人工客服。");
    const queued = await open(channel, "human_requested");
    await close(queued);
    const { rows: [canceled] } = await pool.query(
      `SELECT a.status AS attempt, n.status AS task FROM wa_send_attempts a JOIN wa_notifications n ON n.id = a.notification_id WHERE a.id = $1`, [attempt],
    );
    assert.deepEqual(canceled, { attempt: "canceled", task: "canceled" });
    holdPrepared.resolve();
    holdPrepared = undefined;
    await replyAfter(count, owner, handoffText);
    assert.equal(await processed(preparedMessage), "lookup_order");
    assert.equal(gateway.requests.length, count + 1);
    assert.equal(gateway.requests.length - channelStart, 13);
    console.log(JSON.stringify({ channel, gatewayCalls: gateway.requests.length - channelStart,
      cases: "ownership, mismatches, forged body, missing number, missing order, refunds, complaints, model and commerce faults, handoff, agent reply, recovery, late and prepared AI replies" }));
  }
} finally {
  pauseWorkflow?.resolve();
  holdPrepared?.resolve();
  await service?.close();
  await Promise.all([closeServer(workflowProxy), closeServer(commerceProxy), gateway.close()]);
  redis.disconnect();
  await pool.end();
  await adminPool.query(`DROP SCHEMA ${schema} CASCADE`);
  await adminPool.end();
}
