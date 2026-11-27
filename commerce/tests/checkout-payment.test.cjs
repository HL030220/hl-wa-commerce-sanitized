const assert = require("node:assert/strict")
const { test } = require("node:test")
const { paymentConfig } = require("../src/lib/payment-config")
const middlewareConfig = require("../src/api/middlewares").default
const { GET } = require("../src/api/store/checkout-payment/route")
const { services } = require("@medusajs/medusa/payment-stripe").default

const middleware = middlewareConfig.routes.find((route) =>
  route.matcher === "/store/payment-collections/:id/payment-sessions"
).middlewares[0]
const settings = {
  CHECKOUT_PAYMENT_MODE: "stripe",
  STRIPE_API_KEY: "sk_test_example",
  STRIPE_PUBLISHABLE_KEY: "pk_test_example",
  STRIPE_WEBHOOK_SECRET: "whsec_example",
}

function withPaymentEnv(t, values) {
  for (const name of Object.keys(settings)) {
    const old = process.env[name]
    if (values[name]) process.env[name] = values[name]
    else delete process.env[name]
    t.after(() => {
      if (old === undefined) delete process.env[name]
      else process.env[name] = old
    })
  }
}

test("默认演示模式继续接受系统测试支付", (t) => {
  withPaymentEnv(t, {})
  const req = { body: { provider_id: "pp_system_default" } }
  let next = false
  middleware(req, {}, () => { next = true })
  assert.equal(next, true)
  assert.equal(paymentConfig().mode, "demo")
  assert.equal(req.body.provider_id, "pp_system_default")
})

test("线上结账拒绝测试供应商并固定三种 MYR 支付方式", (t) => {
  withPaymentEnv(t, settings)
  let status = 0
  const res = { status(code) { status = code; return this }, json() {} }
  middleware({ body: { provider_id: "pp_system_default" } }, res, () => assert.fail())
  assert.equal(status, 400)

  const req = { body: { provider_id: "pp_stripe_stripe", data: {
    payment_method_types: ["card"], capture_method: "manual", confirm: true,
  } } }
  let next = false
  middleware(req, res, () => { next = true })
  assert.equal(next, true)
  assert.deepEqual(req.body, {
    provider_id: "pp_stripe_stripe",
    data: { payment_method_types: ["fpx", "card", "grabpay"] },
  })
})

test("配置接口只发布公开密钥，并拒绝混用正式和测试密钥", (t) => {
  withPaymentEnv(t, settings)
  let body
  GET({}, { setHeader() {}, json(data) { body = data } })
  assert.deepEqual(body, {
    mode: "stripe", provider: "pp_stripe_stripe", publishableKey: "pk_test_example", test: true,
  })
  process.env.STRIPE_PUBLISHABLE_KEY = "pk_live_example"
  assert.throws(paymentConfig, /matching Stripe API and publishable keys/)
})

test("HL 的 Stripe 适配器创建自动请款的 MYR 会话，并区分待支付与已扣款", async () => {
  const StripeProvider = services.find((service) => service.identifier === "stripe")
  const provider = new StripeProvider({}, {
    apiKey: settings.STRIPE_API_KEY, webhookSecret: settings.STRIPE_WEBHOOK_SECRET, capture: true,
  })
  let status = "processing"
  const intent = { id: "pi_example", client_secret: "pi_example_secret_example" }
  provider.stripe_ = {
    paymentIntents: {
      create: async (input) => {
        assert.equal(input.currency, "myr")
        assert.equal(input.amount, 3300)
        assert.equal(input.capture_method, "automatic")
        assert.deepEqual(input.payment_method_types, ["fpx", "card", "grabpay"])
        assert.equal(input.metadata.session_id, "payses_example")
        return { ...intent, status: "requires_payment_method" }
      },
      retrieve: async (id) => {
        assert.equal(id, intent.id)
        return { ...intent, status, last_payment_error: status === "requires_payment_method" ? { code: "card_declined" } : null }
      },
    },
  }
  const session = await provider.initiatePayment({
    amount: 33, currency_code: "myr",
    data: { session_id: "payses_example", payment_method_types: ["fpx", "card", "grabpay"] },
  })
  assert.equal(session.data.client_secret, intent.client_secret)
  assert.equal((await provider.authorizePayment({ data: session.data })).status, "pending")
  status = "requires_payment_method"
  assert.equal((await provider.authorizePayment({ data: session.data })).status, "error")
  status = "succeeded"
  assert.equal((await provider.authorizePayment({ data: session.data })).status, "captured")
})
