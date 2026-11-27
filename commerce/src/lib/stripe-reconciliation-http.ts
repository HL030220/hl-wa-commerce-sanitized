import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { MedusaError } from "@medusajs/framework/utils"
import { sanitizeErrorMessage } from "./stripe-reconciliation"

// 统一提取已认证后台操作员 ID 并设置禁止缓存响应头
export function requireAdminActor(req: MedusaRequest, res: MedusaResponse): string | null {
  res.setHeader?.("Cache-Control", "no-store")
  const actorId = (req as any).auth_context?.actor_id
  if (typeof actorId !== "string" || !actorId.trim()) {
    res.status(401).json({ message: "Unauthorized" })
    return null
  }
  return actorId.trim()
}

export function readIdempotencyKey(req: MedusaRequest): string {
  const raw = req.headers?.["idempotency-key"]
  if (Array.isArray(raw)) return String(raw[0] || "").trim()
  return typeof raw === "string" ? raw.trim() : ""
}

export function sendReconcileRouteError(res: MedusaResponse, error: unknown): void {
  res.setHeader?.("Cache-Control", "no-store")
  if (MedusaError.isMedusaError(error as any)) {
    const commerceError = error as MedusaError
    switch (commerceError.type) {
      case MedusaError.Types.INVALID_DATA:
      case MedusaError.Types.INVALID_ARGUMENT:
        res.status(400).json({ message: commerceError.message })
        return
      case MedusaError.Types.UNAUTHORIZED:
        res.status(401).json({ message: commerceError.message })
        return
      case MedusaError.Types.NOT_ALLOWED:
        res.status(403).json({ message: commerceError.message })
        return
      case MedusaError.Types.NOT_FOUND:
        res.status(404).json({ message: commerceError.message })
        return
      case MedusaError.Types.CONFLICT:
      case MedusaError.Types.DUPLICATE_ERROR:
        res.status(409).json({ message: commerceError.message })
        return
      default:
        break
    }
  }
  res.status(503).json({ message: sanitizeErrorMessage(error) })
}
