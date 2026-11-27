import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { publishOrderAds } from "../lib/ads-webhook"

export default function orderPlacedAds({ event, container }: SubscriberArgs<{ id: string }>) {
  publishOrderAds(container, event.data.id)
}

export const config: SubscriberConfig = {
  event: "order.placed",
  context: { subscriberId: "order-placed-ads" },
}
