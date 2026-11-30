import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ORDER_ACTIVATION_SECRET_HEADER, verifySecretHash } from "../../../../../lib/cart-ownership"
import { activationBusinessNumber, activationStatus, generateToken, isActivationEligible, loadOrderByCart, qrDataUrl, updateActivation, waLink } from "../../../../../lib/wa-activation"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  const secretHeader = req.headers?.[ORDER_ACTIVATION_SECRET_HEADER]
  if (typeof secretHeader !== "string" || secretHeader.length < 16 || secretHeader.length > 256) {
    return res.status(404).json({ message: "Order not found" })
  }
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const order = await loadOrderByCart(db, req.params.id)
  if (!order || !verifySecretHash(secretHeader, order.metadata?.wa_browser_secret_hash)) {
    return res.status(404).json({ message: "Order not found" })
  }
  if (!isActivationEligible(order.cart_id, order.metadata)) return res.json({ state: "not_eligible" })
  if (!activationBusinessNumber()) return res.json({ state: "disabled" })
  return res.json(activationStatus(order))
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  const secretHeader = req.headers?.[ORDER_ACTIVATION_SECRET_HEADER]
  if (typeof secretHeader !== "string" || secretHeader.length < 16 || secretHeader.length > 256) {
    return res.status(404).json({ message: "Order not found" })
  }
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { status, body } = await db.transaction(async trx => {
    const order = await loadOrderByCart(trx, req.params.id, true)
    if (!order || !verifySecretHash(secretHeader, order.metadata?.wa_browser_secret_hash)) {
      return { status: 404, body: { message: "Order not found" } }
    }
    if (!isActivationEligible(order.cart_id, order.metadata)) return { status: 200, body: { state: "not_eligible" } }
    if (!activationBusinessNumber()) return { status: 200, body: { state: "disabled" } }
    const current = activationStatus(order)
    if (current.state === "verified" || current.state === "mismatch_pending") return { status: 200, body: current }
    const { display, hash } = generateToken()
    const link = waLink(order.display_id, display)
    const qr = await qrDataUrl(link)
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    await updateActivation(trx, order.id, {
      wa_binding_state: "pending", wa_activation_token_hash: hash, wa_activation_expires_at: expiresAt,
    }, ["wa_pending_sender_e164", "wa_pending_ctwa_referral"])
    return { status: 200, body: { state: "pending", orderNumber: order.display_id, code: display, waLink: link, qrDataUrl: qr, expiresAt } }
  })
  return res.status(status).json(body)
}
