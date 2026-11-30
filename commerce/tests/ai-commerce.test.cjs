const { test } = require('node:test')
const assert = require('node:assert/strict')
const { POST: claim } = require('../src/api/internal/commerce/ai/cart-claims/route')
const { POST: activate } = require('../src/api/internal/commerce/ai/activations/route')
const { matchesCheckoutVerification, POST: lookup } = require('../src/api/internal/commerce/ai/order-lookups/route')
const { sha256Hex } = require('../src/lib/cart-ownership')
const token = 'A'.repeat(43)
function response() { return { setHeader() {}, statusCode: 200, status(n) { this.statusCode = n; return this }, json(value) { this.value = value; return this } } }
for (const [name, handler, body, expected] of [
 ['认领', claim, { token, cartSecretHash: 'a'.repeat(64) }, { cartId: 'cart_1' }],
 ['激活', activate, { token, accountId: 'bot1', address: 'tg:123' }, { orderNumber: '7' }],
]) test(`${name}令牌只消费一次`, async () => {
 let used = false, sql
 const db = { raw: async (statement, args) => { sql = statement; assert.ok(args.includes(sha256Hex(token))); if (used) return { rows: [] }; used = true; return { rows: [{ id: 'cart_1', display_id: 7 }] } } }
 const req = { body, scope: { resolve: () => db } }, first = response(), second = response()
 await handler(req, first); await handler(req, second)
 assert.deepEqual(first.value, expected); assert.equal(second.statusCode, 404); assert.match(sql, /expires_at/)
})
test('无效摘要与 Telegram 地址被拒绝', async () => {
 for (const [fn, body] of [[claim, { token, cartSecretHash: 'bad' }], [activate, { token, accountId: 'a', address: '+60123456789' }]]) { const res = response(); await fn({ body }, res); assert.equal(res.statusCode, 400) }
})
const { GET: products } = require('../src/api/internal/commerce/ai/products/route')
test('商品查询使用实时价格、扣除预占库存并按分类筛选', async () => {
 const db = { graph: async ({ entity }) => entity === 'region' ? { data: [{ id: 'reg_1' }] } : { data: [{ handle: 'coffee', title: 'Coffee', description: '', categories: [{ handle: 'coffee' }], variants: [{ id: 'variant_1', manage_inventory: true, calculated_price: { calculated_amount: 25 }, inventory_items: [{ required_quantity: 1, inventory: { location_levels: [{ stocked_quantity: 4, reserved_quantity: 3 }] } }] }] }] } }
 const res = response(); await products({ query: { category: 'coffee' }, scope: { resolve: () => db } }, res)
 assert.deepEqual(res.value.products, [{ handle: 'coffee', title: 'Coffee', description: '', category: 'coffee', variant_id: 'variant_1', price_myr: 25, in_stock: true, inventory_quantity: 1 }])
 const filtered = response(); await products({ query: { category: 'tea' }, scope: { resolve: () => db } }, filtered); assert.deepEqual(filtered.value.products, [])
})

test('下单邮箱、马来西亚号码和后四位分别核验，空值和伪造格式拒绝', () => {
 const phone = '+60123456789'
 const email = 'buyer@example.test'
 for (const value of [email.toUpperCase(), '012-345 6789', phone, '6789']) {
  assert.equal(matchesCheckoutVerification(value, phone, email), true)
 }
 for (const value of ['wrong@example.test', '1111', 'phone 6789', '+60123456780', '']) {
  assert.equal(matchesCheckoutVerification(value, phone, email), false)
 }
 assert.equal(matchesCheckoutVerification('6789', '', ''), false)
})

test('已存在订单和不存在订单在归属未授权时返回相同结果', async () => {
 const body = { orderNumber: '7', provider: 'telegram_bot', accountId: '100', address: 'tg:321' }
 const responses = []
 for (const rows of [[], [{ id: 'order_fixture', display_id: 7, metadata: { tg_account_id: '100', tg_address: 'tg:555' } }]]) {
  const res = response()
  const db = { raw: async () => ({ rows }) }
  await lookup({ body, scope: { resolve: () => db } }, res)
  responses.push({ status: res.statusCode, value: res.value })
 }
 assert.deepEqual(responses, [{ status: 200, value: { order: null } }, { status: 200, value: { order: null } }])
})
