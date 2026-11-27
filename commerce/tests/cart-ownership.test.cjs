const { test } = require("node:test")
const assert = require("node:assert/strict")
const { checkoutSignature } = require("../src/lib/checkout")
const {
  CART_SECRET_HEADER,
  ORDER_ACTIVATION_SECRET_HEADER,
  WA_ACTIVATION_SECRET_RESPONSE_HEADER,
  generateSecret,
  sha256Hex,
  verifySecretHash,
  sanitizeCartFieldsParam,
} = require("../src/lib/cart-ownership")
const middlewareConfig = require("../src/api/middlewares").default

process.env.CHECKOUT_SIGNING_SECRET = "s".repeat(32)

function mockResponse() {
  return {
    statusCode: 200,
    headers: {},
    data: undefined,
    status(code) {
      this.statusCode = code
      return this
    },
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    json(payload) {
      this.data = payload === undefined ? undefined : JSON.parse(JSON.stringify(payload))
      return this
    },
  }
}

function createMockDb({ carts = {}, paymentLinks = {}, ordersByCart = {} } = {}) {
  const queries = []
  const raw = async (sql, bindings = []) => {
    queries.push({ sql, bindings })
    if (sql.includes("FROM cart WHERE id = ?")) {
      const row = carts[bindings[0]]
      return { rows: row && !row.deleted_at ? [row] : [] }
    }
    if (sql.includes("FROM cart_payment_collection cpc")) {
      const cartId = paymentLinks[bindings[0]]
      const row = cartId ? carts[cartId] : undefined
      return { rows: row && !row.deleted_at ? [row] : [] }
    }
    if (sql.includes("FROM order_cart oc") && sql.includes("FOR UPDATE OF o")) {
      const order = ordersByCart[bindings[0]]
      return { rows: order ? [order] : [] }
    }
    if (sql.startsWith('UPDATE "order" SET metadata')) {
      const [patch, orderId] = bindings
      for (const order of Object.values(ordersByCart)) {
        if (order.id === orderId) {
          order.metadata = { ...(order.metadata || {}), ...JSON.parse(patch) }
        }
      }
      return { rows: [] }
    }
    return { rows: [] }
  }
  const db = {
    raw,
    queries,
    async transaction(fn) {
      return fn({ raw })
    },
  }
  return { db, scope: { resolve: () => db } }
}

function findRoute(predicate) {
  const route = middlewareConfig.routes.find(predicate)
  assert.ok(route, "Expected middleware route to exist")
  return route.middlewares[0]
}

const stripCartWriteMw = findRoute(
  (r) => r.matcher instanceof RegExp && String(r.matcher) === String(/^\/store\/carts(?:\/[^/]+)?\/?$/)
)
const createCartMw = findRoute(
  (r) => r.matcher instanceof RegExp && String(r.matcher) === String(/^\/store\/carts\/?$/)
)
const cartOwnershipMw = findRoute(
  (r) => r.matcher instanceof RegExp && String(r.matcher) === String(/^\/store\/carts\/([^/]+)(?:\/(.*))?\/?$/)
)
const shippingOptionsMw = findRoute(
  (r) => r.matcher instanceof RegExp && r.matcher.test("/store/shipping-options")
)
const createPaymentColMw = findRoute(
  (r) => r.matcher instanceof RegExp && String(r.matcher) === String(/^\/store\/payment-collections\/?$/)
)
const paymentColByIdMw = findRoute(
  (r) => r.matcher instanceof RegExp && r.matcher.test("/store/payment-collections/paycol_1/payment-sessions")
)

test("建车签发密钥：剥离伪造内部键、双写注入 cart_secret_hash 并在 2xx 单次返回密钥头", () => {
  const body = {
    region_id: "reg_my",
    metadata: {
      cart_secret_hash: "attacker_hash",
      wa_browser_secret_hash: "attacker_act",
      claim_token_hash: "forged_claim",
      claim_expires_at: "2099-01-01T00:00:00Z",
      wa_binding_state: "verified",
      checkout_phone_e164: "+60199999999",
      note: "gift",
    },
  }
  const validatedBody = JSON.parse(JSON.stringify(body))
  const req = {
    method: "POST",
    path: "/store/carts",
    query: { fields: "*metadata,+payment_collection.payment_sessions.data,+items.total" },
    body,
    validatedBody,
  }
  const res = mockResponse()
  let nextCount = 0
  stripCartWriteMw(req, res, () => { nextCount++ })
  createCartMw(req, res, () => { nextCount++ })
  assert.equal(nextCount, 2)
  assert.equal(req.query.fields, "+items.total")

  const injectedHash = req.body.metadata.cart_secret_hash
  assert.match(injectedHash, /^[a-f0-9]{64}$/)
  assert.equal(req.validatedBody.metadata.cart_secret_hash, injectedHash)
  assert.equal(req.body.metadata.note, "gift")
  for (const key of ["wa_browser_secret_hash", "claim_token_hash", "claim_expires_at", "wa_binding_state", "checkout_phone_e164"]) {
    assert.equal(req.body.metadata[key], undefined)
    assert.equal(req.validatedBody.metadata[key], undefined)
  }

  res.json({
    cart: {
      id: "cart_new1",
      currency_code: "myr",
      email: "buyer@example.test",
      metadata: { cart_secret_hash: injectedHash },
      shipping_address: { first_name: "Ada", phone: "+60123456789" },
      payment_collection: { id: "paycol_1", payment_sessions: [{ id: "payses_1", data: { client_secret: "pi_secret" } }] },
    },
  })
  const secret = res.headers[CART_SECRET_HEADER]
  assert.ok(typeof secret === "string" && secret.length >= 32)
  assert.equal(sha256Hex(secret), injectedHash)
  assert.equal(verifySecretHash(secret, injectedHash), true)
  assert.equal(res.headers["cache-control"], "no-store")
  assert.equal(res.data.cart.metadata, undefined)
  assert.equal(res.data.cart.email, undefined)
  assert.equal(res.data.cart.shipping_address, undefined)
  assert.equal(res.data.cart.payment_collection.payment_sessions[0].data, undefined)

  // 非 2xx 失败响应不泄露 x-cart-secret
  const badRes = mockResponse()
  createCartMw({ method: "POST", path: "/store/carts", body: {} }, badRes, () => {})
  badRes.status(400).json({ message: "Invalid data" })
  assert.equal(badRes.headers[CART_SECRET_HEADER], undefined)
})

test("/store/carts/:id* 缺头、错头、无哈希旧记录和不存在 ID 均统一返回 404 防枚举", async () => {
  const { secret, hash } = generateSecret()
  const { secret: wrongSecret } = generateSecret()
  const { scope } = createMockDb({
    carts: {
      cart_owned: { id: "cart_owned", completed_at: null, metadata: { cart_secret_hash: hash } },
      cart_legacy: { id: "cart_legacy", completed_at: null, metadata: {} },
    },
  })

  const deniedCases = [
    { path: "/store/carts/cart_owned", headers: {} },
    { path: "/store/carts/cart_owned", headers: { [CART_SECRET_HEADER]: "too_short" } },
    { path: "/store/carts/cart_owned/line-items", method: "POST", headers: { [CART_SECRET_HEADER]: wrongSecret } },
    { path: "/store/carts/cart_legacy", headers: { [CART_SECRET_HEADER]: secret } },
    { path: "/store/carts/cart_missing", headers: { [CART_SECRET_HEADER]: secret } },
    { path: "/store/carts/order_invalid", headers: { [CART_SECRET_HEADER]: secret } },
  ]
  for (const item of deniedCases) {
    const res = mockResponse()
    let passed = false
    await cartOwnershipMw(
      { method: item.method || "GET", path: item.path, headers: item.headers, scope, query: {} },
      res,
      () => { passed = true },
    )
    assert.equal(passed, false)
    assert.equal(res.statusCode, 404)
    assert.deepEqual(res.data, { message: "Cart not found" })
  }

  // 正确密钥放行；wa-activation 子路径放行交由订单激活密钥路由鉴权
  for (const [path, headers] of [
    ["/store/carts/cart_owned", { [CART_SECRET_HEADER]: secret }],
    ["/store/carts/cart_owned/wa-activation", {}],
    ["/store/carts/cart_owned/wa-activation/confirm", {}],
  ]) {
    const res = mockResponse()
    let passed = false
    await cartOwnershipMw({ method: "GET", path, headers, scope, query: {} }, res, () => { passed = true })
    assert.equal(passed, true)
  }
})

test("shipping-options 与 payment-collections 反查归属并限制 client_secret 暴露面", async () => {
  const { secret, hash } = generateSecret()
  const { secret: otherSecret, hash: otherHash } = generateSecret()
  const { scope } = createMockDb({
    carts: {
      cart_open: { id: "cart_open", completed_at: null, metadata: { cart_secret_hash: hash } },
      cart_done: { id: "cart_done", completed_at: "2026-11-26T00:00:00Z", metadata: { cart_secret_hash: otherHash } },
    },
    paymentLinks: {
      paycol_open: "cart_open",
      pay_col_done: "cart_done",
    },
  })

  // shipping-options：缺参、错头、已完成购物车均统一 404
  for (const req of [
    { path: "/store/shipping-options", query: {}, headers: { [CART_SECRET_HEADER]: secret } },
    { path: "/store/shipping-options", query: { cart_id: "cart_open" }, headers: {} },
    { path: "/store/shipping-options", query: { cart_id: "cart_open" }, headers: { [CART_SECRET_HEADER]: otherSecret } },
    { path: "/store/shipping-options", query: { cart_id: "cart_done" }, headers: { [CART_SECRET_HEADER]: otherSecret } },
    { path: "/store/shipping-options/so_1/calculate", body: { cart_id: "cart_open" }, headers: {} },
  ]) {
    const res = mockResponse()
    let nextCalled = false
    await shippingOptionsMw({ ...req, scope }, res, () => { nextCalled = true })
    assert.equal(nextCalled, false)
    assert.equal(res.statusCode, 404)
    assert.deepEqual(res.data, { message: "Cart not found" })
  }
  {
    const res = mockResponse()
    let nextCalled = false
    await shippingOptionsMw(
      { path: "/store/shipping-options", query: { cart_id: "cart_open" }, headers: { [CART_SECRET_HEADER]: secret }, scope },
      res,
      () => { nextCalled = true },
    )
    assert.equal(nextCalled, true)
  }

  // POST /store/payment-collections：反查校验并在响应中剥离 session.data
  for (const req of [
    { body: {}, headers: { [CART_SECRET_HEADER]: secret } },
    { body: { cart_id: "cart_open" }, headers: { [CART_SECRET_HEADER]: otherSecret } },
    { body: { cart_id: "cart_done" }, headers: { [CART_SECRET_HEADER]: otherSecret } },
  ]) {
    const res = mockResponse()
    let nextCalled = false
    await createPaymentColMw({ path: "/store/payment-collections", ...req, scope }, res, () => { nextCalled = true })
    assert.equal(nextCalled, false)
    assert.equal(res.statusCode, 404)
    assert.deepEqual(res.data, { message: "Payment collection not found" })
  }
  {
    const res = mockResponse()
    await createPaymentColMw(
      { path: "/store/payment-collections", body: { cart_id: "cart_open" }, headers: { [CART_SECRET_HEADER]: secret }, scope },
      res,
      () => {},
    )
    res.json({ payment_collection: { id: "paycol_open", payment_sessions: [{ id: "ps_1", data: { client_secret: "secret_x" } }] } })
    assert.equal(res.data.payment_collection.payment_sessions[0].data, undefined)
  }

  // /store/payment-collections/:id/payment-sessions：通过关联表反查，仅此接口保留 client_secret
  for (const [path, hdr] of [
    ["/store/payment-collections/paycol_open/payment-sessions", {}],
    ["/store/payment-collections/paycol_open/payment-sessions", { [CART_SECRET_HEADER]: otherSecret }],
    ["/store/payment-collections/paycol_missing/payment-sessions", { [CART_SECRET_HEADER]: secret }],
    ["/store/payment-collections/pay_col_done/payment-sessions", { [CART_SECRET_HEADER]: otherSecret }],
  ]) {
    const res = mockResponse()
    let nextCalled = false
    await paymentColByIdMw({ method: "POST", path, headers: hdr, scope }, res, () => { nextCalled = true })
    assert.equal(nextCalled, false)
    assert.equal(res.statusCode, 404)
    assert.deepEqual(res.data, { message: "Payment collection not found" })
  }
  {
    const res = mockResponse()
    let nextCalled = false
    await paymentColByIdMw(
      { method: "POST", path: "/store/payment-collections/paycol_open/payment-sessions", headers: { [CART_SECRET_HEADER]: secret }, scope },
      res,
      () => { nextCalled = true },
    )
    assert.equal(nextCalled, true)
    res.json({ payment_collection: { id: "paycol_open", payment_sessions: [{ id: "ps_1", data: { client_secret: "pi_1_secret_ok" } }] } })
    assert.equal(res.data.payment_collection.payment_sessions[0].data.client_secret, "pi_1_secret_ok")
  }
})

test("?fields= 注入清洗与购物车响应 PII / client_secret 双重剥离（含 DELETE parent）", async () => {
  assert.equal(
    sanitizeCartFieldsParam("*shipping_address,*metadata,+payment_collection.payment_sessions.data,email,*customer"),
    undefined,
  )
  assert.equal(
    sanitizeCartFieldsParam("*shipping_address,+items.total,+payment_collection.payment_sessions.data"),
    "+items.total",
  )

  const { secret, hash } = generateSecret()
  const phone = "+60123456789"
  const { scope } = createMockDb({
    carts: {
      cart_1: { id: "cart_1", completed_at: null, metadata: { cart_secret_hash: hash } },
    },
  })
  const req = {
    method: "DELETE",
    path: "/store/carts/cart_1/line-items/cali_1",
    headers: { [CART_SECRET_HEADER]: secret },
    query: { fields: "*shipping_address,*metadata,+payment_collection.payment_sessions.data" },
    queryConfig: { fields: ["id", "*metadata", "payment_collection.payment_sessions.data", "items.total"] },
    scope,
  }
  const res = mockResponse()
  await cartOwnershipMw(req, res, () => {})
  assert.equal(req.query.fields, undefined)
  assert.deepEqual(req.queryConfig.fields, ["id", "items.total"])

  res.json({
    id: "cali_1",
    object: "line-item",
    deleted: true,
    parent: {
      id: "cart_1",
      email: "pii@example.test",
      customer_id: "cus_1",
      customer: { id: "cus_1", email: "pii@example.test" },
      shipping_address_id: "ca_1",
      shipping_address: {
        first_name: "Siti",
        last_name: "Aminah",
        address_1: "88 Jalan Ampang",
        city: "Kuala Lumpur",
        postal_code: "50450",
        country_code: "my",
        phone,
      },
      billing_address: { first_name: "Siti", phone },
      shipping_methods: [{ shipping_option_id: "so_standard" }],
      metadata: {
        cart_secret_hash: hash,
        checkout_phone_e164: phone,
        whatsapp_opt_in: true,
        checkout_signature: checkoutSignature("cart_1", phone, true),
      },
      payment_collection: {
        id: "paycol_1",
        payment_sessions: [{ id: "payses_1", provider_id: "pp_stripe_stripe", data: { client_secret: "pi_leak" } }],
      },
    },
  })

  const sanitized = res.data.parent
  assert.equal(sanitized.has_delivery_details, true)
  assert.equal(sanitized.selected_shipping_option_id, "so_standard")
  assert.deepEqual(sanitized.delivery_summary, {
    city: "Kuala Lumpur",
    postal_code: "50450",
    country_code: "my",
    masked_phone: "+60 ••• 6789",
    whatsapp_opt_in: true,
  })
  for (const key of ["metadata", "shipping_address", "shipping_address_id", "billing_address", "email", "customer_id", "customer"]) {
    assert.equal(sanitized[key], undefined)
  }
  assert.equal(sanitized.payment_collection.payment_sessions[0].data, undefined)
  assert.equal(JSON.stringify(sanitized).includes("Jalan Ampang"), false)
  assert.equal(JSON.stringify(sanitized).includes(phone), false)
  assert.equal(JSON.stringify(sanitized).includes("pi_leak"), false)
})

test("已成单修改返回 409，Webhook 抢先成单后首次 complete 锁定激活密钥且重放无法覆盖", async () => {
  const { secret, hash } = generateSecret()
  const orderRecord = {
    id: "order_webhook_1",
    display_id: 9,
    metadata: {
      checkout_phone_e164: "+60123456789",
      whatsapp_opt_in: true,
      checkout_signature: checkoutSignature("cart_done", "+60123456789", true),
    },
  }
  const { db, scope } = createMockDb({
    carts: {
      cart_done: { id: "cart_done", completed_at: "2026-11-26T01:00:00Z", metadata: { cart_secret_hash: hash } },
    },
    ordersByCart: {
      cart_done: orderRecord,
    },
  })

  // 已成单购物车的非 GET、非 /complete 写操作统一返回 409
  for (const [method, path] of [
    ["POST", "/store/carts/cart_done"],
    ["POST", "/store/carts/cart_done/line-items"],
    ["DELETE", "/store/carts/cart_done/line-items/cali_1"],
    ["POST", "/store/carts/cart_done/checkout-details"],
    ["POST", "/store/carts/cart_done/shipping-methods"],
  ]) {
    const res = mockResponse()
    let passed = false
    await cartOwnershipMw({ method, path, headers: { [CART_SECRET_HEADER]: secret }, query: {}, scope }, res, () => { passed = true })
    assert.equal(passed, false)
    assert.equal(res.statusCode, 409)
    assert.deepEqual(res.data, { message: "Cart is already completed" })
  }

  // GET 仍允许读取 completed_at 状态
  {
    const res = mockResponse()
    let passed = false
    await cartOwnershipMw({ method: "GET", path: "/store/carts/cart_done", headers: { [CART_SECRET_HEADER]: secret }, query: {}, scope }, res, () => { passed = true })
    assert.equal(passed, true)
  }

  // Webhook 抢先成单后，原买家浏览器持合法 X-Cart-Secret 首次 complete 成功锁定并拿到 x-wa-activation-secret
  let issuedActSecret
  {
    let doneResolve
    const donePromise = new Promise((resolve) => { doneResolve = resolve })
    const res = {
      ...mockResponse(),
      json(payload) {
        this.data = JSON.parse(JSON.stringify(payload))
        doneResolve()
        return this
      },
    }
    await cartOwnershipMw(
      { method: "POST", path: "/store/carts/cart_done/complete", headers: { [CART_SECRET_HEADER]: secret }, query: {}, scope },
      res,
      () => {},
    )
    res.json({ type: "order", order: { id: "order_webhook_1", display_id: 9, metadata: { ...orderRecord.metadata, ordinary: "keep" } } })
    await donePromise

    issuedActSecret = res.headers[WA_ACTIVATION_SECRET_RESPONSE_HEADER]
    assert.ok(typeof issuedActSecret === "string" && issuedActSecret.length >= 32)
    assert.equal(orderRecord.metadata.wa_browser_secret_hash, sha256Hex(issuedActSecret))
    assert.deepEqual(res.data.order.metadata, { ordinary: "keep" })
    assert.ok(db.queries.some((q) => q.sql.includes("FOR UPDATE OF o")))
  }

  // 后续无激活密钥或错误激活密钥重放 complete：幂等返回订单，但绝不覆盖已锁定的哈希，也不再下发密钥头
  const lockedHash = orderRecord.metadata.wa_browser_secret_hash
  for (const extraHeaders of [{}, { [ORDER_ACTIVATION_SECRET_HEADER]: "wrong_activation_secret_value_123456" }]) {
    let doneResolve
    const donePromise = new Promise((resolve) => { doneResolve = resolve })
    const res = {
      ...mockResponse(),
      json(payload) {
        this.data = JSON.parse(JSON.stringify(payload))
        doneResolve()
        return this
      },
    }
    await cartOwnershipMw(
      {
        method: "POST",
        path: "/store/carts/cart_done/complete",
        headers: { [CART_SECRET_HEADER]: secret, ...extraHeaders },
        query: {},
        scope,
      },
      res,
      () => {},
    )
    res.json({ type: "order", order: { id: "order_webhook_1", display_id: 9, metadata: { ...orderRecord.metadata } } })
    await donePromise

    assert.equal(res.headers[WA_ACTIVATION_SECRET_RESPONSE_HEADER], undefined)
    assert.equal(orderRecord.metadata.wa_browser_secret_hash, lockedHash)
  }
})
