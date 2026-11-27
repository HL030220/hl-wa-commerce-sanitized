import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { runStripePaymentReconciliation } from "../../../../lib/stripe-reconciliation"
import { requireAdminActor, sendReconcileRouteError } from "../../../../lib/stripe-reconciliation-http"

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  if (!requireAdminActor(req, res)) return
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as {
      paymentIntentId?: unknown
      cartId?: unknown
      lookbackSeconds?: unknown
      graceSeconds?: unknown
    }
    const lookbackSeconds =
      body.lookbackSeconds !== undefined ? Number(body.lookbackSeconds) : undefined
    const graceSeconds =
      body.graceSeconds !== undefined ? Number(body.graceSeconds) : 0

    if (
      (lookbackSeconds !== undefined &&
        (!Number.isInteger(lookbackSeconds) || lookbackSeconds < 60 || lookbackSeconds > 2_592_000)) ||
      !Number.isInteger(graceSeconds) ||
      graceSeconds < 0 ||
      graceSeconds > 3_600
    ) {
      res.status(400).json({ message: "Invalid reconciliation window parameters" })
      return
    }

    const summary = await runStripePaymentReconciliation(req.scope, {
      source: "admin_manual_scan",
      paymentIntentId: typeof body.paymentIntentId === "string" ? body.paymentIntentId.trim() : undefined,
      cartId: typeof body.cartId === "string" ? body.cartId.trim() : undefined,
      lookbackSeconds,
      graceSeconds,
    })
    res.status(200).json(summary)
  } catch (error) {
    sendReconcileRouteError(res, error)
  }
}
