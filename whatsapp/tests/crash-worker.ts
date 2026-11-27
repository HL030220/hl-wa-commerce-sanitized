import { Pool } from "pg";
import { Redis } from "ioredis";
import { createProviderRegistry } from "../providers/factory.ts";
import { createQueue } from "../queue.ts";
import { createSendLock } from "../send-lock.ts";

const [schema, gatewayUrl, stage] = process.argv.slice(2);
const pool = new Pool({ connectionString: process.env.WA_TEST_DATABASE_URL, options: `-c search_path=${schema}` });
const redis = new Redis(process.env.WA_TEST_REDIS_URL!);
const registry = createProviderRegistry({
  WA_PROVIDER: "meta_cloud", WA_META_GRAPH_VERSION: "v22.0", WA_META_APP_SECRET: "secret", WA_META_VERIFY_TOKEN: "verify",
  WA_META_ACCESS_TOKEN: "token", WA_META_PHONE_NUMBER_ID: "123", WA_META_ORDER_TEMPLATE_NAME: "order_confirmation", WA_META_ORDER_TEMPLATE_LANGUAGE: "en",
}, { fetch: (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  return fetch(`${gatewayUrl}${url.pathname}`, init);
} });
const stop = async () => { process.exit(77); };
const hooks = { prepared: "afterPrepared", dispatching: "afterDispatching", gateway: "afterGatewayResult" } as const;
const queue = createQueue(pool, registry, createSendLock(redis), {
  leaseMs: 500, [hooks[stage as keyof typeof hooks]]: stop,
});
await queue.runOnce();
await redis.quit();
await pool.end();
