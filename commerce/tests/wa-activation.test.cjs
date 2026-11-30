const { test } = require("node:test")
const assert = require("node:assert/strict")
const { checkoutSignature } = require("../src/lib/checkout")
const { sha256Hex } = require("../src/lib/cart-ownership")
const { generateToken, hashToken, parseToken, maskE164, waLink } = require("../src/lib/wa-activation")
const issue = require("../src/api/store/carts/[id]/wa-activation/route")
const telegram = require("../src/api/store/carts/[id]/telegram-activation/route")
const confirm = require("../src/api/store/carts/[id]/wa-activation/confirm/route")
const consume = require("../src/api/internal/commerce/wa-activations/consume/route")
const middleware = require("../src/api/middlewares").default

const cartId = "cart_1"
const phone = "+60123456789"
const other = "+60123456780"
const unrelated = "+60123456781"
const actSecret = "act_secret_for_browser_session_123456"
process.env.CHECKOUT_SIGNING_SECRET = "s".repeat(32)

function fixture(overrides = {}, { exists = true, duplicates = false } = {}) {
  const metadata = {
    checkout_phone_e164: phone, whatsapp_opt_in: true,
    checkout_signature: checkoutSignature(cartId, phone, true),
    wa_browser_secret_hash: sha256Hex(actSecret),
    ...overrides,
  }
  const order = { id: "order_1", display_id: 17, cart_id: cartId, metadata }
  const calls = []
  let transaction = false
  const raw = async (sql, bindings) => {
    calls.push({ sql, bindings, transaction })
    if (sql.startsWith("UPDATE")) {
      assert.equal(transaction, true)
      assert.match(sql, /COALESCE\(metadata, '\{\}'::jsonb\) \|\| \?::jsonb/)
      const [patch, ...remove] = bindings
      assert.equal(remove.pop(), order.id)
      Object.assign(metadata, JSON.parse(patch))
      for (const key of remove) delete metadata[key]
      return { rows: [] }
    }
    const found = exists && (sql.includes("oc.cart_id = ?") ? bindings[0] === cartId : bindings[0] === metadata.wa_activation_token_hash)
    return { rows: found ? (duplicates ? [order, order] : [order]) : [] }
  }
  const db = { raw, async transaction(fn) {
    transaction = true
    try { return await fn({ raw }) } finally { transaction = false }
  } }
  return { order, metadata, calls, get transaction() { return transaction }, scope: { resolve: () => db } }
}

async function call(handler, f, body, id = cartId, headers = { "x-order-activation-secret": actSecret }) {
  const res = {
    statusCode: 200, headers: {}, status(code) { this.statusCode = code; return this },
    setHeader(name, value) { this.headers[name] = value }, json(data) { this.data = JSON.parse(JSON.stringify(data)); return this },
  }
  await handler({ scope: f.scope, params: { id }, body, headers }, res)
  return res
}

const live = () => new Date(Date.now() + 60_000).toISOString()
const past = () => new Date(Date.now() - 60_000).toISOString()

test("80 bit 口令格式、大小写解析、号码脱敏和深链", () => {
  const first = generateToken()
  assert.match(first.display, /^(?:[0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/)
  assert.match(first.hash, /^[a-f0-9]{64}$/)
  assert.equal(first.hash, hashToken(first.display.toLowerCase()))
  assert.equal(parseToken(`Code: ${first.display.toLowerCase()}.`), first.token)
  assert.equal(parseToken(first.token), first.token)
  assert.equal(parseToken(`A${first.token}Z`), undefined)
  assert.equal(parseToken("OOOO-OOOO-OOOO-OOOO"), undefined)
  assert.notEqual(generateToken().token, first.token)
  assert.equal(maskE164(phone), "+60 ••• 6789")
  assert.equal(maskE164("bad"), undefined)
  assert.equal(maskE164("+600123456789"), undefined)
  process.env.WHATSAPP_BUSINESS_E164 = other
  const link = new URL(waLink(17, first.display))
  assert.equal(link.origin + link.pathname, "https://wa.me/60123456780")
  assert.equal(link.searchParams.get("text"), `Activate WhatsApp updates for order #17. Code: ${first.display}`)
})

test("购物车语法、激活凭据头、唯一订单、结账许可签名和商家配置均先于签发", async () => {
  delete process.env.WHATSAPP_BUSINESS_E164
  const validFixture = fixture()
  for (const badHeaders of [{}, { "x-order-activation-secret": "short" }, { "x-order-activation-secret": "wrong_secret_that_has_valid_length_0000" }]) {
    assert.equal((await call(issue.GET, validFixture, undefined, cartId, badHeaders)).statusCode, 404)
    assert.equal((await call(issue.POST, validFixture, {}, cartId, badHeaders)).statusCode, 404)
    assert.equal((await call(confirm.POST, validFixture, { accept: true }, cartId, badHeaders)).statusCode, 404)
  }
  const missingBrowserHash = fixture({ wa_browser_secret_hash: undefined })
  assert.equal((await call(issue.GET, missingBrowserHash)).statusCode, 404)
  assert.equal((await call(issue.POST, missingBrowserHash)).statusCode, 404)

  for (const f of [fixture({}, { exists: false }), fixture({}, { duplicates: true })]) {
    assert.equal((await call(issue.POST, f)).statusCode, 404)
  }
  const invalid = fixture()
  for (const id of ["order_1", "cart_1-extra", `cart_${"x".repeat(65)}`]) {
    assert.equal((await call(issue.POST, invalid, {}, id)).statusCode, 404)
  }
  assert.equal(invalid.calls.length, 0)
  for (const meta of [{ whatsapp_opt_in: false }, { whatsapp_opt_in: "true" }, { checkout_signature: "0".repeat(64) }]) {
    const f = fixture(meta)
    assert.deepEqual((await call(issue.POST, f)).data, { state: "not_eligible" })
    assert.deepEqual((await call(issue.GET, f)).data, { state: "not_eligible" })
  }
  const result = await call(issue.POST, invalid)
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.data, { state: "disabled" })
  assert.equal(invalid.calls.length, 1)
  assert.deepEqual((await call(issue.GET, invalid)).data, { state: "disabled" })
  assert.ok(invalid.calls.every(({ sql }) => !sql.startsWith("UPDATE")))
})

test("Telegram 关闭时拒绝签发；开启后仅为已授权订单签发、复用和显示绑定状态", async (t) => {
  const saved = process.env
  process.env = {
    ...saved,
    TELEGRAM_BOT_TOKEN: " ",
    WA_TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_TOKEN_CONFIGURED: "",
    TELEGRAM_WEBHOOK_SECRET: "residual-secret",
    WA_TELEGRAM_WEBHOOK_PORT: "9013",
  }
  t.after(() => { process.env = saved })
  const order = fixture()
  assert.equal((await call(telegram.POST, order)).statusCode, 404)
  assert.deepEqual((await call(telegram.GET, order)).data, { state: "disabled" })
  assert.equal(order.calls.length, 0)

  process.env.TELEGRAM_TOKEN_CONFIGURED = "1"
  assert.equal((await call(telegram.POST, order, {}, cartId, {})).statusCode, 404)
  for (const metadata of [{ whatsapp_opt_in: false }, { checkout_signature: "0".repeat(64) }]) {
    const ineligible = fixture(metadata)
    assert.equal((await call(telegram.POST, ineligible)).statusCode, 404)
    assert.equal((await call(telegram.GET, ineligible)).statusCode, 404)
    assert.ok(ineligible.calls.every(({ sql }) => !sql.startsWith("UPDATE")))
  }
  assert.deepEqual((await call(telegram.GET, order)).data, { state: "pending" })
  const first = await call(telegram.POST, order)
  assert.equal(first.headers["Cache-Control"], "no-store")
  assert.match(first.data.token, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(order.metadata.tg_activation_token_hash, sha256Hex(first.data.token))
  assert.deepEqual((await call(telegram.POST, order)).data, first.data)
  assert.equal(order.calls.filter(({ sql }) => sql.startsWith("UPDATE")).length, 1)

  order.metadata.tg_activation_expires_at = past()
  assert.deepEqual((await call(telegram.GET, order)).data, { state: "expired" })
  assert.notEqual((await call(telegram.POST, order)).data.token, first.data.token)
  order.metadata.tg_verified_at = new Date().toISOString()
  assert.deepEqual((await call(telegram.GET, order)).data, { state: "verified" })
  assert.deepEqual((await call(telegram.POST, order)).data, { state: "verified" })
  assert.equal(order.calls.filter(({ sql }) => sql.startsWith("UPDATE")).length, 2)
})

test("GET 只读且脱敏，测试商家号码可签发，重签覆盖旧口令，已激活和待改绑不再签发", async () => {
  process.env.WHATSAPP_BUSINESS_E164 = "+15551234567"
  const f = fixture()
  const empty = await call(issue.GET, f)
  assert.deepEqual(empty.data, { state: "none", orderNumber: 17, maskedCheckoutE164: "+60 ••• 6789" })
  assert.equal(empty.headers["Cache-Control"], "no-store")
  assert.equal(f.calls[0].transaction, false)
  const issued = (await call(issue.POST, f)).data
  assert.equal(new URL(issued.waLink).pathname, "/15551234567")
  const firstHash = f.metadata.wa_activation_token_hash
  assert.equal(firstHash, hashToken(issued.code))
  assert.match(issued.qrDataUrl, /^data:image\/png;base64,/)
  assert.ok(Math.abs(Date.parse(issued.expiresAt) - Date.now() - 86_400_000) < 5000)
  assert.match(f.calls[1].sql, /FOR UPDATE OF o/)
  const reissued = (await call(issue.POST, f)).data
  assert.notEqual(reissued.code, issued.code)
  assert.notEqual(f.metadata.wa_activation_token_hash, firstHash)
  assert.deepEqual((await call(consume.POST, f, { token: parseToken(issued.code), senderE164: phone })).data, { result: "invalid" })
  assert.deepEqual((await call(issue.GET, f)).data, { ...empty.data, state: "pending" })
  for (const state of ["mismatch_pending", "verified"]) {
    Object.assign(f.metadata, { wa_binding_state: state, wa_pending_sender_e164: other, wa_verified_e164: other })
    const before = f.calls.length
    const result = await call(issue.POST, f)
    assert.equal(result.data.state, state)
    assert.equal(result.data[state === "verified" ? "maskedVerifiedE164" : "maskedSenderE164"], "+60 ••• 6780")
    assert.equal(result.data.code, undefined)
    assert.equal(f.calls.length, before + 1)
  }
})

test("消费口令依次处理无效、过期、相同号码、重复、冲突和改绑", async () => {
  const { token, hash } = generateToken()
  const pending = { wa_binding_state: "pending", wa_activation_token_hash: hash, wa_activation_expires_at: live() }
  const f = fixture(pending)
  const send = async (store, senderE164) => (await call(consume.POST, store, { token, senderE164 })).data
  for (const body of [{ token: "bad", senderE164: phone }, { token, senderE164: "bad" }, { token, senderE164: phone, orderId: "order_1" }]) {
    assert.equal((await call(consume.POST, f, body)).statusCode, 400)
  }
  for (const store of [fixture(), fixture({ ...pending, whatsapp_opt_in: false }), fixture(pending, { duplicates: true })]) {
    assert.deepEqual(await send(store, phone), { result: "invalid" })
  }
  for (const state of ["pending", "mismatch_pending"]) {
    const store = fixture({ ...pending, wa_binding_state: state, wa_activation_expires_at: past() })
    assert.deepEqual(await send(store, phone), { result: "expired" })
    assert.equal((await call(issue.GET, store)).data.state, "expired")
  }
  assert.deepEqual(await send(f, phone), { result: "verified", orderId: f.order.id, orderNumber: 17 })
  assert.equal(f.metadata.wa_verified_e164, phone)
  assert.equal(f.metadata.wa_verified_at, new Date(f.metadata.wa_verified_at).toISOString())
  assert.match(f.calls[0].sql, /FOR UPDATE OF o/)
  assert.equal(f.calls[0].transaction, true)
  f.metadata.wa_activation_expires_at = past()
  assert.deepEqual(await send(f, phone), { result: "already_verified", orderId: f.order.id, orderNumber: 17 })
  assert.deepEqual(await send(f, other), { result: "invalid" })

  const mismatch = fixture(pending)
  assert.deepEqual(await send(mismatch, other), { result: "mismatch_pending", orderNumber: 17 })
  assert.equal(mismatch.metadata.wa_pending_sender_e164, other)
  assert.deepEqual(await send(mismatch, other), { result: "mismatch_pending", orderNumber: 17 })
  assert.deepEqual(await send(mismatch, phone), { result: "invalid" })
  assert.deepEqual(await send(mismatch, unrelated), { result: "invalid" })
  assert.equal(mismatch.calls.filter(c => c.sql.startsWith("UPDATE")).length, 1)
})

test("Meta CTWA 只写入已完成归属验证的订单，取消改绑清除候选归因", async (t) => {
  const saved = process.env.ADS_WEBHOOK_URL
  process.env.ADS_WEBHOOK_URL = "http://ads.example.invalid/webhooks/orders"
  t.after(() => { if (saved === undefined) delete process.env.ADS_WEBHOOK_URL; else process.env.ADS_WEBHOOK_URL = saved })
  const { token, hash } = generateToken()
  const pending = { wa_binding_state: "pending", wa_activation_token_hash: hash,
    wa_activation_expires_at: live(), attribution: { utm_source: "storefront" } }
  const referral = { ctwa_clid: "fixture-click", source_id: "12345" }
  const accepted = fixture(pending)
  const rejected = fixture(pending)
  const mockAds = t.mock.fn(async () => new Response(null, { status: 500 }))
  t.mock.method(global, "fetch", mockAds)
  for (const f of [accepted, rejected]) {
    const resolve = f.scope.resolve
    f.scope.resolve = (key) => key === "order" ? { retrieveOrder: async () => {
      assert.equal(f.transaction, false)
      return { ...f.order, currency_code: "myr", total: 33, created_at: new Date() }
    } } : key === "logger" ? { warn() {} } : resolve()
    assert.equal((await call(consume.POST, f, { token, senderE164: other, referral })).data.result, "mismatch_pending")
    assert.deepEqual(f.metadata.attribution, pending.attribution)
    assert.deepEqual(f.metadata.wa_pending_ctwa_referral, referral)
  }
  assert.equal(mockAds.mock.callCount(), 0)
  assert.equal((await call(confirm.POST, accepted, { accept: true })).data.state, "verified")
  assert.deepEqual(accepted.metadata.attribution, { ...pending.attribution, ...referral })
  assert.equal(accepted.metadata.wa_pending_ctwa_referral, undefined)
  assert.equal((await call(confirm.POST, rejected, { accept: false })).data.state, "pending")
  assert.equal(rejected.metadata.wa_pending_ctwa_referral, undefined)
  assert.deepEqual(rejected.metadata.attribution, pending.attribution)
  assert.equal(mockAds.mock.callCount(), 1)
  const payload = JSON.parse(mockAds.mock.calls[0].arguments[1].body)
  assert.equal(payload.order.ctwa_status, "resolved")
  assert.deepEqual(payload.order.attribution, accepted.metadata.attribution)
  const legacy = fixture({ ...pending, attribution: { ...pending.attribution, ctwa_clid: "legacy", source_id: "999" } })
  const resolveLegacy = legacy.scope.resolve
  legacy.scope.resolve = (key) => key === "order" ? { retrieveOrder: async () => ({ ...legacy.order, total: 33 }) }
    : key === "logger" ? { warn() {} } : resolveLegacy()
  assert.equal((await call(consume.POST, legacy, { token, senderE164: phone })).data.result, "verified")
  assert.deepEqual(legacy.metadata.attribution, pending.attribution)
})

test("仅未过期改绑可确认或取消，确认后通知失败仍保留已验证状态", async () => {
  const { token, hash } = generateToken()
  const pending = {
    wa_binding_state: "mismatch_pending", wa_activation_token_hash: hash,
    wa_activation_expires_at: live(), wa_pending_sender_e164: other,
  }
  const accepted = fixture(pending)
  const rejected = fixture(pending)
  for (const body of [{}, { accept: "true" }, { accept: true, orderId: "order_1" }]) {
    assert.equal((await call(confirm.POST, accepted, body)).statusCode, 400)
  }
  for (const state of ["pending", "verified", "none"]) {
    assert.equal((await call(confirm.POST, fixture({ ...pending, wa_binding_state: state }), { accept: true })).statusCode, 409)
  }
  assert.equal((await call(confirm.POST, fixture({ ...pending, wa_activation_expires_at: past() }), { accept: true })).statusCode, 409)
  assert.equal((await call(confirm.POST, accepted, { accept: true }, "cart_2")).statusCode, 404)
  assert.deepEqual((await call(confirm.POST, fixture({ ...pending, whatsapp_opt_in: false }), { accept: true })).data, { state: "not_eligible" })
  const original = global.fetch
  const notifications = []
  process.env.WHATSAPP_INTERNAL_URL = "http://wa"
  process.env.WA_INTERNAL_TOKEN = "test-fixture"
  global.fetch = async (url, options) => {
    notifications.push({ url, body: JSON.parse(options.body), transaction: accepted.transaction })
    return { status: 503 }
  }
  try {
    const result = await call(confirm.POST, accepted, { accept: true })
    assert.equal(result.data.state, "verified")
    assert.equal(result.data.maskedVerifiedE164, "+60 ••• 6780")
    assert.equal(accepted.metadata.wa_verified_e164, other)
    assert.equal(accepted.metadata.wa_pending_sender_e164, undefined)
    assert.equal(accepted.metadata.checkout_phone_e164, phone)
    assert.equal((await call(consume.POST, accepted, { token, senderE164: other })).data.result, "already_verified")
    assert.equal((await call(confirm.POST, rejected, { accept: false })).data.state, "pending")
    assert.equal((await call(issue.GET, rejected)).data.state, "pending")
    assert.equal(rejected.metadata.wa_pending_sender_e164, undefined)
    assert.equal(rejected.metadata.wa_activation_token_hash, undefined)
    assert.equal(rejected.metadata.wa_activation_expires_at, undefined)
    assert.equal((await call(consume.POST, rejected, { token, senderE164: other })).data.result, "invalid")
    assert.deepEqual(notifications, [{ url: "http://wa/internal/order-confirmations", body: { orderId: "order_1" }, transaction: false }])
  } finally {
    global.fetch = original
    delete process.env.WHATSAPP_INTERNAL_URL
    delete process.env.WA_INTERNAL_TOKEN
  }
})

test("商城核心接口隔离保留的激活与归属字段", () => {
  const cart = { metadata: { wa_binding_state: "verified", wa_verified_e164: other, cart_secret_hash: "forged", wa_browser_secret_hash: "forged", claim_token_hash: "forged", claim_expires_at: "2099-01-01", ordinary: true } }
  const write = middleware.routes.find(route => route.matcher instanceof RegExp && route.matcher.test("/store/carts/cart_1"))
  write.middlewares[0]({ body: cart }, {}, () => {})
  assert.deepEqual(cart.metadata, { ordinary: true })

  const order = { metadata: { wa_activation_token_hash: "token-hash", wa_pending_sender_e164: other, cart_secret_hash: "secret-hash", wa_browser_secret_hash: "browser-hash", checkout_phone_e164: phone, ordinary: true } }
  const read = middleware.routes.find(route => route.matcher instanceof RegExp && route.matcher.test("/store/orders"))
  const res = { json(body) { return body } }
  read.middlewares[0]({}, res, () => {})
  assert.deepEqual(res.json({ orders: [order] }), { orders: [{ metadata: { ordinary: true } }] })
})
