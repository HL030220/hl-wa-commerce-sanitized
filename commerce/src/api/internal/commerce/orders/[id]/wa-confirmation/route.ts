import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { isActivationEligible, isE164 } from "../../../../../../lib/wa-activation"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const result = await db.raw(`SELECT o.display_id, o.metadata, oc.cart_id
    FROM "order" o
    LEFT JOIN order_cart oc ON oc.order_id = o.id AND oc.deleted_at IS NULL
    WHERE o.id = ? AND o.deleted_at IS NULL`, [req.params.id])
  if (!result.rows.length) return res.status(404).json({ message: "Order not found" })
  const row = result.rows[0]
  const metadata = row.metadata || {}
  const phone = metadata.wa_verified_e164
  const eligible = result.rows.length === 1 && metadata.wa_binding_state === "verified" && isE164(phone) &&
    isActivationEligible(row.cart_id, metadata)
  if (!eligible) return res.json({ eligible: false })
  return res.json({ eligible: true, orderNumber: String(row.display_id), recipientE164: phone })
}
