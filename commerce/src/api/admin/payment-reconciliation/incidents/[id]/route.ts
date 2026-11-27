import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { getStripeIncidentDetail, type ReconcileQueryRunner } from "../../../../../lib/stripe-reconciliation"
import { requireAdminActor, sendReconcileRouteError } from "../../../../../lib/stripe-reconciliation-http"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  if (!requireAdminActor(req, res)) return
  try {
    const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as ReconcileQueryRunner
    const detail = await getStripeIncidentDetail(db, String(req.params?.id || ""))
    res.status(200).json(detail)
  } catch (error) {
    sendReconcileRouteError(res, error)
  }
}
