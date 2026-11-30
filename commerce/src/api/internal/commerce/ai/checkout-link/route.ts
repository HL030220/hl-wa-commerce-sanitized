import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createCartWorkflow } from "@medusajs/medusa/core-flows"
import { createHmac } from "node:crypto"
import { generateSecret, sha256Hex } from "../../../../../lib/cart-ownership"

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  const body = req.body as Record<string, unknown> | undefined
  if (!body || typeof body.variant_id !== "string" || !/^variant_[A-Za-z0-9]+$/.test(body.variant_id) || !Number.isInteger(body.quantity) || Number(body.quantity) < 1 || Number(body.quantity) > 100 || (body.request_id !== undefined && (typeof body.request_id !== "string" || body.request_id.length > 128))) return res.status(400).json({ message: "Invalid request" })
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: regions } = await query.graph({ entity: "region", fields: ["id"], filters: { currency_code: "myr" } })
  if (regions.length !== 1) return res.status(503).json({ message: "Region unavailable" })
  const internalSecret = process.env.COMMERCE_INTERNAL_TOKEN
  if (typeof body.request_id === "string" && (!internalSecret || !body.request_id.length)) return res.status(400).json({ message: "Invalid request" })
  // 请求标识确定令牌，服务端只保存摘要，重试不会延长首次有效期。
  const generated = typeof body.request_id === "string"
    ? (() => { const secret = createHmac("sha256", internalSecret!).update(JSON.stringify(["checkout-link", body.request_id, body.variant_id, body.quantity])).digest("base64url"); return { secret, hash: sha256Hex(secret) } })()
    : generateSecret()
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const available = await db.transaction(async trx => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [generated.hash])
    const { rows } = await trx.raw(`SELECT id, completed_at, metadata FROM cart WHERE (metadata->>'claim_token_hash' = ? OR metadata->>'claim_consumed_hash' = ?) AND deleted_at IS NULL`, [generated.hash, generated.hash])
    if (rows.length) return rows.length === 1 && rows[0].completed_at == null && !rows[0].metadata?.claim_consumed_hash && typeof rows[0].metadata?.claim_expires_at === "string" && Date.parse(rows[0].metadata.claim_expires_at) > Date.now()
    await createCartWorkflow(req.scope).run({ input: { region_id: regions[0].id, items: [{ variant_id: body.variant_id as string, quantity: Number(body.quantity) }], metadata: { claim_token_hash: generated.hash, claim_expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() } } })
    return true
  })
  if (!available) return res.status(409).json({ message: "Checkout link expired" })
  return res.json({ path: `/cart/claim?token=${generated.secret}` })
}
