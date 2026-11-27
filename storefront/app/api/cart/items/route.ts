import { NextRequest } from "next/server";
import {
  CART_QUERY_FIELDS,
  clearCartCookie,
  enforceCsrf,
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  readCartCookie,
  resolveMalaysiaRegionId,
  writeCartCookie,
} from "../../../lib/hl-bff";
import { CART_SECRET_RESPONSE_HEADER, projectPublicCart } from "../../../lib/session-cookie";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const csrfDenied = enforceCsrf(request, { requireJsonBody: true });
  if (csrfDenied) return csrfDenied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return noStoreJson({ message: "Invalid JSON payload" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return noStoreJson({ message: "Invalid item request" }, 400);
  }
  const { variantId, quantity } = body as { variantId?: unknown; quantity?: unknown };
  if (
    typeof variantId !== "string" ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(variantId) ||
    typeof quantity !== "number" ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 999
  ) {
    return noStoreJson({ message: "Invalid variant or quantity" }, 400);
  }

  const { session, shouldClear } = readCartCookie(request);

  try {
    if (session) {
      const addResponse = await hlStoreFetch(
        `carts/${encodeURIComponent(session.cartId)}/line-items?fields=${CART_QUERY_FIELDS}`,
        {
          method: "POST",
          cartSecret: session.secret,
          body: { variant_id: variantId, quantity },
        },
      );
      if (addResponse.ok) {
        const data = (await addResponse.json()) as { cart?: Record<string, unknown> };
        if (data.cart && !data.cart.completed_at) {
          return noStoreJson({ cart: projectPublicCart(data.cart) });
        }
      } else if (addResponse.status !== 404 && addResponse.status !== 409) {
        return noStoreJson({ message: "Could not add item to bag" }, addResponse.status);
      }
    }

    // 无有效购物车或旧车已失效/已完成时，自动创建新车并种下 sf_cart Cookie
    const regionId = await resolveMalaysiaRegionId();
    const createResponse = await hlStoreFetch("carts", {
      method: "POST",
      body: { region_id: regionId },
    });
    if (!createResponse.ok) {
      const failed = noStoreJson({ message: "Could not initialize shopping bag" }, createResponse.status);
      if (shouldClear) clearCartCookie(failed);
      return failed;
    }
    const newSecret = createResponse.headers.get(CART_SECRET_RESPONSE_HEADER);
    const createdData = (await createResponse.json()) as { cart?: { id?: unknown } };
    const newCartId = typeof createdData.cart?.id === "string" ? createdData.cart.id : "";
    if (!newCartId || !newSecret) {
      return noStoreJson({ message: "Failed to establish cart session" }, 502);
    }

    const addNewResponse = await hlStoreFetch(
      `carts/${encodeURIComponent(newCartId)}/line-items?fields=${CART_QUERY_FIELDS}`,
      {
        method: "POST",
        cartSecret: newSecret,
        body: { variant_id: variantId, quantity },
      },
    );
    if (!addNewResponse.ok) {
      const failed = noStoreJson({ message: "Could not add item to bag" }, addNewResponse.status);
      if (shouldClear) clearCartCookie(failed);
      return failed;
    }

    const updated = (await addNewResponse.json()) as { cart?: Record<string, unknown> };
    const response = noStoreJson({ cart: projectPublicCart(updated.cart) });
    writeCartCookie(response, newCartId, newSecret);
    return response;
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}
