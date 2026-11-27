// 用隔离演示数据库和已运行的 HL 验证真实 HTTP 路由。
const assert = require("node:assert/strict")
const { Client } = require("pg")
async function main() {
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  try {
    const { rows: [verified] } = await db.query(`SELECT display_id, metadata->>'wa_verified_e164' AS phone
      FROM "order" WHERE metadata->>'wa_binding_state' = 'verified' ORDER BY display_id DESC LIMIT 1`)
    const { rows: [unverified] } = await db.query(`SELECT display_id, metadata->>'checkout_phone_e164' AS phone
      FROM "order" WHERE metadata->>'wa_binding_state' IS DISTINCT FROM 'verified'
      AND metadata->>'checkout_phone_e164' IS NOT NULL ORDER BY display_id DESC LIMIT 1`)
    assert.ok(verified && unverified, "An activated and an unactivated checkout order are required")
    const base = `http://127.0.0.1:${process.env.PORT || 19000}/internal/commerce/order-lookups`
    const call = (body, authorized = true) => fetch(base, { method: "POST", headers: { "content-type": "application/json", ...(authorized ? { authorization: `Bearer ${process.env.COMMERCE_INTERNAL_TOKEN}` } : {}) }, body: JSON.stringify(body) })
    const correct = { orderNumber: String(verified.display_id), senderE164: verified.phone }
    const response = await call(correct)
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.orderNumber, correct.orderNumber)
    assert.equal(typeof result.orderStatus, "string")
    assert.equal(result.fulfillmentStatus, "not_fulfilled")
    assert.deepEqual(Object.keys(result).sort(), ["fulfillmentStatus", "orderNumber", "orderStatus"])
    assert.equal((await call({ orderNumber: String(unverified.display_id), senderE164: unverified.phone })).status, 404)
    assert.equal((await call(correct, false)).status, 401)
    const missing = await call({ ...correct, orderNumber: "2147483647" })
    const wrong = await call({ ...correct, senderE164: "+60111111111" })
    const invalid = await call({ ...correct, senderE164: "bad" })
    assert.equal(missing.status, 404); assert.equal(wrong.status, 404); assert.equal(invalid.status, 404)
    assert.deepEqual(await wrong.json(), await missing.json())
    assert.equal((await call({ ...correct, text: "fake phone" })).status, 400)
    console.log("真实 HL HTTP 已验证激活归属、未激活订单、服务鉴权、错号、不存在和伪造字段。")
  } finally { await db.end() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
