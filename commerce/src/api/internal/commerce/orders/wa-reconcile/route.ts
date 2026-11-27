import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

function timestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value)) return false
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19)
}

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const { from, before, cursorCreatedAt, cursorOrderId, limit: rawLimit } = req.query
  const limit = rawLimit === undefined ? 100 : Number(rawLimit)
  if (!timestamp(from) || !timestamp(before) || from.replace("Z", "").split(".")[0] + "." + (from.split(".")[1]?.replace("Z", "") || "").padEnd(6, "0") >= before.replace("Z", "").split(".")[0] + "." + (before.split(".")[1]?.replace("Z", "") || "").padEnd(6, "0") ||
      (cursorCreatedAt === undefined) !== (cursorOrderId === undefined) ||
      (cursorCreatedAt !== undefined && (!timestamp(cursorCreatedAt) || typeof cursorOrderId !== "string" || !cursorOrderId || cursorOrderId.length > 255)) ||
      (rawLimit !== undefined && (typeof rawLimit !== "string" || !/^\d+$/.test(rawLimit))) || !Number.isInteger(limit) || limit < 1 || limit > 500) {
    return res.status(400).json({ message: "Invalid reconciliation query" })
  }
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const cursor = cursorCreatedAt !== undefined ? "AND (verified_at, id) > (?::timestamptz, ?)" : ""
  const pattern = String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$`
  const params = cursorCreatedAt !== undefined ? [pattern, from, before, cursorCreatedAt as string, cursorOrderId as string, limit] : [pattern, from, before, limit]
  // 直接由 PostgreSQL 格式化微秒，避免 JavaScript Date 截断游标。
  const result = await db.raw(`SELECT id, to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS verified_at
    FROM (
      SELECT o.id, CASE WHEN o.metadata->>'wa_verified_at' ~ ?
        AND pg_input_is_valid(o.metadata->>'wa_verified_at', 'timestamp with time zone')
        THEN (o.metadata->>'wa_verified_at')::timestamptz END AS verified_at
      FROM "order" o
      WHERE o.deleted_at IS NULL AND o.metadata->'whatsapp_opt_in' = 'true'::jsonb
        AND o.metadata->>'wa_binding_state' = 'verified'
        AND EXISTS (SELECT 1 FROM order_cart oc WHERE oc.order_id = o.id AND oc.deleted_at IS NULL)
    ) eligible_orders
    WHERE verified_at >= ?::timestamptz AND verified_at < ?::timestamptz
      ${cursor}
    ORDER BY eligible_orders.verified_at ASC, id ASC LIMIT ?`, params)
  return res.json({ orders: result.rows.map((row: { id: string; verified_at: string }) => ({ orderId: row.id, createdAt: row.verified_at })) })
}

