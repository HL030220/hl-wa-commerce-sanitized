import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { createCommerceClient, reconcileOrders } from "../commerce.ts";
import { createProviderRegistry } from "../providers/factory.ts";
import { createQueue } from "../queue.ts";
import { createQueueRedis, createSendLock } from "../send-lock.ts";
import { startWhatsAppService } from "../server.ts";
import { startMockGateway } from "./mock-gateway.ts";

function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

function localOrigin(key: string, fallback: string) {
  const url = new URL(process.env[key] || fallback);
  assert.ok(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname) && url.pathname === "/");
  return url.origin;
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for the stage 3 integration result");
}

// 模拟独立浏览器会话的 HttpOnly Cookie Jar，并校验安全属性
class CookieJar {
  readonly cookies = new Map<string, string>();

  ingest(response: Response) {
    for (const header of response.headers.getSetCookie()) {
      const [pair, ...attrs] = header.split(";").map((part) => part.trim());
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (name === "sf_ads_attribution" && attrs.some((a) => a.toLowerCase() === "path=/api/checkout/details")) continue;
      if (name === "sf_cart" || name === "sf_wa_act") {
        assert.ok(attrs.some((a) => a.toLowerCase() === "httponly"), `${name} must be HttpOnly`);
        assert.ok(attrs.some((a) => a.toLowerCase() === "samesite=lax"), `${name} must be SameSite=Lax`);
        assert.ok(attrs.some((a) => a.toLowerCase() === "path=/api"), `${name} must use Path=/api`);
      }
      const cleared = !value || attrs.some((a) => /^max-age=0$/i.test(a));
      if (cleared) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string | undefined {
    if (!this.cookies.size) return undefined;
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

function flipOneCharBit(token: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const idx = alphabet.indexOf(token[10]);
  return token.slice(0, 10) + alphabet[idx ^ 1] + token.slice(11);
}

function assertNoInternalIdsOrPii(payload: unknown, extraSecrets: string[] = []) {
  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /cart_[A-Za-z0-9]+|pay_?col_[A-Za-z0-9]+|order_[A-Za-z0-9]+/);
  for (const item of extraSecrets) {
    assert.equal(serialized.includes(item), false, "Response leaked sensitive value");
  }
}

const commerce = localOrigin("WA_TEST_COMMERCE_URL", "http://127.0.0.1:19000");
const storefront = localOrigin("WA_TEST_STOREFRONT_URL", "http://127.0.0.1:13000");
const eventPort = Number(process.env.WA_TEST_EVENT_PORT || "19012");
const adsPort = Number(process.env.WA_TEST_ADS_PORT || "19023");
const adsSecret = process.env.WA_TEST_ADS_SECRET?.trim();
const adsOffline = process.env.WA_TEST_ADS_OFFLINE === "true";
const adsAttributionEnabled = Boolean(adsSecret || adsOffline);
const adsForward = process.env.WA_TEST_ADS_FORWARD_URL ? localOrigin("WA_TEST_ADS_FORWARD_URL", "") : undefined;
const expectedAttribution = { utm_source: "meta", fbclid: "test123" };
const checkoutAgent = "Storefront acceptance browser/1.0";
const referral = { ctwa_clid: "fixture-meta-ctwa", source_id: "123450" };
const attributionByOrder = new Map<string, unknown>();
const internal = "http://127.0.0.1:19022";
const testPhone = "+60123456789";
const reboundPhone = "+60123456780";
const appSecret = randomUUID();
const evolutionSecret = randomUUID();
const adminToken = randomUUID();
const dbUrl = new URL(required("WA_TEST_DATABASE_URL"));
const redisUrl = new URL(required("WA_TEST_REDIS_URL"));
assert.ok([dbUrl, redisUrl].every(url => ["127.0.0.1", "localhost"].includes(url.hostname)));
const schema = `wa_stage3_e2e_${randomUUID().replaceAll("-", "")}`;
const adminPool = new Pool({ connectionString: dbUrl.href });
await adminPool.query(`CREATE SCHEMA ${schema}`);
dbUrl.searchParams.set("options", `-c search_path=${schema}`);
const pool = new Pool({ connectionString: dbUrl.href });
const gateway = await startMockGateway();
const events: { orderId: string; status: number }[] = [];
let rejectEvents = false;
const eventProxy = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const { orderId } = JSON.parse(body);
    if (rejectEvents) {
      events.push({ orderId, status: 503 });
      response.writeHead(503).end();
      return;
    }
    const result = await fetch(internal + "/internal/order-confirmations", {
      method: "POST", headers: { authorization: request.headers.authorization ?? "" }, body,
    });
    events.push({ orderId, status: result.status });
    response.writeHead(result.status).end(await result.text());
  } catch {
    response.writeHead(503).end();
  }
});
eventProxy.listen(eventPort, "127.0.0.1");

const adsRequests: Array<{
  method?: string;
  secret?: string | string[];
  signature?: string | string[];
  rawBody: string;
  body: { order: { id: string; ctwa_status?: string }; timestamp: string };
  outcome: "success" | "500" | "timeout";
  relayStatus?: number;
  closed?: boolean;
}> = [];
const adsMock = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString();
    const body = JSON.parse(rawBody);
    const initialCount = adsRequests.filter((row) => row.body.order.ctwa_status !== "resolved").length;
    const failures = ["500", "timeout"] as const;
    const outcome = adsForward || body.order.ctwa_status === "resolved" ? "success" : failures[initialCount] ?? "success";
    const received: (typeof adsRequests)[number] = {
      method: request.method,
      secret: request.headers["x-ads-webhook-secret"],
      signature: request.headers["x-ads-signature"],
      rawBody,
      body,
      outcome,
    };
    adsRequests.push(received);
    if (adsForward) {
      const reply = await fetch(`${adsForward}/webhooks/orders`, {
        method: "POST", body: rawBody, headers: { "content-type": "application/json",
          "x-ads-webhook-secret": String(received.secret), "x-ads-signature": String(received.signature) },
      });
      received.relayStatus = reply.status;
      response.writeHead(reply.status).end(await reply.text());
    } else if (outcome === "timeout") {
      response.once("close", () => { received.closed = true; });
    } else {
      response.writeHead(outcome === "500" ? 500 : 204).end();
    }
  } catch {
    response.writeHead(400).end();
  }
});
const adsListening = once(adsMock, "listening");
adsMock.listen(adsPort, "127.0.0.1");

Object.assign(process.env, {
  WA_DATABASE_URL: dbUrl.href, WA_REDIS_URL: redisUrl.href, COMMERCE_INTERNAL_URL: commerce, WA_RECONCILE_FROM: "",
  WA_INTERNAL_PORT: "19022", WA_META_WEBHOOK_PORT: "19020", WA_EVOLUTION_WEBHOOK_PORT: "19021",
  WA_INTERNAL_HOST: "127.0.0.1", WA_META_WEBHOOK_HOST: "127.0.0.1", WA_EVOLUTION_WEBHOOK_HOST: "127.0.0.1",
  WA_META_GRAPH_VERSION: "v26.0", WA_META_APP_SECRET: appSecret, WA_META_VERIFY_TOKEN: randomUUID(),
  WA_META_ACCESS_TOKEN: "mock-token", WA_META_PHONE_NUMBER_ID: "12345", WA_META_ORDER_TEMPLATE_NAME: "order_confirmation",
  WA_META_ORDER_TEMPLATE_LANGUAGE: "zh_CN", WA_EVOLUTION_URL: gateway.url, WA_EVOLUTION_API_KEY: "mock-evolution",
  WA_EVOLUTION_INSTANCE: "stage3-demo", WA_EVOLUTION_WEBHOOK_SECRET: evolutionSecret,
  WA_ADMIN_OPERATORS_JSON: JSON.stringify([{ id: "stage3-local-admin", token: adminToken, permissions: ["notifications:read"] }]),
  ADS_WEBHOOK_URL: adsSecret ? `http://127.0.0.1:${adsPort}/orders` : "",
});

async function json(origin: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(response.ok, `${path.replace(/order_[A-Za-z0-9]+/g, "order_[masked]")} returned ${response.status}`);
  return response.json();
}

async function bffRequest(
  jar: CookieJar,
  path: string,
  options?: { method?: string; body?: unknown; headers?: Record<string, string> },
) {
  const method = options?.method ?? (options?.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = {
    origin: storefront,
    ...(method !== "GET" && method !== "DELETE" ? { "content-type": "application/json" } : {}),
    ...(options?.headers ?? {}),
  };
  const cookie = jar.header();
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`${storefront}/api/${path}`, {
    method,
    headers,
    body: options?.body === undefined ? undefined : JSON.stringify(options.body),
  });
  jar.ingest(response);
  return response;
}

type PlacedOrder = {
  id: string;
  cartId: string;
  display_id: number;
  currency_code: string;
  total: number;
  jar: CookieJar;
};

let adminBearerToken = "";
let securityProbed = false;

async function placeOrder(optIn: boolean): Promise<PlacedOrder> {
  const jar = new CookieJar();
  for (const query of ["?utm_medium=old&gclid=old", "?utm_source=meta&fbclid=test123"]) {
    const landing = await fetch(storefront + "/" + query);
    assert.equal(landing.status, 200);
    jar.ingest(landing);
    await landing.text();
    assert.equal(jar.cookies.has("sf_ads_attribution"), adsAttributionEnabled);
  }

  // 旧透传代理已废弃，必须返回 404
  if (!securityProbed) {
    assert.equal((await fetch(`${storefront}/api/store/regions`)).status, 404);
  }

  const catalogRes = await bffRequest(jar, "catalog");
  assert.equal(catalogRes.status, 200);
  const { products } = await catalogRes.json();
  assert.ok(Array.isArray(products) && products.length > 0);
  assertNoInternalIdsOrPii(products);

  const emptyBag = await (await bffRequest(jar, "cart")).json();
  assert.deepEqual(emptyBag, { cart: null });

  const addRes = await bffRequest(jar, "cart/items", {
    body: { variantId: products[0].variants[0].id, quantity: 1 },
  });
  assert.equal(addRes.status, 200);
  assert.ok(jar.cookies.has("sf_cart"));
  const addedBody = await addRes.json();
  assertNoInternalIdsOrPii(addedBody);

  const buyerEmail = "stage3-buyer@example.test";
  const streetAddress = "12 Demo Street";
  const detailsRes = await bffRequest(jar, "checkout/details", {
    headers: { "user-agent": checkoutAgent },
    body: {
      email: buyerEmail,
      whatsapp_opt_in: optIn,
      shipping_address: {
        first_name: "Stage Three",
        last_name: "Test",
        address_1: streetAddress,
        city: "Kuala Lumpur",
        province: "Kuala Lumpur",
        postal_code: "50000",
        country_code: "my",
        phone: testPhone,
      },
    },
  });
  assert.equal(detailsRes.status, 200);
  const detailsData = await detailsRes.json();
  assert.equal(detailsData.cart.has_delivery_details, true);
  assert.equal(detailsData.cart.delivery_summary?.masked_phone, "+60 ••• 6789");
  assertNoInternalIdsOrPii(detailsData, [buyerEmail, streetAddress, testPhone]);

  // 恶意附加 ?fields= 查询购物车仍不返回任何 PII、metadata 或 client_secret
  const maliciousCartRes = await bffRequest(
    jar,
    "cart?fields=*shipping_address,*metadata,+payment_collection.payment_sessions.data",
  );
  assert.equal(maliciousCartRes.status, 200);
  assertNoInternalIdsOrPii(await maliciousCartRes.json(), [buyerEmail, streetAddress, testPhone, "client_secret"]);

  // 跨站 Origin 与非 JSON Content-Type 写请求一律返回 403
  if (!securityProbed) {
    const crossSite = await fetch(`${storefront}/api/checkout/complete`, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
        cookie: jar.header() ?? "",
      },
      body: "{}",
    });
    assert.equal(crossSite.status, 403);

    const formCsrf = await fetch(`${storefront}/api/checkout/complete`, {
      method: "POST",
      headers: {
        origin: storefront,
        "content-type": "text/plain",
        cookie: jar.header() ?? "",
      },
      body: "{}",
    });
    assert.equal(formCsrf.status, 403);
  }

  const paymentSessionRes = await bffRequest(jar, "checkout/payment-session", {
    body: { shippingOptionId: detailsData.shippingOptions[0].id },
  });
  assert.equal(paymentSessionRes.status, 200);
  assert.deepEqual(await paymentSessionRes.json(), { mode: "demo" });

  const completeRes = await bffRequest(jar, "checkout/complete", { body: {} });
  assert.equal(completeRes.status, 200);
  const completed = await completeRes.json();
  assertNoInternalIdsOrPii(completed, [buyerEmail, streetAddress, testPhone]);
  assert.equal(jar.cookies.has("sf_cart"), false, "sf_cart must be cleared upon completion");
  assert.equal(jar.cookies.has("sf_wa_act"), true, "sf_wa_act must be issued upon completion");

  // 通过 HL Admin 核对生成的真实订单 ID 与关联 cart_id，以便验证直连防越权及后续队列任务关联
  const { orders } = await json(
    commerce,
    "/admin/orders?fields=id,display_id,currency_code,metadata,*cart&limit=20&order=-created_at",
    undefined,
    { authorization: `Bearer ${adminBearerToken}` },
  );
  const adminOrder = orders.find(
    (entry: { display_id: number }) => entry.display_id === completed.order.display_id,
  );
  assert.ok(adminOrder?.id, "Expected order in HL Admin");
  if (adsAttributionEnabled) {
    const clickTime = JSON.parse(Buffer.from(jar.cookies.get("sf_ads_attribution")!, "base64url").toString()).fbclid_ts;
    assert.match(clickTime, /^\d{13}$/);
    const attribution = { ...expectedAttribution, fbclid_ts: clickTime };
    assert.deepEqual(adminOrder.metadata?.attribution, { ...attribution, client_user_agent: checkoutAgent });
    attributionByOrder.set(adminOrder.id, attribution);
  } else {
    assert.equal(adminOrder.metadata?.attribution, undefined);
  }
  const realCartId = adminOrder.cart?.id as string | undefined;

  if (!securityProbed && realCartId) {
    // 1. 无 Cookie 或篡改 1 bit 的 sf_wa_act 访问 BFF 激活接口返回 404 且自动清理
    const anonJar = new CookieJar();
    assert.equal((await bffRequest(anonJar, "order/wa-activation")).status, 404);

    const rawWaAct = jar.cookies.get("sf_wa_act")!;
    const tamperedRes = await fetch(`${storefront}/api/order/wa-activation`, {
      headers: { cookie: `sf_wa_act=${flipOneCharBit(rawWaAct)}` },
    });
    assert.equal(tamperedRes.status, 404);
    assert.ok(tamperedRes.headers.getSetCookie().some((c) => c.startsWith("sf_wa_act=;") && /Max-Age=0/i.test(c)));

    // 2. 绕过 BFF 持公开 publishable key 直连 HL：缺头/错头统一返回与不存在 ID 一致的 404
    const pubKeyRes = await json(commerce, "/admin/api-keys?type=publishable", undefined, {
      authorization: `Bearer ${adminBearerToken}`,
    });
    const pubKey = pubKeyRes.api_keys?.[0]?.token as string;
    assert.ok(pubKey);
    const pubHeaders = { "x-publishable-api-key": pubKey, "content-type": "application/json" };

    for (const [directPath, method, body] of [
      [`/store/carts/${realCartId}?fields=*shipping_address,*metadata,+payment_collection.payment_sessions.data`, "GET", undefined],
      [`/store/carts/cart_nonexistent_probe_001`, "GET", undefined],
      [`/store/shipping-options?cart_id=${realCartId}`, "GET", undefined],
      [`/store/payment-collections`, "POST", { cart_id: realCartId }],
      [`/store/carts/${realCartId}/wa-activation`, "GET", undefined],
      [`/store/carts/${realCartId}/wa-activation`, "POST", {}],
    ] as const) {
      const directRes = await fetch(commerce + directPath, {
        method,
        headers: {
          ...pubHeaders,
          "x-cart-secret": "wrong_secret_value_for_direct_probe_0000",
          "x-order-activation-secret": "wrong_act_secret_for_direct_probe_0000",
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(directRes.status, 404, `Direct probe ${method} ${directPath} must return 404`);
    }
    securityProbed = true;
  }

  return {
    id: adminOrder.id,
    cartId: realCartId ?? "",
    display_id: completed.order.display_id,
    currency_code: completed.order.currency_code,
    total: completed.order.total,
    jar,
  };
}

async function sendMetaMessages(messages: unknown[]) {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    messaging_product: "whatsapp", metadata: { phone_number_id: "12345" }, messages,
  } }] }] });
  return fetch("http://127.0.0.1:19020/webhooks/whatsapp/meta", { method: "POST", body,
    headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", appSecret).update(body).digest("hex")}` } });
}

async function activate(order: PlacedOrder, provider: string, sender = testPhone) {
  assert.equal(await lookupStatus(order.display_id, sender), 404);
  const issueRes = await bffRequest(order.jar, "order/wa-activation", { body: {} });
  assert.equal(issueRes.status, 200);
  const data = await issueRes.json();
  assert.equal(data.state, "pending");
  assertNoInternalIdsOrPii(data, [testPhone]);

  const timestamp = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ event: "messages.upsert", instance: "stage3-demo", data: {
    key: { id: randomUUID(), remoteJid: `${sender.slice(1)}@s.whatsapp.net`, fromMe: false },
    messageTimestamp: timestamp, message: { conversation: `Code: ${data.code}` },
  } });
  const response = provider === "meta_cloud" ? await sendMetaMessages([
    { id: randomUUID(), from: sender.slice(1), type: "text", timestamp: String(timestamp), text: { body: `Code: ${data.code}` } },
  ]) : await fetch("http://127.0.0.1:19021/webhooks/whatsapp/evolution", { method: "POST", body,
    headers: { "x-wa-webhook-secret": evolutionSecret } });
  assert.equal(response.status, 200);
  const expected = sender === testPhone ? "verified" : "mismatch_pending";
  await until(async () => {
    const pollRes = await bffRequest(order.jar, "order/wa-activation");
    assert.equal(pollRes.status, 200);
    const pollBody = await pollRes.json();
    return pollBody.state === expected ? true : undefined;
  });
  assert.equal(await lookupStatus(order.display_id, sender), sender === testPhone ? 200 : 404);
}

async function lookupStatus(number: number, senderE164: string) {
  const lookup = await fetch(commerce + "/internal/commerce/order-lookups", { method: "POST",
    headers: { authorization: `Bearer ${required("COMMERCE_INTERNAL_TOKEN")}`, "content-type": "application/json" },
    body: JSON.stringify({ orderNumber: String(number), senderE164 }) });
  return lookup.status;
}

async function verifyReceipt(provider: string, id: string, taskId: string, attemptId: string, sender: string) {
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify(provider === "meta_cloud" ? {
    object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: "12345" },
      statuses: [{ id, status: "delivered", timestamp: String(now), biz_opaque_callback_data: attemptId }],
    } }] }],
  } : {
    event: "messages.update", instance: "stage3-demo", date_time: new Date().toISOString(),
    data: { keyId: id, fromMe: true, remoteJid: `${sender.slice(1)}@s.whatsapp.net`, status: "DELIVERY_ACK" },
  });
  const endpoint = provider === "meta_cloud" ? "19020/webhooks/whatsapp/meta" : "19021/webhooks/whatsapp/evolution";
  const response = await fetch(`http://127.0.0.1:${endpoint}`, {
    method: "POST", body, headers: provider === "meta_cloud"
      ? { "x-hub-signature-256": `sha256=${createHmac("sha256", appSecret).update(body).digest("hex")}` }
      : { "x-wa-webhook-secret": evolutionSecret },
  });
  assert.equal(response.status, 200);
  return until(async () => {
    const task = await json(internal, `/admin/whatsapp/notifications/${taskId}`, undefined, { authorization: `Bearer ${adminToken}` });
    return task.status === "delivered" ? task : undefined;
  });
}

let service: Awaited<ReturnType<typeof startWhatsAppService>> | undefined;
try {
  await once(eventProxy, "listening");
  await adsListening;
  await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
  const { token } = await json(commerce, "/auth/user/emailpass", {
    email: required("WA_TEST_ADMIN_EMAIL"), password: required("WA_TEST_ADMIN_PASSWORD"),
  });
  adminBearerToken = token;

  async function verifyOrder(order: PlacedOrder, provider: string, callCountBefore: number, sender = testPhone) {
    const { order: found } = await json(commerce, `/admin/orders/${order.id}?fields=id,display_id,currency_code`, undefined, { authorization: `Bearer ${token}` });
    assert.equal(found.display_id, order.display_id);
    assert.equal(found.currency_code, order.currency_code);
    const task = await until(async () => (await pool.query(
      "SELECT n.id, n.provider, n.active_attempt_id, a.provider_message_id FROM wa_notifications n JOIN wa_send_attempts a ON a.id = n.active_attempt_id WHERE n.order_id = $1 AND n.status = 'accepted'", [order.id],
    )).rows[0]);
    assert.equal(task.provider, provider);
    const confirmations = gateway.requests.slice(callCountBefore).filter(item => provider === "meta_cloud" ? item.body.template : String(item.body.text) === `Your order #${order.display_id} is confirmed. Thank you for your purchase.`);
    assert.equal(confirmations.length, 1);
    const [request] = confirmations;
    assert.equal(request.body.to ?? request.body.number, sender.slice(1));
    if (provider === "meta_cloud") {
      const template = request?.body.template as { components: { parameters: { text: string }[] }[] };
      assert.equal(template.components[0].parameters[0].text, String(order.display_id));
    } else {
      assert.match(String(request?.body.text), new RegExp(`#${order.display_id}(?!\\d)`));
    }
    const delivered = await verifyReceipt(provider, task.provider_message_id, task.id, task.active_attempt_id, sender);
    console.log(JSON.stringify({ provider, orderNumber: order.display_id, adminOrderNumber: found.display_id, currency: found.currency_code,
      gatewayCalls: gateway.requests.length - callCountBefore, statusHistory: delivered.history.map((row: { status: string }) => row.status) }));
  }

  let ctwaOrderId: string | undefined;
  for (const provider of ["meta_cloud", "evolution"]) {
    process.env.WA_PROVIDER = provider;
    service = await startWhatsAppService({ fetch: gateway.localFetch });
    const callCount = gateway.requests.length;
    const order = await placeOrder(true);
    if (adsSecret && provider === "meta_cloud") {
      ctwaOrderId = order.id;
      const initial = await until(async () => adsRequests.find((row) => row.body.order.id === order.id));
      if (adsForward) await until(async () => initial.relayStatus);
      assert.equal(initial.body.order.ctwa_status, "pending");
      const seconds = Math.floor(Date.now() / 1000);
      const media = (sender: string, occurredAt: number, click: string) => ({ id: randomUUID(), from: sender.slice(1),
        type: "image", timestamp: String(occurredAt), referral: { ...referral, ctwa_clid: click, source_type: "ad" } });
      const result = await sendMetaMessages([
        media(testPhone, seconds - 5, referral.ctwa_clid),
        media(testPhone, seconds - 10, "fixture-older"),
        media(reboundPhone, seconds - 1, "fixture-other-sender"),
      ]);
      assert.equal(result.status, 200);
      await result.text();
    }
    const path = `/internal/commerce/orders/${order.id}/wa-confirmation`;
    assert.equal((await fetch(commerce + path)).status, 401);
    await activate(order, provider);
    await verifyOrder(order, provider, callCount);
    await service.close();
    service = undefined;
  }

  service = await startWhatsAppService({ fetch: gateway.localFetch });
  const rebound = await placeOrder(true);
  const { orders: beforeActivation } = await json(commerce, `/internal/commerce/orders/wa-reconcile?from=2020-01-01T00:00:00Z&before=${new Date().toISOString()}`,
    undefined, { authorization: `Bearer ${required("COMMERCE_INTERNAL_TOKEN")}` });
  assert.ok(!beforeActivation.some((entry: { orderId: string }) => entry.orderId === rebound.id));
  const recentFrom = new Date().toISOString();
  const callCountBeforeRebind = gateway.requests.length;
  await activate(rebound, "evolution", reboundPhone);
  rejectEvents = true;

  // 非原结账浏览器无法确认异号改绑（返回 404），仅原会话持 sf_wa_act 可确认改绑
  const hijackRes = await bffRequest(new CookieJar(), "order/wa-activation/confirm", { body: { accept: true } });
  assert.equal(hijackRes.status, 404);

  const confirmRes = await bffRequest(rebound.jar, "order/wa-activation/confirm", { body: { accept: true } });
  assert.equal(confirmRes.status, 200);
  const confirmed = await confirmRes.json();
  assert.equal(confirmed.state, "verified");
  await until(async () => events.find(event => event.orderId === rebound.id && event.status === 503));
  assert.equal((await pool.query("SELECT 1 FROM wa_notifications WHERE order_id = $1", [rebound.id])).rowCount, 0);
  assert.equal(await lookupStatus(rebound.display_id, testPhone), 404);
  assert.equal(await lookupStatus(rebound.display_id, reboundPhone), 200);

  // 固定测试窗口以跨过补扫的五秒安全间隔，不修改真实 HL 的订单时间。
  const before = new Date(Date.now() + 1000).toISOString();
  await pool.query("UPDATE wa_order_reconcile_checkpoint SET window_from = $1, window_before = $2", [recentFrom, before]);
  const redis = createQueueRedis(redisUrl.href);
  try {
    const queue = createQueue(pool, createProviderRegistry(process.env, { fetch: gateway.localFetch }), createSendLock(redis));
    const client = createCommerceClient(commerce, required("COMMERCE_INTERNAL_TOKEN"));
    const page = await client.page({ from: recentFrom, before, limit: 50 });
    assert.deepEqual(page.map(entry => entry.orderId), [rebound.id]);
    assert.match(page[0].createdAt, /\.\d{6}Z$/);
    assert.ok(page[0].createdAt > recentFrom);
    await reconcileOrders(pool, queue, client);
  } finally { redis.disconnect(); }
  await verifyOrder(rebound, "evolution", callCountBeforeRebind, reboundPhone);

  rejectEvents = false;
  const skipped = await placeOrder(false);
  await until(async () => events.find(event => event.orderId === skipped.id && event.status === 200));
  assert.equal((await pool.query("SELECT 1 FROM wa_notifications WHERE order_id = $1", [skipped.id])).rowCount, 0);
  console.log(JSON.stringify({ optedOutOrderNumber: skipped.display_id, gatewayCalls: 0 }));

  if (adsSecret) {
    const initialRequests = await until(async () => {
      const initial = adsRequests.filter((row) => row.body.order.ctwa_status !== "resolved");
      return initial.length >= 4 ? initial : undefined;
    });
    const ctwaResolution = await until(async () => adsRequests.find((row) => row.body.order.id === ctwaOrderId && row.body.order.ctwa_status === "resolved"));
    if (adsForward) {
      assert.equal(await until(async () => ctwaResolution.relayStatus), 202);
    } else {
      assert.deepEqual(initialRequests.map(({ outcome }) => outcome), ["500", "timeout", "success", "success"]);
      const timedOut = initialRequests.find(({ outcome }) => outcome === "timeout")!;
      await until(async () => timedOut.closed ? true : undefined);
    }
    assert.equal(new Set(adsRequests.map(({ body }) => body.order.id)).size, 4);
    for (const { method, secret, signature, rawBody, body, outcome } of adsRequests) {
      assert.equal(method, "POST");
      assert.equal(secret, adsSecret);
      const parsedSignature = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(String(signature));
      assert.ok(parsedSignature);
      assert.equal(parsedSignature[2], createHmac("sha256", adsSecret).update(`${parsedSignature[1]}.${rawBody}`).digest("hex"));
      assert.ok(!rawBody.includes(testPhone.slice(1)) && !rawBody.includes(reboundPhone.slice(1)));
      const { order: found } = await json(commerce, `/admin/orders/${body.order.id}?fields=id,display_id,currency_code,total,created_at`,
        undefined, { authorization: `Bearer ${token}` });
      const ctwa = body.order.id === ctwaOrderId && body.order.ctwa_status === "resolved";
      assert.deepEqual(body, {
        schema_version: 1,
        event: "order.placed",
        event_id: `order.placed:${found.id}`,
        timestamp: new Date(found.created_at).toISOString(),
        order: {
          id: found.id, display_id: found.display_id, currency_code: found.currency_code,
          total: found.total, items_count: 1,
          attribution: { ...(attributionByOrder.get(found.id) as object), ...(ctwa ? referral : {}) },
          ...(!ctwa ? { client_user_agent: checkoutAgent } : {}),
          ...(body.order.ctwa_status ? { ctwa_status: body.order.ctwa_status } : {}),
        },
        customer: { phone_sha256: createHash("sha256").update(testPhone.slice(1)).digest("hex") },
      });
      console.log(JSON.stringify({ orderNumber: found.display_id, ads: outcome, ctwa: ctwa ? "resolved" : undefined, relay: adsForward ? "isolated" : undefined }));
    }
  } else {
    assert.equal(adsRequests.length, 0);
    console.log(JSON.stringify({ adsRequests: 0, mode: adsOffline ? "receiver_offline" : "disabled" }));
  }
} finally {
  await service?.close();
  adsMock.closeAllConnections();
  await new Promise<void>(resolve => adsMock.close(() => resolve()));
  await new Promise<void>(resolve => eventProxy.close(() => resolve()));
  await gateway.close();
  await pool.end();
  await adminPool.query(`DROP SCHEMA ${schema} CASCADE`);
  await adminPool.end();
}
