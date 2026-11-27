/// <reference path="../types/qrcode.d.ts" />
import { createHash, randomBytes } from "node:crypto"
import { parsePhoneNumberFromString } from "libphonenumber-js"
import { toDataURL } from "qrcode"
import { sanitizeAdsAttribution, sanitizeCtwaReferral } from "./ads-attribution"
import { validSignature } from "./checkout"

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
export const activationTokenPattern = /^[0-9A-HJKMNP-TV-Z]{16}$/
export const activationKeys = [
  "wa_binding_state", "wa_activation_token_hash", "wa_activation_expires_at",
  "wa_pending_sender_e164", "wa_pending_ctwa_referral", "wa_verified_e164", "wa_verified_at",
] as const

type Metadata = Record<string, unknown>
export type ActivationOrder = { id: string; display_id: number; cart_id: string; metadata: Metadata }
interface ActivationQuery {
  raw(sql: string, bindings: string[]): Promise<{ rows: ActivationOrder[] }>
}

export function generateToken() {
  const bytes = randomBytes(10)
  let token = ""
  for (let index = 0; index < bytes.length; index += 5) {
    const block = bytes.readUIntBE(index, 5)
    for (let shift = 35; shift >= 0; shift -= 5) {
      token += alphabet[Math.floor(block / 2 ** shift) & 31]
    }
  }
  const display = token.replace(/(.{4})(?=.)/g, "$1-")
  return { token, display, hash: hashToken(token) }
}

export function parseToken(text: string) {
  const match = /(?:^|[^0-9A-Z])([0-9A-HJKMNP-TV-Z]{4})-?([0-9A-HJKMNP-TV-Z]{4})-?([0-9A-HJKMNP-TV-Z]{4})-?([0-9A-HJKMNP-TV-Z]{4})(?![0-9A-Z])/i.exec(text)
  return match?.slice(1).join("").toUpperCase()
}

export function hashToken(token: string) {
  return createHash("sha256").update(token.replace(/-/g, "").toUpperCase()).digest("hex")
}

function e164Phone(value: unknown) {
  if (typeof value !== "string" || !/^\+[1-9]\d{1,14}$/.test(value)) return undefined
  const phone = parsePhoneNumberFromString(value, { extract: false })
  return phone?.number === value && phone.isValid() ? phone : undefined
}

export function isE164(value: unknown): value is string {
  return e164Phone(value) !== undefined
}

export function maskE164(value: unknown) {
  const phone = e164Phone(value)
  if (!phone) return undefined
  return `+${phone.countryCallingCode} ••• ${phone.nationalNumber.slice(-4)}`
}

export function activationBusinessNumber() {
  const phone = process.env.WHATSAPP_BUSINESS_E164
  // Meta 的部分测试商家号码具有 E.164 格式，但不在公开号码分配计划中。
  return phone && /^\+[1-9]\d{6,14}$/.test(phone) ? phone : undefined
}

export function waLink(orderNumber: number, display: string) {
  const phone = activationBusinessNumber()
  if (!phone) throw new Error("WhatsApp activation is not configured")
  return `https://wa.me/${phone.slice(1)}?text=${encodeURIComponent(`Activate WhatsApp updates for order #${orderNumber}. Code: ${display}`)}`
}

export async function qrDataUrl(link: string): Promise<string> {
  return toDataURL(link, { width: 256 })
}

export async function loadOrderByCart(db: ActivationQuery, cartId: string, lock = false) {
  if (!/^cart_[A-Za-z0-9]{1,64}$/.test(cartId)) return undefined
  const { rows } = await db.raw(`SELECT o.id, o.display_id, o.metadata, oc.cart_id
    FROM order_cart oc JOIN "order" o ON o.id = oc.order_id
    WHERE oc.cart_id = ? AND oc.deleted_at IS NULL AND o.deleted_at IS NULL${lock ? " FOR UPDATE OF o" : ""}`, [cartId])
  return rows.length === 1 ? rows[0] : undefined
}

export function isActivationEligible(cartId: unknown, metadata: Metadata | null | undefined) {
  return typeof cartId === "string" && cartId.length > 0 && metadata?.whatsapp_opt_in === true &&
    isE164(metadata.checkout_phone_e164) && validSignature(cartId, metadata.checkout_phone_e164, true, metadata.checkout_signature)
}

export function activationStatus(order: ActivationOrder) {
  const { metadata } = order
  const { wa_binding_state: stored, wa_activation_expires_at: expires } = metadata
  let state = "none"
  if (stored === "verified") state = stored
  if (stored === "pending" || stored === "mismatch_pending") {
    if (stored === "pending" && !metadata.wa_activation_token_hash && expires === undefined) state = "pending"
    else state = typeof expires === "string" && Date.parse(expires) > Date.now() ? stored : "expired"
  }
  return {
    state, orderNumber: order.display_id,
    maskedCheckoutE164: maskE164(metadata.checkout_phone_e164),
    maskedSenderE164: state === "mismatch_pending" ? maskE164(metadata.wa_pending_sender_e164) : undefined,
    maskedVerifiedE164: state === "verified" ? maskE164(metadata.wa_verified_e164) : undefined,
  }
}

export async function updateActivation(db: ActivationQuery, orderId: string, values: Metadata, remove: Array<typeof activationKeys[number]> = []) {
  await db.raw(`UPDATE "order" SET metadata = (COALESCE(metadata, '{}'::jsonb) || ?::jsonb)${remove.map(() => " - ?::text").join("")} WHERE id = ?`,
    [JSON.stringify(values), ...remove, orderId])
}

export async function verifyActivation(db: ActivationQuery, order: ActivationOrder, senderE164: string, referral?: unknown) {
  const adsEnabled = Boolean(process.env.ADS_WEBHOOK_URL?.trim())
  const ctwa = adsEnabled ? sanitizeCtwaReferral(referral) : undefined
  const attribution = adsEnabled ? sanitizeAdsAttribution(order.metadata.attribution) : {}
  const hadCtwa = Boolean(attribution.ctwa_clid)
  delete attribution.ctwa_clid
  delete attribution.source_id
  await updateActivation(db, order.id, {
    wa_binding_state: "verified", wa_verified_e164: senderE164, wa_verified_at: new Date().toISOString(),
    ...(ctwa || hadCtwa ? { attribution: { ...attribution, ...ctwa } } : {}),
  }, ["wa_pending_sender_e164", "wa_pending_ctwa_referral"])
}
