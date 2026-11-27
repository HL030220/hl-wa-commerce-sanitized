import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { z } from "@medusajs/framework/zod"
import { publishOrderAds } from "../../../../../../lib/ads-webhook"
import { ORDER_ACTIVATION_SECRET_HEADER, verifySecretHash } from "../../../../../../lib/cart-ownership"
import { activationStatus, isActivationEligible, isE164, loadOrderByCart, maskE164, updateActivation, verifyActivation } from "../../../../../../lib/wa-activation"
import { notifyWhatsApp } from "../../../../../../lib/whatsapp-notify"

const confirmationSchema = z.object({ accept: z.boolean() }).strict()

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  const secretHeader = req.headers?.[ORDER_ACTIVATION_SECRET_HEADER]
  if (typeof secretHeader !== "string" || secretHeader.length < 16 || secretHeader.length > 256) {
    return res.status(404).json({ message: "Order not found" })
  }
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { status, body, notifyOrderId } = await db.transaction(async trx => {
    const order = await loadOrderByCart(trx, req.params.id, true)
    if (!order || !verifySecretHash(secretHeader, order.metadata?.wa_browser_secret_hash)) {
      return { status: 404, body: { message: "Order not found" } }
    }
    const parsed = confirmationSchema.safeParse(req.body)
    if (!parsed.success) return { status: 400, body: { message: "Invalid request" } }
    if (!isActivationEligible(order.cart_id, order.metadata)) return { status: 200, body: { state: "not_eligible" } }
    const current = activationStatus(order)
    const sender = order.metadata.wa_pending_sender_e164
    if (current.state !== "mismatch_pending" || !isE164(sender)) {
      return { status: 409, body: { message: "Activation cannot be confirmed" } }
    }
    const details = { orderNumber: current.orderNumber, maskedCheckoutE164: current.maskedCheckoutE164 }
    if (parsed.data.accept) {
      await verifyActivation(trx, order, sender, order.metadata.wa_pending_ctwa_referral)
      return { status: 200, body: { ...details, state: "verified", maskedVerifiedE164: maskE164(sender) }, notifyOrderId: order.id }
    }
    await updateActivation(trx, order.id, { wa_binding_state: "pending" },
      ["wa_activation_token_hash", "wa_activation_expires_at", "wa_pending_sender_e164", "wa_pending_ctwa_referral"])
    return { status: 200, body: { ...details, state: "pending" } }
  })
  if (notifyOrderId) {
    publishOrderAds(req.scope, notifyOrderId, true)
    await notifyWhatsApp(notifyOrderId).catch(() => undefined)
  }
  return res.status(status).json(body)
}
