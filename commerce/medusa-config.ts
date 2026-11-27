import { defineConfig, loadEnv } from "@medusajs/framework/utils"
import { adminBrand, adminBrandOptimizer } from "./src/lib/admin-brand"
import { paymentConfig } from "./src/lib/payment-config"

loadEnv(process.env.NODE_ENV || "development", process.cwd())
const payments = paymentConfig()

module.exports = defineConfig({
  admin: {
    path: "/app",
    vite: () => ({
      plugins: [adminBrand],
      optimizeDeps: { rolldownOptions: { plugins: [adminBrandOptimizer] } },
    }),
  },
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
    redisUrl: process.env.REDIS_URL,
    // Compose 的演示后台通过本机 HTTP 访问，其他环境沿用框架的 Cookie 配置。
    cookieOptions: process.env.HL_LOCAL_HTTP === "true"
      ? { secure: false, sameSite: "lax" }
      : undefined,
    http: {
      storeCors: process.env.STORE_CORS || "http://localhost:3000",
      adminCors: process.env.ADMIN_CORS || "http://localhost:9000",
      authCors: process.env.AUTH_CORS || "http://localhost:3000,http://localhost:9000",
      jwtSecret: process.env.JWT_SECRET || "development-jwt-secret",
      cookieSecret: process.env.COOKIE_SECRET || "development-cookie-secret",
    },
  },
  modules: [
    ...(payments.mode === "stripe" ? [{
      resolve: "@medusajs/medusa/payment",
      options: { providers: [{
        resolve: "@medusajs/medusa/payment-stripe",
        id: "stripe",
        options: { apiKey: payments.apiKey, webhookSecret: payments.webhookSecret, capture: true },
      }] },
    }] : []),
    {
      resolve: "@medusajs/medusa/event-bus-redis",
      options: { redisUrl: process.env.REDIS_URL, jobOptions: { attempts: 4, backoff: { type: "exponential", delay: 5_000 } } },
    },
    { resolve: "@medusajs/medusa/workflow-engine-redis", options: { redis: { redisUrl: process.env.REDIS_URL } } },
    { resolve: "@medusajs/medusa/locking", options: { providers: [{ resolve: "@medusajs/medusa/locking-redis", id: "locking-redis", is_default: true, options: { redisUrl: process.env.REDIS_URL } }] } },
  ],
})

