import { NextRequest } from "next/server";
import {
  CART_QUERY_FIELDS,
  clearCartCookie,
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  readCartCookie,
} from "../../lib/hl-bff";
import { projectPublicCart } from "../../lib/session-cookie";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const { session, shouldClear } = readCartCookie(request);
  if (!session) {
    const response = noStoreJson({ cart: null });
    if (shouldClear) clearCartCookie(response);
    return response;
  }

  try {
    const upstream = await hlStoreFetch(
      `carts/${encodeURIComponent(session.cartId)}?fields=${CART_QUERY_FIELDS}`,
      { cartSecret: session.secret },
    );
    if (upstream.status === 404) {
      const response = noStoreJson({ cart: null });
      clearCartCookie(response);
      return response;
    }
    if (!upstream.ok) {
      return noStoreJson({ message: "Unable to load shopping bag" }, upstream.status);
    }
    const payload = (await upstream.json()) as {
      cart?: Record<string, unknown>;
    };
    const rawCart = payload.cart;
    if (!rawCart) {
      const response = noStoreJson({ cart: null });
      clearCartCookie(response);
      return response;
    }
    if (rawCart.completed_at) {
      return noStoreJson({ cart: null, completedPendingReceipt: true });
    }
    return noStoreJson({ cart: projectPublicCart(rawCart) });
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}
