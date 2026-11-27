const assert = require("node:assert/strict")
const { randomBytes, randomUUID } = require("node:crypto")
const { spawn, execFileSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { setTimeout: delay } = require("node:timers/promises")
const { Client } = require("pg")
const Stripe = require("stripe")

function parseDotEnv(filePath) {
  const map = {}
  if (!fs.existsSync(filePath)) return map
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    map[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
  }
  return map
}

function findExecutableRecursive(baseDir, exeName) {
  if (!baseDir || !fs.existsSync(baseDir)) return null
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const full = path.join(baseDir, entry.name)
    if (entry.isFile() && entry.name.toLowerCase() === exeName.toLowerCase()) return full
    if (entry.isDirectory()) {
      const sub = findExecutableRecursive(full, exeName)
      if (sub) return sub
    }
  }
  return null
}

async function waitForTcpPort(port, timeoutMs = 20_000) {
  const net = require("node:net")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const sock = net.connect(port, "127.0.0.1")
      sock.setTimeout(500)
      sock.on("connect", () => {
        sock.destroy()
        resolve(true)
      })
      sock.on("error", () => resolve(false))
      sock.on("timeout", () => {
        sock.destroy()
        resolve(false)
      })
    })
    if (ok) return
    await delay(250)
  }
  throw new Error(`Timed out waiting for TCP port ${port}`)
}

function maskId(id) {
  if (!id || typeof id !== "string") return "null"
  if (id.length <= 12) return id
  return `${id.slice(0, 7)}...${id.slice(-6)}`
}

async function waitForHttp(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      // ignore until ready
    }
    await delay(500)
  }
  throw new Error(`Timed out waiting for ${url}`)
}

async function waitUntil(fn, timeoutMs = 15_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await delay(intervalMs)
  }
  throw new Error("Timed out waiting for expected condition")
}

async function main() {
  const verifyTerminalRefundFailure = process.argv.includes("--stripe-terminal-failure")
  const rootDir = path.resolve(__dirname, "..", "..")
  const commerceDir = path.resolve(__dirname, "..")
  const serverDir = path.join(commerceDir, ".medusa", "server")
  const envFromFile = parseDotEnv(path.join(rootDir, ".env"))

  // 校验编译产物中仅存在唯一一套定时对账任务，不存在旧模块或双套对账路由
  const builtJobsDir = path.join(serverDir, "src", "jobs")
  const builtJobFiles = fs.readdirSync(builtJobsDir).filter((f) => f.endsWith(".js"))
  assert.deepEqual(
    builtJobFiles,
    ["stripe-payment-reconcile.js"],
    `Expected exactly 1 compiled reconciliation job, found: ${builtJobFiles.join(", ")}`,
  )
  assert.equal(
    fs.existsSync(path.join(serverDir, "src", "modules", "payment-reconciliation")),
    false,
    "Duplicate payment-reconciliation module must not exist in compiled server output",
  )
  assert.equal(
    fs.existsSync(path.join(serverDir, "src", "api", "internal", "commerce", "payment-reconciliations")),
    false,
    "Duplicate internal payment-reconciliations routes must not exist in compiled server output",
  )

  const stripeSecretKey = process.env.STRIPE_API_KEY || envFromFile.STRIPE_API_KEY
  const stripePublishableKey = process.env.STRIPE_PUBLISHABLE_KEY || envFromFile.STRIPE_PUBLISHABLE_KEY
  const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET || envFromFile.STRIPE_WEBHOOK_SECRET

  assert.ok(
    stripeSecretKey && stripeSecretKey.startsWith("sk_test_"),
    "Sandbox verification strictly requires a Stripe test secret key (sk_test_*)",
  )
  assert.ok(
    stripePublishableKey && stripePublishableKey.startsWith("pk_test_"),
    "Sandbox verification strictly requires a Stripe test publishable key (pk_test_*)",
  )
  assert.ok(
    stripeWebhookSecret && stripeWebhookSecret.startsWith("whsec_"),
    "Sandbox verification requires STRIPE_WEBHOOK_SECRET (whsec_*)",
  )

  const shortTag = randomBytes(4).toString("hex")
  const tempDbName = `wa_stripe_reconcile_${shortTag}`
  const basePort = 19300 + Math.floor(Math.random() * 400)
  const pgPort = 25500 + Math.floor(Math.random() * 300)
  const redisPort = 26500 + Math.floor(Math.random() * 300)
  const hlUrl = `http://127.0.0.1:${basePort}`
  const keyFile = path.join(commerceDir, `.tmp-pub-key-${shortTag}`)
  const adminEmail = "reconcile-admin@example.test"
  const adminPassword = `Pass_${randomBytes(12).toString("hex")}!`

  // 启动完全隔离的临时 PostgreSQL 17.9 与 Redis 8.10.3 实例，不触碰任何既有数据库
  const runtimeRoot = path.join(process.env.LOCALAPPDATA || "", "wa-commerce-stage1-runtime")
  const initdbExe = findExecutableRecursive(path.join(runtimeRoot, "pgsql"), "initdb.exe")
  const pgCtlExe = findExecutableRecursive(path.join(runtimeRoot, "pgsql"), "pg_ctl.exe")
  const redisServerExe = findExecutableRecursive(path.join(runtimeRoot, "redis"), "redis-server.exe")
  assert.ok(initdbExe && pgCtlExe, "Could not locate isolated PostgreSQL binaries (initdb/pg_ctl)")
  assert.ok(redisServerExe, "Could not locate isolated Redis binary (redis-server.exe)")

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `wa-stripe-reconcile-${shortTag}-`))
  const pgDataDir = path.join(tempRoot, "pgdata")
  const pgLogFile = path.join(tempRoot, "pg.log")
  let redisProc = null

  console.log(`[0/6] Initializing isolated PostgreSQL (${pgPort}) and Redis (${redisPort})...`)
  execFileSync(initdbExe, ["-D", pgDataDir, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--no-locale"], {
    stdio: "ignore",
  })
  execFileSync(pgCtlExe, ["-D", pgDataDir, "-l", pgLogFile, "-o", `-h 127.0.0.1 -p ${pgPort}`, "start"], {
    stdio: "ignore",
  })
  await waitForTcpPort(pgPort, 15_000)

  redisProc = spawn(redisServerExe, ["--bind", "127.0.0.1", "--port", String(redisPort), "--save", "", "--appendonly", "no"], {
    cwd: tempRoot,
    stdio: "ignore",
  })
  await waitForTcpPort(redisPort, 15_000)

  const adminPg = new Client({
    host: "127.0.0.1",
    port: pgPort,
    user: "postgres",
    database: "postgres",
  })
  await adminPg.connect()
  await adminPg.query(`CREATE DATABASE "${tempDbName}"`)

  const dbUrl = `postgresql://postgres@127.0.0.1:${pgPort}/${tempDbName}?sslmode=disable`
  const redisUrl = `redis://127.0.0.1:${redisPort}`
  const childEnv = {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(basePort),
    DATABASE_URL: dbUrl,
    REDIS_URL: redisUrl,
    JWT_SECRET: randomBytes(32).toString("hex"),
    COOKIE_SECRET: randomBytes(32).toString("hex"),
    CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("hex"),
    CHECKOUT_PAYMENT_MODE: "stripe",
    STRIPE_API_KEY: stripeSecretKey,
    STRIPE_PUBLISHABLE_KEY: stripePublishableKey,
    STRIPE_WEBHOOK_SECRET: stripeWebhookSecret,
    // 禁用定时自动触发，交由验收脚本精确驱动每个故障阶段并断言中间状态
    STRIPE_RECONCILE_CRON: "0 0 31 2 *",
    STRIPE_RECONCILE_GRACE_SECONDS: "0",
    HL_LOCAL_HTTP: "true",
    STOREFRONT_KEY_FILE: keyFile,
    STORE_CORS: `http://127.0.0.1:3000`,
    ADMIN_CORS: hlUrl,
    AUTH_CORS: hlUrl,
  }

  let serverProc = null
  let testDb = null

  try {
    const cliPath = path.join(commerceDir, "node_modules", "@medusajs", "cli", "cli.js")
    console.log(`[1/6] Migrating and seeding isolated database ${tempDbName}...`)
    execFileSync(process.execPath, [cliPath, "db:migrate"], { cwd: serverDir, env: childEnv, stdio: "inherit" })
    execFileSync(process.execPath, [cliPath, "exec", "./src/scripts/seed.js"], {
      cwd: serverDir,
      env: childEnv,
      stdio: "inherit",
    })
    execFileSync(process.execPath, [cliPath, "user", "-e", adminEmail, "-p", adminPassword], {
      cwd: serverDir,
      env: childEnv,
      stdio: "inherit",
    })

    const publishableKey = fs.readFileSync(keyFile, "utf8").trim()
    assert.ok(publishableKey.startsWith("pk_"), "Publishable key was not generated by seed")

    console.log(`[2/6] Starting compiled HL server on ${hlUrl}...`)
    serverProc = spawn(process.execPath, [cliPath, "start", "--host", "127.0.0.1", "--port", String(basePort)], {
      cwd: serverDir,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    })
    serverProc.stderr.on("data", (chunk) => process.stderr.write(chunk))
    await waitForHttp(`${hlUrl}/health`, 60_000)

    testDb = new Client({ connectionString: dbUrl })
    await testDb.connect()
    const stripe = new Stripe(stripeSecretKey, { apiVersion: "2024-04-10" })

    // 登录后台获取 Admin JWT
    const authRes = await fetch(`${hlUrl}/auth/user/emailpass`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    })
    assert.equal(authRes.status, 200, "Admin login failed")
    const { token: adminJwt } = await authRes.json()
    assert.ok(adminJwt)

    async function adminApi(pathname, method = "GET", body, idempotencyKey) {
      const headers = {
        authorization: `Bearer ${adminJwt}`,
      }
      if (body !== undefined) headers["content-type"] = "application/json"
      if (idempotencyKey) headers["idempotency-key"] = idempotencyKey
      const res = await fetch(`${hlUrl}${pathname}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const data = await res.json().catch(() => ({}))
      return { status: res.status, data }
    }

    async function storeApi(pathname, method = "GET", body, cartSecret) {
      const headers = {
        "x-publishable-api-key": publishableKey,
      }
      if (cartSecret) headers["x-cart-secret"] = cartSecret
      if (body !== undefined) headers["content-type"] = "application/json"
      const res = await fetch(`${hlUrl}${pathname}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const data = await res.json().catch(() => ({}))
      return { status: res.status, headers: res.headers, data }
    }

    // 查询 MYR 区域与 Malaysian Coffee 变体及对应库存项
    const regionRow = (
      await testDb.query(`SELECT id FROM region WHERE currency_code = 'myr' AND deleted_at IS NULL LIMIT 1`)
    ).rows[0]
    assert.ok(regionRow?.id)

    const prodRes = await storeApi(
      `/store/products?region_id=${encodeURIComponent(regionRow.id)}&fields=+variants.calculated_price`,
    )
    assert.equal(prodRes.status, 200)
    const coffee = prodRes.data.products.find((p) => p.handle === "demo-coffee") || prodRes.data.products[0]
    const variantId = coffee.variants[0].id

    const invRow = (
      await testDb.query(
        `SELECT il.id, il.stocked_quantity
         FROM product_variant_inventory_item pvii
         JOIN inventory_level il ON il.inventory_item_id = pvii.inventory_item_id
         WHERE pvii.variant_id = $1 AND pvii.deleted_at IS NULL AND il.deleted_at IS NULL
         LIMIT 1`,
        [variantId],
      )
    ).rows[0]
    assert.ok(invRow?.id, "Missing inventory level row for test variant")

    async function setStock(qty) {
      await testDb.query(`UPDATE inventory_level SET stocked_quantity = $1, raw_stocked_quantity = jsonb_set(raw_stocked_quantity, '{value}', to_jsonb($2::text)) WHERE id = $3`, [
        qty,
        String(qty),
        invRow.id,
      ])
    }

    // 辅助创建一笔已在真实 Stripe 沙盒自动请款 succeeded 的购物车
    async function createSucceededStripeCheckout(paymentMethod = "pm_card_visa") {
      const createdCart = await storeApi("/store/carts", "POST", { region_id: regionRow.id })
      assert.equal(createdCart.status, 200)
      const cartSecret = createdCart.headers.get("x-cart-secret")
      assert.ok(cartSecret)

      // 从数据库通过 secret hash 反查新建的 cart_id
      const cartRows = (
        await testDb.query(`SELECT id FROM cart WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`)
      ).rows
      const cartId = cartRows[0].id

      const addItem = await storeApi(
        `/store/carts/${cartId}/line-items`,
        "POST",
        { variant_id: variantId, quantity: 1 },
        cartSecret,
      )
      assert.equal(addItem.status, 200)

      const details = await storeApi(
        `/store/carts/${cartId}/checkout-details`,
        "POST",
        {
          email: "buyer@reconcile.test",
          shipping_address: {
            first_name: "Test",
            last_name: "Buyer",
            address_1: "1 Jalan Ampang",
            city: "Kuala Lumpur",
            postal_code: "50450",
            country_code: "my",
            phone: "+60123456789",
          },
          whatsapp_opt_in: false,
        },
        cartSecret,
      )
      assert.equal(details.status, 200)

      const shipOpts = await storeApi(`/store/shipping-options?cart_id=${cartId}`, "GET", undefined, cartSecret)
      assert.equal(shipOpts.status, 200)
      const optionId = shipOpts.data.shipping_options[0].id

      const bindShip = await storeApi(
        `/store/carts/${cartId}/shipping-methods`,
        "POST",
        { option_id: optionId },
        cartSecret,
      )
      assert.equal(bindShip.status, 200)

      const colRes = await storeApi("/store/payment-collections", "POST", { cart_id: cartId }, cartSecret)
      assert.equal(colRes.status, 200)
      const colId = colRes.data.payment_collection.id

      const sesRes = await storeApi(
        `/store/payment-collections/${colId}/payment-sessions?fields=%2Bpayment_sessions.data`,
        "POST",
        { provider_id: "pp_stripe_stripe" },
        cartSecret,
      )
      assert.equal(sesRes.status, 200)

      const psRow = (
        await testDb.query(
          `SELECT id, data->>'id' AS pi_id, status FROM payment_session WHERE payment_collection_id = $1 AND deleted_at IS NULL LIMIT 1`,
          [colId],
        )
      ).rows[0]
      assert.ok(psRow?.pi_id?.startsWith("pi_"))

      const confirmed = await stripe.paymentIntents.confirm(psRow.pi_id, {
        payment_method: paymentMethod,
        return_url: "http://127.0.0.1:3000/checkout",
      })
      assert.equal(confirmed.status, "succeeded")
      assert.equal(confirmed.amount_received, 3300)
      assert.equal(confirmed.currency, "myr")
      assert.equal(confirmed.metadata.session_id, psRow.id)

      return { cartId, cartSecret, collectionId: colId, sessionId: psRow.id, paymentIntentId: psRow.pi_id }
    }

    // =========================================================================
    // 场景 1：回调完全中断且买家关闭页面 -> 持续对账自动定位并恢复建单（order_created）
    // =========================================================================
    console.log("[3/6] Scenario 1: Webhook outage & buyer closed tab -> reconciling to order_created...")
    await setStock(100)
    const s1 = await createSucceededStripeCheckout()

    const beforeOrderCount = (
      await testDb.query(`SELECT COUNT(*)::int AS cnt FROM order_cart WHERE cart_id = $1 AND deleted_at IS NULL`, [
        s1.cartId,
      ])
    ).rows[0].cnt
    assert.equal(beforeOrderCount, 0, "No order should exist before reconciliation when webhook is offline")

    const run1 = await adminApi("/admin/payment-reconciliation/run", "POST", {
      lookbackSeconds: 600,
      graceSeconds: 0,
    })
    assert.equal(run1.status, 200)
    const out1 = run1.data.outcomes.find((o) => o.paymentIntentId === s1.paymentIntentId)
    assert.ok(out1, "Reconciliation did not pick up succeeded Stripe PaymentIntent")
    assert.equal(out1.status, "order_created")
    assert.equal(out1.orderDisplayId, 1)

    const s1StripeAfter = await stripe.paymentIntents.retrieve(s1.paymentIntentId, { expand: ["latest_charge"] })
    assert.equal(s1StripeAfter.latest_charge.amount_refunded, 0)
    const s1Col = (
      await testDb.query(`SELECT status, captured_amount FROM payment_collection WHERE id = $1`, [s1.collectionId])
    ).rows[0]
    assert.equal(s1Col.status, "completed")
    assert.equal(Number(s1Col.captured_amount), 33)

    // =========================================================================
    // 场景 2：Stripe 已扣款但 HL 建单失败（库存耗尽） -> 实时钩子定位并完成全额退款（refunded）
    // =========================================================================
    console.log("[4/6] Scenario 2: Stripe succeeded + HL order creation fails (OOS) -> auto refund...")
    await setStock(100)
    const s2 = await createSucceededStripeCheckout()
    await setStock(0)

    const completeFailRes = await storeApi(`/store/carts/${s2.cartId}/complete`, "POST", {}, s2.cartSecret)
    // HL completeCart 在库存不足时返回 200 { type: "cart", error } 或 400
    assert.notEqual(completeFailRes.data?.type, "order", "Order must not be created when stock is 0")

    // 等待中间件实时异步钩子自动跑完退款闭环
    const s2Incident = await waitUntil(async () => {
      const list = await adminApi(
        `/admin/payment-reconciliation/incidents?paymentIntentId=${encodeURIComponent(s2.paymentIntentId)}`,
      )
      const item = list.data.incidents?.[0]
      return item && item.status === "refunded" ? item : null
    }, 20_000)

    assert.equal(s2Incident.status, "refunded")
    assert.equal(s2Incident.amount_captured, 3300)
    assert.equal(s2Incident.amount_refunded, 3300)
    assert.ok(s2Incident.refund_id?.startsWith("re_"))

    const s2Refunds = await stripe.refunds.list({ payment_intent: s2.paymentIntentId, limit: 10 })
    assert.equal(s2Refunds.data.length, 1, "Must create exactly 1 Stripe refund")
    assert.equal(s2Refunds.data[0].status, "succeeded")
    assert.equal(s2Refunds.data[0].amount, 3300)

    // 验证购物车已写入持久化退款锁 metadata，即使库存恢复后再次尝试 complete 也会被 validate-checkout 拦截而绝不再建单
    const s2CartMeta = (
      await testDb.query(`SELECT metadata FROM cart WHERE id = $1`, [s2.cartId])
    ).rows[0]?.metadata
    assert.ok(
      s2CartMeta?.payment_reconciliation_refund_locked_at,
      "Cart must carry persistent payment_reconciliation_refund_locked_at metadata after reconciliation refund",
    )
    await setStock(100)
    const lateCompleteAfterRefund = await storeApi(`/store/carts/${s2.cartId}/complete`, "POST", {}, s2.cartSecret)
    assert.notEqual(
      lateCompleteAfterRefund.data?.type,
      "order",
      "Cart with refunded payment lock must never create an order on late retry",
    )

    // =========================================================================
    // 场景 3：建单失败 + 首次退款失败 -> 进入 refund_failed 异常队列 -> 恢复后幂等退款完成
    // =========================================================================
    console.log("[5/6] Scenario 3: Order fails + initial refund fails -> queued as refund_failed -> recovered...")
    await setStock(100)
    const s3 = await createSucceededStripeCheckout(verifyTerminalRefundFailure ? "pm_card_refundFail" : undefined)
    await setStock(0)

    // 使用编译后的对账引擎对真实数据库与真实 Stripe 交易执行故障注入：
    // 复现 HL paymentModule.refundPayment 正常返回（不抛错），但真实 Stripe 沙盒回查显示实际退款金额为 0 的场景
    const compiledReconcile = require(path.join(serverDir, "src", "lib", "stripe-reconciliation.js"))
    const realAdapter = compiledReconcile.createStripeReconcileAdapter(stripeSecretKey)
    let silentCommerceRefundCalls = 0
    let terminalRefund = null

    // 构造与 HL PG_CONNECTION 兼容的 Knex 风格查询包装连接同一真实 PostgreSQL 库
    const knexLikeDb = {
      async raw(sql, bindings = []) {
        let idx = 0
        const pgSql = sql.replace(/\?/g, () => `$${++idx}`)
        return testDb.query(pgSql, bindings)
      },
      async transaction(fn) {
        await testDb.query("BEGIN")
        try {
          const res = await fn(knexLikeDb)
          await testDb.query("COMMIT")
          return res
        } catch (err) {
          await testDb.query("ROLLBACK")
          throw err
        }
      },
    }
    const localContainer = {
      resolve(key) {
        if (key === "pg_connection" || key === "__pg_connection__") return knexLikeDb
        if (key === "payment") {
          return {
            async authorizePaymentSession(sessionId) {
              return { id: `pay_silent_${sessionId}`, captured_at: new Date().toISOString() }
            },
            async refundPayment({ idempotency_key }) {
              silentCommerceRefundCalls += 1
              if (verifyTerminalRefundFailure) {
                const refund = await stripe.refunds.create(
                  { payment_intent: s3.paymentIntentId, amount: 3300 },
                  { idempotencyKey: idempotency_key },
                )
                console.log(`  Waiting for Stripe sandbox refund ${maskId(refund.id)} to reach failed...`)
                terminalRefund = await waitUntil(async () => {
                  const current = await stripe.refunds.retrieve(refund.id)
                  return current.status === "failed" ? current : null
                }, 8 * 60_000, 5_000)
              }
              // 模拟退款未完成，但底层模块正常返回。
              return { id: "commerce_local_refund_unconfirmed" }
            },
          }
        }
        throw new Error(`Not resolved in direct driver: ${key}`)
      },
    }

    const failRun = await compiledReconcile.runStripePaymentReconciliation(localContainer, {
      paymentIntentId: s3.paymentIntentId,
      graceSeconds: 0,
      adapter: realAdapter,
      completeCart: async () => {
        const err = new Error("Variant does not have the required inventory")
        throw err
      },
    })
    assert.equal(silentCommerceRefundCalls, 1, "Expected HL paymentModule.refundPayment branch to execute")
    assert.notEqual(
      failRun.outcomes[0].status,
      "refunded",
      "Incident must NOT be marked refunded when real Stripe API reports amount_refunded = 0",
    )
    assert.equal(failRun.outcomes[0].status, "refund_failed")
    const s3IncidentId = failRun.outcomes[0].incidentId

    // 通过运行中的真实 HL Admin HTTP 接口核查异常队列仍保留该笔『已付款、无订单、退款未确认』交易
    const openQueue = await adminApi("/admin/payment-reconciliation/incidents?status=open")
    assert.equal(openQueue.status, 200)
    assert.equal(openQueue.data.counts.open, 1)
    assert.equal(openQueue.data.incidents[0].id, s3IncidentId)
    assert.equal(openQueue.data.incidents[0].status, "refund_failed")
    assert.equal(openQueue.data.incidents[0].amount_refunded, 0)
    assert.equal(openQueue.data.incidents[0].resolution_target, "refund")

    // 验证当真实 Stripe 沙盒尚未退款时，管理端手工标 outcome=refunded 也会被实时回查拦截（409）
    const prematureResolve = await adminApi(
      `/admin/payment-reconciliation/incidents/${s3IncidentId}/resolve`,
      "POST",
      {
        outcome: "refunded",
        reference: "re_premature_attempt",
        reason: "Should be rejected because Stripe amount_refunded is still 0",
      },
      `sandbox-e2e-premature-${randomUUID()}`,
    )
    assert.equal(prematureResolve.status, 409)

    if (verifyTerminalRefundFailure) {
      assert.equal(terminalRefund?.status, "failed")
      const confirmed = await realAdapter.retrieveIntentSummary(s3.paymentIntentId)
      assert.equal(confirmed.amountRefunded, 0)
      assert.equal(confirmed.terminalFailedRefundCount, 1)
      console.log(JSON.stringify({
        paymentIntent: maskId(s3.paymentIntentId),
        refund: maskId(terminalRefund.id),
        stripeStatus: terminalRefund.status,
        stripeConfirmedRefunded: confirmed.amountRefunded,
        incidentStatus: openQueue.data.incidents[0].status,
        open: openQueue.data.counts.open,
        prematureResolveStatus: prematureResolve.status,
      }))
      return
    }

    // 确认此刻真实 Stripe 沙盒尚未发生退款
    const s3MidStripe = await stripe.paymentIntents.retrieve(s3.paymentIntentId, { expand: ["latest_charge"] })
    assert.equal(s3MidStripe.latest_charge.amount_refunded, 0)

    // 恢复后通过真实 HL Admin HTTP 接口执行 retry-refund（真实连接官方 api.stripe.com 完成退款！）
    const idemKey = `sandbox-e2e-retry-${randomUUID()}`
    const retryRes = await adminApi(
      `/admin/payment-reconciliation/incidents/${s3IncidentId}/retry-refund`,
      "POST",
      { reason: "Gateway recovered in sandbox verification; retrying full refund" },
      idemKey,
    )
    assert.equal(retryRes.status, 200)
    assert.equal(retryRes.data.status, "refunded")
    assert.equal(retryRes.data.incident.amount_refunded, 3300)
    assert.ok(retryRes.data.incident.refund_id?.startsWith("re_"))

    // 幂等重放与同键篡改校验
    const replayRes = await adminApi(
      `/admin/payment-reconciliation/incidents/${s3IncidentId}/retry-refund`,
      "POST",
      { reason: "Gateway recovered in sandbox verification; retrying full refund" },
      idemKey,
    )
    assert.equal(replayRes.status, 200)
    assert.equal(replayRes.data.incident.refund_id, retryRes.data.incident.refund_id)

    const conflictRes = await adminApi(
      `/admin/payment-reconciliation/incidents/${s3IncidentId}/retry-refund`,
      "POST",
      { reason: "Tampered reason with identical key" },
      idemKey,
    )
    assert.equal(conflictRes.status, 409)

    // 核实真实 Stripe 沙盒仅产生 1 笔全额退款，且异常队列 open 清零
    const s3Refunds = await stripe.refunds.list({ payment_intent: s3.paymentIntentId, limit: 10 })
    assert.equal(s3Refunds.data.length, 1)
    assert.equal(s3Refunds.data[0].status, "succeeded")
    assert.equal(s3Refunds.data[0].amount, 3300)

    const finalQueue = await adminApi("/admin/payment-reconciliation/incidents?status=all")
    assert.equal(finalQueue.data.counts.open, 0)
    assert.equal(finalQueue.data.counts.byStatus.order_created, 1)
    assert.equal(finalQueue.data.counts.byStatus.refunded, 2)

    const s3Detail = await adminApi(`/admin/payment-reconciliation/incidents/${s3IncidentId}`)
    assert.equal(s3Detail.status, 200)

    console.log("\n[6/6] ALL 3 STRIPE SANDBOX RECOVERY SCENARIOS PASSED!")
    console.log(
      JSON.stringify(
        {
          scenario1_webhookOutageToOrder: {
            paymentIntent: maskId(s1.paymentIntentId),
            cart: maskId(s1.cartId),
            incidentStatus: out1.status,
            orderDisplayId: out1.orderDisplayId,
            stripeAmountCaptured: 3300,
            stripeAmountRefunded: 0,
          },
          scenario2_orderFailureToAutoRefund: {
            paymentIntent: maskId(s2.paymentIntentId),
            cart: maskId(s2.cartId),
            incidentStatus: s2Incident.status,
            refund: maskId(s2Incident.refund_id),
            stripeAmountCaptured: 3300,
            stripeAmountRefunded: s2Refunds.data[0].amount,
          },
          scenario3_orderAndRefundFailureToRecoveredRefund: {
            paymentIntent: maskId(s3.paymentIntentId),
            cart: maskId(s3.cartId),
            intermediateStatus: "refund_failed",
            finalStatus: retryRes.data.incident.status,
            refund: maskId(retryRes.data.incident.refund_id),
            stripeRefundCount: s3Refunds.data.length,
            stripeAmountRefunded: s3Refunds.data[0].amount,
            eventActions: s3Detail.data.events.map((e) => `${e.action}:${e.to_status}`),
          },
          queueSummary: finalQueue.data.counts,
        },
        null,
        2,
      ),
    )
  } finally {
    await delay(50)
    if (testDb) {
      await testDb.end().catch(() => {})
    }
    if (serverProc && serverProc.pid) {
      if (process.platform === "win32") {
        try {
          execFileSync("taskkill", ["/PID", String(serverProc.pid), "/T", "/F"], { stdio: "ignore" })
        } catch {
          // ignore if already exited
        }
      } else if (!serverProc.killed) {
        serverProc.kill("SIGTERM")
        await delay(1000)
        if (!serverProc.killed) serverProc.kill("SIGKILL")
      }
    }
    await adminPg
      .query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [tempDbName],
      )
      .catch(() => {})
    await adminPg.query(`DROP DATABASE IF EXISTS "${tempDbName}"`).catch(() => {})
    await adminPg.end().catch(() => {})
    if (redisProc && !redisProc.killed) {
      redisProc.kill("SIGTERM")
    }
    try {
      execFileSync(pgCtlExe, ["-D", pgDataDir, "-m", "immediate", "stop"], { stdio: "ignore" })
    } catch {
      // ignore stop errors
    }
    await delay(500)
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // ignore temp cleanup errors on Windows file lock delay
    }
    if (fs.existsSync(keyFile)) {
      fs.unlinkSync(keyFile)
    }
  }
}

main().catch((err) => {
  console.error("Sandbox E2E verification failed:", err)
  process.exitCode = 1
})
