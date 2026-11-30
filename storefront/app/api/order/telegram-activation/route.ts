import { NextRequest } from "next/server";
import { enforceCsrf, hlStoreFetch, noStoreJson, readWaActCookie } from "../../../lib/hl-bff";
import { ORDER_ACTIVATION_SECRET_HEADER } from "../../../lib/session-cookie";

export const dynamic = "force-dynamic";
async function proxyActivation(request: NextRequest, method: "GET" | "POST") {
  if (method === "POST") {
    const denied = enforceCsrf(request, { requireJsonBody: true });
    if (denied) return denied;
  }
  const { session } = readWaActCookie(request);
  if (!session) return noStoreJson({ message: "Order not found" }, 404);
  try {
    const upstream = await hlStoreFetch(`carts/${encodeURIComponent(session.cartId)}/telegram-activation`, {
      method,
      body: method === "POST" ? {} : undefined,
      extraHeaders: { [ORDER_ACTIVATION_SECRET_HEADER]: session.actSecret },
    });
    if (!upstream.ok) return noStoreJson({ message: "Activation unavailable" }, upstream.status);
    const data = await upstream.json();

    if (data.state === "verified" || (method === "GET" && ["disabled", "pending", "expired"].includes(data.state))) {
      return noStoreJson({ state: data.state });
    }
    if (method === "POST" && typeof data.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(data.token)) {
      return noStoreJson({ token: data.token });
    }
    return noStoreJson({ message: "Activation unavailable" }, 503);
  } catch {
    return noStoreJson({ message: "Activation unavailable" }, 503);
  }
}

export function GET(request: NextRequest) {
  return proxyActivation(request, "GET");
}

export function POST(request: NextRequest) {
  return proxyActivation(request, "POST");
}
