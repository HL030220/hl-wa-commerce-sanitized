import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, QueryContext } from "@medusajs/framework/utils"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store")
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: regions } = await query.graph({ entity: "region", fields: ["id"], filters: { currency_code: "myr" } })
  if (regions.length !== 1) return res.status(503).json({ message: "Region unavailable" })
  const { data } = await query.graph({ entity: "product", fields: ["id", "handle", "title", "description", "status", "categories.handle", "variants.id", "variants.manage_inventory", "variants.allow_backorder", "variants.calculated_price.*", "variants.inventory_items.required_quantity", "variants.inventory_items.inventory.location_levels.stocked_quantity", "variants.inventory_items.inventory.location_levels.reserved_quantity"], filters: { status: "published" }, context: { variants: { calculated_price: QueryContext({ region_id: regions[0].id, currency_code: "myr" }) } } })
  const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase().slice(0, 120) : ""
  const category = typeof req.query.category === "string" ? req.query.category.toLowerCase() : ""
  const handle = typeof req.query.handle === "string" ? req.query.handle : ""
  const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20))
  const products: any[] = []
  for (const p of data as any[]) {
    if ((handle && p.handle !== handle) || (q && !`${p.title} ${p.description || ""} ${p.handle}`.toLowerCase().includes(q)) || (category && !p.categories?.some((c: any) => c.handle?.toLowerCase() === category))) continue
    for (const v of p.variants || []) {
      const inventory = (v.inventory_items || []).map((link: any) => Math.floor((link.inventory?.location_levels || []).reduce((sum: number, level: any) => sum + Math.max(0, Number(level.stocked_quantity || 0) - Number(level.reserved_quantity || 0)), 0) / Math.max(1, Number(link.required_quantity || 1))))
      const quantity = v.manage_inventory ? (inventory.length ? Math.min(...inventory) : 0) : null
      const price = v.calculated_price?.calculated_amount
      if (typeof price !== "number") continue
      products.push({ handle: p.handle, title: p.title, description: p.description || "", category: p.categories?.[0]?.handle || "", variant_id: v.id, price_myr: price, in_stock: !v.manage_inventory || v.allow_backorder || (quantity !== null && quantity > 0), inventory_quantity: quantity })
    }
  }
  return res.json({ products: products.slice(0, limit) })
}
