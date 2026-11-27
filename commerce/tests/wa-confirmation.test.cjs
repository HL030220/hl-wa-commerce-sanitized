const { test } = require("node:test")
const assert = require("node:assert/strict")
const { checkoutSignature } = require("../src/lib/checkout")
const confirmation = require("../src/api/internal/commerce/orders/[id]/wa-confirmation/route")
const reconcile = require("../src/api/internal/commerce/orders/wa-reconcile/route")
const subscriber = require("../src/subscribers/order-placed").default
const middleware = require("../src/api/middlewares").default
process.env.CHECKOUT_SIGNING_SECRET = "s".repeat(32)
function response() { return { statusCode: 200, status(code) { this.statusCode = code; return this }, json(data) { this.data = data; return this } } }
function request(rows, query = {}) {
  const calls = []
  return { calls, query, params: { id: "order_1" }, scope: { resolve: () => ({ raw: async (...args) => { calls.push(args); return { rows } } }) } }
}
test("仅已签名且激活的商城订单可获取改绑后的确认号码", async () => {
  const phone = "+60123456789"
  const rebound = "+60123456780"
  const historical = { checkout_phone_e164: phone, whatsapp_opt_in: true, checkout_signature: checkoutSignature("cart_1", phone, true) }
  const metadata = { ...historical, wa_binding_state: "verified", wa_verified_e164: rebound }
  const valid = request([{ display_id: 3, cart_id: "cart_1", metadata }]); const res = response()
  await confirmation.GET(valid, res)
  assert.deepEqual(res.data, { eligible: true, orderNumber: "3", recipientE164: rebound })
  for (const row of [{ display_id: 3, cart_id: null, metadata }, { display_id: 3, cart_id: "cart_2", metadata },
    { display_id: 3, cart_id: "cart_1", metadata: historical },
    { display_id: 3, cart_id: "cart_1", metadata: { ...metadata, wa_verified_e164: "invalid" } },
    { display_id: 3, cart_id: "cart_1", metadata: { ...metadata, whatsapp_opt_in: false } }]) {
    const result = response(); await confirmation.GET(request([row]), result); assert.deepEqual(result.data, { eligible: false })
  }
  const missing = response(); await confirmation.GET(request([]), missing); assert.equal(missing.statusCode, 404)
})
test("补扫使用绑定参数、稳定游标和完整微秒", async () => {
  const stamp = "2026-01-01T00:00:00.123456Z"
  const req = request([{ id: "order_2", verified_at: stamp }], { from: "2026-01-01T00:00:00Z", before: "2026-02-01T00:00:00Z", cursorCreatedAt: stamp, cursorOrderId: "order_1", limit: "50" })
  const res = response(); await reconcile.GET(req, res)
  assert.deepEqual(res.data, { orders: [{ orderId: "order_2", createdAt: stamp }] })
  assert.match(req.calls[0][0], /ORDER BY eligible_orders\.verified_at ASC, id ASC/)
  assert.match(req.calls[0][0], /\(verified_at, id\) > \(\?::timestamptz, \?\)/)
  assert.match(req.calls[0][0], /CASE WHEN o\.metadata->>'wa_verified_at' ~ \?/)
  assert.deepEqual(req.calls[0][1], [String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$`, req.query.from, req.query.before, stamp, "order_1", 50])
  const bad = response(); await reconcile.GET(request([], { from: req.query.from, cursorOrderId: "x" }), bad); assert.equal(bad.statusCode, 400)
})
test("内部接口必须持有服务令牌", () => {
  process.env.COMMERCE_INTERNAL_TOKEN = "secret"
  const handler = middleware.routes[0].middlewares[0]
  let called = false; const denied = response(); handler({ headers: {} }, denied, () => { called = true }); assert.equal(denied.statusCode, 401); assert.equal(called, false)
  handler({ headers: { authorization: "Bearer secret" } }, response(), () => { called = true }); assert.equal(called, true)
})
test("订单事件仅接受 200 或 202，失败交由重试与补扫", async () => {
  process.env.WHATSAPP_INTERNAL_URL = "http://wa"; process.env.WA_INTERNAL_TOKEN = "token"
  const original = global.fetch
  try {
    for (const status of [200, 202, 500]) {
      global.fetch = async (url, options) => { assert.equal(url, "http://wa/internal/order-confirmations"); assert.equal(options.headers.authorization, "Bearer token"); assert.deepEqual(JSON.parse(options.body), { orderId: "order_1" }); return { status } }
      const run = subscriber({ event: { data: { id: "order_1" } } })
      if (status === 500) await assert.rejects(run); else await run
    }
  } finally { global.fetch = original }
})
