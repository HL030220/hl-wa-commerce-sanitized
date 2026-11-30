import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { sha256Hex } from "../../../../../lib/cart-ownership"

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  const body = req.body as Record<string, unknown> | undefined
  if (!body || typeof body.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.token) || typeof body.cartSecretHash !== "string" || !/^[a-f0-9]{64}$/.test(body.cartSecretHash)) return res.status(400).json({ message: "Invalid request" })
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  // 单条条件更新同时消耗令牌，避免并发认领或覆盖已有购物车密钥。
  const { rows } = await db.raw(`UPDATE cart SET metadata = (metadata - 'claim_token_hash' - 'claim_expires_at') || ?::jsonb
    WHERE metadata->>'claim_token_hash' = ? AND metadata->>'claim_expires_at' > ?
      AND metadata->>'cart_secret_hash' IS NULL AND completed_at IS NULL AND deleted_at IS NULL RETURNING id`,
    [JSON.stringify({ cart_secret_hash: body.cartSecretHash, claim_consumed_hash: sha256Hex(body.token) }), sha256Hex(body.token), new Date().toISOString()])
  if (rows.length !== 1) return res.status(404).json({ message: "Claim not found" })
  return res.json({ cartId: rows[0].id })
}
