const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const { randomBytes } = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const { setTimeout: delay } = require("node:timers/promises")
const { Client } = require("pg")
const Stripe = require("stripe")

function maskId(id) {
  if (!id || typeof id !== "string") return "null"
  if (id.length <= 12) return id
  return `${id.slice(0, 7)}...${id.slice(-6)}`
}

class SimpleCookieJar {
  constructor() {
    this.cookies = new Map()
  }
  applySetCookies(setCookieHeaders = []) {
    for (const raw of setCookieHeaders) {
      const parts = raw.split(";").map((s) => s.trim())
      const [nameVal, ...attrs] = parts
      const eq = nameVal.indexOf("=")
      if (eq <= 0) continue
      const name = nameVal.slice(0, eq)
      const val = nameVal.slice(eq + 1)
      const lowerAttrs = attrs.map((a) => a.toLowerCase())
      const maxAgeAttr = lowerAttrs.find((a) => a.startsWith("max-age="))
      const maxAge = maxAgeAttr ? Number(maxAgeAttr.split("=")[1]) : null
      if (!val || (maxAge !== null && maxAge <= 0)) {
        this.cookies.delete(name)
      } else {
        this.cookies.set(name, {
          value: val,
          httpOnly: lowerAttrs.includes("httponly"),
          sameSiteLax: lowerAttrs.includes("samesite=lax"),
        })
      }
    }
  }
  headerValue() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v.value}`).join("; ")
  }
}

async function waitUntil(fn, timeoutMs, intervalMs = 2000, label = "condition") {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await delay(intervalMs)
  }
  throw new Error(`Timed out (${timeoutMs}ms) waiting for ${label}`)
}

async function main() {
  const commerceOrigin = process.env.COMMERCE_TEST_ORIGIN || "http://127.0.0.1:9000"
  const storefrontOrigin = process.env.STOREFRONT_TEST_ORIGIN || "http://storefront:3000"
  const stripeKey = process.env.STRIPE_API_KEY
  assert.ok(stripeKey && stripeKey.startsWith("sk_test_"), "Container verification requires sk_test_* STRIPE_API_KEY")

  // 1. 核验容器编译产物中仅存在唯一一套定时对账任务，不存在重复模块
  const serverDir = path.resolve("/app/.medusa/server")
  const jobsDir = path.join(serverDir, "src", "jobs")
  const jobFiles = fs.readdirSync(jobsDir).filter((f) => f.endsWith(".js"))
  assert.deepEqual(jobFiles, ["stripe-payment-reconcile.js"])
  assert.equal(fs.existsSync(path.join(serverDir, "src", "modules", "payment-reconciliation")), false)

  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  const stripe = new Stripe(stripeKey, { apiVersion: "2024-04-10" })

  try {
    // 2. 初始化后台测试管理员账号并获取 Admin JWT
    const adminEmail = `linux-reconcile-${randomBytes(4).toString("hex")}@example.test`
    const adminPassword = `Pass_${randomBytes(12).toString("hex")}!`
    execFileSync("/app/node_modules/.bin/medusa", ["user", "-e", adminEmail, "-p", adminPassword], {
      cwd: serverDir,
      stdio: "ignore",
    })

    const loginRes = await fetch(`${commerceOrigin}/auth/user/emailpass`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    })
    assert.equal(loginRes.status, 200, "Admin login in container failed")
    const { token: adminJwt } = await loginRes.json()

    async function adminGet(pathname) {
      const res = await fetch(`${commerceOrigin}${pathname}`, {
        headers: { authorization: `Bearer ${adminJwt}` },
      })
      const data = await res.json()
      return { status: res.status, data }
    }

    async function bffRequest(jar, pathname, method = "GET", body) {
      const headers = {}
      const cookieHdr = jar ? jar.headerValue() : ""
      if (cookieHdr) headers.cookie = cookieHdr
      if (method !== "GET") {
        headers.origin = storefrontOrigin
        headers["content-type"] = "application/json"
      }
      const res = await fetch(`${storefrontOrigin}${pathname}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []
      if (jar && setCookies.length > 0) jar.applySetCookies(setCookies)
      const data = await res.json().catch(() => ({}))
      return { status: res.status, data, setCookies }
    }

    // 3. 验证 Linux 容器内真实 Cron 定时任务自动触发并推进 checkpoint（全程不调用手动 /run 接口）
    console.log("[Linux 1/5] Waiting for container cron job (stripe-payment-reconcile) automatic heartbeat...")
    const firstCheckpoint = await waitUntil(
      async () => {
        const res = await adminGet("/admin/payment-reconciliation/incidents?limit=5")
        assert.equal(res.status, 200)
        const cp = res.data.checkpoint
        return cp && cp.last_finished_at && cp.last_error === null ? cp : null
      },
      75_000,
      2_000,
      "first automatic cron checkpoint",
    )
    console.log(`  First cron heartbeat confirmed at ${firstCheckpoint.last_finished_at}`)

    // 查询商城商品目录与库存记录
    const catalogRes = await bffRequest(null, "/api/catalog", "GET")
    assert.equal(catalogRes.status, 200)
    const coffee = catalogRes.data.products.find((p) => p.handle === "demo-coffee") || catalogRes.data.products[0]
    const variantId = coffee.variants[0].id

    const invRow = (
      await db.query(
        `SELECT il.id
         FROM product_variant_inventory_item pvii
         JOIN inventory_level il ON il.inventory_item_id = pvii.inventory_item_id
         WHERE pvii.variant_id = $1 AND pvii.deleted_at IS NULL AND il.deleted_at IS NULL
         LIMIT 1`,
        [variantId],
      )
    ).rows[0]
    assert.ok(invRow?.id)

    async function setStock(qty) {
      await db.query(
        `UPDATE inventory_level
         SET stocked_quantity = $1,
             raw_stocked_quantity = jsonb_set(raw_stocked_quantity, '{value}', to_jsonb($2::text))
         WHERE id = $3`,
        [qty, String(qty), invRow.id],
      )
    }

    // 通过容器 Storefront BFF 准备一笔待支付购物车（核验加密 HttpOnly Cookie 与零内部 ID 暴露）
    async function prepareBffCheckout() {
      const jar = new SimpleCookieJar()
      const addRes = await bffRequest(jar, "/api/cart/items", "POST", { variantId, quantity: 1 })
      assert.equal(addRes.status, 200)
      assert.equal("id" in (addRes.data.cart || {}), false, "PublicCartDTO must not leak internal cart ID")
      assert.ok(jar.cookies.get("sf_cart")?.httpOnly, "sf_cart cookie must be HttpOnly")
      assert.ok(jar.cookies.get("sf_cart")?.sameSiteLax, "sf_cart cookie must be SameSite=Lax")

      const detailsRes = await bffRequest(jar, "/api/checkout/details", "POST", {
        email: "buyer@container.test",
        shipping_address: {
          first_name: "Container",
          last_name: "Buyer",
          address_1: "88 Jalan Bukit Bintang",
          city: "Kuala Lumpur",
          postal_code: "55100",
          country_code: "my",
          phone: "+60123456789",
        },
        whatsapp_opt_in: false,
      })
      assert.equal(detailsRes.status, 200)
      const shippingOptionId = detailsRes.data.shippingOptions[0].id

      const psRes = await bffRequest(jar, "/api/checkout/payment-session", "POST", { shippingOptionId })
      assert.equal(psRes.status, 200)
      assert.equal(psRes.data.mode, "stripe")
      assert.ok(psRes.data.clientSecret?.startsWith("pi_"))
      const paymentIntentId = psRes.data.clientSecret.split("_secret_")[0]
      return { jar, paymentIntentId, clientSecret: psRes.data.clientSecret }
    }

    // 4. 验证容器新 BFF 会话下的真实 Stripe FPX 与 GrabPay 重定向返回及跨会话隐私保护
    console.log("[Linux 2/5] Testing Storefront BFF session with real Stripe FPX & GrabPay redirect flows...")
    await setStock(100)

    const fpxPrep = await prepareBffCheckout()
    const fpxConfirm = await stripe.paymentIntents.confirm(fpxPrep.paymentIntentId, {
      payment_method_data: {
        type: "fpx",
        fpx: { bank: "maybank2u" },
      },
      return_url: "http://127.0.0.1:3000/?redirect_status=succeeded",
    })
    assert.equal(fpxConfirm.status, "requires_action")
    const fpxAuthUrl = fpxConfirm.next_action?.redirect_to_url?.url
    assert.ok(fpxAuthUrl, "Expected FPX redirect authorization URL")
    await fetch(fpxAuthUrl, { redirect: "manual" })

    const fpxVerified = await waitUntil(
      async () => {
        const pi = await stripe.paymentIntents.retrieve(fpxPrep.paymentIntentId)
        return pi.status === "succeeded" ? pi : null
      },
      15_000,
      500,
      "FPX sandbox authorization",
    )
    assert.equal(fpxVerified.amount_received, 3300)

    const fpxComplete = await bffRequest(fpxPrep.jar, "/api/checkout/complete", "POST", {})
    assert.equal(fpxComplete.status, 200)
    assert.equal(fpxComplete.data.order.display_id, 1)
    assert.equal(fpxComplete.data.order.total, 33)
    assert.equal(fpxPrep.jar.cookies.has("sf_cart"), false, "sf_cart must be cleared on order completion")
    assert.equal(fpxPrep.jar.cookies.has("sf_wa_act"), true, "sf_wa_act must be issued on order completion")

    const grabPrep = await prepareBffCheckout()
    const grabConfirm = await stripe.paymentIntents.confirm(grabPrep.paymentIntentId, {
      payment_method_data: {
        type: "grabpay",
      },
      return_url: "http://127.0.0.1:3000/?redirect_status=succeeded",
    })
    assert.equal(grabConfirm.status, "requires_action")
    const grabAuthUrl = grabConfirm.next_action?.redirect_to_url?.url
    assert.ok(grabAuthUrl, "Expected GrabPay redirect authorization URL")
    await fetch(grabAuthUrl, { redirect: "manual" })

    await waitUntil(
      async () => {
        const pi = await stripe.paymentIntents.retrieve(grabPrep.paymentIntentId)
        return pi.status === "succeeded" ? pi : null
      },
      15_000,
      500,
      "GrabPay sandbox authorization",
    )

    // 模拟跨会话窗口（无 Cookie）访问商城 BFF：不得泄露原购物车或允许越权收口
    const crossSessionCart = await bffRequest(new SimpleCookieJar(), "/api/cart", "GET")
    assert.equal(crossSessionCart.status, 200)
    assert.equal(crossSessionCart.data.cart, null)
    const crossSessionComplete = await bffRequest(new SimpleCookieJar(), "/api/checkout/complete", "POST", {})
    assert.equal(crossSessionComplete.status, 404)

    // 原会话携带 sf_cart 完成订单 #2
    const grabComplete = await bffRequest(grabPrep.jar, "/api/checkout/complete", "POST", {})
    assert.equal(grabComplete.status, 200)
    assert.equal(grabComplete.data.order.display_id, 2)

    // 5. 验证 Linux 容器定时任务自动恢复「回调中断且买家离线」的真实扣款（不调 /run、不调 /complete）
    console.log("[Linux 3/5] Testing scheduled cron auto-recovery of webhook-outage payment to order_created...")
    const cronOrderPrep = await prepareBffCheckout()
    const cronOrderConfirmed = await stripe.paymentIntents.confirm(cronOrderPrep.paymentIntentId, {
      payment_method: "pm_card_visa",
      return_url: "http://127.0.0.1:3000/",
    })
    assert.equal(cronOrderConfirmed.status, "succeeded")

    const recoveredIncident = await waitUntil(
      async () => {
        const res = await adminGet(
          `/admin/payment-reconciliation/incidents?paymentIntentId=${encodeURIComponent(cronOrderPrep.paymentIntentId)}`,
        )
        const inc = res.data.incidents?.[0]
        return inc && inc.status === "order_created" ? inc : null
      },
      85_000,
      3_000,
      "container cron job order recovery",
    )
    assert.equal(recoveredIncident.detection_source, "scheduled_reconcile")
    assert.equal(recoveredIncident.order_display_id, 3)

    // 原浏览器回到商城可感知 completedPendingReceipt 并幂等领回 #3 回执
    const pendingReceiptCheck = await bffRequest(cronOrderPrep.jar, "/api/cart", "GET")
    assert.equal(pendingReceiptCheck.status, 200)
    assert.equal(pendingReceiptCheck.data.cart, null)
    assert.equal(pendingReceiptCheck.data.completedPendingReceipt, true)
    const claimReceipt = await bffRequest(cronOrderPrep.jar, "/api/checkout/complete", "POST", {})
    assert.equal(claimReceipt.status, 200)
    assert.equal(claimReceipt.data.order.display_id, 3)

    // 6. 验证 Linux 容器定时任务自动处理「建单失败（库存置 0）」并经 Stripe 确认全额退款后结案（不调 /run）
    console.log("[Linux 4/5] Testing scheduled cron auto-refund when order creation fails (stock=0)...")
    await setStock(100)
    const cronRefundPrep = await prepareBffCheckout()
    const cronRefundConfirmed = await stripe.paymentIntents.confirm(cronRefundPrep.paymentIntentId, {
      payment_method: "pm_card_visa",
      return_url: "http://127.0.0.1:3000/",
    })
    assert.equal(cronRefundConfirmed.status, "succeeded")
    await setStock(0)

    const refundedIncident = await waitUntil(
      async () => {
        const res = await adminGet(
          `/admin/payment-reconciliation/incidents?paymentIntentId=${encodeURIComponent(cronRefundPrep.paymentIntentId)}`,
        )
        const inc = res.data.incidents?.[0]
        return inc && inc.status === "refunded" ? inc : null
      },
      85_000,
      3_000,
      "container cron job auto-refund completion",
    )
    assert.equal(refundedIncident.detection_source, "scheduled_reconcile")
    assert.equal(refundedIncident.amount_captured, 3300)
    assert.equal(refundedIncident.amount_refunded, 3300)
    assert.ok(refundedIncident.refund_id?.startsWith("re_"))

    const stripeRefundList = await stripe.refunds.list({
      payment_intent: cronRefundPrep.paymentIntentId,
      limit: 10,
    })
    assert.equal(stripeRefundList.data.length, 1)
    assert.equal(stripeRefundList.data[0].status, "succeeded")
    assert.equal(stripeRefundList.data[0].amount, 3300)

    await setStock(100)
    const finalStatus = await adminGet("/admin/payment-reconciliation/incidents?status=all")
    assert.equal(finalStatus.data.counts.open, 0)

    console.log("[Linux 5/5] ALL LINUX CONTAINER CRON & BFF STRIPE REDIRECT CHECKS PASSED!")
    console.log(
      JSON.stringify(
        {
          firstCronHeartbeat: firstCheckpoint.last_finished_at,
          latestCronHeartbeat: finalStatus.data.checkpoint?.last_finished_at,
          fpxRedirectOrder: {
            paymentIntent: maskId(fpxPrep.paymentIntentId),
            orderDisplayId: fpxComplete.data.order.display_id,
            amountMyr: fpxComplete.data.order.total,
          },
          grabPayRedirectOrder: {
            paymentIntent: maskId(grabPrep.paymentIntentId),
            orderDisplayId: grabComplete.data.order.display_id,
            crossSessionBlocked: true,
          },
          cronAutoOrderRecovery: {
            paymentIntent: maskId(cronOrderPrep.paymentIntentId),
            detectionSource: recoveredIncident.detection_source,
            status: recoveredIncident.status,
            orderDisplayId: recoveredIncident.order_display_id,
          },
          cronAutoRefundOnOrderFailure: {
            paymentIntent: maskId(cronRefundPrep.paymentIntentId),
            detectionSource: refundedIncident.detection_source,
            status: refundedIncident.status,
            refund: maskId(refundedIncident.refund_id),
            stripeConfirmedRefunded: stripeRefundList.data[0].amount,
          },
          finalCounts: finalStatus.data.counts,
        },
        null,
        2,
      ),
    )
  } finally {
    await db.end().catch(() => {})
  }
}

main().catch((err) => {
  console.error("Linux container verification failed:", err)
  process.exitCode = 1
})
