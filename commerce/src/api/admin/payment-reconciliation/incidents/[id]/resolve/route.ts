import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { adminResolveIncident } from "../../../../../../lib/stripe-reconciliation"
import {
  readIdempotencyKey,
  requireAdminActor,
  sendReconcileRouteError,
} from "../../../../../../lib/stripe-reconciliation-http"

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const actorId = requireAdminActor(req, res)
  if (!actorId) return
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as {
      outcome?: unknown
      reference?: unknown
      reason?: unknown
      orderId?: unknown
      refundId?: unknown
    }
    const result = await adminResolveIncident({
      container: req.scope,
      incidentId: String(req.params?.id || ""),
      actorId,
      idempotencyKey: readIdempotencyKey(req),
      outcome: body.outcome as any,
      reference: typeof body.reference === "string" ? body.reference : "",
      reason: typeof body.reason === "string" ? body.reason : "",
      orderId: typeof body.orderId === "string" ? body.orderId : undefined,
      refundId: typeof body.refundId === "string" ? body.refundId : undefined,
    })
    res.status(result.status).json(result.body)
  } catch (error) {
    sendReconcileRouteError(res, error)
  }
}
