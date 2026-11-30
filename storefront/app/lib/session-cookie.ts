import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export const CART_COOKIE_NAME = "sf_cart";
export const WA_ACT_COOKIE_NAME = "sf_wa_act";

export const CART_COOKIE_MAX_AGE = 604_800; // 7 天
export const WA_ACT_COOKIE_MAX_AGE = 86_400; // 24 小时

export const HKDF_CART_INFO = "wa-commerce:cart-cookie:v1";
export const HKDF_WA_ACT_INFO = "wa-commerce:wa-act-cookie:v1";
const HKDF_SALT = "wa-commerce:cookie-hkdf-salt:v1";

export const CART_SECRET_HEADER = "X-Cart-Secret";
export const ORDER_ACTIVATION_SECRET_HEADER = "X-Order-Activation-Secret";
export const CART_SECRET_RESPONSE_HEADER = "x-cart-secret";
export const WA_ACTIVATION_SECRET_RESPONSE_HEADER = "x-wa-activation-secret";
export const ORDER_UPDATES_OPT_IN_RESPONSE_HEADER = "x-order-updates-opt-in";

export type CookieName = typeof CART_COOKIE_NAME | typeof WA_ACT_COOKIE_NAME;

export type CartCookiePayload = {
  v: 1;
  cartId: string;
  secret: string;
  iat: number;
};

export type WaActCookiePayload = {
  v: 1;
  cartId: string;
  actSecret: string;
  exp: number;
};

export type PublicCartItemDTO = {
  id: string;
  title: string;
  variant_title?: string;
  quantity: number;
  unit_price: number;
  total: number;
};

export type DeliverySummaryDTO = {
  city: string;
  postal_code: string;
  country_code: "my";
  masked_phone: string;
  whatsapp_opt_in: boolean;
};

export type PublicCartDTO = {
  items: PublicCartItemDTO[];
  currency_code: string;
  subtotal: number;
  shipping_total: number | null;
  total: number;
  has_delivery_details: boolean;
  selected_shipping_option_id: string | null;
  delivery_summary?: DeliverySummaryDTO;
};

export type PublicOrderReceiptDTO = {
  display_id: number;
  total: number;
  currency_code: string;
  payment: "demo" | "stripe-test" | "stripe-live";
  whatsapp_opt_in?: boolean;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// 读取主密钥（优先 STOREFRONT_SESSION_SECRET，回退兼容 COOKIE_SECRET）
export function resolveSessionMasterSecret(env: NodeJS.ProcessEnv = process.env): string {
  const primary = env.STOREFRONT_SESSION_SECRET?.trim();
  if (primary) {
    if (primary.length < 32) {
      throw new Error("STOREFRONT_SESSION_SECRET must contain at least 32 characters");
    }
    return primary;
  }
  const fallback = env.COOKIE_SECRET?.trim();
  if (fallback && fallback.length >= 32) {
    return fallback;
  }
  throw new Error("STOREFRONT_SESSION_SECRET (or fallback COOKIE_SECRET) must contain at least 32 characters");
}

// 使用 HKDF-SHA256 按用途派生独立的 32 字节 AES-256 密钥
export function deriveCookieKey(cookieName: CookieName, env: NodeJS.ProcessEnv = process.env): Buffer {
  const master = resolveSessionMasterSecret(env);
  const info = cookieName === CART_COOKIE_NAME ? HKDF_CART_INFO : HKDF_WA_ACT_INFO;
  return Buffer.from(hkdfSync("sha256", master, HKDF_SALT, info, 32));
}

// 仅当 HL_LOCAL_HTTP !== "true" 时开启 Secure，保障本地 HTTP 容器运行
export function isSecureCookieEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HL_LOCAL_HTTP !== "true";
}

export function buildCookieAttributes(maxAge: number, env: NodeJS.ProcessEnv = process.env) {
  return {
    httpOnly: true as const,
    sameSite: "lax" as const,
    path: "/api",
    maxAge,
    secure: isSecureCookieEnabled(env),
  };
}

// 使用 AES-256-GCM 加密载荷，并将 Cookie 名作为 AAD 绑定防跨 Cookie 替换
export function sealCookiePayload(
  cookieName: CookieName,
  payload: CartCookiePayload | WaActCookiePayload,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = deriveCookieKey(cookieName, env);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(cookieName, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, tag]).toString("base64url");
}

function unsealRawJson(
  cookieName: CookieName,
  token: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> | null {
  if (typeof token !== "string" || token.length < 38 || token.length > 4096) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const raw = Buffer.from(token, "base64url");
  // 严格校验规范 base64url 往返一致，确保末尾填充位任意 1 bit 翻转也被拒绝
  if (raw.toString("base64url") !== token) return null;
  if (raw.length <= 28) return null;

  try {
    const key = deriveCookieKey(cookieName, env);
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const ciphertext = raw.subarray(12, raw.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(cookieName, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed: unknown = JSON.parse(plaintext);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function unsealCartCookie(
  token: unknown,
  nowSec = Math.floor(Date.now() / 1000),
  env: NodeJS.ProcessEnv = process.env,
): CartCookiePayload | null {
  const data = unsealRawJson(CART_COOKIE_NAME, token, env);
  if (!data) return null;
  if (
    data.v !== 1 ||
    typeof data.cartId !== "string" ||
    !/^cart_[A-Za-z0-9]{1,64}$/.test(data.cartId) ||
    typeof data.secret !== "string" ||
    data.secret.length < 16 ||
    data.secret.length > 256 ||
    typeof data.iat !== "number" ||
    !Number.isInteger(data.iat) ||
    data.iat <= 0 ||
    nowSec - data.iat > CART_COOKIE_MAX_AGE ||
    data.iat > nowSec + 60
  ) {
    return null;
  }
  return { v: 1, cartId: data.cartId, secret: data.secret, iat: data.iat };
}

export function unsealWaActCookie(
  token: unknown,
  nowSec = Math.floor(Date.now() / 1000),
  env: NodeJS.ProcessEnv = process.env,
): WaActCookiePayload | null {
  const data = unsealRawJson(WA_ACT_COOKIE_NAME, token, env);
  if (!data) return null;
  if (
    data.v !== 1 ||
    typeof data.cartId !== "string" ||
    !/^cart_[A-Za-z0-9]{1,64}$/.test(data.cartId) ||
    typeof data.actSecret !== "string" ||
    data.actSecret.length < 16 ||
    data.actSecret.length > 256 ||
    typeof data.exp !== "number" ||
    !Number.isInteger(data.exp) ||
    data.exp <= nowSec
  ) {
    return null;
  }
  return { v: 1, cartId: data.cartId, actSecret: data.actSecret, exp: data.exp };
}

export type CsrfCheckResult = { ok: true } | { ok: false; status: 403; message: string };

// BFF 写接口同源与 JSON Content-Type 纵深守卫
export function verifyMutationCsrf(
  request: { url: string; method: string; headers: Pick<Headers, "get"> },
  options?: { requireJsonBody?: boolean },
): CsrfCheckResult {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return { ok: true };
  }

  const originHeader = request.headers.get("origin");
  if (originHeader !== null) {
    const trimmedOrigin = originHeader.trim();
    if (!trimmedOrigin || trimmedOrigin.toLowerCase() === "null") {
      return { ok: false, status: 403, message: "Forbidden cross-origin request" };
    }
    let parsedOrigin: URL;
    let requestUrl: URL;
    try {
      parsedOrigin = new URL(trimmedOrigin);
      requestUrl = new URL(request.url);
    } catch {
      return { ok: false, status: 403, message: "Forbidden cross-origin request" };
    }
    const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
    const host = forwardedHost || request.headers.get("host")?.trim() || requestUrl.host;
    const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const proto = forwardedProto || requestUrl.protocol.replace(/:$/, "");
    if (!host || parsedOrigin.origin.toLowerCase() !== `${proto}://${host}`.toLowerCase()) {
      return { ok: false, status: 403, message: "Forbidden cross-origin request" };
    }
  } else {
    const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
    if (fetchSite === "cross-site") {
      return { ok: false, status: 403, message: "Forbidden cross-site request" };
    }
  }

  const requireJsonBody = options?.requireJsonBody ?? method !== "DELETE";
  const contentType = request.headers.get("content-type");
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  const hasBodyLength = Number(request.headers.get("content-length") || "0") > 0;

  if (requireJsonBody) {
    if (mediaType !== "application/json") {
      return { ok: false, status: 403, message: "JSON Content-Type is required" };
    }
  } else if ((contentType !== null || hasBodyLength) && mediaType !== "application/json") {
    return { ok: false, status: 403, message: "JSON Content-Type is required" };
  }

  return { ok: true };
}

// 严格白名单投影 PublicCartDTO，彻底剥离 cart_id、PII、metadata 与支付会话密钥
export function projectPublicCart(raw: unknown): PublicCartDTO {
  const source = isPlainObject(raw) ? raw : {};
  const rawItems = Array.isArray(source.items) ? source.items : [];
  const items: PublicCartItemDTO[] = rawItems
    .filter(isPlainObject)
    .map((item) => {
      const quantity = Number(item.quantity ?? 0);
      const unitPrice = Number(item.unit_price ?? 0);
      const total = typeof item.total === "number" ? item.total : unitPrice * quantity;
      const dto: PublicCartItemDTO = {
        id: String(item.id ?? ""),
        title: String(item.title ?? ""),
        quantity,
        unit_price: unitPrice,
        total,
      };
      if (typeof item.variant_title === "string" && item.variant_title) {
        dto.variant_title = item.variant_title;
      }
      return dto;
    });

  let selectedOptionId: string | null = null;
  if (typeof source.selected_shipping_option_id === "string" && source.selected_shipping_option_id) {
    selectedOptionId = source.selected_shipping_option_id;
  } else if (Array.isArray(source.shipping_methods)) {
    for (const method of source.shipping_methods) {
      if (isPlainObject(method) && typeof method.shipping_option_id === "string" && method.shipping_option_id) {
        selectedOptionId = method.shipping_option_id;
      }
    }
  }

  const hasDeliveryDetails = Boolean(source.has_delivery_details);
  let deliverySummary: DeliverySummaryDTO | undefined;
  if (hasDeliveryDetails && isPlainObject(source.delivery_summary)) {
    const summary = source.delivery_summary;
    if (typeof summary.city === "string" && typeof summary.postal_code === "string") {
      deliverySummary = {
        city: summary.city,
        postal_code: summary.postal_code,
        country_code: "my",
        masked_phone: typeof summary.masked_phone === "string" ? summary.masked_phone : "",
        whatsapp_opt_in: Boolean(summary.whatsapp_opt_in),
      };
    }
  }

  const dto: PublicCartDTO = {
    items,
    currency_code: typeof source.currency_code === "string" && source.currency_code ? source.currency_code : "myr",
    subtotal: Number(source.subtotal ?? 0),
    shipping_total: typeof source.shipping_total === "number" ? source.shipping_total : null,
    total: Number(source.total ?? 0),
    has_delivery_details: hasDeliveryDetails,
    selected_shipping_option_id: selectedOptionId,
  };
  if (deliverySummary) {
    dto.delivery_summary = deliverySummary;
  }
  return dto;
}

// 严格白名单投影成单回执，绝不包含 order.id 与 cart_id
export function projectPublicOrderReceipt(
  rawOrder: unknown,
  payment: PublicOrderReceiptDTO["payment"],
  optIn?: boolean,
): PublicOrderReceiptDTO {
  const source = isPlainObject(rawOrder) ? rawOrder : {};
  return {
    display_id: Number(source.display_id ?? 0),
    total: Number(source.total ?? 0),
    currency_code: typeof source.currency_code === "string" && source.currency_code ? source.currency_code : "myr",
    payment,
    ...(optIn === undefined ? {} : { whatsapp_opt_in: optIn }),
  };
}
