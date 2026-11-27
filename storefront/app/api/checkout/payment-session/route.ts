import { NextRequest } from "next/server";
import {
  cacheStripeClientSecret,
  CART_QUERY_FIELDS,
  clearCartCookie,
  enforceCsrf,
  fetchCheckoutPaymentSettings,
  getCachedStripeClientSecret,
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  readCartCookie,
} from "../../../lib/hl-bff";

export const dynamic = "force-dynamic";

type PaymentSessionSummary = {
  id?: string;
  provider_id?: string;
  amount?: number;
  currency_code?: string;
  status?: string;
  data?: { client_secret?: string };
};

type PaymentCollectionSummary = {
  id?: string;
  payment_sessions?: PaymentSessionSummary[];
};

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
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return noStoreJson({ message: "Invalid payment session request" }, 400);
  }
  const { shippingOptionId, recreate } = body as {
    shippingOptionId?: unknown;
    recreate?: unknown;
  };
  if (typeof shippingOptionId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(shippingOptionId)) {
    return noStoreJson({ message: "Invalid shipping option" }, 400);
  }

  try {
    // 1. 绑定所选运费选项并获取最新购物车总额及支付集合
    const shippingResponse = await hlStoreFetch(
      `carts/${encodeURIComponent(session.cartId)}/shipping-methods?fields=${CART_QUERY_FIELDS}`,
      {
        method: "POST",
        cartSecret: session.secret,
        body: { option_id: shippingOptionId },
      },
    );
    if (shippingResponse.status === 404) {
      const response = noStoreJson({ message: "Cart not found" }, 404);
      clearCartCookie(response);
      return response;
    }
    if (!shippingResponse.ok) {
      return noStoreJson({ message: "Could not apply shipping method" }, shippingResponse.status);
    }

    const cartResponse = await hlStoreFetch(
      `carts/${encodeURIComponent(session.cartId)}?fields=${CART_QUERY_FIELDS}`,
      { cartSecret: session.secret },
    );
    if (!cartResponse.ok) {
      return noStoreJson({ message: "Could not refresh cart totals" }, cartResponse.status);
    }
    const cartPayload = (await cartResponse.json()) as {
      cart?: {
        total?: number;
        currency_code?: string;
        completed_at?: string | null;
        payment_collection?: PaymentCollectionSummary;
      };
    };
    const cart = cartPayload.cart;
    if (!cart) {
      const response = noStoreJson({ message: "Cart not found" }, 404);
      clearCartCookie(response);
      return response;
    }
    if (cart.completed_at) {
      return noStoreJson({ message: "Cart is already completed" }, 409);
    }

    // 2. 获取当前支付模式配置并确保存在 payment_collection
    const paymentSettings = await fetchCheckoutPaymentSettings();
    let collection = cart.payment_collection;
    if (!collection?.id) {
      const colResponse = await hlStoreFetch("payment-collections", {
        method: "POST",
        cartSecret: session.secret,
        body: { cart_id: session.cartId },
      });
      if (!colResponse.ok) {
        return noStoreJson({ message: "Could not initialize payment collection" }, colResponse.status);
      }
      const colPayload = (await colResponse.json()) as {
        payment_collection?: PaymentCollectionSummary;
      };
      collection = colPayload.payment_collection;
    }
    if (!collection?.id) {
      return noStoreJson({ message: "Payment collection unavailable" }, 502);
    }

    const totalAmount = Number(cart.total ?? 0);
    const currencyCode = String(cart.currency_code || "myr").toLowerCase();

    // 3. demo 模式：确保匹配总额与币种的默认测试支付会话存在
    if (paymentSettings.mode === "demo") {
      const hasMatchingDemoSession = collection.payment_sessions?.some(
        (entry) =>
          entry.provider_id === paymentSettings.provider &&
          entry.status === "pending" &&
          Number(entry.amount) === totalAmount &&
          String(entry.currency_code || "").toLowerCase() === currencyCode,
      );
      if (!hasMatchingDemoSession) {
        const sessionResponse = await hlStoreFetch(
          `payment-collections/${encodeURIComponent(collection.id)}/payment-sessions`,
          {
            method: "POST",
            cartSecret: session.secret,
            body: { provider_id: paymentSettings.provider },
          },
        );
        if (!sessionResponse.ok) {
          return noStoreJson({ message: "Could not create test payment session" }, sessionResponse.status);
        }
      }
      return noStoreJson({ mode: "demo" });
    }

    // 4. stripe 模式：优先复用金额与币种一致的有效缓存会话，否则新建并仅提取返回 clientSecret
    if (recreate !== true) {
      const existingStripe = collection.payment_sessions?.find(
        (entry) =>
          entry.provider_id === paymentSettings.provider &&
          entry.status === "pending" &&
          Number(entry.amount) === totalAmount &&
          String(entry.currency_code || "").toLowerCase() === currencyCode &&
          typeof entry.id === "string",
      );
      if (existingStripe?.id) {
        const cachedSecret = getCachedStripeClientSecret(
          session.cartId,
          session.secret,
          existingStripe.id,
          totalAmount,
          currencyCode,
        );
        if (cachedSecret) {
          return noStoreJson({ mode: "stripe", clientSecret: cachedSecret });
        }
      }
    }

    const fields = encodeURIComponent("+payment_sessions.data");
    const stripeResponse = await hlStoreFetch(
      `payment-collections/${encodeURIComponent(collection.id)}/payment-sessions?fields=${fields}`,
      {
        method: "POST",
        cartSecret: session.secret,
        body: { provider_id: paymentSettings.provider },
      },
    );
    if (!stripeResponse.ok) {
      return noStoreJson({ message: "Could not initialize Stripe payment session" }, stripeResponse.status);
    }
    const stripePayload = (await stripeResponse.json()) as {
      payment_collection?: PaymentCollectionSummary;
    };
    const createdSession = stripePayload.payment_collection?.payment_sessions?.find(
      (entry) => entry.provider_id === paymentSettings.provider,
    );
    const clientSecret = createdSession?.data?.client_secret;
    if (typeof clientSecret !== "string" || !clientSecret) {
      return noStoreJson({ message: "Stripe payment session unavailable" }, 502);
    }
    if (createdSession?.id) {
      cacheStripeClientSecret(session.cartId, session.secret, {
        sessionId: createdSession.id,
        amount: totalAmount,
        currencyCode,
        clientSecret,
      });
    }

    return noStoreJson({ mode: "stripe", clientSecret });
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}
