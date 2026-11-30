import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { validSignature } from "./checkout"
import { REFUND_LOCK_METADATA_KEY } from "./stripe-reconciliation"
import { activationKeys, isE164, maskE164 } from "./wa-activation"

// 购物车与成单激活归属请求/响应头名称
export const CART_SECRET_HEADER = "x-cart-secret"
export const ORDER_ACTIVATION_SECRET_HEADER = "x-order-activation-secret"
export const WA_ACTIVATION_SECRET_RESPONSE_HEADER = "x-wa-activation-secret"
export const ORDER_UPDATES_OPT_IN_RESPONSE_HEADER = "x-order-updates-opt-in"

// 购物车归属及 P1 预留内部 metadata 键
export const cartOwnershipMetadataKeys = [
  "cart_secret_hash",
  "wa_browser_secret_hash",
  "claim_token_hash",
  "claim_consumed_hash",
  "claim_expires_at",
  "tg_activation_token_hash",
  "tg_activation_expires_at",
  "tg_account_id",
  "tg_address",
  "tg_verified_at",
  "tg_activation_replay_hash",
  "tg_activation_request_id",
  "tg_lookup_limits",
] as const

export const checkoutProtectedMetadataKeys = [
  "checkout_phone_e164",
  "whatsapp_opt_in",
  "checkout_signature",
  "attribution",
] as const

// 全部禁止客户端直接写入且在 Store 响应中剥离的内部保留键
export const protectedInternalMetadataKeys = [
  ...activationKeys,
  ...checkoutProtectedMetadataKeys,
  ...cartOwnershipMetadataKeys,
  REFUND_LOCK_METADATA_KEY,
] as const

// 未完成购物车在成单前禁止出现的激活侧键名
export const forbiddenCartPreCompleteMetadataKeys = [
  ...activationKeys,
  "wa_browser_secret_hash",
] as const

export type CartOwnershipRow = {
  id: string
  completed_at: string | Date | null
  metadata: Record<string, unknown> | null
}

export interface OwnershipQueryRunner {
  raw(sql: string, bindings: unknown[]): Promise<{ rows: any[] }>
}

export interface OwnershipDb extends OwnershipQueryRunner {
  transaction<T>(fn: (trx: OwnershipQueryRunner) => Promise<T>): Promise<T>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

export function generateSecret(): { secret: string; hash: string } {
  const secret = randomBytes(32).toString("base64url")
  return { secret, hash: sha256Hex(secret) }
}

// 使用 SHA-256 32 字节摘要执行常量时间比对，避免长度差异泄露信息
export function verifySecretHash(secretHeader: unknown, expectedHash: unknown): boolean {
  if (typeof secretHeader !== "string" || secretHeader.length < 16 || secretHeader.length > 256) {
    return false
  }
  if (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedHash)) {
    return false
  }
  const actual = createHash("sha256").update(secretHeader, "utf8").digest()
  const expected = Buffer.from(expectedHash, "hex")
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function isValidCartId(value: unknown): value is string {
  return typeof value === "string" && /^cart_[A-Za-z0-9]{1,64}$/.test(value)
}

export function isValidPaymentCollectionId(value: unknown): value is string {
  return typeof value === "string" && /^pay_?col_[A-Za-z0-9]{1,64}$/.test(value)
}

// 剥离对象 metadata 中的所有受保护内部键
export function stripProtectedMetadata(value: unknown): void {
  if (!isPlainObject(value)) return
  const metadata = value.metadata
  if (!isPlainObject(metadata)) return
  for (const key of protectedInternalMetadataKeys) {
    delete metadata[key]
  }
}

// 在 POST /store/carts 请求体与已校验体中同步注入新签发的 cart_secret_hash
export function attachCartSecretHash(target: unknown, hash: string): void {
  if (!isPlainObject(target)) return
  stripProtectedMetadata(target)
  const existing = isPlainObject(target.metadata) ? target.metadata : {}
  target.metadata = { ...existing, cart_secret_hash: hash }
}

// 按 cart_id 校验购物车存在且 X-Cart-Secret 匹配
export async function loadOwnedCart(
  db: OwnershipQueryRunner,
  cartId: unknown,
  secretHeader: unknown,
): Promise<CartOwnershipRow | undefined> {
  if (!isValidCartId(cartId)) return undefined
  if (typeof secretHeader !== "string" || secretHeader.length < 16 || secretHeader.length > 256) {
    return undefined
  }
  const { rows } = await db.raw(
    "SELECT id, completed_at, metadata FROM cart WHERE id = ? AND deleted_at IS NULL",
    [cartId],
  )
  if (rows.length !== 1) return undefined
  const row = rows[0] as CartOwnershipRow
  const storedHash = isPlainObject(row.metadata) ? row.metadata.cart_secret_hash : undefined
  if (!verifySecretHash(secretHeader, storedHash)) return undefined
  return row
}

// 通过 cart_payment_collection 关联表反查所属购物车并校验 X-Cart-Secret
export async function loadOwnedCartByPaymentCollection(
  db: OwnershipQueryRunner,
  collectionId: unknown,
  secretHeader: unknown,
): Promise<CartOwnershipRow | undefined> {
  if (!isValidPaymentCollectionId(collectionId)) return undefined
  if (typeof secretHeader !== "string" || secretHeader.length < 16 || secretHeader.length > 256) {
    return undefined
  }
  const { rows } = await db.raw(
    `SELECT c.id, c.completed_at, c.metadata
     FROM cart_payment_collection cpc
     JOIN cart c ON c.id = cpc.cart_id
     WHERE cpc.payment_collection_id = ?
       AND cpc.deleted_at IS NULL
       AND c.deleted_at IS NULL`,
    [collectionId],
  )
  if (rows.length !== 1) return undefined
  const row = rows[0] as CartOwnershipRow
  const storedHash = isPlainObject(row.metadata) ? row.metadata.cart_secret_hash : undefined
  if (!verifySecretHash(secretHeader, storedHash)) return undefined
  return row
}

function isForbiddenCartFieldToken(rawToken: string): boolean {
  const trimmed = rawToken.trim()
  if (!trimmed) return true
  const withoutSign = trimmed.replace(/^[+-]/, "")
  const bare = withoutSign.replace(/^\*/, "")
  if (!bare || withoutSign === "*") return true
  if (bare === "metadata" || bare.startsWith("metadata.")) return true
  if (bare === "shipping_address" || bare.startsWith("shipping_address.") || bare === "shipping_address_id") return true
  if (bare === "billing_address" || bare.startsWith("billing_address.") || bare === "billing_address_id") return true
  if (bare === "email" || bare === "customer_id" || bare === "customer" || bare.startsWith("customer.")) return true
  if (
    bare === "payment_collection.payment_sessions.data" ||
    bare.startsWith("payment_collection.payment_sessions.data.") ||
    bare === "payment_sessions.data" ||
    bare.startsWith("payment_sessions.data.") ||
    withoutSign === "*payment_collection" ||
    withoutSign === "*payment_collection.payment_sessions"
  ) {
    return true
  }
  return false
}

// 清洗 /store/carts* 的外部 fields 参数，拦截敏感 PII、metadata 与 payment_sessions.data 展开
export function sanitizeCartFieldsParam(fieldsValue: unknown): string | undefined {
  const parts: string[] = []
  if (typeof fieldsValue === "string") {
    parts.push(...fieldsValue.split(","))
  } else if (Array.isArray(fieldsValue)) {
    for (const item of fieldsValue) {
      if (typeof item === "string") parts.push(...item.split(","))
    }
  } else {
    return undefined
  }
  const kept = parts.map((token) => token.trim()).filter((token) => !isForbiddenCartFieldToken(token))
  return kept.length > 0 ? kept.join(",") : undefined
}

export function sanitizeCartQueryOnRequest(req: {
  query?: Record<string, unknown>
  queryConfig?: { fields?: string[] }
}): void {
  if (isPlainObject(req.query) && ("fields" in req.query)) {
    const cleaned = sanitizeCartFieldsParam(req.query.fields)
    try {
      if (cleaned === undefined) delete req.query.fields
      else req.query.fields = cleaned
    } catch {
      const nextQuery = { ...req.query }
      if (cleaned === undefined) delete nextQuery.fields
      else nextQuery.fields = cleaned
      Object.defineProperty(req, "query", { value: nextQuery, writable: true, configurable: true, enumerable: true })
    }
  }
  if (isPlainObject(req.queryConfig) && Array.isArray(req.queryConfig.fields)) {
    req.queryConfig.fields = req.queryConfig.fields.filter((field) => {
      if (typeof field !== "string") return false
      const normalized = field.trim().replace(/^[+-]/, "")
      if (
        normalized === "*metadata" ||
        normalized.startsWith("metadata.") ||
        normalized === "payment_collection.payment_sessions.data" ||
        normalized.startsWith("payment_collection.payment_sessions.data.") ||
        normalized === "payment_sessions.data" ||
        normalized.startsWith("payment_sessions.data.")
      ) {
        return false
      }
      return true
    })
  }
}

export function stripPaymentSessionDataFromCollection(collection: unknown): void {
  if (!isPlainObject(collection) || !Array.isArray(collection.payment_sessions)) return
  for (const session of collection.payment_sessions) {
    if (isPlainObject(session)) {
      delete session.data
    }
  }
}

// 净化 Store 购物车响应：生成只读脱敏配送摘要，并彻底移除 PII、metadata 与支付会话敏感 data
export function sanitizeCartEntity(cart: unknown): void {
  if (!isPlainObject(cart)) return
  if (typeof cart.has_delivery_details !== "boolean") {
    const meta = isPlainObject(cart.metadata) ? cart.metadata : undefined
    const addr = isPlainObject(cart.shipping_address) ? cart.shipping_address : undefined
    const phone = meta?.checkout_phone_e164
    const optIn = meta?.whatsapp_opt_in
    const signatureOk =
      typeof cart.id === "string" &&
      isE164(phone) &&
      typeof optIn === "boolean" &&
      (() => {
        try {
          return validSignature(cart.id, phone, optIn, meta?.checkout_signature)
        } catch {
          return false
        }
      })()
    const hasAddressSummary =
      Boolean(addr) &&
      typeof addr?.city === "string" &&
      addr.city.trim().length > 0 &&
      typeof addr?.postal_code === "string" &&
      addr.postal_code.trim().length > 0 &&
      String(addr?.country_code || "").toLowerCase() === "my"

    if (signatureOk && hasAddressSummary && addr && isE164(phone) && typeof optIn === "boolean") {
      cart.has_delivery_details = true
      cart.delivery_summary = {
        city: addr.city!.toString().trim(),
        postal_code: addr.postal_code!.toString().trim(),
        country_code: "my",
        masked_phone: maskE164(phone) ?? "",
        whatsapp_opt_in: optIn,
      }
    } else {
      cart.has_delivery_details = false
      delete cart.delivery_summary
    }
  }

  if (!("selected_shipping_option_id" in cart)) {
    let selectedOptionId: string | null = null
    if (Array.isArray(cart.shipping_methods)) {
      for (const method of cart.shipping_methods) {
        if (isPlainObject(method) && typeof method.shipping_option_id === "string" && method.shipping_option_id) {
          selectedOptionId = method.shipping_option_id
        }
      }
    }
    cart.selected_shipping_option_id = selectedOptionId
  }

  delete cart.metadata
  delete cart.shipping_address
  delete cart.shipping_address_id
  delete cart.billing_address
  delete cart.billing_address_id
  delete cart.email
  delete cart.customer_id
  delete cart.customer

  if (Array.isArray(cart.items)) {
    for (const item of cart.items) {
      stripProtectedMetadata(item)
    }
  }
  stripPaymentSessionDataFromCollection(cart.payment_collection)
}

export function sanitizeCartResponseBody(body: unknown): void {
  if (!isPlainObject(body)) return
  if ("cart" in body) sanitizeCartEntity(body.cart)
  if ("parent" in body) sanitizeCartEntity(body.parent)
}

// 在首次成单收口时使用行锁 Write-Once 写入 wa_browser_secret_hash，防止后续重放覆盖
export async function lockOrderBrowserActivationSecret(
  db: OwnershipDb,
  cartId: string,
  orderIdHint: unknown,
  currentActivationHeader: unknown,
): Promise<string | undefined> {
  return db.transaction(async (trx) => {
    let rows: Array<{ id: string; metadata: Record<string, unknown> | null }> = []
    if (isValidCartId(cartId)) {
      const result = await trx.raw(
        `SELECT o.id, o.metadata
         FROM order_cart oc
         JOIN "order" o ON o.id = oc.order_id
         WHERE oc.cart_id = ? AND oc.deleted_at IS NULL AND o.deleted_at IS NULL
         FOR UPDATE OF o`,
        [cartId],
      )
      rows = result.rows
    }
    if (!rows.length && typeof orderIdHint === "string" && /^order_[A-Za-z0-9]{1,64}$/.test(orderIdHint)) {
      const result = await trx.raw(
        `SELECT id, metadata FROM "order" WHERE id = ? AND deleted_at IS NULL FOR UPDATE`,
        [orderIdHint],
      )
      rows = result.rows
    }
    if (rows.length !== 1) return undefined
    const order = rows[0]
    const metadata = isPlainObject(order.metadata) ? order.metadata : {}
    const existingHash = metadata.wa_browser_secret_hash
    if (existingHash !== undefined && existingHash !== null) {
      // 已存在激活密钥摘要时保持只写一次，不重新签发或覆盖
      void verifySecretHash(currentActivationHeader, existingHash)
      return undefined
    }
    const { secret, hash } = generateSecret()
    await trx.raw(
      `UPDATE "order" SET metadata = COALESCE(metadata, '{}'::jsonb) || ?::jsonb WHERE id = ?`,
      [JSON.stringify({ wa_browser_secret_hash: hash }), order.id],
    )
    return secret
  })
}
