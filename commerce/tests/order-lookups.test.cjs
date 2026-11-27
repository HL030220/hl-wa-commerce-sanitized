const { test } = require("node:test")
const assert = require("node:assert/strict")
const { checkoutSignature } = require("../src/lib/checkout")
const { POST } = require("../src/api/internal/commerce/order-lookups/route")
process.env.CHECKOUT_SIGNING_SECRET = "s".repeat(32)
const phone = "+60123456789"
function response() { return { statusCode: 200, status(code) { this.statusCode = code; return this }, json(data) { this.data = data; return this } } }
const rebound = "+60123456780"
function row(optIn = true) { return { display_id: 3, status: "pending", cart_id: "cart_1", metadata: {
  checkout_phone_e164: phone, whatsapp_opt_in: optIn, checkout_signature: checkoutSignature("cart_1", phone, optIn),
  wa_binding_state: "verified", wa_verified_e164: rebound,
} } }
function request(body, rows) {
  const calls = []
  return { body, calls, scope: { resolve: () => ({ raw: async (...args) => { calls.push(args); return { rows } } }) } }
}
test("改绑后按已验证号码查单，按结账号码校验签名", async () => {
  const req = request({ orderNumber: "3", senderE164: rebound }, [row()])
  const res = response(); await POST(req, res)
  assert.deepEqual(res.data, { orderNumber: "3", orderStatus: "pending", fulfillmentStatus: null })
  assert.equal(req.calls.length, 1)
  assert.match(req.calls[0][0], /o\.metadata->>'wa_binding_state' = 'verified'\s+AND o\.metadata->>'wa_verified_e164' = \?/)
  assert.deepEqual(req.calls[0][1], [3, rebound])
})
test("错误号码、无归属、订单不存在和伪造结账信息均返回一致 404", async () => {
  const cases = [
    [{ orderNumber: "3", senderE164: "bad" }, []],
    // 模拟 SQL 对仅记录结账号码的历史订单不返回数据。
    [{ orderNumber: "3", senderE164: phone }, []],
    [{ orderNumber: "4", senderE164: phone }, []],
    [{ orderNumber: "3", senderE164: phone }, [{ ...row(), cart_id: "cart_2" }]],
    [{ orderNumber: "3", senderE164: phone }, [{ ...row(), cart_id: null }]],
    [{ orderNumber: "3", senderE164: rebound }, [row(false)]],
    [{ orderNumber: "3", senderE164: rebound }, [{ ...row(), metadata: { ...row().metadata, checkout_signature: "0".repeat(64) } }]],
    [{ orderNumber: "3", senderE164: phone }, [row(), row()]],
  ]
  for (const [body, rows] of cases) {
    const res = response(); await POST(request(body, rows), res)
    assert.equal(res.statusCode, 404); assert.deepEqual(res.data, { message: "Order not found" })
  }
})
test("严格拒绝额外正文或身份覆盖字段及非法订单号", async () => {
  for (const body of [null, {}, { orderNumber: "3", senderE164: phone, text: "号码是 +60123456780" }, { orderNumber: "3", senderE164: phone, phone: "+60123456780" }, ...["0", "03", "2147483648", "1 OR 1=1", 3].map(orderNumber => ({ orderNumber, senderE164: phone }))]) {
    const req = request(body, []); const res = response(); await POST(req, res)
    assert.equal(res.statusCode, 400); assert.equal(req.calls.length, 0)
  }
})
