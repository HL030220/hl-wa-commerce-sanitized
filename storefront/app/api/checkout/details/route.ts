import { NextRequest } from "next/server";
import { ATTRIBUTION_COOKIE, checkoutAdsAttribution } from "../../../lib/ads-attribution";
import {
  CART_QUERY_FIELDS,
  clearCartCookie,
  enforceCsrf,
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  readCartCookie,
  sanitizeShippingOptions,
} from "../../../lib/hl-bff";
import { projectPublicCart } from "../../../lib/session-cookie";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const csrfDenied = enforceCsrf(request, { requireJsonBody: true });
  if (csrfDenied) return csrfDenied;

  const { session, shouldClear } = readCartCookie(request);
  if (!session) {
    const response = noStoreJson({ message: "Cart not found" }, 404);
    if (shouldClear) clearCartCookie(response);
    return response;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return noStoreJson({ message: "Invalid JSON payload" }, 400);
  }

  if (process.env.ADS_WEBHOOK_URL?.trim() && body && typeof body === "object" && !Array.isArray(body)) {
    const { attribution: _untrusted, ...details } = body as Record<string, unknown>;
    const attribution = checkoutAdsAttribution(request.cookies.get(ATTRIBUTION_COOKIE)?.value, request.headers.get("user-agent"));
    body = Object.keys(attribution).length ? { ...details, attribution } : details;
  }

  try {
    const detailsResponse = await hlStoreFetch(
      `carts/${encodeURIComponent(session.cartId)}/checkout-details`,
      {
        method: "POST",
        cartSecret: session.secret,
        body,
      },
    );
    if (detailsResponse.status === 404) {
      const response = noStoreJson({ message: "Cart not found" }, 404);
      clearCartCookie(response);
      return response;
    }
    if (!detailsResponse.ok) {
      return noStoreJson({ message: "Invalid delivery details" }, detailsResponse.status);
    }

    const [cartResponse, shippingResponse] = await Promise.all([
      hlStoreFetch(
        `carts/${encodeURIComponent(session.cartId)}?fields=${CART_QUERY_FIELDS}`,
        { cartSecret: session.secret },
      ),
      hlStoreFetch(
        `shipping-options?cart_id=${encodeURIComponent(session.cartId)}`,
        { cartSecret: session.secret },
      ),
    ]);

    if (!cartResponse.ok || !shippingResponse.ok) {
      const status = !cartResponse.ok ? cartResponse.status : shippingResponse.status;
      return noStoreJson({ message: "Could not load shipping options" }, status);
    }

    const cartData = (await cartResponse.json()) as { cart?: Record<string, unknown> };
    const shippingData = (await shippingResponse.json()) as { shipping_options?: unknown };

    return noStoreJson({
      cart: projectPublicCart(cartData.cart),
      shippingOptions: sanitizeShippingOptions(shippingData.shipping_options),
    });
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}
