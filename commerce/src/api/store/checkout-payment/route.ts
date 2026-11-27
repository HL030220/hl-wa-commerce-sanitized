import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { DEMO_PROVIDER, paymentConfig, STRIPE_PROVIDER } from "../../../lib/payment-config"

export function GET(_req: MedusaRequest, res: MedusaResponse) {
  const config = paymentConfig()
  res.setHeader("Cache-Control", "no-store")
  res.json(config.mode === "stripe"
    ? { mode: config.mode, provider: STRIPE_PROVIDER, publishableKey: config.publishableKey, test: config.test }
    : { mode: config.mode, provider: DEMO_PROVIDER })
}
