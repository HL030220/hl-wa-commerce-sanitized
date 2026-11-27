const assert = require("node:assert/strict")
const { createHash, createHmac } = require("node:crypto")
const { test } = require("node:test")
const { setImmediate: nextTurn } = require("node:timers/promises")
const ads = require("../src/subscribers/order-placed-ads")
const whatsapp = require("../src/subscribers/order-placed").default
const { sanitizeAdsAttribution } = require("../src/lib/ads-attribution")

const order = {
  id: "order_ads_test",
  display_id: 1024,
  currency_code: "myr",
  created_at: new Date("2026-11-27T00:00:00Z"),
  total: 189,
  items: [{ quantity: 2 }, { quantity: 1 }],
  metadata: { attribution: { utm_source: "meta", fbclid: "test123", email: "private@example.test", client_user_agent: "Browser fixture/1" } },
}

function fixture(t, env = {}, data = order) {
  const config = { ADS_WEBHOOK_URL: "", ADS_WEBHOOK_SECRET: "", ...env }
  const previous = Object.fromEntries(Object.keys(config).map((key) => [key, process.env[key]]))
  Object.assign(process.env, config)
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const retrieveOrder = t.mock.fn(async () => data)
  const warn = t.mock.fn()
  const resolve = t.mock.fn((key) => key === "order" ? { retrieveOrder } : { warn })
  return { args: { event: { data: { id: order.id } }, container: { resolve } }, retrieveOrder, warn, resolve }
}

test("未配置 Webhook 时不查询订单、不发请求，也不记告警", (t) => {
  const { args, resolve } = fixture(t)
  const fetch = t.mock.method(global, "fetch")
  ads.default(args)
  assert.equal(resolve.mock.callCount(), 0)
  assert.equal(fetch.mock.callCount(), 0)
})

test("转化 Webhook 只发送契约字段、稳定事件 ID 和配置的 Secret", async (t) => {
  const phone = "+60123456789"
  const { args, retrieveOrder, warn } = fixture(t, {
    ADS_WEBHOOK_URL: "https://ads.example.test/orders",
    ADS_WEBHOOK_SECRET: "ads-test-secret",
  }, { ...order, metadata: { ...order.metadata, checkout_phone_e164: phone, email: "private@example.test", address: "Private address" } })
  const fetch = t.mock.method(global, "fetch", async () => new Response(null, { status: 204 }))
  ads.default(args)
  await nextTurn()
  assert.equal(retrieveOrder.mock.calls[0].arguments[0], order.id)
  assert.ok(retrieveOrder.mock.calls[0].arguments[1].relations.includes("items"))
  assert.equal(fetch.mock.callCount(), 1)
  const [url, options] = fetch.mock.calls[0].arguments
  assert.equal(url, "https://ads.example.test/orders")
  assert.equal(options.method, "POST")
  assert.equal(options.headers["X-Ads-Webhook-Secret"], "ads-test-secret")
  const [, timestamp, signature] = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(options.headers["X-Ads-Signature"])
  assert.equal(signature, createHmac("sha256", "ads-test-secret").update(`${timestamp}.${options.body}`).digest("hex"))
  assert.equal(options.redirect, "error")
  for (const personalValue of [phone, phone.slice(1), "private@example.test", "Private address"]) {
    assert.equal(options.body.includes(personalValue), false)
  }
  assert.deepEqual(JSON.parse(options.body), {
    schema_version: 1,
    event: "order.placed",
    event_id: "order.placed:order_ads_test",
    timestamp: "2026-11-27T00:00:00.000Z",
    order: {
      id: order.id,
      display_id: 1024,
      currency_code: "myr",
      total: 189,
      items_count: 3,
      attribution: { utm_source: "meta", fbclid: "test123" },
      client_user_agent: "Browser fixture/1",
    },
    customer: { phone_sha256: createHash("sha256").update(phone.slice(1)).digest("hex") },
  })
  assert.equal(warn.mock.callCount(), 0)
})

test("广告请求 500 或超时只记告警，WhatsApp 订阅器可独立完成", async (t) => {
  const { args, warn } = fixture(t, {
    ADS_WEBHOOK_URL: "https://ads.example.test/orders",
    WHATSAPP_INTERNAL_URL: "http://whatsapp.test",
    WA_INTERNAL_TOKEN: "wa-test-token",
  })
  let holdAds = false
  let rejectAds
  const fetch = t.mock.method(global, "fetch", async (url, options) => {
    if (url === "http://whatsapp.test/internal/order-confirmations") {
      assert.deepEqual(JSON.parse(options.body), { orderId: order.id })
      return new Response(null, { status: 202 })
    }
    assert.equal(options.headers["X-Ads-Webhook-Secret"], undefined)
    assert.equal(options.headers["X-Ads-Signature"], undefined)
    assert.equal(Object.hasOwn(JSON.parse(options.body), "customer"), false)
    if (!holdAds) return new Response(null, { status: 500 })
    return new Promise((_, reject) => { rejectAds = reject })
  })
  ads.default(args)
  await whatsapp(args)
  await nextTurn()
  assert.equal(JSON.parse(warn.mock.calls[0].arguments[0]).status, 500)

  holdAds = true
  const timeout = t.mock.method(AbortSignal, "timeout", () => new AbortController().signal)
  assert.equal(ads.default(args), undefined)
  await whatsapp(args)
  assert.equal(warn.mock.callCount(), 1)
  assert.equal(timeout.mock.calls.some(({ arguments: [ms] }) => ms === 3000), true)
  rejectAds(new DOMException("Ads request timed out", "TimeoutError"))
  await nextTurn()
  assert.equal(JSON.parse(warn.mock.calls[1].arguments[0]).reason, "timeout")
  assert.equal(fetch.mock.calls.filter(({ arguments: [url] }) => url.startsWith("http://whatsapp.test")).length, 2)
})

test("fbclid_ts 仅保留与点击 ID 配对的 13 位毫秒值", () => {
  assert.deepEqual(sanitizeAdsAttribution({ fbclid: "click", fbclid_ts: "1764172800000" }),
    { fbclid: "click", fbclid_ts: "1764172800000" })
  for (const value of ["1764172800000x", "1764172800000 ", "1764172800", 1764172800000, "1".repeat(50)]) {
    assert.deepEqual(sanitizeAdsAttribution({ fbclid: "click", fbclid_ts: value }), { fbclid: "click" })
  }
  assert.deepEqual(sanitizeAdsAttribution({ fbclid_ts: "1764172800000" }), {})
})

test("浏览器标识按长度和字符校验，并仅保留合规的成对 CTWA 数据", () => {
  const referral = { ctwa_clid: "ctwa-fixture", source_id: "1234" }
  assert.deepEqual(sanitizeAdsAttribution({ ...referral, client_user_agent: "Fixture/1", source_url: "https://example.invalid/" }),
    { ...referral, client_user_agent: "Fixture/1" })
  assert.deepEqual(sanitizeAdsAttribution({ ctwa_clid: "missing-source", client_user_agent: "x".repeat(513) }), {})
  assert.deepEqual(sanitizeAdsAttribution({ source_id: "not-an-ad-id", client_user_agent: "bad\tvalue" }), {})
})
