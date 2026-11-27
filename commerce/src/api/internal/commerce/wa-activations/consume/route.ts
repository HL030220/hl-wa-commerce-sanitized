import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { z } from "@medusajs/framework/zod"
import { ctwaClickPattern, ctwaSourcePattern } from "../../../../../lib/ads-attribution"
import { publishOrderAds } from "../../../../../lib/ads-webhook"
import { activationStatus, activationTokenPattern, hashToken, isActivationEligible, isE164, updateActivation, verifyActivation, type ActivationOrder } from "../../../../../lib/wa-activation"

const consumeSchema = z.object({
  token: z.string().regex(activationTokenPattern),
  senderE164: z.string().refine(isE164),
  referral: z.object({ ctwa_clid: z.string().regex(ctwaClickPattern), source_id: z.string().regex(ctwaSourcePattern) }).strict().optional(),
}).strict()

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const parsed = consumeSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ message: "Invalid request" })
  const { token, senderE164, referral } = parsed.data
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const outcome = await db.transaction(async trx => {
    const { rows }: { rows: ActivationOrder[] } = await trx.raw(`SELECT o.id, o.display_id, o.metadata, oc.cart_id
      FROM order_cart oc JOIN "order" o ON o.id = oc.order_id
      WHERE o.metadata->>'wa_activation_token_hash' = ? AND oc.deleted_at IS NULL AND o.deleted_at IS NULL
      FOR UPDATE OF o`, [hashToken(token)])
    const order = rows[0]
    const invalid = { result: "invalid" }
    if (rows.length !== 1 || !isActivationEligible(order.cart_id, order.metadata)) return invalid
    const { metadata, id: orderId, display_id: orderNumber } = order
    const { state } = activationStatus(order)
    if (state === "verified") {
      return metadata.wa_verified_e164 === senderE164 ? { result: "already_verified", orderId, orderNumber } : invalid
    }
    if (state === "expired") return { result: "expired" }
    if (state === "mismatch_pending") {
      return metadata.wa_pending_sender_e164 === senderE164 ? { result: "mismatch_pending", orderNumber } : invalid
    }
    if (state !== "pending") return invalid
    if (metadata.checkout_phone_e164 === senderE164) {
      await verifyActivation(trx, order, senderE164, referral)
      return { result: "verified", orderId, orderNumber }
    }
    await updateActivation(trx, orderId, {
      wa_binding_state: "mismatch_pending", wa_pending_sender_e164: senderE164,
      ...(referral && process.env.ADS_WEBHOOK_URL?.trim() ? { wa_pending_ctwa_referral: referral } : {}),
    })
    return { result: "mismatch_pending", orderNumber }
  })
  if (outcome.result === "verified" && "orderId" in outcome && outcome.orderId) {
    publishOrderAds(req.scope, outcome.orderId, true)
  }
  return res.json(outcome)
}
