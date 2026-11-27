import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { adminRetryIncidentAction } from "../../../../../../lib/stripe-reconciliation"
import {
  readIdempotencyKey,
  requireAdminActor,
  sendReconcileRouteError,
} from "../../../../../../lib/stripe-reconciliation-http"

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const actorId = requireAdminActor(req, res)
  if (!actorId) return
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as { reason?: unknown }
    const result = await adminRetryIncidentAction({
      container: req.scope,
      incidentId: String(req.params?.id || ""),
      mode: "retry_refund",
      actorId,
      idempotencyKey: readIdempotencyKey(req),
      reason: typeof body.reason === "string" ? body.reason : "",
    })
    res.status(result.status).json(result.body)
  } catch (error) {
    sendReconcileRouteError(res, error)
  }
}
