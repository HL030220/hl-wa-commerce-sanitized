import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { MedusaError } from "@medusajs/framework/utils"
import { z } from "@medusajs/framework/zod"
import { updateCartWorkflow } from "@medusajs/medusa/core-flows"
import { parsePhoneNumberFromString } from "libphonenumber-js"
import { sanitizeAdsAttribution } from "../../../../../lib/ads-attribution"
import { checkoutSignature } from "../../../../../lib/checkout"

const nonempty = z.string().trim().min(1)
const addressSchema = z.object({
  first_name: nonempty,
  last_name: nonempty,
  address_1: nonempty,
  address_2: z.string().trim().optional(),
  city: nonempty,
  province: z.string().trim().optional(),
  postal_code: nonempty,
  country_code: z.literal("my"),
  phone: nonempty,
}).strict()
const checkoutSchema = z.object({
  email: z.string().trim().email(),
  shipping_address: addressSchema,
  whatsapp_opt_in: z.boolean(),
}).strict()
const checkoutWithAttributionSchema = checkoutSchema.extend({ attribution: z.unknown().optional() })

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const adsEnabled = Boolean(process.env.ADS_WEBHOOK_URL?.trim())
  const parsed = (adsEnabled ? checkoutWithAttributionSchema : checkoutSchema).safeParse(req.body)
  if (!parsed.success) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "Invalid checkout details")
  }
  const { email, shipping_address, whatsapp_opt_in } = parsed.data
  const attribution = sanitizeAdsAttribution("attribution" in parsed.data ? parsed.data.attribution : undefined)
  delete attribution.ctwa_clid
  delete attribution.source_id
  const number = parsePhoneNumberFromString(shipping_address.phone, { defaultCountry: "MY", extract: false })
  if (!number?.isValid() || number.ext) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "Invalid phone number")
  }
  const phone = number.number
  const address = { ...shipping_address, phone }
  await updateCartWorkflow(req.scope).run({
    input: {
      id: req.params.id,
      email,
      shipping_address: address,
      billing_address: address,
      metadata: {
        checkout_phone_e164: phone,
        whatsapp_opt_in,
        checkout_signature: checkoutSignature(req.params.id, phone, whatsapp_opt_in),
        ...(adsEnabled ? { attribution } : {}),
      },
    },
  })
  res.setHeader("Cache-Control", "no-store")
  res.status(200).json({ cart: { id: req.params.id } })
}
