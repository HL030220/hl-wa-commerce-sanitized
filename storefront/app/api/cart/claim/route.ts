import { createHash, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { enforceCsrf, hlBaseUrl, noStoreJson, writeCartCookie } from "../../../lib/hl-bff";

export const dynamic = "force-dynamic";
export async function POST(request: NextRequest) {
  const denied = enforceCsrf(request, { requireJsonBody: true });
  if (denied) return denied;
  const body = await request.json().catch(() => null);
  const token = body?.token;
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return noStoreJson({ message: "Invalid or expired link" }, 400);
  const internalToken = process.env.COMMERCE_INTERNAL_TOKEN?.trim();
  if (!internalToken) return noStoreJson({ message: "Service unavailable" }, 503);
  const secret = randomBytes(32).toString("hex");
  try {
    const upstream = await fetch(`${hlBaseUrl()}/internal/commerce/ai/cart-claims`, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${internalToken}` },
      body: JSON.stringify({ token, cartSecretHash: createHash("sha256").update(secret).digest("hex") }),
    });
    if (!upstream.ok) return noStoreJson({ message: "Invalid or expired link" }, upstream.status >= 500 ? 503 : 400);
    const data = await upstream.json();
    if (typeof data.cartId !== "string" || !/^cart_[A-Za-z0-9]{1,64}$/.test(data.cartId)) return noStoreJson({ message: "Service unavailable" }, 503);
    const response = NextResponse.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    writeCartCookie(response, data.cartId, secret);
    return response;
  } catch { return noStoreJson({ message: "Service unavailable" }, 503); }
}
