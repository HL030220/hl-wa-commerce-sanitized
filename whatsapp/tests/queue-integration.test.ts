import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { createProviderRegistry } from "../providers/factory.ts";
import { createPostgresWebhookStore } from "../db.ts";
import { startMockGateway } from "./mock-gateway.ts";

const databaseUrl = process.env.WA_TEST_DATABASE_URL;
const redisUrl = process.env.WA_TEST_REDIS_URL;
const skip = !databaseUrl || !redisUrl ? "需要 WA_TEST_DATABASE_URL 和 WA_TEST_REDIS_URL" : false;
const env = (url: string, active: string) => ({
  WA_PROVIDER: active, WA_META_GRAPH_VERSION: "v22.0", WA_META_APP_SECRET: "secret", WA_META_VERIFY_TOKEN: "verify",
  WA_META_ACCESS_TOKEN: "token", WA_META_PHONE_NUMBER_ID: "123", WA_META_ORDER_TEMPLATE_NAME: "order_confirmation",
  WA_META_ORDER_TEMPLATE_LANGUAGE: "en", WA_EVOLUTION_URL: url, WA_EVOLUTION_API_KEY: "api-key",
  WA_EVOLUTION_INSTANCE: "demo", WA_EVOLUTION_WEBHOOK_SECRET: "webhook-secret",
});

test("队列使用真实数据库、Redis 与双通道模拟网关", { skip }, async t => {
  const schema = `wa_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const redis = new Redis(redisUrl!, { maxRetriesPerRequest: 1 });
  const gateway = await startMockGateway();
  try {
    await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    const { createQueue } = await import("../queue.ts");
    const { createSendLock } = await import("../send-lock.ts");
    const { createNotificationServer } = await import("../notification-api.ts");
    const lock = createSendLock(redis);
    const registry = (name: string) => createProviderRegistry(env(gateway.url, name), { fetch: gateway.localFetch });
    const data = { orderNumber: "42", recipientE164: "+60123456789" };
    const status = async (id: string) => (await pool.query("SELECT status, attempt_count FROM wa_notifications WHERE id = $1", [id])).rows[0];
    const history = async (id: string) => (await pool.query(
      "SELECT status FROM wa_notification_history WHERE notification_id = $1 ORDER BY id", [id],
    )).rows.map(row => row.status);
    async function adminClient(context: TestContext, queue: ReturnType<typeof createQueue>) {
      const server = createNotificationServer({
        pool, queue, internalToken: "internal-token",
        operators: [
          { id: "operator-one", token: "operator-secret", permissions: ["notifications:read", "notifications:write"] },
          { id: "read-only", token: "read-secret", permissions: ["notifications:read"] },
        ],
        commerce: { confirmation: async () => ({ eligible: true, ...data }), page: async () => [] },
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      context.after(() => new Promise<void>(resolve => server.close(() => resolve())));
      const origin = `http://127.0.0.1:${address.port}`;
      return {
        enqueue: (orderId: string) => fetch(origin + "/internal/order-confirmations", {
          method: "POST", headers: { authorization: "Bearer internal-token" }, body: JSON.stringify({ orderId }),
        }),
        get: (id: string) => fetch(origin + "/admin/whatsapp/notifications/" + id, { headers: { authorization: "Bearer operator-secret" } }),
        post: (id: string, action: string, key: string, body: unknown, token = "operator-secret") =>
          fetch(origin + "/admin/whatsapp/notifications/" + id + "/" + action, {
            method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": key }, body: JSON.stringify(body),
          }),
      };
    }

    await t.test("并发重复事件和并发领取只实际发送一次，切换通道仍复用业务键", async context => {
      const queue = createQueue(pool, registry("meta_cloud"), lock);
      const other = createQueue(pool, registry("evolution"), lock);
      const api = await adminClient(context, queue);
      const order = randomUUID();
      const results = await Promise.all(Array.from({ length: 12 }, () => api.enqueue(order)));
      assert.ok(results.every(response => response.status === 202));
      const ids = await Promise.all(results.map(async response => (await response.json()).taskId));
      ids.push(await other.enqueue(order, data));
      assert.equal(new Set(ids).size, 1);
      const before = gateway.requests.length;
      await Promise.all(Array.from({ length: 12 }, () => queue.runOnce()));
      assert.equal(gateway.requests.length - before, 1);
      assert.equal((await status(ids[0])).status, "accepted");
      assert.deepEqual(await history(ids[0]), ["pending", "sending", "prepared", "dispatching", "accepted"]);
      context.diagnostic(JSON.stringify({ gatewayCalls: gateway.requests.length - before, history: await history(ids[0]) }));
    });

    await t.test("自动重试耗尽后允许一次审计补发，相同请求键只复用结果", async context => {
      const queue = createQueue(pool, registry("meta_cloud"), lock, { retryDelaysMs: [0, 0, 0] });
      const api = await adminClient(context, queue);
      const id = await queue.enqueue(randomUUID(), data);
      gateway.outcomes.push("rate_limited", "rate_limited", "rate_limited", "rate_limited");
      const before = gateway.requests.length;
      for (let i = 0; i < 4; i++) await queue.runOnce();
      assert.equal(gateway.requests.length - before, 4);
      assert.equal((await status(id)).status, "failed");
      assert.equal(Number((await pool.query("SELECT count(*) FROM wa_send_attempts WHERE notification_id=$1", [id])).rows[0].count), 4);
      const reason = { reason: "已检查模拟网关限流状态" };
      assert.equal((await api.post(id, "retry", "read-only", reason, "read-secret")).status, 403);
      const resends = await Promise.all(Array.from({ length: 8 }, () => api.post(id, "retry", "retry-one", reason)));
      const bodies = await Promise.all(resends.map(async response => [response.status, await response.json()]));
      for (const body of bodies) assert.deepEqual(body, bodies[0]);
      assert.equal(bodies[0][0], 202);
      assert.equal((await api.post(id, "retry", "retry-one", { reason: "不同请求" })).status, 409);
      assert.equal((await api.post(id, "retry", "retry-two", reason)).status, 409);
      await Promise.all([queue.runOnce(), queue.runOnce()]);
      assert.equal(gateway.requests.length - before, 5);
      const detail = await (await api.get(id)).json();
      assert.equal(detail.status, "accepted");
      assert.equal(detail.send_cycle, 2);
      assert.equal(detail.attempts.length, 5);
      assert.equal(detail.audit.length, 2);
      assert.ok(!JSON.stringify(detail).includes(data.recipientE164));
      assert.deepEqual((await history(id)).filter(state => !["sending", "prepared", "dispatching"].includes(state)),
        ["pending", "retry_wait", "retry_wait", "retry_wait", "failed", "pending", "accepted"]);
      context.diagnostic(JSON.stringify({ gatewayCalls: gateway.requests.length - before, history: await history(id) }));
    });

    await t.test("请求已到达但响应丢失时停发，核对网关记录后仍不重复发送", async context => {
      const queue = createQueue(pool, registry("evolution"), lock, { retryDelaysMs: [0, 0, 0] });
      const api = await adminClient(context, queue);
      const id = await queue.enqueue(randomUUID(), data);
      gateway.outcomes.push("lost");
      const before = gateway.requests.length;
      await queue.runOnce();
      await queue.runOnce();
      assert.equal(gateway.requests.length - before, 1);
      assert.equal((await status(id)).status, "unknown");
      const unknown = await (await api.get(id)).json();
      assert.equal((await api.post(id, "retry", "blocked", { reason: "未知结果不得补发" })).status, 409);
      assert.equal((await api.post(id, "resolve", "missing-record", { reason: "回执缺失", outcome: "not_sent" })).status, 409);
      assert.ok(gateway.requests.at(-1)?.path.includes("sendText"));
      assert.equal((await api.post(id, "resolve", "check-record", {
        reason: "已对照模拟网关的收件记录", outcome: "accepted",
        evidence: { source: "gateway_record", reference: `simulated-gateway-log/${gateway.requests.length}`,
          attemptId: unknown.active_attempt_id, providerMessageId: `mock-${gateway.requests.length}` },
      })).status, 200);
      assert.equal((await api.post(id, "retry", "verified", { reason: "已接收不得补发" })).status, 409);
      await queue.runOnce();
      assert.equal(gateway.requests.length - before, 1);
      assert.deepEqual(await history(id), ["pending", "sending", "prepared", "dispatching", "unknown", "accepted"]);
      context.diagnostic(JSON.stringify({ gatewayCalls: gateway.requests.length - before, history: await history(id) }));
    });

    await t.test("工作进程中止、锁过期及证实未发后的补发", async context => {
      for (const stage of ["prepared", "dispatching", "gateway"]) {
        const queue = createQueue(pool, registry("meta_cloud"), lock, { leaseMs: 150 });
        const id = await queue.enqueue(randomUUID(), data);
        const before = gateway.requests.length;
        const child = spawn(process.execPath, [fileURLToPath(new URL("./crash-worker.ts", import.meta.url)), schema, gateway.url, stage], { stdio: "pipe", env: process.env });
        const [code] = await once(child, "exit");
        assert.equal(code, 77);
        await delay(650);
        await queue.runOnce();
        if (stage === "prepared") {
          assert.equal((await status(id)).status, "accepted");
          assert.equal(gateway.requests.length - before, 1);
        } else {
          assert.equal((await status(id)).status, "unknown");
          assert.equal(gateway.requests.length - before, stage === "gateway" ? 1 : 0);
          assert.deepEqual(await history(id), ["pending", "sending", "prepared", "dispatching", "unknown"]);
          if (stage === "dispatching") {
            const api = await adminClient(context, queue);
            const task = await (await api.get(id)).json();
            assert.equal((await api.post(id, "retry", "blocked", { reason: "须先核实网关" })).status, 409);
            const checked = await api.post(id, "resolve", "confirmed-not-sent", {
              reason: "对照进程退出位置和模拟网关记录，确认请求未发出", outcome: "not_sent",
              evidence: { source: "gateway_record", reference: "crash-worker/dispatching-and-gateway-log", attemptId: task.active_attempt_id },
            });
            assert.equal(checked.status, 200);
            assert.equal((await status(id)).status, "failed");
            const body = { reason: "核实未发送后补发" };
            const repeated = await Promise.all([api.post(id, "retry", "safe-retry", body), api.post(id, "retry", "safe-retry", body)]);
            assert.deepEqual(repeated.map(response => response.status), [202, 202]);
            await Promise.all([queue.runOnce(), queue.runOnce()]);
            assert.equal(gateway.requests.length - before, 1);
            assert.equal((await status(id)).status, "accepted");
          }
        }
        context.diagnostic(JSON.stringify({ crashAt: stage, gatewayCalls: gateway.requests.length - before, history: await history(id) }));
      }
      const businessKey = `order_confirmation:${randomUUID()}`;
      const oldToken = await lock.acquire(businessKey, 100);
      assert.ok(oldToken);
      await delay(160);
      const newToken = await lock.acquire(businessKey, 2_000);
      assert.ok(newToken);
      await lock.release(businessKey, oldToken);
      assert.equal(await lock.acquire(businessKey, 2_000), null);
      await lock.release(businessKey, newToken);
    });

    await t.test("提前、重复及乱序的回执不会回退已送达状态", async context => {
      const store = createPostgresWebhookStore(pool);
      const messageId = `wamid.mock${gateway.requests.length + 1}`;
      const queue = createQueue(pool, registry("meta_cloud"), lock, { afterGatewayResult: async attemptId => {
        await store.persist([{ type: "message_status", provider: "meta_cloud", accountId: "123", providerMessageId: messageId, attemptId, status: "delivered", occurredAt: "2026-01-01T00:00:02.000Z" }]);
        await queue.processReceipts();
      } });
      const id = await queue.enqueue(randomUUID(), data);
      const before = gateway.requests.length;
      await queue.runOnce();
      const attempt = (await pool.query("SELECT id, provider_message_id FROM wa_send_attempts WHERE notification_id=$1", [id])).rows[0];
      const base = { type: "message_status" as const, provider: "meta_cloud" as const, accountId: "123", providerMessageId: attempt.provider_message_id, attemptId: attempt.id };
      const delivered = { ...base, status: "delivered" as const, occurredAt: "2026-01-01T00:00:02.000Z" };
      await store.persist([delivered, delivered, { ...base, status: "sent", occurredAt: "2026-01-01T00:00:01.000Z" }]);
      await queue.processReceipts();
      await queue.processReceipts();
      assert.equal((await status(id)).status, "delivered");
      assert.deepEqual(await history(id), ["pending", "sending", "prepared", "dispatching", "delivered"]);
      context.diagnostic(JSON.stringify({ gatewayCalls: gateway.requests.length - before, history: await history(id) }));
    });

    await t.test("Evolution 早到回执等待网关消息 ID 入库后匹配", async context => {
      const store = createPostgresWebhookStore(pool);
      const messageId = `mock-${gateway.requests.length + 1}`;
      const queue = createQueue(pool, registry("evolution"), lock, { afterGatewayResult: async () => {
        await store.persist([{ type: "message_status", provider: "evolution", accountId: "demo", providerMessageId: messageId,
          status: "delivered", occurredAt: "2026-01-01T00:00:02.000Z" }]);
        await queue.processReceipts();
      } });
      const id = await queue.enqueue(randomUUID(), data);
      const before = gateway.requests.length;
      await queue.runOnce();
      assert.equal((await status(id)).status, "accepted");
      assert.equal((await pool.query("SELECT status FROM wa_webhook_events WHERE normalized_payload->>'providerMessageId' = $1", [messageId])).rows[0].status, "awaiting_match");
      await pool.query("UPDATE wa_webhook_events SET next_attempt_at = now() WHERE normalized_payload->>'providerMessageId' = $1", [messageId]);
      await queue.processReceipts();
      assert.equal((await status(id)).status, "delivered");
      context.diagnostic(JSON.stringify({ gatewayCalls: gateway.requests.length - before, history: await history(id) }));
    });

    await t.test("历史尝试的迟到送达回执终止已排队的补发", async context => {
      const store = createPostgresWebhookStore(pool);
      const queue = createQueue(pool, registry("meta_cloud"), lock);
      const api = await adminClient(context, queue);
      const id = await queue.enqueue(randomUUID(), data);
      const before = gateway.requests.length;
      await queue.runOnce();
      const task = await (await api.get(id)).json();
      const base = { type: "message_status" as const, provider: "meta_cloud" as const, accountId: "123",
        providerMessageId: task.attempts[0].provider_message_id, attemptId: task.active_attempt_id };
      await store.persist([{ ...base, status: "failed", occurredAt: "2026-01-01T00:00:02.000Z", errorCode: "131026" }]);
      await queue.processReceipts();
      assert.equal((await status(id)).status, "failed");
      assert.equal((await api.post(id, "retry", "retry-after-failure", { reason: "收到明确的失败回执" })).status, 202);
      await store.persist([{ ...base, status: "delivered", occurredAt: "2026-01-01T00:00:01.000Z" }]);
      await queue.processReceipts();
      await queue.runOnce();
      assert.equal((await status(id)).status, "delivered");
      assert.equal(gateway.requests.length - before, 1);
      context.diagnostic(JSON.stringify({ gatewayCalls: gateway.requests.length - before, history: await history(id) }));
    });

    await t.test("补扫半页失败保留游标，重扫复用业务键并保留微秒", async () => {
      const { initializeReconcile, reconcileOrders } = await import("../commerce.ts");
      const queue = createQueue(pool, registry("evolution"), lock);
      const prefix = "order_test_";
      const orders = Array.from({ length: 51 }, (_, index) => ({
        orderId: `${prefix}${String(index).padStart(2, "0")}`,
        createdAt: "2026-01-01T00:00:00.123456Z",
      }));
      let fail = true;
      let cursor: string | undefined;
      const commerce = {
        async confirmation(orderId: string) {
          if (orderId.endsWith("25") && fail) throw new Error("Simulated commerce outage");
          return { eligible: true as const, ...data };
        },
        async page(query: { cursorCreatedAt?: string; cursorOrderId?: string; limit: number }) {
          cursor = query.cursorOrderId;
          if (cursor) assert.equal(query.cursorCreatedAt, orders[0].createdAt);
          return orders.filter(order => !cursor || order.orderId > cursor).slice(0, query.limit);
        },
      };
      await initializeReconcile(pool, "2026-01-01T00:00:00.000Z");
      await assert.rejects(reconcileOrders(pool, queue, commerce));
      assert.equal((await pool.query("SELECT cursor_order_id FROM wa_order_reconcile_checkpoint")).rows[0].cursor_order_id, null);
      const reused = await queue.findOrder(orders[0].orderId);
      assert.ok(reused);
      fail = false;
      assert.equal(await reconcileOrders(pool, queue, commerce), 50);
      assert.equal(await reconcileOrders(pool, queue, commerce), 0);
      assert.equal(cursor, orders[49].orderId);
      assert.equal(await queue.findOrder(orders[0].orderId), reused);
      assert.equal((await pool.query("SELECT count(*)::int AS total FROM wa_notifications WHERE order_id LIKE 'order_test_%'")).rows[0].total, 51);
    });
  } finally {
    await gateway.close();
    await redis.quit();
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
