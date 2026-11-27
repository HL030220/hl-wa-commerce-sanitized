import { NextRequest } from "next/server";
import {
  CART_QUERY_FIELDS,
  clearCartCookie,
  enforceCsrf,
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  readCartCookie,
} from "../../../../lib/hl-bff";
import { projectPublicCart } from "../../../../lib/session-cookie";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ itemId: string }> };

function validItemId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,80}$/.test(value);
}

export async function PATCH(request: NextRequest, context: Context) {
  const csrfDenied = enforceCsrf(request, { requireJsonBody: true });
  if (csrfDenied) return csrfDenied;

  const { itemId } = await context.params;
  if (!validItemId(itemId)) {
    return noStoreJson({ message: "Item not found" }, 404);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return noStoreJson({ message: "Invalid JSON payload" }, 400);
  }
  const quantity =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as { quantity?: unknown }).quantity
      : undefined;
  if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 0 || quantity > 999) {
    return noStoreJson({ message: "Invalid quantity" }, 400);
  }

  const { session, shouldClear } = readCartCookie(request);
  if (!session) {
    const response = noStoreJson({ message: "Cart not found" }, 404);
    if (shouldClear) clearCartCookie(response);
    return response;
  }

  try {
    const endpoint = `carts/${encodeURIComponent(session.cartId)}/line-items/${encodeURIComponent(itemId)}?fields=${CART_QUERY_FIELDS}`;
    const upstream =
      quantity === 0
        ? await hlStoreFetch(endpoint, { method: "DELETE", cartSecret: session.secret })
        : await hlStoreFetch(endpoint, {
            method: "POST",
            cartSecret: session.secret,
            body: { quantity },
          });

    if (upstream.status === 404) {
      const response = noStoreJson({ message: "Cart not found" }, 404);
      clearCartCookie(response);
      return response;
    }
    if (!upstream.ok) {
      return noStoreJson({ message: "Could not update item quantity" }, upstream.status);
    }

    const data = (await upstream.json()) as {
      cart?: Record<string, unknown>;
      parent?: Record<string, unknown>;
    };
    return noStoreJson({ cart: projectPublicCart(data.cart ?? data.parent) });
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}

export async function DELETE(request: NextRequest, context: Context) {
  const csrfDenied = enforceCsrf(request, { requireJsonBody: false });
  if (csrfDenied) return csrfDenied;

  const { itemId } = await context.params;
  if (!validItemId(itemId)) {
    return noStoreJson({ message: "Item not found" }, 404);
  }

  const { session, shouldClear } = readCartCookie(request);
  if (!session) {
    const response = noStoreJson({ message: "Cart not found" }, 404);
    if (shouldClear) clearCartCookie(response);
    return response;
  }

  try {
    const upstream = await hlStoreFetch(
      `carts/${encodeURIComponent(session.cartId)}/line-items/${encodeURIComponent(itemId)}?fields=${CART_QUERY_FIELDS}`,
      { method: "DELETE", cartSecret: session.secret },
    );
    if (upstream.status === 404) {
      const response = noStoreJson({ message: "Cart not found" }, 404);
      clearCartCookie(response);
      return response;
    }
    if (!upstream.ok) {
      return noStoreJson({ message: "Could not remove item" }, upstream.status);
    }
    const data = (await upstream.json()) as {
      cart?: Record<string, unknown>;
      parent?: Record<string, unknown>;
    };
    return noStoreJson({ cart: projectPublicCart(data.cart ?? data.parent) });
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}
