import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createHmac } from "node:crypto"
import { ORDER_ACTIVATION_SECRET_HEADER, sha256Hex, verifySecretHash } from "../../../../../lib/cart-ownership"
import { isActivationEligible, loadOrderByCart } from "../../../../../lib/wa-activation"

const notFound = { message: "Order not found" }

function telegramConfigured() {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim() || process.env.WA_TELEGRAM_BOT_TOKEN?.trim()
    || /^1{1,2}$/.test(process.env.TELEGRAM_TOKEN_CONFIGURED ?? ""))
}

function activationToken(secret: string, orderId: string, expiresAt: string) {
  return createHmac("sha256", secret).update(`telegram-activation:${orderId}:${expiresAt}`).digest("base64url")
}

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  if (!telegramConfigured()) return res.json({ state: "disabled" })
  const secret = req.headers?.[ORDER_ACTIVATION_SECRET_HEADER]
  if (typeof secret !== "string" || secret.length < 16 || secret.length > 256) return res.status(404).json(notFound)
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const order = await loadOrderByCart(db, req.params.id)
  if (!order || !verifySecretHash(secret, order.metadata?.wa_browser_secret_hash)) return res.status(404).json(notFound)
  if (!isActivationEligible(order.cart_id, order.metadata)) return res.status(404).json(notFound)
  const { tg_verified_at: verified, tg_activation_expires_at: expires } = order.metadata
  if (typeof verified === "string") return res.json({ state: "verified" })
  const state = typeof expires !== "string" || Date.parse(expires) > Date.now() ? "pending" : "expired"
  return res.json({ state })
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  const secret = req.headers?.[ORDER_ACTIVATION_SECRET_HEADER]
  if (!telegramConfigured() || typeof secret !== "string" || secret.length < 16 || secret.length > 256) {
    return res.status(404).json(notFound)
  }
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const result = await db.transaction(async trx => {
    const order = await loadOrderByCart(trx, req.params.id, true)
    if (!order || !verifySecretHash(secret, order.metadata?.wa_browser_secret_hash)) return undefined
    if (!isActivationEligible(order.cart_id, order.metadata)) return undefined
    if (typeof order.metadata.tg_verified_at === "string") return { state: "verified" }

    // 浏览器重复打开确认页时复用未过期链接，避免让先前展示的二维码失效。
    const previousExpiration = order.metadata.tg_activation_expires_at
    if (typeof previousExpiration === "string" && Date.parse(previousExpiration) > Date.now()) {
      const token = activationToken(secret, order.id, previousExpiration)
      if (sha256Hex(token) === order.metadata.tg_activation_token_hash) return { token }
    }
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString()
    const token = activationToken(secret, order.id, expiresAt)
    await trx.raw(`UPDATE "order" SET metadata = COALESCE(metadata, '{}'::jsonb) || ?::jsonb WHERE id = ?`, [
      JSON.stringify({ tg_activation_token_hash: sha256Hex(token), tg_activation_expires_at: expiresAt }), order.id,
    ])
    return { token }
  })
  return result ? res.json(result) : res.status(404).json(notFound)
}
