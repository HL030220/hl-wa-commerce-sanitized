import { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules, ProductStatus } from "@medusajs/framework/utils"
import { createWorkflow, transform, WorkflowResponse } from "@medusajs/framework/workflows-sdk"
import { createApiKeysWorkflow, createInventoryLevelsWorkflow, createProductsWorkflow, createRegionsWorkflow, createSalesChannelsWorkflow, createShippingOptionsWorkflow, createShippingProfilesWorkflow, createStockLocationsWorkflow, createTaxRegionsWorkflow, linkSalesChannelsToApiKeyWorkflow, linkSalesChannelsToStockLocationWorkflow, updateStoresStep, updateStoresWorkflow } from "@medusajs/medusa/core-flows"
import { writeFile } from "node:fs/promises"
import { updateRegionsWorkflow } from "@medusajs/medusa/core-flows"
import { DEMO_PROVIDER, paymentConfig, STRIPE_PROVIDER } from "../lib/payment-config"
import { ensureStripeReconciliationSchema, type ReconcileQueryRunner } from "../lib/stripe-reconciliation"

const currencies = createWorkflow("seed-myr-currencies", (input: { store_id: string }) => {
  const data = transform({ input }, ({ input }) => ({ selector: { id: input.store_id }, update: { supported_currencies: [{ currency_code: "myr", is_default: true }] } }))
  return new WorkflowResponse(updateStoresStep(data))
})

export default async function seed({ container }: ExecArgs) {
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as ReconcileQueryRunner
  await ensureStripeReconciliationSchema(db)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const fulfillment = container.resolve(Modules.FULFILLMENT)
  const storeService = container.resolve(Modules.STORE)
  const channelService = container.resolve(Modules.SALES_CHANNEL)
  const [store] = await storeService.listStores()
  let [channel] = await channelService.listSalesChannels({ name: "Default Sales Channel" })
  if (!channel) [channel] = (await createSalesChannelsWorkflow(container).run({ input: { salesChannelsData: [{ name: "Default Sales Channel" }] } })).result
  await currencies(container).run({ input: { store_id: store.id } })
  await updateStoresWorkflow(container).run({
    input: {
      selector: { id: store.id },
      update: {
        default_sales_channel_id: channel.id,
        ...(store.name === "Medusa Store" ? { name: "HL" } : {}),
      },
    },
  })
  const paymentProvider = paymentConfig().mode === "stripe" ? STRIPE_PROVIDER : DEMO_PROVIDER
  const { data: regions } = await query.graph({ entity: "region", fields: ["id", "payment_providers.id"], filters: { name: "Malaysia" } })
  if (!regions.length) {
    await createRegionsWorkflow(container).run({ input: { regions: [{ name: "Malaysia", currency_code: "myr", countries: ["my"], payment_providers: [paymentProvider] }] } })
  } else {
    const [region] = regions
    const providers = region.payment_providers ?? []
    const next = providers.map((provider: { id: string }) => provider.id)
      .filter((id: string) => id !== DEMO_PROVIDER && id !== STRIPE_PROVIDER)
    next.push(paymentProvider)
    if (providers.length !== next.length || !providers.some((provider: { id: string }) => provider.id === paymentProvider)) {
      await updateRegionsWorkflow(container).run({ input: { selector: { id: region.id }, update: { payment_providers: next } } })
    }
  }
  const { data: taxRegions } = await query.graph({ entity: "tax_region", fields: ["id"], filters: { country_code: "my" } })
  if (!taxRegions.length) await createTaxRegionsWorkflow(container).run({ input: [{ country_code: "my", provider_id: "tp_system" }] })
  let { data: locations } = await query.graph({ entity: "stock_location", fields: ["id"], filters: { name: "Malaysia Warehouse" } })
  if (!locations.length) locations = (await createStockLocationsWorkflow(container).run({ input: { locations: [{ name: "Malaysia Warehouse", address: { city: "Kuala Lumpur", country_code: "MY", address_1: "Demo warehouse" } }] } })).result
  const location = locations[0]
  await updateStoresWorkflow(container).run({ input: { selector: { id: store.id }, update: { default_location_id: location.id } } })
  // 重复建立已有链接会报错，先检查图中的关联。
  const { data: stockLinks } = await query.graph({ entity: "stock_location", fields: ["id", "sales_channels.id", "fulfillment_providers.id", "fulfillment_sets.id"], filters: { id: location.id } })
  const stock = stockLinks[0] as any
  if (!stock.sales_channels?.some((x: any) => x.id === channel.id)) await linkSalesChannelsToStockLocationWorkflow(container).run({ input: { id: location.id, add: [channel.id] } })
  if (!stock.fulfillment_providers?.some((x: any) => x.id === "manual_manual")) await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" } })
  let [profile] = await fulfillment.listShippingProfiles({ type: "default" })
  if (!profile) [profile] = (await createShippingProfilesWorkflow(container).run({ input: { data: [{ name: "Default Shipping Profile", type: "default" }] } })).result
  let [set] = await fulfillment.listFulfillmentSets({ name: "Malaysia Warehouse delivery" }, { relations: ["service_zones"] })
  if (!set) set = await fulfillment.createFulfillmentSets({ name: "Malaysia Warehouse delivery", type: "shipping", service_zones: [{ name: "Malaysia", geo_zones: [{ country_code: "my", type: "country" }] }] })
  if (!stock.fulfillment_sets?.some((x: any) => x.id === set.id)) await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_set_id: set.id } })
  const options = await fulfillment.listShippingOptions({ name: "Standard Shipping" })
  if (!options.length) await createShippingOptionsWorkflow(container).run({ input: [{ name: "Standard Shipping", price_type: "flat", provider_id: "manual_manual", service_zone_id: set.service_zones[0].id, shipping_profile_id: profile.id, type: { label: "Standard", description: "Standard delivery", code: "standard" }, prices: [{ currency_code: "myr", amount: 8 }], rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "false", operator: "eq" }] }] })
  let { data: keys } = await query.graph({ entity: "api_key", fields: ["id", "token", "sales_channels.id"], filters: { title: "Demo Storefront", type: "publishable" } })
  if (!keys.length) keys = (await createApiKeysWorkflow(container).run({ input: { api_keys: [{ title: "Demo Storefront", type: "publishable", created_by: "" }] } })).result as any
  const key = keys[0] as any
  if (!key.sales_channels?.some((x: any) => x.id === channel.id)) await linkSalesChannelsToApiKeyWorkflow(container).run({ input: { id: key.id, add: [channel.id] } })
  if (process.env.STOREFRONT_KEY_FILE) await writeFile(process.env.STOREFRONT_KEY_FILE, key.token, "utf8")
  logger.info(`Publishable API key: ${key.token}`)
  for (const item of [{ handle: "demo-coffee", title: "Malaysian Coffee", price: 25 }, { handle: "demo-tea", title: "Local Tea", price: 18 }, { handle: "demo-mug", title: "Ceramic Mug", price: 35 }]) {
    const { data: existing } = await query.graph({ entity: "product", fields: ["id"], filters: { handle: item.handle } })
    if (!existing.length) await createProductsWorkflow(container).run({ input: { products: [{ title: item.title, handle: item.handle, status: ProductStatus.PUBLISHED, shipping_profile_id: profile.id, options: [{ title: "Size", values: ["Standard"] }], variants: [{ title: "Standard", sku: item.handle.toUpperCase(), options: { Size: "Standard" }, prices: [{ amount: item.price, currency_code: "myr" }] }], sales_channels: [{ id: channel.id }] }] } })
  }
  const { data: products } = await query.graph({ entity: "product", fields: ["variants.inventory_items.inventory_item_id"], filters: { handle: ["demo-coffee", "demo-tea", "demo-mug"] } })
  const itemIds = products.flatMap((p: any) => p.variants.flatMap((v: any) => v.inventory_items.map((i: any) => i.inventory_item_id)))
  const { data: levels } = await query.graph({ entity: "inventory_level", fields: ["inventory_item_id"], filters: { location_id: location.id } })
  const missing = itemIds.filter((id: string) => !levels.some((level: any) => level.inventory_item_id === id))
  if (missing.length) await createInventoryLevelsWorkflow(container).run({ input: { inventory_levels: missing.map((id: string) => ({ location_id: location.id, inventory_item_id: id, stocked_quantity: 100 })) } })
  logger.info("Demo seed complete")
}

