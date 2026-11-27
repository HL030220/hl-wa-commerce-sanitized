import { createHash, createHmac } from "node:crypto"
import type { SubscriberArgs } from "@medusajs/framework"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { sanitizeAdsAttribution } from "./ads-attribution"
import { activationBusinessNumber } from "./wa-activation"

type Container = SubscriberArgs<{ id: string }>["container"]

async function sendAdsWebhook(container: Container, orderId: string, url: string, fromActivation: boolean) {
  const eventId = `order.placed:${orderId}`
  let status: number | undefined
  try {
    const order = await container.resolve(Modules.ORDER).retrieveOrder(orderId, {
      select: ["id", "display_id", "currency_code", "created_at", "metadata", "total"],
      relations: ["items"],
    })
    const total = Number(order.total)
    if (!Number.isFinite(total)) throw new Error("Invalid order total")
    const secret = process.env.ADS_WEBHOOK_SECRET?.trim()
    const { client_user_agent, ...attribution } = sanitizeAdsAttribution(order.metadata?.attribution)
    const verified = order.metadata?.wa_binding_state === "verified"
    if (!verified) {
      delete attribution.ctwa_clid
      delete attribution.source_id
    }
    const expectsActivation = order.metadata?.whatsapp_opt_in === true && activationBusinessNumber() &&
      process.env.WA_PROVIDER?.trim() !== "evolution"
    const ctwaStatus = attribution.ctwa_clid || expectsActivation ? verified ? "resolved" : "pending" : undefined
    if (fromActivation && ctwaStatus !== "resolved") return
    const phone = attribution.ctwa_clid ? order.metadata?.wa_verified_e164 : order.metadata?.checkout_phone_e164
    const digits = typeof phone === "string" ? phone.replace(/\D/g, "") : ""
    const body = JSON.stringify({
      schema_version: 1,
      event: "order.placed",
      event_id: eventId,
      timestamp: new Date(order.created_at).toISOString(),
      order: {
        id: order.id,
        display_id: order.display_id,
        currency_code: order.currency_code,
        total,
        items_count: (order.items ?? []).reduce((sum, item) => sum + Number(item.quantity), 0),
        attribution,
        ...(!attribution.ctwa_clid && client_user_agent ? { client_user_agent } : {}),
        ...(ctwaStatus ? { ctwa_status: ctwaStatus } : {}),
      },
      ...(digits ? { customer: { phone_sha256: createHash("sha256").update(digits).digest("hex") } } : {}),
    })
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (secret) {
      const timestamp = Math.floor(Date.now() / 1000)
      const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")
      headers["X-Ads-Webhook-Secret"] = secret
      headers["X-Ads-Signature"] = `t=${timestamp},v1=${signature}`
    }
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    })
    void response.body?.cancel().catch(() => {})
    if (!response.ok) {
      status = response.status
      throw new Error("Ads webhook rejected the event")
    }
  } catch (error) {
    const warning = JSON.stringify({
      message: "Ads webhook delivery failed",
      event: "order.placed",
      event_id: eventId,
      order_id: orderId,
      reason: status ? "http_error" : error instanceof Error && error.name === "TimeoutError" ? "timeout" : "delivery_error",
      status,
    })
    try {
      container.resolve(ContainerRegistrationKeys.LOGGER).warn(warning)
    } catch {
      console.warn(warning)
    }
  }
}

export function publishOrderAds(container: Container, orderId: string, fromActivation = false) {
  const url = process.env.ADS_WEBHOOK_URL?.trim()
  if (!url) return
  // Keep the conversion request outside the order event and activation response paths.
  void sendAdsWebhook(container, orderId, url, fromActivation)
}

