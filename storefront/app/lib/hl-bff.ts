import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { NextRequest, NextResponse } from "next/server";
import {
  buildCookieAttributes,
  CART_COOKIE_MAX_AGE,
  CART_COOKIE_NAME,
  CART_SECRET_HEADER,
  sealCookiePayload,
  unsealCartCookie,
  unsealWaActCookie,
  verifyMutationCsrf,
  WA_ACT_COOKIE_MAX_AGE,
  WA_ACT_COOKIE_NAME,
  type CartCookiePayload,
  type WaActCookiePayload,
} from "./session-cookie";

export const CART_QUERY_FIELDS = encodeURIComponent("+items.total");

type CachedStripeSession = {
  sessionId: string;
  amount: number;
  currencyCode: string;
  clientSecret: string;
  expiresAt: number;
};

// 服务端短期缓存 Stripe clientSecret，避免重复创建同金额会话且不向客户端 GET 暴露密钥
const stripeSecretCache = new Map<string, CachedStripeSession>();
const MAX_STRIPE_CACHE_ENTRIES = 256;
const STRIPE_CACHE_TTL_MS = 30 * 60 * 1000;

function stripeCacheKey(cartId: string, secret: string): string {
  return createHash("sha256").update(`${cartId}:${secret}`, "utf8").digest("hex");
}

export function getCachedStripeClientSecret(
  cartId: string,
  secret: string,
  sessionId: string,
  amount: number,
  currencyCode: string,
): string | undefined {
  const key = stripeCacheKey(cartId, secret);
  const entry = stripeSecretCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    stripeSecretCache.delete(key);
    return undefined;
  }
  if (
    entry.sessionId === sessionId &&
    entry.amount === amount &&
    entry.currencyCode.toLowerCase() === currencyCode.toLowerCase()
  ) {
    return entry.clientSecret;
  }
  return undefined;
}

export function cacheStripeClientSecret(
  cartId: string,
  secret: string,
  value: Omit<CachedStripeSession, "expiresAt">,
): void {
  if (stripeSecretCache.size >= MAX_STRIPE_CACHE_ENTRIES) {
    const oldest = stripeSecretCache.keys().next().value;
    if (oldest) stripeSecretCache.delete(oldest);
  }
  stripeSecretCache.set(stripeCacheKey(cartId, secret), {
    ...value,
    expiresAt: Date.now() + STRIPE_CACHE_TTL_MS,
  });
}

export function evictCachedStripeClientSecret(cartId: string, secret: string): void {
  stripeSecretCache.delete(stripeCacheKey(cartId, secret));
}

export function noStoreJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export function enforceCsrf(
  request: NextRequest,
  options?: { requireJsonBody?: boolean },
): NextResponse | null {
  const check = verifyMutationCsrf(request, options);
  if (!check.ok) {
    return noStoreJson({ message: check.message }, check.status);
  }
  return null;
}

export function readCartCookie(request: NextRequest): {
  session: CartCookiePayload | null;
  shouldClear: boolean;
} {
  const raw = request.cookies.get(CART_COOKIE_NAME)?.value;
  if (!raw) return { session: null, shouldClear: false };
  const session = unsealCartCookie(raw);
  return { session, shouldClear: session === null };
}

export function readWaActCookie(request: NextRequest): {
  session: WaActCookiePayload | null;
  shouldClear: boolean;
} {
  const raw = request.cookies.get(WA_ACT_COOKIE_NAME)?.value;
  if (!raw) return { session: null, shouldClear: false };
  const session = unsealWaActCookie(raw);
  return { session, shouldClear: session === null };
}

export function writeCartCookie(response: NextResponse, cartId: string, secret: string): void {
  const iat = Math.floor(Date.now() / 1000);
  const value = sealCookiePayload(CART_COOKIE_NAME, { v: 1, cartId, secret, iat });
  response.cookies.set(CART_COOKIE_NAME, value, buildCookieAttributes(CART_COOKIE_MAX_AGE));
}

export function clearCartCookie(response: NextResponse): void {
  response.cookies.set(CART_COOKIE_NAME, "", buildCookieAttributes(0));
}

export function writeWaActCookie(response: NextResponse, cartId: string, actSecret: string): void {
  const exp = Math.floor(Date.now() / 1000) + WA_ACT_COOKIE_MAX_AGE;
  const value = sealCookiePayload(WA_ACT_COOKIE_NAME, { v: 1, cartId, actSecret, exp });
  response.cookies.set(WA_ACT_COOKIE_NAME, value, buildCookieAttributes(WA_ACT_COOKIE_MAX_AGE));
}

export function clearWaActCookie(response: NextResponse): void {
  response.cookies.set(WA_ACT_COOKIE_NAME, "", buildCookieAttributes(0));
}

export async function resolvePublishableKey(): Promise<string | null> {
  const envKey = process.env.HL_PUBLISHABLE_KEY?.trim();
  if (envKey) return envKey;
  if (process.env.STOREFRONT_KEY_FILE) {
    try {
      const fromFile = (await readFile(process.env.STOREFRONT_KEY_FILE, "utf8")).trim();
      if (fromFile) return fromFile;
    } catch {
      return null;
    }
  }
  return null;
}

export function hlBaseUrl(): string {
  return (process.env.HL_BACKEND_URL || "http://localhost:9000").replace(/\/$/, "");
}

export async function hlStoreFetch(
  endpoint: string,
  options?: {
    method?: string;
    body?: unknown;
    cartSecret?: string;
    extraHeaders?: Record<string, string>;
  },
): Promise<Response> {
  const key = await resolvePublishableKey();
  if (!key) {
    throw new PublishableKeyMissingError();
  }
  const headers: Record<string, string> = {
    "x-publishable-api-key": key,
    ...(options?.extraHeaders ?? {}),
  };
  if (options?.cartSecret) {
    headers[CART_SECRET_HEADER] = options.cartSecret;
  }
  const method = options?.method ?? "GET";
  if (options?.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return fetch(`${hlBaseUrl()}/store/${endpoint.replace(/^\//, "")}`, {
    method,
    headers,
    body: options?.body === undefined ? undefined : JSON.stringify(options.body),
    cache: "no-store",
  });
}

export class PublishableKeyMissingError extends Error {
  constructor() {
    super("HL publishable API key is not configured");
  }
}

export async function resolveMalaysiaRegionId(): Promise<string> {
  const response = await hlStoreFetch("regions");
  if (!response.ok) {
    throw new Error(`Failed to fetch regions (${response.status})`);
  }
  const data = (await response.json()) as {
    regions?: Array<{
      id: string;
      currency_code?: string;
      countries?: Array<{ iso_2?: string }>;
    }>;
  };
  const malaysia = data.regions?.find(
    (entry) =>
      entry.currency_code?.toLowerCase() === "myr" &&
      entry.countries?.some((country) => country.iso_2?.toLowerCase() === "my"),
  );
  if (!malaysia?.id) {
    throw new Error("Malaysia MYR region is not available");
  }
  return malaysia.id;
}

export type CheckoutPaymentSettings =
  | { mode: "demo"; provider: string }
  | { mode: "stripe"; provider: string; publishableKey: string; test: boolean };

export async function fetchCheckoutPaymentSettings(): Promise<CheckoutPaymentSettings> {
  const response = await hlStoreFetch("checkout-payment");
  if (!response.ok) {
    throw new Error(`Failed to fetch checkout payment config (${response.status})`);
  }
  return (await response.json()) as CheckoutPaymentSettings;
}

export function sanitizeShippingOptions(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((option) => {
      const calc =
        option.calculated_price && typeof option.calculated_price === "object"
          ? (option.calculated_price as { calculated_amount?: unknown })
          : undefined;
      return {
        id: String(option.id ?? ""),
        name: String(option.name ?? ""),
        ...(typeof option.amount === "number" ? { amount: option.amount } : {}),
        ...(typeof calc?.calculated_amount === "number"
          ? { calculated_price: { calculated_amount: calc.calculated_amount } }
          : {}),
      };
    });
}
