export const ATTRIBUTION_COOKIE = "sf_ads_attribution";
const keys = [
  "utm_source", "utm_medium", "utm_campaign", "utm_content", "fbclid", "gclid",
] as const;
const maxCookieLength = 3600;

export function checkoutAdsAttribution(cookie: string | undefined, userAgent: string | null) {
  const attribution = decodeAttribution(cookie);
  const clicks = Object.fromEntries(Object.entries(attribution ?? {}).filter(([key]) =>
    key === "fbclid_ts" || keys.some((allowed) => allowed === key)));
  const agent = userAgent?.replace(/[^\x20-\x7e]/g, "").slice(0, 512).trim();
  return { ...clicks, ...(agent ? { client_user_agent: agent } : {}) };
}

export function encodeAttribution(params: URLSearchParams, previousCookie?: string): string | undefined {
  const attribution: Record<string, string> = {};
  const previous = decodeAttribution(previousCookie);
  let encoded: string | undefined;
  for (const key of keys) {
    const value = params.get(key)?.trim();
    if (!value || Buffer.byteLength(value, "utf8") > 512) continue;
    attribution[key] = value;
    if (key === "fbclid") {
      const previousTimestamp = previous?.fbclid_ts;
      attribution.fbclid_ts = previous?.fbclid === value && typeof previousTimestamp === "string"
        && /^\d{13}$/.test(previousTimestamp) ? previousTimestamp : String(Date.now());
    }
    const candidate = Buffer.from(JSON.stringify(attribution)).toString("base64url");
    if (candidate.length <= maxCookieLength) encoded = candidate;
    else {
      delete attribution[key];
      if (key === "fbclid") delete attribution.fbclid_ts;
    }
  }
  return encoded;
}

export function decodeAttribution(value?: string): Record<string, unknown> | undefined {
  if (!value || value.length > maxCookieLength) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed attribution cookies.
  }
}
