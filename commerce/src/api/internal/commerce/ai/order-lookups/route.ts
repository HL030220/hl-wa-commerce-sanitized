import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { getOrderDetailWorkflow } from "@medusajs/medusa/core-flows"
import { createHash, timingSafeEqual } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { parsePhoneNumberFromString } from "libphonenumber-js"
import { isActivationEligible } from "../../../../../lib/wa-activation"

function equal(a: string, b: string) {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest())
}

export function matchesCheckoutVerification(input: string, checkoutPhone: string, checkoutEmail: string) {
  const value = input.trim().normalize("NFKC")
  const phone = (parsePhoneNumberFromString(checkoutPhone, "MY")?.number ?? checkoutPhone).replace(/\D/g, "")
  const email = checkoutEmail.trim().normalize("NFKC").toLowerCase()
  const digits = value.replace(/\D/g, "")
  const normalizedPhone = (parsePhoneNumberFromString(value, "MY")?.number ?? value).replace(/\D/g, "")
  const suffixMatches = equal(phone.slice(-4), digits)
  const phoneMatches = equal(phone, normalizedPhone)
  const emailMatches = equal(email, value.toLowerCase())
  return (/^[+\d\s().-]+$/.test(value) && (digits.length === 4 ? phone.length >= 4 && suffixMatches : phone.length >= 8 && phoneMatches)) ||
    (value.includes("@") && email.length > 0 && emailMatches)
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  const started = performance.now()
  const noOrder = async () => {
    // 缓冲短查询的耗时差异，未知单号、未激活、错误凭证和限流共享同一响应。
    await delay(Math.max(0, 100 - (performance.now() - started)))
    return res.json({ order: null })
  }
  const body = req.body as Record<string, unknown> | undefined
  if (!body || typeof body.orderNumber !== "string" || !/^[1-9]\d{0,9}$/.test(body.orderNumber) || Number(body.orderNumber) > 2147483647 ||
      typeof body.accountId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.accountId) || typeof body.address !== "string" ||
      (body.verification !== undefined && (typeof body.verification !== "string" || body.verification.length > 254))) return noOrder()
  const telegram = body.provider === "telegram_bot"
  if (!telegram && body.provider !== "meta_cloud" && body.provider !== "evolution") return noOrder()
  if (telegram) {
    if (!/^tg:[1-9]\d{0,18}$/.test(body.address)) return noOrder()
  } else {
    const parsed = parsePhoneNumberFromString(body.address)
    if (!parsed?.isValid() || parsed.number !== body.address) return noOrder()
  }
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await db.raw(`SELECT o.id, o.display_id, o.status, o.metadata, o.email, o.currency_code, oc.cart_id, oa.phone
    FROM "order" o LEFT JOIN order_cart oc ON oc.order_id = o.id AND oc.deleted_at IS NULL
    LEFT JOIN order_address oa ON oa.id = o.shipping_address_id AND oa.deleted_at IS NULL
    WHERE o.display_id = ? AND o.deleted_at IS NULL`, [Number(body.orderNumber)])
  const row = rows.length === 1 ? rows[0] : undefined
  const metadata = row?.metadata || {}
  const accountMatches = equal(String(metadata.tg_account_id || ""), body.accountId)
  const chatMatches = equal(String(metadata.tg_address || ""), body.address)
  const bound = telegram ? accountMatches && chatMatches : metadata.wa_binding_state === "verified" &&
    equal(String(metadata.wa_verified_e164 || ""), body.address) && isActivationEligible(row?.cart_id, metadata)
  if (!bound) {
    if (!telegram || typeof body.verification !== "string") return noOrder()
    const matched = matchesCheckoutVerification(body.verification, String(metadata.checkout_phone_e164 || row?.phone || ""), String(row?.email || ""))
    if (!row) return noOrder()
    // 对同一机器人和订单加行锁，跨聊天共享失败次数。
    const limitKey = createHash("sha256").update(body.accountId).digest("hex")
    const accepted = await db.transaction(async trx => {
      const locked = await trx.raw(`SELECT metadata FROM "order" WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [row.id])
      if (locked.rows.length !== 1) return false
      const stored = locked.rows[0].metadata?.tg_lookup_limits || {}
      const previous = stored[limitKey]
      const now = Date.now()
      const active = previous && typeof previous.until === "number" && previous.until > now
      const count = active && Number.isInteger(previous.count) ? previous.count : 0
      const configured = Number(process.env.WA_ORDER_MISS_THRESHOLD)
      const threshold = Number.isInteger(configured) && configured > 0 && configured <= 100 ? configured : 3
      if (count >= threshold) return false
      if (matched && count === 0) return true
      if (matched) delete stored[limitKey]
      else stored[limitKey] = { count: count + 1, until: active ? previous.until : now + 15 * 60 * 1000 }
      await trx.raw(`UPDATE "order" SET metadata = COALESCE(metadata, '{}'::jsonb) || ?::jsonb WHERE id = ?`, [JSON.stringify({ tg_lookup_limits: stored }), row.id])
      return matched
    })
    if (!accepted) return noOrder()
  }
  if (!row) return noOrder()
  const { result: detail } = await getOrderDetailWorkflow(req.scope).run({ input: {
    order_id: row.id, fields: ["*", "*items", "*items.detail", "*fulfillments"],
  } })
  const deliveredAt = detail.fulfillments?.filter(shipment => !shipment.canceled_at)
    .map(shipment => shipment.delivered_at && new Date(shipment.delivered_at).toISOString())
    .filter(Boolean).sort().at(-1)
  return res.json({ order: {
    orderNumber: String(row.display_id), orderStatus: String(row.status), fulfillmentStatus: detail.fulfillment_status ?? null,
    paymentStatus: detail.payment_status ?? null, totalMyr: row.currency_code === "myr" && typeof detail.total === "number" ? detail.total : null,
    items: (detail.items || []).map(item => ({ title: String(item.title || ""), quantity: Number(item.quantity) })),
    ...(deliveredAt ? { deliveredAt } : {}),
  } })
}
