import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { sha256Hex } from "../../../../../lib/cart-ownership"

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  const b = req.body as Record<string, unknown> | undefined
  if (!b || typeof b.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(b.token) || (b.requestId !== undefined && (typeof b.requestId !== "string" || !/^[a-f0-9]{64}$/.test(b.requestId))) || typeof b.accountId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(b.accountId) || typeof b.address !== "string" || !/^tg:-?[0-9]{1,20}$/.test(b.address)) return res.status(400).json({ message: "Invalid request" })
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const tokenHash = sha256Hex(b.token)
  const replay = typeof b.requestId === "string" ? { tg_activation_replay_hash: tokenHash, tg_activation_request_id: b.requestId } : {}
  // 单条更新将令牌消费与绑定原子提交；相同事件可恢复结果，其他事件不能复用。
  const { rows } = await db.raw(`UPDATE "order" SET metadata = CASE WHEN metadata->>'tg_activation_token_hash' = ? THEN (metadata - 'tg_activation_token_hash' - 'tg_activation_expires_at') || ?::jsonb ELSE metadata END
    WHERE deleted_at IS NULL AND (
      (metadata->>'tg_activation_token_hash' = ? AND metadata->>'tg_activation_expires_at' > ?)
      OR (metadata->>'tg_activation_replay_hash' = ? AND metadata->>'tg_activation_request_id' = ?
        AND metadata->>'tg_account_id' = ? AND metadata->>'tg_address' = ?)
    ) RETURNING display_id`,
    [tokenHash, JSON.stringify({ tg_account_id: b.accountId, tg_address: b.address, tg_verified_at: new Date().toISOString(), ...replay }), tokenHash, new Date().toISOString(), tokenHash, b.requestId || "", b.accountId, b.address])
  if (rows.length !== 1) return res.status(404).json({ message: "Activation not found" })
  return res.json({ orderNumber: String(rows[0].display_id) })
}
