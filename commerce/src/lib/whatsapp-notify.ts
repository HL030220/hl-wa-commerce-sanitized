export async function notifyWhatsApp(orderId: string) {
  const url = process.env.WHATSAPP_INTERNAL_URL
  const token = process.env.WA_INTERNAL_TOKEN
  // 商城可以独立运行。只配置一项时显式报错，便于发现配置遗漏。
  if (!url && !token) return
  if (!url || !token) throw new Error("WhatsApp internal service configuration is missing")
  if (!orderId) throw new Error("Order ID is missing")
  const response = await fetch(`${url.replace(/\/+$/, "")}/internal/order-confirmations`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ orderId }),
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  })
  if (response.status !== 200 && response.status !== 202) throw new Error(`Order confirmation enqueue failed: ${response.status}`)
}
