import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { parsePhoneNumberFromString } from "libphonenumber-js"
import { getOrderDetailWorkflow } from "@medusajs/medusa/core-flows"
import { isActivationEligible } from "../../../../lib/wa-activation"

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const body: unknown = req.body
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 2 || !("orderNumber" in body) || !("senderE164" in body)) {
    return res.status(400).json({ message: "Invalid lookup request" })
  }
  const { orderNumber, senderE164 } = body as Record<string, unknown>
  if (typeof orderNumber !== "string" || !/^[1-9]\d{0,9}$/.test(orderNumber) || Number(orderNumber) > 2147483647 || typeof senderE164 !== "string") {
    return res.status(400).json({ message: "Invalid lookup request" })
  }
  const notFound = () => res.status(404).json({ message: "Order not found" })
  const parsed = parsePhoneNumberFromString(senderE164)
  if (!parsed?.isValid() || parsed.number !== senderE164) return notFound()

  // 号码与订单号在同一参数化查询中匹配，购物车及固化签名用于排除非商城订单。
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const result = await db.raw(`SELECT o.id, o.display_id, o.status, o.metadata, oc.cart_id
    FROM "order" o
    LEFT JOIN order_cart oc ON oc.order_id = o.id AND oc.deleted_at IS NULL
    WHERE o.display_id = ? AND o.metadata->>'wa_binding_state' = 'verified'
      AND o.metadata->>'wa_verified_e164' = ? AND o.deleted_at IS NULL`, [Number(orderNumber), senderE164])
  if (result.rows.length !== 1) return notFound()
  const row = result.rows[0]
  const metadata = row.metadata || {}
  if (!isActivationEligible(row.cart_id, metadata)) return notFound()
  let fulfillmentStatus: string | null = null
  try {
    // 归属核验后复用 HL 后台的订单详情工作流计算物流状态。
    const { result: detail } = await getOrderDetailWorkflow(req.scope).run({
      input: { order_id: row.id, fields: ["id", "status", "*items", "*items.detail"] },
    })
    const allowed = ["not_fulfilled", "partially_fulfilled", "fulfilled", "partially_shipped", "shipped", "delivered", "partially_delivered", "canceled"]
    if (typeof detail.fulfillment_status === "string" && allowed.includes(detail.fulfillment_status)) fulfillmentStatus = detail.fulfillment_status
  } catch {
    // 状态不可确定时保留空值，不影响已验证的订单状态。
  }
  return res.json({ orderNumber: String(row.display_id), orderStatus: row.status, fulfillmentStatus })
}
