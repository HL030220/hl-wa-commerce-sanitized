import test from "node:test";
import assert from "node:assert/strict";
import { createProviderRegistry } from "../providers/factory.ts";
import { startMockGateway } from "./mock-gateway.ts";

const env = (url: string, active: string) => ({
  WA_PROVIDER: active, WA_META_GRAPH_VERSION: "v22.0", WA_META_APP_SECRET: "secret", WA_META_VERIFY_TOKEN: "verify",
  WA_META_ACCESS_TOKEN: "token", WA_META_PHONE_NUMBER_ID: "123", WA_META_ORDER_TEMPLATE_NAME: "order_confirmation",
  WA_META_ORDER_TEMPLATE_LANGUAGE: "en", WA_EVOLUTION_URL: url, WA_EVOLUTION_API_KEY: "api-key",
  WA_EVOLUTION_INSTANCE: "demo", WA_EVOLUTION_WEBHOOK_SECRET: "webhook-secret",
});

test("双通道真实适配器通过本机模拟网关发送并统计实际请求", async () => {
  const gateway = await startMockGateway();
  try {
    for (const name of ["meta_cloud", "evolution"] as const) {
      const registry = createProviderRegistry(env(gateway.url, name), { fetch: gateway.localFetch });
      const result = await registry.active.send({ accountId: registry.active.accountId, toE164: "+60123456789", message: { type: "order_confirmation", orderNumber: "42" }, attemptId: "attempt-1" });
      assert.equal(result.status, "accepted");
    }
    assert.equal(gateway.requests.length, 2);
    assert.equal(gateway.requests[0]?.body.biz_opaque_callback_data, "attempt-1");
    assert.match(String(gateway.requests[1]?.body.text), /42/);
  } finally { await gateway.close(); }
});

test("模拟网关区分明确限流和已接收后响应丢失", async () => {
  const gateway = await startMockGateway();
  try {
    const provider = createProviderRegistry(env(gateway.url, "meta_cloud"), { fetch: gateway.localFetch }).active;
    const request = { accountId: provider.accountId, toE164: "+60123456789", message: { type: "order_confirmation" as const, orderNumber: "42" }, attemptId: "attempt-2" };
    gateway.outcomes.push("rate_limited", "lost");
    assert.equal((await provider.send(request)).status, "retryable_rejection");
    assert.equal((await provider.send(request)).status, "unknown");
    assert.equal(gateway.requests.length, 2);
  } finally { await gateway.close(); }
});
