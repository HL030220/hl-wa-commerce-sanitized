import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { createProviderRegistry } from "../providers/factory.ts";
import { createQueue } from "../queue.ts";
import { createPostgresWebhookStore } from "../db.ts";
import { createNotificationServer } from "../notification-api.ts";
import { createSendLock } from "../send-lock.ts";
import { startMockGateway } from "./mock-gateway.ts";

const db = new URL(process.env.WA_TEST_DATABASE_URL || "");
const redisUrl = new URL(process.env.WA_TEST_REDIS_URL || "");
assert.ok([db, redisUrl].every(url => ["127.0.0.1", "localhost"].includes(url.hostname)));
const schema = `wa_stage5_${randomUUID().replaceAll("-", "")}`;
const admin = new Pool({ connectionString: db.href });
await admin.query(`CREATE SCHEMA ${schema}`);
const pool = new Pool({ connectionString: db.href, options: `-c search_path=${schema}` });
const redis = new Redis(redisUrl.href, { maxRetriesPerRequest: 1 });
const gateway = await startMockGateway();
let api: ReturnType<typeof createNotificationServer> | undefined;
try {
  await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
  const registry = (provider: string) => createProviderRegistry({
    WA_PROVIDER: provider, WA_META_GRAPH_VERSION: "v26.0", WA_META_APP_SECRET: "test-secret", WA_META_VERIFY_TOKEN: "test-verify",
    WA_META_ACCESS_TOKEN: "test-token", WA_META_PHONE_NUMBER_ID: "123", WA_META_ORDER_TEMPLATE_NAME: "order_confirmation",
    WA_META_ORDER_TEMPLATE_LANGUAGE: "en", WA_EVOLUTION_URL: gateway.url, WA_EVOLUTION_API_KEY: "test-api-key",
    WA_EVOLUTION_INSTANCE: "test-instance", WA_EVOLUTION_WEBHOOK_SECRET: "test-webhook-secret",
  }, { fetch: gateway.localFetch });
  const lock = createSendLock(redis);
  const oldQueue = createQueue(pool, registry("meta_cloud"), lock);
  const newQueue = createQueue(pool, registry("evolution"), lock);
  const data = { orderNumber: "42", recipientE164: "+60123456789" };
  const oldOrder = randomUUID();
  const oldTask = await oldQueue.enqueue(oldOrder, data);
  const repeated = await newQueue.enqueue(oldOrder, data);
  assert.equal(repeated, oldTask);
  const newTask = await newQueue.enqueue(randomUUID(), { ...data, orderNumber: "43" });
  assert.notEqual(newTask, oldTask);
  const before = await pool.query("SELECT id, provider, account_id, status FROM wa_notifications WHERE id = ANY($1::uuid[]) ORDER BY provider", [[oldTask, newTask]]);
  assert.deepEqual(before.rows.map(row => [row.provider, row.account_id, row.status]), [["evolution", "test-instance", "pending"], ["meta_cloud", "123", "pending"]]);
  await newQueue.runOnce();
  await newQueue.runOnce();
  assert.equal(gateway.requests.length, 2);
  assert.equal(gateway.requests.filter(request => request.path.includes("sendText")).length, 1);
  assert.equal(gateway.requests.filter(request => request.path.includes("/123/messages")).length, 1);
  const after = await pool.query("SELECT id, provider, account_id, status FROM wa_notifications WHERE id = ANY($1::uuid[]) ORDER BY provider", [[oldTask, newTask]]);
  assert.deepEqual(after.rows.map(row => [row.provider, row.account_id, row.status]), [["evolution", "test-instance", "accepted"], ["meta_cloud", "123", "accepted"]]);
  assert.equal(await newQueue.findOrder(oldOrder), oldTask);
  api = createNotificationServer({ pool, queue: newQueue, internalToken: "internal-token", operators: [{ id: "stage5", token: "test-admin-token", permissions: ["notifications:read"] }], commerce: { confirmation: async () => ({ eligible: true, ...data }), page: async () => [] } });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address !== "string");
  const detail = async () => {
    const response = await fetch(`http://127.0.0.1:${address.port}/admin/whatsapp/notifications/${oldTask}`, { headers: { authorization: "Bearer test-admin-token" } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const beforeReceipt = await detail();
  assert.deepEqual([beforeReceipt.provider, beforeReceipt.account_id, beforeReceipt.status], ["meta_cloud", "123", "accepted"]);
  const attempt = beforeReceipt.attempts[0];
  await createPostgresWebhookStore(pool).persist([{ type: "message_status", provider: "meta_cloud", accountId: "123", providerMessageId: attempt.provider_message_id, attemptId: attempt.id, status: "delivered", occurredAt: new Date().toISOString() }]);
  await newQueue.processReceipts();
  const afterReceipt = await detail();
  assert.deepEqual([afterReceipt.provider, afterReceipt.account_id, afterReceipt.status], ["meta_cloud", "123", "delivered"]);
  assert.equal(gateway.requests.length, 2);
  console.log(JSON.stringify({ oldProvider: "meta_cloud", newProvider: "evolution", sameKeySameTask: true, oldTaskTraceable: true, oldReceipt: "delivered", oldAndNewGatewayCalls: [1, 1], statuses: ["delivered", "accepted"] }));
} finally {
  if (api) await new Promise<void>(resolve => api!.close(() => resolve()));
  await gateway.close();
  await redis.quit();
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
}

