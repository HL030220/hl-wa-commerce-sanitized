import { completeCartWorkflow } from "@medusajs/medusa/core-flows"
import { MathBN, MedusaError } from "@medusajs/framework/utils"
import { forbiddenCartPreCompleteMetadataKeys } from "../../lib/cart-ownership"
import { validSignature } from "../../lib/checkout"
import { paymentConfig, STRIPE_PROVIDER } from "../../lib/payment-config"
import { REFUND_LOCK_METADATA_KEY } from "../../lib/stripe-reconciliation"

completeCartWorkflow.hooks.validate(async ({ cart }) => {
  // 已完成购物车的幂等重试沿用已有订单。
  if (cart.completed_at) return
  const metadata = cart.metadata || {}
  if (forbiddenCartPreCompleteMetadataKeys.some(key => Object.hasOwn(metadata, key))) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "Cart contains reserved activation metadata")
  }
  // 对账任务已对该购物车的付款发起退款，延迟重投的回调或浏览器重试不得再建单。
  if (Object.hasOwn(metadata, REFUND_LOCK_METADATA_KEY)) {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "Cart payment has been refunded by reconciliation")
  }
  const phone = metadata.checkout_phone_e164
  const optIn = metadata.whatsapp_opt_in
  if (typeof phone !== "string" || typeof optIn !== "boolean" || cart.shipping_address?.phone !== phone || cart.billing_address?.phone !== phone || cart.shipping_address?.country_code !== "my" || !validSignature(cart.id, phone, optIn, metadata.checkout_signature)) throw new MedusaError(MedusaError.Types.INVALID_DATA, "Checkout details are missing or invalid")
  if (paymentConfig().mode === "stripe" && MathBN.gt(cart.total, 0)) {
    const sessions = cart.payment_collection?.payment_sessions
    const session = sessions?.[0]
    if (sessions?.length !== 1 || session?.provider_id !== STRIPE_PROVIDER ||
        session.currency_code !== cart.currency_code || !MathBN.eq(session.amount, cart.total)) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Payment session does not match cart")
    }
  }
})
