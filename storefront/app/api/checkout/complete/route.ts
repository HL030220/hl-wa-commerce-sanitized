import { NextRequest } from "next/server";
import {
  clearCartCookie,
  enforceCsrf,
  evictCachedStripeClientSecret,
  fetchCheckoutPaymentSettings,
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  readCartCookie,
  readWaActCookie,
  writeWaActCookie,
} from "../../../lib/hl-bff";
import {
  ORDER_ACTIVATION_SECRET_HEADER,
  ORDER_UPDATES_OPT_IN_RESPONSE_HEADER,
  projectPublicOrderReceipt,
  WA_ACTIVATION_SECRET_RESPONSE_HEADER,
} from "../../../lib/session-cookie";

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

  const existingAct = readWaActCookie(request).session;
  const extraHeaders: Record<string, string> = {};
  if (existingAct && existingAct.cartId === session.cartId) {
    extraHeaders[ORDER_ACTIVATION_SECRET_HEADER] = existingAct.actSecret;
  }

  try {
    const [completeResponse, paymentSettings] = await Promise.all([
      hlStoreFetch(`carts/${encodeURIComponent(session.cartId)}/complete`, {
        method: "POST",
        cartSecret: session.secret,
        extraHeaders,
        body: {},
      }),
      fetchCheckoutPaymentSettings(),
    ]);

    if (completeResponse.status === 404) {
      const response = noStoreJson({ message: "Cart not found" }, 404);
      clearCartCookie(response);
      return response;
    }
    if (!completeResponse.ok) {
      return noStoreJson({ message: "Order could not be completed" }, completeResponse.status);
    }

    const result = (await completeResponse.json()) as {
      type?: string;
      order?: Record<string, unknown>;
      error?: { message?: string };
    };
    if (result.type !== "order" || !result.order) {
      return noStoreJson(
        { message: result.error?.message || "Order payment has not been completed yet" },
        409,
      );
    }

    evictCachedStripeClientSecret(session.cartId, session.secret);
    const paymentMode =
      paymentSettings.mode === "demo"
        ? "demo"
        : paymentSettings.test
          ? "stripe-test"
          : "stripe-live";

    const optIn = completeResponse.headers.get(ORDER_UPDATES_OPT_IN_RESPONSE_HEADER);
    const response = noStoreJson({
      order: projectPublicOrderReceipt(result.order, paymentMode, optIn === null ? undefined : optIn === "true"),
    });
    // 成单成功后立即清除活跃购物车 Cookie，并在收到单次激活密钥时种下 sf_wa_act Cookie
    clearCartCookie(response);
    const activationSecret = completeResponse.headers.get(WA_ACTIVATION_SECRET_RESPONSE_HEADER);
    if (activationSecret) {
      writeWaActCookie(response, session.cartId, activationSecret);
    }
    return response;
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}
