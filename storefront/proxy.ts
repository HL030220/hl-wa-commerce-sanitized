import { NextRequest, NextResponse } from "next/server";
import { ATTRIBUTION_COOKIE, encodeAttribution } from "./app/lib/ads-attribution";
import { isSecureCookieEnabled } from "./app/lib/session-cookie";

export function proxy(request: NextRequest) {
  if (!process.env.ADS_WEBHOOK_URL?.trim() || request.method !== "GET") return;
  const attribution = encodeAttribution(request.nextUrl.searchParams, request.cookies.get(ATTRIBUTION_COOKIE)?.value);
  if (!attribution) return;

  const response = NextResponse.next();
  response.headers.set("Cache-Control", "private, no-store");
  response.cookies.set(ATTRIBUTION_COOKIE, attribution, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureCookieEnabled(),
    path: "/",
  });
  // Clear the legacy checkout-scoped cookie so it cannot shadow the current attribution.
  const legacyCookie = `${ATTRIBUTION_COOKIE}=; Path=/api/checkout/details; Max-Age=0; HttpOnly; SameSite=Lax`;
  response.headers.append("Set-Cookie", isSecureCookieEnabled() ? `${legacyCookie}; Secure` : legacyCookie);
  return response;
}

export const config = {
  matcher: [{
    source: "/((?!api/|_next/|.*\\..*).*)",
    missing: [
      { type: "header", key: "next-router-prefetch" },
      { type: "header", key: "purpose", value: "prefetch" },
      { type: "header", key: "sec-purpose", value: "prefetch.*" },
    ],
  }],
};
