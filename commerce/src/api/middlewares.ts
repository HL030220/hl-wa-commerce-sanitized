import { defineMiddlewares } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { timingSafeEqual } from "node:crypto"
import {
  attachCartSecretHash,
  CART_SECRET_HEADER,
  generateSecret,
  loadOwnedCart,
  loadOwnedCartByPaymentCollection,
  lockOrderBrowserActivationSecret,
  ORDER_ACTIVATION_SECRET_HEADER,
  ORDER_UPDATES_OPT_IN_RESPONSE_HEADER,
  sanitizeCartQueryOnRequest,
  sanitizeCartResponseBody,
  stripPaymentSessionDataFromCollection,
  stripProtectedMetadata,
  WA_ACTIVATION_SECRET_RESPONSE_HEADER,
  type OwnershipDb,
} from "../lib/cart-ownership"
import { paymentConfig, STRIPE_PROVIDER } from "../lib/payment-config"
import { inspectCartStripePayments, sanitizeErrorMessage } from "../lib/stripe-reconciliation"
import { isActivationEligible } from "../lib/wa-activation"

function decodeSegment(raw: string | undefined): string {
  if (!raw) return ""
  try {
    return decodeURIComponent(raw)
  } catch {
    return ""
  }
}

function requestPathname(req: { path?: string; baseUrl?: string; originalUrl?: string }): string {
  if (typeof req.originalUrl === "string" && req.originalUrl.startsWith("/")) {
    return req.originalUrl.split("?")[0]
  }
  return `${req.baseUrl || ""}${req.path || ""}`
}

function sendCartNotFound(res: any) {
  res.setHeader?.("Cache-Control", "no-store")
  res.status(404).json({ message: "Cart not found" })
}

function sendPaymentCollectionNotFound(res: any) {
  res.setHeader?.("Cache-Control", "no-store")
  res.status(404).json({ message: "Payment collection not found" })
}

export default defineMiddlewares({
  routes: [{
    matcher: "/internal/commerce/{*path}",
    middlewares: [(req, res, next) => {
      const secret = process.env.COMMERCE_INTERNAL_TOKEN
      const header = req.headers.authorization
      const expected = secret ? Buffer.from(`Bearer ${secret}`) : Buffer.alloc(0)
      const received = typeof header === "string" ? Buffer.from(header) : Buffer.alloc(0)
      if (!secret || expected.length !== received.length || !timingSafeEqual(expected, received)) {
        res.status(401).json({ message: "Unauthorized" })
        return
      }
      next()
    }],
  }, {
    matcher: /^\/store\/carts(?:\/[^/]+)?\/?$/,
    method: ["POST"],
    middlewares: [(req, _res, next) => {
      // 购物车 metadata 会复制到订单，保留内部字段禁止由客户端写入。
      stripProtectedMetadata(req.body)
      stripProtectedMetadata(req.validatedBody)
      next()
    }],
  }, {
    matcher: /^\/store\/carts\/?$/,
    method: ["POST"],
    middlewares: [(req, res, next) => {
      // 新建购物车前置签发随机密钥，将哈希写入 metadata 并在 2xx 响应头单次返回明文密钥。
      sanitizeCartQueryOnRequest(req as any)
      const { secret, hash } = generateSecret()
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
        if (req.body === undefined) req.body = {}
      }
      attachCartSecretHash(req.body, hash)
      attachCartSecretHash(req.validatedBody, hash)
      res.setHeader?.("Cache-Control", "no-store")
      const json = res.json.bind(res)
      res.json = ((body: unknown) => {
        const status = (res as any).statusCode ?? 200
        if (status >= 200 && status < 300) {
          res.setHeader?.(CART_SECRET_HEADER, secret)
        }
        res.setHeader?.("Cache-Control", "no-store")
        sanitizeCartResponseBody(body)
        return json(body)
      }) as typeof res.json
      next()
    }],
  }, {
    matcher: /^\/store\/carts\/([^/]+)(?:\/(.*))?\/?$/,
    method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    middlewares: [async (req, res, next) => {
      const pathname = requestPathname(req)
      const match = /^\/store\/carts\/([^/]+)(?:\/(.*))?\/?$/.exec(pathname)
      const cartId = decodeSegment(match?.[1] ?? req.params?.id)
      const subpath = (match?.[2] || "").replace(/\/+$/, "")
      // 号码激活路由使用独立的 X-Order-Activation-Secret 校验。
      if (subpath === "telegram-activation" || subpath === "wa-activation" || subpath.startsWith("wa-activation/")) {
        next()
        return
      }
      sanitizeCartQueryOnRequest(req as any)
      res.setHeader?.("Cache-Control", "no-store")

      const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as OwnershipDb
      const owned = await loadOwnedCart(db, cartId, req.headers?.[CART_SECRET_HEADER])
      if (!owned) {
        sendCartNotFound(res)
        return
      }
      if (owned.completed_at != null && req.method !== "GET" && subpath !== "complete") {
        res.status(409).json({ message: "Cart is already completed" })
        return
      }

      const json = res.json.bind(res)
      if (subpath === "complete" && req.method === "POST") {
        let completionHandled = false
        const triggerFailureReconcile = () => {
          if (completionHandled) return
          completionHandled = true
          try {
            if (paymentConfig().mode !== "stripe") return
          } catch {
            return
          }
          void inspectCartStripePayments(req.scope, cartId).catch((err) => {
            try {
              const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
              logger.error(
                `Immediate Stripe payment reconciliation failed for ${cartId}: ${sanitizeErrorMessage(err)}`,
              )
            } catch {
              // 单元测试中若未注册 logger 则静默忽略
            }
          })
        }
        ;(res as any).once?.("finish", () => {
          const status = (res as any).statusCode ?? 200
          if (status >= 400) {
            triggerFailureReconcile()
          }
        })
        res.json = ((body: unknown) => {
          res.setHeader?.("Cache-Control", "no-store")
          sanitizeCartResponseBody(body)
          if (body && typeof body === "object") {
            const payload = body as { type?: unknown; order?: { id?: unknown }; orders?: unknown }
            if (payload.type === "order" && payload.order) {
              completionHandled = true
              void lockOrderBrowserActivationSecret(
                db,
                cartId,
                payload.order.id,
                req.headers?.[ORDER_ACTIVATION_SECRET_HEADER],
              )
                .then((issuedSecret) => {
                  res.setHeader?.(ORDER_UPDATES_OPT_IN_RESPONSE_HEADER, String(isActivationEligible(cartId, owned.metadata)))
                  if (issuedSecret) {
                    res.setHeader?.(WA_ACTIVATION_SECRET_RESPONSE_HEADER, issuedSecret)
                  }
                  stripProtectedMetadata(payload.order)
                  if (Array.isArray(payload.orders)) payload.orders.forEach(stripProtectedMetadata)
                  json(body)
                })
                .catch(next)
              return res
            }
            if (payload.type === "cart") {
              triggerFailureReconcile()
            }
            stripProtectedMetadata(payload.order)
            if (Array.isArray(payload.orders)) payload.orders.forEach(stripProtectedMetadata)
          }
          return json(body)
        }) as typeof res.json
      } else {
        res.json = ((body: unknown) => {
          res.setHeader?.("Cache-Control", "no-store")
          sanitizeCartResponseBody(body)
          return json(body)
        }) as typeof res.json
      }
      next()
    }],
  }, {
    matcher: /^\/store\/shipping-options(?:\/([^/]+)\/calculate)?\/?$/,
    method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    middlewares: [async (req, res, next) => {
      res.setHeader?.("Cache-Control", "no-store")
      const isCalculate = /\/calculate\/?$/.test(requestPathname(req))
      const cartId = isCalculate ? (req.body as { cart_id?: unknown } | undefined)?.cart_id : req.query?.cart_id
      const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as OwnershipDb
      const owned = await loadOwnedCart(db, cartId, req.headers?.[CART_SECRET_HEADER])
      if (!owned || owned.completed_at != null) {
        sendCartNotFound(res)
        return
      }
      next()
    }],
  }, {
    matcher: /^\/store\/payment-collections\/?$/,
    method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    middlewares: [async (req, res, next) => {
      res.setHeader?.("Cache-Control", "no-store")
      const cartId = (req.body as { cart_id?: unknown } | undefined)?.cart_id
      const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as OwnershipDb
      const owned = await loadOwnedCart(db, cartId, req.headers?.[CART_SECRET_HEADER])
      if (!owned || owned.completed_at != null) {
        sendPaymentCollectionNotFound(res)
        return
      }
      const json = res.json.bind(res)
      res.json = ((body: unknown) => {
        if (body && typeof body === "object") {
          stripPaymentSessionDataFromCollection((body as { payment_collection?: unknown }).payment_collection)
        }
        return json(body)
      }) as typeof res.json
      next()
    }],
  }, {
    matcher: /^\/store\/payment-collections\/([^/]+)(?:\/(.*))?\/?$/,
    method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    middlewares: [async (req, res, next) => {
      res.setHeader?.("Cache-Control", "no-store")
      const pathname = requestPathname(req)
      const match = /^\/store\/payment-collections\/([^/]+)(?:\/(.*))?\/?$/.exec(pathname)
      const collectionId = decodeSegment(match?.[1] ?? req.params?.id)
      const subpath = (match?.[2] || "").replace(/\/+$/, "")
      const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as OwnershipDb
      const owned = await loadOwnedCartByPaymentCollection(db, collectionId, req.headers?.[CART_SECRET_HEADER])
      if (!owned || owned.completed_at != null) {
        sendPaymentCollectionNotFound(res)
        return
      }
      // 仅 POST /store/payment-collections/:id/payment-sessions 允许返回 payment_sessions.data。
      const allowSessionData = req.method === "POST" && subpath === "payment-sessions"
      if (!allowSessionData) {
        const json = res.json.bind(res)
        res.json = ((body: unknown) => {
          if (body && typeof body === "object") {
            stripPaymentSessionDataFromCollection((body as { payment_collection?: unknown }).payment_collection)
          }
          return json(body)
        }) as typeof res.json
      }
      next()
    }],
  }, {
    matcher: /^\/store\/orders(?:\/.*)?\/?$/,
    method: ["GET", "POST"],
    middlewares: [(_req, res, next) => {
      const json = res.json.bind(res)
      res.json = (body: unknown) => {
        if (body && typeof body === "object") {
          const { order, orders } = body as { order?: unknown; orders?: unknown }
          stripProtectedMetadata(order)
          if (Array.isArray(orders)) orders.forEach(stripProtectedMetadata)
        }
        return json(body)
      }
      next()
    }],
  }, {
    matcher: "/store/payment-collections/:id/payment-sessions",
    method: ["POST"],
    middlewares: [(req, res, next) => {
      if (paymentConfig().mode === "stripe") {
        const body = req.body as { provider_id?: string } | undefined
        if (body?.provider_id !== STRIPE_PROVIDER) {
          res.status(400).json({ message: "This checkout requires Stripe payment" })
          return
        }
        // 支付方式及自动请款由服务端决定，避免浏览器覆盖 Stripe 参数。
        req.body = { provider_id: STRIPE_PROVIDER, data: { payment_method_types: ["fpx", "card", "grabpay"] } }
      }
      next()
    }],
  }],
})
