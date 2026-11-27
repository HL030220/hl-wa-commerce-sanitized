import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { listStripeIncidents, type ReconcileQueryRunner } from "../../../../lib/stripe-reconciliation"
import { requireAdminActor, sendReconcileRouteError } from "../../../../lib/stripe-reconciliation-http"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  if (!requireAdminActor(req, res)) return
  try {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as ReconcileQueryRunner
    const query = req.query ?? {}
    const rawLimit = query.limit !== undefined ? Number(query.limit) : undefined
    const rawOffset = query.offset !== undefined ? Number(query.offset) : undefined
    if (
      (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100)) ||
      (rawOffset !== undefined && (!Number.isInteger(rawOffset) || rawOffset < 0))
    ) {
      res.status(400).json({ message: "Invalid pagination parameters" })
      return
    }
    const result = await listStripeIncidents(db, {
      status: typeof query.status === "string" ? query.status : undefined,
      paymentIntentId: typeof query.paymentIntentId === "string" ? query.paymentIntentId : undefined,
      cartId: typeof query.cartId === "string" ? query.cartId : undefined,
      limit: rawLimit,
      offset: rawOffset,
    })
    res.status(200).json(result)
  } catch (error) {
    sendReconcileRouteError(res, error)
  }
}
