const keys = [
  "utm_source", "utm_medium", "utm_campaign", "utm_content", "fbclid", "gclid",
] as const

export const ctwaClickPattern = /^[A-Za-z0-9_./+=-]{1,512}$/
export const ctwaSourcePattern = /^\d{1,32}$/

export function sanitizeCtwaReferral(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const { ctwa_clid, source_id } = value as Record<string, unknown>
  if (typeof ctwa_clid === "string" && ctwaClickPattern.test(ctwa_clid) &&
      typeof source_id === "string" && ctwaSourcePattern.test(source_id)) return { ctwa_clid, source_id }
}

export function sanitizeAdsAttribution(value: unknown): Record<string, string> {
  const attribution: Record<string, string> = {}
  if (!value || typeof value !== "object" || Array.isArray(value)) return attribution

  const input = value as Record<string, unknown>
  for (const key of keys) {
    const raw = Object.hasOwn(input, key) ? input[key] : undefined
    if (typeof raw !== "string") continue
    const text = raw.trim()
    // Exclude control characters and invalid Unicode before writing PostgreSQL JSONB.
    if (text && !/[\u0000-\u001f\u007f]/.test(text) && Buffer.byteLength(text, "utf8") <= 512
        && Buffer.from(text).toString("utf8") === text) {
      attribution[key] = text
    }
  }
  const clickedAt = Object.hasOwn(input, "fbclid_ts") ? input.fbclid_ts : undefined
  if (attribution.fbclid && typeof clickedAt === "string" && /^\d{13}$/.test(clickedAt)) {
    attribution.fbclid_ts = clickedAt
  }
  const agent = Object.hasOwn(input, "client_user_agent") ? input.client_user_agent : undefined
  if (typeof agent === "string" && /^[\x20-\x7e]{1,512}$/.test(agent) && agent.trim()) {
    attribution.client_user_agent = agent.trim()
  }
  Object.assign(attribution, sanitizeCtwaReferral(input))
  return attribution
}
