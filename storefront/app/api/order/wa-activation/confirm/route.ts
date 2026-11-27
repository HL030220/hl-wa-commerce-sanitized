import { NextRequest } from "next/server";
import {
  clearWaActCookie,
  enforceCsrf,
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  readWaActCookie,
} from "../../../../lib/hl-bff";
import { ORDER_ACTIVATION_SECRET_HEADER } from "../../../../lib/session-cookie";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const csrfDenied = enforceCsrf(request, { requireJsonBody: true });
  if (csrfDenied) return csrfDenied;

  const { session, shouldClear } = readWaActCookie(request);
  if (!session) {
    const response = noStoreJson({ message: "Order not found" }, 404);
    if (shouldClear) clearWaActCookie(response);
    return response;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return noStoreJson({ message: "Invalid request" }, 400);
  }

  try {
    const upstream = await hlStoreFetch(
      `carts/${encodeURIComponent(session.cartId)}/wa-activation/confirm`,
      {
        method: "POST",
        extraHeaders: { [ORDER_ACTIVATION_SECRET_HEADER]: session.actSecret },
        body,
      },
    );
    if (upstream.status === 404) {
      const response = noStoreJson({ message: "Order not found" }, 404);
      clearWaActCookie(response);
      return response;
    }
    const payload = await upstream.json().catch(() => ({ message: "Activation confirmation failed" }));
    return noStoreJson(payload, upstream.status);
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}
