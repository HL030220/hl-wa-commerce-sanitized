import { type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createActivationEnvelope } from "./activation-envelope.ts";
import { createCommerceClient, enqueueOrder, initializeReconcile, reconcileOrders } from "./commerce.ts";
import { createMuteCache } from "./conversations.ts";
import { createPostgresWebhookStore, createWebhookPool } from "./db.ts";
import { createClassifier, createInbound, defaultHandoffIdleMinutes, defaultOrderMissThreshold } from "./inbound.ts";
import { createNotificationServer, operatorPermissions, type Operator } from "./notification-api.ts";
import { createProviderRegistry } from "./providers/factory.ts";
import { objectRecord } from "./providers/shared.ts";
import type { ProviderOptions } from "./providers/types.ts";
import { createQueue, type QueueOptions } from "./queue.ts";
import { createQueueRedis, createSendLock } from "./send-lock.ts";
import { createWebhookServer, webhookPaths } from "./webhooks.ts";

function port(key: string, fallback: number): number {
  const value = process.env[key]?.trim();
  if (!value) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1 || number > 65535) throw new Error(`Invalid ${key}`);
  return number;
}

function integerSetting(key: string, fallback: number, minimum: number) {
  const value = process.env[key]?.trim();
  if (!value) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum || number > 2_147_483_647) {
    throw new Error(`Invalid ${key}`);
  }
  return number;
}

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function required(key: string, min = 1) {
  const value = process.env[key]?.trim();
  if (!value || value.length < min) throw new Error(`Missing or invalid ${key}`);
  return value;
}

function operators(internalTokens: string[]): Operator[] {
  const raw = process.env.WA_ADMIN_OPERATORS_JSON?.trim();
  if (!raw) return [];
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error("Invalid WA_ADMIN_OPERATORS_JSON"); }
  if (!Array.isArray(data)) throw new Error("Invalid WA_ADMIN_OPERATORS_JSON");
  const ids = new Set<string>();
  const tokens = new Set(internalTokens);
  return data.map((entry: unknown) => {
    const operator = objectRecord(entry);
    if (typeof operator?.id !== "string" || !/^[a-zA-Z0-9_.@-]{1,128}$/.test(operator.id) ||
      typeof operator.token !== "string" || operator.token.length < 32 || !/^\S+$/.test(operator.token) ||
      !Array.isArray(operator.permissions) || !operator.permissions.length ||
      operator.permissions.some(value => !operatorPermissions.some(permission => permission === value)) ||
      ids.has(operator.id) || tokens.has(operator.token)) throw new Error("Invalid WhatsApp operator configuration");
    ids.add(operator.id);
    tokens.add(operator.token);
    return { id: operator.id, token: operator.token, permissions: operator.permissions };
  });
}

async function poll(signal: AbortSignal, job: string, run: () => Promise<unknown>, idleMs: number) {
  let nextLog = 0;
  while (!signal.aborted) {
    let wait = idleMs;
    try {
      if (await run()) wait = 20;
    } catch {
      if (Date.now() >= nextLog) {
        console.error(`WhatsApp background job failed: ${job}`);
        nextLog = Date.now() + 30_000;
      }
    }
    await delay(wait, undefined, { signal }).catch(() => undefined);
  }
}

const closeServer = (server: Server) => new Promise<void>(resolve => { server.close(() => resolve()); });

export async function startWhatsAppService(providerOptions?: ProviderOptions, queueOptions?: QueueOptions) {
  const providers = createProviderRegistry(process.env, providerOptions);
  const waToken = required("WA_INTERNAL_TOKEN", 32);
  const commerceToken = required("COMMERCE_INTERNAL_TOKEN", 32);
  if (waToken === commerceToken) throw new Error("Internal service tokens must differ");
  const commerce = createCommerceClient(required("COMMERCE_INTERNAL_URL"), commerceToken);
  const workflowUrl = process.env.WA_N8N_WEBHOOK_URL?.trim();
  const workflowToken = workflowUrl ? required("WA_N8N_WEBHOOK_TOKEN", 24) : undefined;
  if (workflowToken === waToken || workflowToken === commerceToken) throw new Error("Internal service tokens must differ");
  const classifier = workflowUrl && workflowToken ? createClassifier(workflowUrl, workflowToken) : undefined;
  const operatorConfig = operators(workflowToken ? [waToken, commerceToken, workflowToken] : [waToken, commerceToken]);
  const redisUrl = required("WA_REDIS_URL");
  const ports = {
    meta_cloud: port("WA_META_WEBHOOK_PORT", 9010),
    evolution: port("WA_EVOLUTION_WEBHOOK_PORT", 9011),
  };
  const hosts = {
    meta_cloud: process.env.WA_META_WEBHOOK_HOST?.trim() || "127.0.0.1",
    evolution: process.env.WA_EVOLUTION_WEBHOOK_HOST?.trim() || "127.0.0.1",
  };
  const internalPort = port("WA_INTERNAL_PORT", 9012);
  const internalHost = process.env.WA_INTERNAL_HOST?.trim() || "127.0.0.1";
  const inboundSettings = {
    orderMissThreshold: integerSetting("WA_ORDER_MISS_THRESHOLD", defaultOrderMissThreshold, 1),
    handoffIdleMinutes: integerSetting("WA_HANDOFF_IDLE_MINUTES", defaultHandoffIdleMinutes, 0),
  };
  const pool = createWebhookPool();
  const activationEnvelope = createActivationEnvelope(commerceToken);
  const store = createPostgresWebhookStore(pool, activationEnvelope);
  const servers: Server[] = [];
  let redis: ReturnType<typeof createQueueRedis> | undefined;
  try {
    redis = createQueueRedis(redisUrl);
    redis.on("error", () => { /* 队列轮询集中记录 Redis 故障。 */ });
    await initializeReconcile(pool, process.env.WA_RECONCILE_FROM?.trim());
    const queue = createQueue(pool, providers, createSendLock(redis), queueOptions);
    const mute = createMuteCache(pool, redis);
    const inbound = createInbound(pool, mute, commerce.lookupOrder, classifier, { ...inboundSettings, activationEnvelope,
      activation: { consume: commerce.consumeActivation, enqueueConfirmation: id => enqueueOrder(queue, commerce, id) },
    });
    for (const name of ["meta_cloud", "evolution"] as const) {
      const provider = providers.get(name);
      if (!provider) continue;
      const server = createWebhookServer(provider, store);
      servers.push(server);
      await listen(server, hosts[name], ports[name]);
      console.log(`WhatsApp webhook listening on ${hosts[name]}:${ports[name]}${webhookPaths[name]}`);
    }
    const internal = createNotificationServer({ pool, queue, commerce, internalToken: waToken, operators: operatorConfig, inbound, mute });
    servers.push(internal);
    await listen(internal, internalHost, internalPort);
    console.log(`WhatsApp private API listening on ${internalHost}:${internalPort}`);
    const controller = new AbortController();
    const jobs = [
      poll(controller.signal, "receipts", queue.processReceipts, 500),
      poll(controller.signal, "send", queue.runOnce, 300),
      poll(controller.signal, "inbound", inbound.runOnce, 250),
      poll(controller.signal, "priority handoff", inbound.runPriority, 250),
      poll(controller.signal, "handoff mute", mute.reconcile, 500),
      poll(controller.signal, "reconciliation", () => reconcileOrders(pool, queue, commerce), 30_000),
    ];
    const redisConnection = redis;
    return {
      async close() {
        controller.abort();
        await Promise.all(servers.map(closeServer));
        await Promise.all(jobs);
        redisConnection.disconnect();
        await pool.end();
      },
    };
  } catch (cause) {
    await Promise.all(servers.map(closeServer));
    redis?.disconnect();
    await pool.end();
    throw new Error("Unable to start WhatsApp service. Check the database migration, Redis URL and listener configuration", { cause });
  }
}

if (import.meta.main) {
  startWhatsAppService().then((service) => {
    const close = () => { void service.close().catch(() => { process.exitCode = 1; }); };
    process.once("SIGTERM", close);
    process.once("SIGINT", close);
  }).catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
