import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { notifyWhatsApp } from "../lib/whatsapp-notify"

export default async function orderPlaced({ event }: SubscriberArgs<{ id: string }>) {
  await notifyWhatsApp(event.data.id)
}

export const config: SubscriberConfig = { event: "order.placed" }
