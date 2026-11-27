export const STRIPE_PROVIDER = "pp_stripe_stripe"
export const DEMO_PROVIDER = "pp_system_default"

export function paymentConfig() {
  const mode = process.env.CHECKOUT_PAYMENT_MODE || "demo"
  if (mode === "demo") return { mode } as const
  if (mode !== "stripe") throw new Error("Invalid CHECKOUT_PAYMENT_MODE")

  const apiKey = process.env.STRIPE_API_KEY?.trim()
  const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY?.trim()
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim()
  const test = apiKey?.startsWith("sk_test_")
  if ((!test && !apiKey?.startsWith("sk_live_")) ||
      !publishableKey?.startsWith(test ? "pk_test_" : "pk_live_") ||
      !webhookSecret?.startsWith("whsec_") || !apiKey) {
    throw new Error("Stripe checkout requires matching Stripe API and publishable keys and a webhook signing secret")
  }
  return { mode, apiKey, publishableKey, webhookSecret, test: Boolean(test) } as const
}
