import { NextRequest } from "next/server";
import {
  clearWaActCookie,
  enforceCsrf,
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  readWaActCookie,
} from "../../../lib/hl-bff";
import { ORDER_ACTIVATION_SECRET_HEADER } from "../../../lib/session-cookie";

export const dynamic = "force-dynamic";

async function proxyActivation(request: NextRequest, method: "GET" | "POST") {
  if (method === "POST") {
    const csrfDenied = enforceCsrf(request, { requireJsonBody: true });
    if (csrfDenied) return csrfDenied;
  }

  const { session, shouldClear } = readWaActCookie(request);
  if (!session) {
    const response = noStoreJson({ message: "Order not found" }, 404);
    if (shouldClear) clearWaActCookie(response);
    return response;
  }

  try {
    const upstream = await hlStoreFetch(
      `carts/${encodeURIComponent(session.cartId)}/wa-activation`,
      {
        method,
        extraHeaders: { [ORDER_ACTIVATION_SECRET_HEADER]: session.actSecret },
        body: method === "POST" ? {} : undefined,
      },
    );
    if (upstream.status === 404) {
      const response = noStoreJson({ message: "Order not found" }, 404);
      clearWaActCookie(response);
      return response;
    }
    const payload = await upstream.json().catch(() => ({ message: "Activation unavailable" }));
    return noStoreJson(payload, upstream.status);
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}

export async function GET(request: NextRequest) {
  return proxyActivation(request, "GET");
}

export async function POST(request: NextRequest) {
  return proxyActivation(request, "POST");
}
