import { createHmac, timingSafeEqual } from "node:crypto"
import { MedusaError } from "@medusajs/framework/utils"

export function checkoutSignature(id: string, phone: string, optIn: boolean): string {
  const secret = process.env.CHECKOUT_SIGNING_SECRET
  if (!secret || secret.length < 32) throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "CHECKOUT_SIGNING_SECRET must contain at least 32 characters")
  return createHmac("sha256", secret).update(JSON.stringify([id, phone, optIn])).digest("hex")
}
export function validSignature(id: string, phone: string, optIn: boolean, actual: unknown): boolean {
  if (typeof actual !== "string" || !/^[a-f0-9]{64}$/.test(actual)) return false
  const expected = checkoutSignature(id, phone, optIn)
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))
}
