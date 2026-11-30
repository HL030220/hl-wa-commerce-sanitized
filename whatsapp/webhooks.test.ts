import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { Pool } from "pg";
import { createPostgresWebhookStore } from "./db.ts";
import { createProviderRegistry } from "./providers/factory.ts";
import { evolutionWebhookSample } from "./providers/evolution/fixtures.ts";
import { metaWebhookSample } from "./providers/meta/fixtures.ts";
import type { WebhookEvent, WhatsAppProvider } from "./providers/types.ts";
import { createWebhookServer, webhookPaths, type WebhookStore } from "./webhooks.ts";

const config = {
  WA_PROVIDER: "meta_cloud",
  WA_META_GRAPH_VERSION: "v26.0",
  WA_META_APP_SECRET: "mock-meta-secret",
  WA_META_VERIFY_TOKEN: "mock-meta-verification",
  WA_META_ACCESS_TOKEN: "mock-meta-access",
  WA_META_PHONE_NUMBER_ID: "100000000000001",
  WA_META_ORDER_TEMPLATE_NAME: "order_confirmation",
  WA_META_ORDER_TEMPLATE_LANGUAGE: "zh_CN",
  WA_EVOLUTION_URL: "http://evolution.test:8080",
  WA_EVOLUTION_API_KEY: "mock-evolution-key",
  WA_EVOLUTION_INSTANCE: "demo-wa",
  WA_EVOLUTION_WEBHOOK_SECRET: "mock-evolution-webhook",
};

async function listen(testContext: TestContext, provider: WhatsAppProvider, store: WebhookStore) {
  const server = createWebhookServer(provider, store);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  testContext.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function signedMeta(body: string): RequestInit {
  const signature = createHmac("sha256", config.WA_META_APP_SECRET).update(body).digest("hex");
  return { method: "POST", body, headers: { "x-hub-signature-256": `sha256=${signature}` } };
}

const evolutionAuth = { "x-wa-webhook-secret": config.WA_EVOLUTION_WEBHOOK_SECRET };

test("启动配置校验，切换后原通道和原账号可继续使用", () => {
  const original = createProviderRegistry(config);
  assert.equal(original.active.provider, "meta_cloud");
  const switched = createProviderRegistry({ ...config, WA_PROVIDER: "evolution" });
  assert.equal(switched.active.provider, "evolution");
  assert.equal(switched.forAccount(original.active)?.accountId, config.WA_META_PHONE_NUMBER_ID);
  assert.equal(switched.forAccount({ provider: "meta_cloud", accountId: "wrong" }), undefined);
  assert.equal(createProviderRegistry({ ...config, WA_EVOLUTION_API_KEY: "" }).get("evolution"), undefined);
  assert.throws(() => createProviderRegistry({ ...config, WA_META_APP_SECRET: "" }), /WA_META_APP_SECRET/);
  assert.throws(() => createProviderRegistry({ ...config, WA_PROVIDER: "wrong" }), /WA_PROVIDER/);
  assert.throws(() => createProviderRegistry({
    ...config,
    WA_EVOLUTION_WEBHOOK_SECRET: config.WA_EVOLUTION_API_KEY,
  }), /WA_EVOLUTION_WEBHOOK_SECRET/);
});

test("Telegram 兼容两套配置名并在无令牌时忽略残留密钥", () => {
  assert.equal(createProviderRegistry({ ...config, TELEGRAM_WEBHOOK_SECRET: "residual" }).get("telegram_bot"), undefined);
  assert.equal(createProviderRegistry({ ...config, WA_TELEGRAM_WEBHOOK_SECRET: "residual", WA_TELEGRAM_BOT_TOKEN: " " }).get("telegram_bot"), undefined);
  for (const env of [
    { TELEGRAM_BOT_TOKEN: "123:fixture", TELEGRAM_WEBHOOK_SECRET: "secret" },
    { WA_TELEGRAM_BOT_TOKEN: "123:fixture", WA_TELEGRAM_WEBHOOK_SECRET: "secret" },
    { TELEGRAM_BOT_TOKEN: "", WA_TELEGRAM_BOT_TOKEN: "123:fixture", TELEGRAM_WEBHOOK_SECRET: "", WA_TELEGRAM_WEBHOOK_SECRET: "secret" },
  ]) assert.equal(createProviderRegistry({ ...config, ...env }).get("telegram_bot")?.accountId, "123");
  assert.throws(() => createProviderRegistry({ ...config, TELEGRAM_BOT_TOKEN: "123:fixture" }), /Missing Telegram configuration/);
  assert.throws(() => createProviderRegistry({ ...config, TELEGRAM_BOT_TOKEN: "123:fixture", TELEGRAM_WEBHOOK_SECRET: "bad secret" }), /Invalid WA_TELEGRAM_WEBHOOK_SECRET/);
});

test("两个监听端口隔离路由，鉴权和持久化结果决定响应", async (context) => {
  const registry = createProviderRegistry({ ...config, WA_PROVIDER: "evolution" });
  const meta = registry.get("meta_cloud");
  assert.ok(meta);
  const recorded: WebhookEvent[] = [];
  let storageAvailable = true;
  const store: WebhookStore = {
    async persist(events) {
      if (!storageAvailable) throw new Error("Simulated database outage");
      recorded.push(...events);
    },
  };
  const metaOrigin = await listen(context, meta, store);
  const evolutionOrigin = await listen(context, registry.active, store);
  const metaUrl = metaOrigin + webhookPaths.meta_cloud;
  const evolutionUrl = evolutionOrigin + webhookPaths.evolution;

  const challenge = await fetch(`${metaUrl}?hub.mode=subscribe&hub.challenge=00042&hub.verify_token=${config.WA_META_VERIFY_TOKEN}`);
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), "00042");
  assert.equal((await fetch(`${metaUrl}?hub.mode=subscribe&hub.challenge=42&hub.verify_token=invalid`)).status, 403);
  assert.equal((await fetch(metaOrigin + webhookPaths.evolution)).status, 404);
  assert.equal((await fetch(evolutionOrigin + webhookPaths.meta_cloud)).status, 404);
  assert.equal((await fetch(evolutionUrl)).status, 405);

  const metaPost = signedMeta(JSON.stringify(metaWebhookSample, null, 2));
  assert.equal((await fetch(metaUrl, { ...metaPost, body: JSON.stringify(metaWebhookSample) })).status, 403);
  assert.equal((await fetch(metaUrl, signedMeta("{"))).status, 400);
  assert.equal((await fetch(evolutionUrl, { method: "POST", body: JSON.stringify(evolutionWebhookSample) })).status, 403);
  assert.equal(recorded.length, 0);
  storageAvailable = false;
  assert.equal((await fetch(metaUrl, metaPost)).status, 503);
  storageAvailable = true;
  assert.equal((await fetch(metaUrl, metaPost)).status, 200);
  assert.deepEqual(recorded.map((event) => event.type), ["inbound_text", "inbound_text", "message_status"]);
  assert.equal((await fetch(evolutionUrl, {
    method: "POST", headers: evolutionAuth, body: JSON.stringify(evolutionWebhookSample),
  })).status, 200);
  assert.equal(recorded.at(-1)?.provider, "evolution");
});

const testDatabaseUrl = process.env.WA_TEST_DATABASE_URL;
test("PostgreSQL 事务入库，重复并发回调只保存一份", {
  skip: testDatabaseUrl ? false : "需要 WA_TEST_DATABASE_URL",
}, async (context) => {
  const admin = new Pool({ connectionString: testDatabaseUrl, connectionTimeoutMillis: 3_000 });
  const schema = "wa_stage2_test_" + randomUUID().replaceAll("-", "");
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
  context.after(async () => {
    await pool.end();
    try {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });
  const migration = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  await pool.query(migration);
  await pool.query(migration);
  const store = createPostgresWebhookStore(pool);
  const registry = createProviderRegistry(config);
  const evolution = registry.get("evolution");
  assert.ok(evolution);
  const metaHost = await listen(context, registry.active, store);
  const evolutionHost = await listen(context, evolution, store);
  const metaPost = signedMeta(JSON.stringify(metaWebhookSample));
  const evolutionPost = { method: "POST", headers: evolutionAuth, body: JSON.stringify(evolutionWebhookSample) };

  const results = await Promise.all([
    fetch(metaHost + webhookPaths.meta_cloud, metaPost),
    fetch(metaHost + webhookPaths.meta_cloud, metaPost),
    fetch(evolutionHost + webhookPaths.evolution, evolutionPost),
    fetch(evolutionHost + webhookPaths.evolution, evolutionPost),
  ]);
  assert.deepEqual(results.map((response) => response.status), [200, 200, 200, 200]);
  const { rows } = await pool.query(
    `SELECT provider, type, conversation_key, status, normalized_payload
     FROM wa_webhook_events ORDER BY provider, type, event_key`,
  );
  assert.deepEqual(rows.map(({ provider, type }) => [provider, type]), [
    ["evolution", "inbound_text"],
    ["meta_cloud", "inbound_text"],
    ["meta_cloud", "inbound_text"],
    ["meta_cloud", "message_status"],
  ]);
  assert.ok(rows.every((row) => row.status === "pending"));
  assert.equal(rows[1].conversation_key, rows[2].conversation_key);
  assert.notEqual(rows[0].conversation_key, rows[1].conversation_key);
  assert.equal(rows[3].normalized_payload.attemptId, "550e8400-e29b-41d4-a716-446655440000");
});
