import { createHash, randomUUID } from "node:crypto"
import Stripe from "stripe"
import { completeCartWorkflow } from "@medusajs/medusa/core-flows"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"
import { paymentConfig, STRIPE_PROVIDER } from "./payment-config"

// 与 @medusajs/payment-stripe 锁定的 Stripe API 版本保持一致
export const STRIPE_RECONCILE_API_VERSION = "2024-04-10"
export const STRIPE_RECONCILE_CONSUMER = "stripe_auto_capture"
export const STRIPE_RECONCILE_RUN_LOCK_KEY = "stripe-payment-reconcile:run"
export const STRIPE_RECONCILE_ADAPTER_TOKEN = "stripeReconcileAdapterOverride"

// 写入购物车 metadata 的持久化退款锁：一旦对账开始退款，阻止迟到的重投回调或浏览器请求再次建单
export const REFUND_LOCK_METADATA_KEY = "payment_reconciliation_refund_locked_at"
// 已全额退款后若意外出现关联订单，转入人工队列且禁止被自动结案覆盖
export const ORDER_AFTER_REFUND_CODE = "order_created_after_refund"

export const openIncidentStatuses = [
  "detected",
  "retrying_order",
  "refund_pending",
  "refund_failed",
  "manual_review",
] as const

export const terminalIncidentStatuses = [
  "order_created",
  "refunded",
  "resolved",
] as const

export const allIncidentStatuses = [
  ...openIncidentStatuses,
  ...terminalIncidentStatuses,
] as const

export type IncidentStatus = (typeof allIncidentStatuses)[number]
export type ResolutionTarget = "auto" | "order" | "refund"
export type DetectionSource =
  | "checkout_complete_hook"
  | "scheduled_reconcile"
  | "admin_manual_scan"
  | "admin_action"

// 自动退款失败后的指数退避间隔（秒）
const REFUND_BACKOFF_SECONDS = [30, 60, 120, 300, 900, 1800] as const
// 自动建单瞬时错误重试间隔（秒）
const ORDER_BACKOFF_SECONDS = [15, 60] as const

export interface ReconcileQueryRunner {
  raw(sql: string, bindings?: unknown[]): Promise<{ rows: any[] }>
}

export interface ReconcileDb extends ReconcileQueryRunner {
  transaction<T>(fn: (trx: ReconcileQueryRunner) => Promise<T>): Promise<T>
}

export interface ReconcileStripeIntentSummary {
  id: string
  status: string
  currency: string
  amount: number
  amountReceived: number
  amountRefunded: number
  terminalFailedRefundCount: number
  hasPendingRefund: boolean
  latestRefundId: string | null
  sessionId: string | null
  createdUnix: number
}

export interface ReconcileStripeRefundResult {
  id: string
  status: "succeeded" | "pending" | "failed" | "canceled"
  amount: number
}

export interface StripeReconcileAdapter {
  listSucceededIntents(params: {
    createdGte: number
    createdLte: number
  }): Promise<ReconcileStripeIntentSummary[]>
  retrieveIntentSummary(paymentIntentId: string): Promise<ReconcileStripeIntentSummary>
  createRefund(params: {
    paymentIntentId: string
    amountSmallestUnit: number
    idempotencyKey: string
    sessionId?: string | null
    incidentId: string
  }): Promise<ReconcileStripeRefundResult>
}

export interface ReconciliationSettings {
  cron: string
  lookbackSeconds: number
  overlapSeconds: number
  graceSeconds: number
  maxOrderAttempts: number
  maxRefundAttempts: number
}

export interface IncidentRow {
  id: string
  payment_intent_id: string
  payment_session_id: string | null
  payment_collection_id: string | null
  payment_id: string | null
  cart_id: string | null
  order_id: string | null
  order_display_id: number | null
  refund_id: string | null
  currency_code: string
  amount_captured: number
  amount_refunded: number
  status: IncidentStatus
  detection_source: string
  resolution_target: ResolutionTarget
  order_attempt_count: number
  refund_attempt_count: number
  next_attempt_at: string | Date
  lease_expires_at: string | Date | null
  failure_code: string | null
  last_error: string | null
  detected_at: string | Date
  resolved_at: string | Date | null
  created_at: string | Date
  updated_at: string | Date
}

export interface ReconcileRunOptions {
  source?: DetectionSource
  paymentIntentId?: string
  cartId?: string
  lookbackSeconds?: number
  graceSeconds?: number
  skipIfRunning?: boolean
  adapter?: StripeReconcileAdapter
  completeCart?: (cartId: string) => Promise<void>
  now?: Date
}

export interface ReconcileRunSummary {
  skipped: boolean
  reason?: string
  scannedIntents: number
  processedIncidents: number
  errorCount: number
  outcomes: Array<{
    paymentIntentId: string
    incidentId?: string
    status: IncidentStatus | "ignored" | "error"
    orderDisplayId?: number | null
    refundId?: number | string | null
    failureCode?: string | null
  }>
}

function parseIntSetting(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${name}`)
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`Invalid ${name}`)
  }
  return num
}

export function reconciliationConfig(): ReconciliationSettings {
  return {
    cron: process.env.STRIPE_RECONCILE_CRON?.trim() || "*/1 * * * *",
    lookbackSeconds: parseIntSetting("STRIPE_RECONCILE_LOOKBACK_SECONDS", 86_400, 60, 2_592_000),
    overlapSeconds: parseIntSetting("STRIPE_RECONCILE_OVERLAP_SECONDS", 3_600, 60, 604_800),
    graceSeconds: parseIntSetting("STRIPE_RECONCILE_GRACE_SECONDS", 45, 0, 3_600),
    maxOrderAttempts: parseIntSetting("STRIPE_RECONCILE_MAX_ORDER_ATTEMPTS", 2, 0, 10),
    maxRefundAttempts: parseIntSetting("STRIPE_RECONCILE_MAX_REFUND_ATTEMPTS", 6, 1, 20),
  }
}

// 币种最小单位换算（对齐 Stripe 官方与 @medusajs/payment-stripe 规则）
function getCurrencyMultiplier(currency: string): number {
  const zeroDecimal = new Set([
    "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA",
    "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
  ])
  const threeDecimal = new Set(["BHD", "IQD", "JOD", "KWD", "OMR", "TND"])
  const upper = currency.toUpperCase()
  if (zeroDecimal.has(upper)) return 1
  if (threeDecimal.has(upper)) return 1000
  return 100
}

export function toSmallestUnit(amountMajor: number | string, currency: string): number {
  const multiplier = getCurrencyMultiplier(currency)
  const numeric = Math.round(Number(amountMajor) * multiplier)
  if (multiplier === 1000) {
    return Math.ceil(numeric / 10) * 10
  }
  return numeric
}

export function fromSmallestUnit(amountSmallest: number, currency: string): number {
  const multiplier = getCurrencyMultiplier(currency)
  return Number(amountSmallest) / multiplier
}

// 脱敏并截断错误消息，避免把长栈、API 密钥或手机号写入数据库
export function sanitizeErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Unexpected reconciliation error"
  const masked = raw
    .replace(/\b(?:sk|pk|rk|whsec)_[A-Za-z0-9_]+\b/g, "[REDACTED_KEY]")
    .replace(/\+[1-9]\d{6,14}\b/g, "[REDACTED_PHONE]")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim()
  return masked.slice(0, 500) || "Unexpected reconciliation error"
}

export function isValidPaymentIntentId(value: unknown): value is string {
  return typeof value === "string" && /^pi_[A-Za-z0-9_]{3,120}$/.test(value)
}

export function isValidIncidentId(value: unknown): value is string {
  return typeof value === "string" && /^spi_[A-Za-z0-9_-]{8,80}$/.test(value)
}

/**
 * 生成唯一确定性的 Stripe 退款幂等键：
 * - 当网络超时/503 结果未知（未在 Stripe 生成终态 failed/canceled 退款对象）时，保持完全相同的幂等键防止重复退钱；
 * - 当此前已有部分退款（amountAlreadyRefunded 变化）或 Stripe 已明确产生终态失败退款对象（terminalFailedRefundCount 递增）时，
 *   确定性演进幂等键，避免被旧失败幂等键锁死 24 小时。
 */
export function refundIdempotencyKeyForIntent(
  paymentIntentId: string,
  amountAlreadyRefunded = 0,
  terminalFailedRefundCount = 0,
): string {
  return `stripe_reconcile_refund:${paymentIntentId}:r${amountAlreadyRefunded}:f${terminalFailedRefundCount}`
}

// 按数据库实例做一次性幂等建表与旧表归并缓存
const initializedDbs = new WeakSet<object>()
const initializingDbs = new WeakMap<object, Promise<void>>()

export async function ensureStripeReconciliationSchema(db: ReconcileQueryRunner): Promise<void> {
  const key = db as unknown as object
  if (initializedDbs.has(key)) return
  const inFlight = initializingDbs.get(key)
  if (inFlight) {
    await inFlight
    return
  }

  const task = (async () => {
    await db.raw(`
      CREATE TABLE IF NOT EXISTS stripe_payment_reconcile_checkpoint (
        consumer text PRIMARY KEY,
        last_stripe_created_gte bigint NOT NULL,
        last_run_at timestamptz,
        last_finished_at timestamptz,
        last_error text,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `)

    await db.raw(`
      CREATE TABLE IF NOT EXISTS stripe_payment_incidents (
        id text PRIMARY KEY,
        payment_intent_id text NOT NULL UNIQUE,
        payment_session_id text,
        payment_collection_id text,
        payment_id text,
        cart_id text,
        order_id text,
        order_display_id integer,
        refund_id text,
        currency_code text NOT NULL,
        amount_captured integer NOT NULL,
        amount_refunded integer NOT NULL DEFAULT 0,
        status text NOT NULL CHECK (status IN (
          'detected',
          'retrying_order',
          'refund_pending',
          'refund_failed',
          'manual_review',
          'order_created',
          'refunded',
          'resolved'
        )),
        detection_source text NOT NULL,
        resolution_target text NOT NULL DEFAULT 'auto' CHECK (resolution_target IN ('auto', 'order', 'refund')),
        order_attempt_count integer NOT NULL DEFAULT 0,
        refund_attempt_count integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        lease_expires_at timestamptz,
        failure_code text,
        last_error text,
        detected_at timestamptz NOT NULL DEFAULT now(),
        resolved_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `)

    await db.raw(`
      CREATE INDEX IF NOT EXISTS stripe_payment_incidents_open_due_idx
        ON stripe_payment_incidents (next_attempt_at ASC, id ASC)
        WHERE status IN ('detected', 'retrying_order', 'refund_pending', 'refund_failed', 'manual_review')
    `)

    await db.raw(`
      CREATE INDEX IF NOT EXISTS stripe_payment_incidents_cart_idx
        ON stripe_payment_incidents (cart_id)
        WHERE cart_id IS NOT NULL
    `)

    await db.raw(`
      CREATE INDEX IF NOT EXISTS stripe_payment_incidents_status_idx
        ON stripe_payment_incidents (status, updated_at DESC)
    `)

    await db.raw(`
      CREATE TABLE IF NOT EXISTS stripe_payment_incident_events (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        incident_id text NOT NULL REFERENCES stripe_payment_incidents(id) ON DELETE CASCADE,
        actor_type text NOT NULL CHECK (actor_type IN ('system', 'admin')),
        actor_id text NOT NULL,
        action text NOT NULL,
        from_status text,
        to_status text NOT NULL,
        idempotency_key text,
        request_fingerprint text,
        reason text NOT NULL,
        details jsonb,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `)

    await db.raw(`
      CREATE INDEX IF NOT EXISTS stripe_payment_incident_events_incident_idx
        ON stripe_payment_incident_events (incident_id, id ASC)
    `)

    await db.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS stripe_payment_incident_events_idem_idx
        ON stripe_payment_incident_events (actor_id, action, incident_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL
    `)

    // 旧表标为已退款的记录也进入回查队列，成功金额由 Stripe 确认。
    const legacyCheck = await db.raw(
      `SELECT to_regclass('public.payment_reconciliation_case') AS legacy_table`,
    )
    if (legacyCheck.rows[0]?.legacy_table) {
      await db.raw(`
        INSERT INTO stripe_payment_incidents (
          id, payment_intent_id, payment_session_id, cart_id, order_id, refund_id,
          currency_code, amount_captured, amount_refunded, status, detection_source,
          resolution_target, order_attempt_count, refund_attempt_count, next_attempt_at,
          failure_code, last_error, detected_at, resolved_at, created_at, updated_at
        )
        SELECT
          'spi_leg_' || substr(md5(prc.id), 1, 24),
          prc.payment_intent_id,
          prc.payment_session_id,
          prc.cart_id,
          prc.order_id,
          prc.refund_id,
          lower(prc.currency_code),
          prc.amount,
          0,
          CASE prc.status
            WHEN 'open' THEN 'detected'
            WHEN 'refund_pending' THEN 'refund_pending'
            WHEN 'retry_scheduled' THEN 'refund_failed'
            WHEN 'needs_manual' THEN 'manual_review'
            WHEN 'resolved_order' THEN 'order_created'
            WHEN 'resolved_refunded' THEN 'refund_pending'
            WHEN 'resolved_manual' THEN 'resolved'
            ELSE 'detected'
          END,
          'scheduled_reconcile',
          CASE
            WHEN prc.status IN ('refund_pending', 'retry_scheduled', 'resolved_refunded') OR prc.refund_attempts > 0
              THEN 'refund'
            ELSE 'auto'
          END,
          prc.order_attempts,
          prc.refund_attempts,
          COALESCE(prc.next_attempt_at, now()),
          CASE WHEN prc.status = 'resolved_refunded' THEN 'legacy_refund_unverified' ELSE prc.manual_reason END,
          prc.last_error,
          COALESCE(prc.paid_at, prc.created_at, now()),
          CASE WHEN prc.status = 'resolved_refunded' THEN NULL ELSE prc.resolved_at END,
          COALESCE(prc.created_at, now()),
          COALESCE(prc.updated_at, now())
        FROM payment_reconciliation_case prc
        WHERE prc.deleted_at IS NULL
        ON CONFLICT (payment_intent_id) DO UPDATE
        SET order_id = COALESCE(stripe_payment_incidents.order_id, EXCLUDED.order_id),
            refund_id = COALESCE(stripe_payment_incidents.refund_id, EXCLUDED.refund_id),
            payment_session_id = COALESCE(stripe_payment_incidents.payment_session_id, EXCLUDED.payment_session_id),
            cart_id = COALESCE(stripe_payment_incidents.cart_id, EXCLUDED.cart_id),
            order_attempt_count = GREATEST(stripe_payment_incidents.order_attempt_count, EXCLUDED.order_attempt_count),
            refund_attempt_count = GREATEST(stripe_payment_incidents.refund_attempt_count, EXCLUDED.refund_attempt_count),
            resolution_target = CASE
              WHEN stripe_payment_incidents.resolution_target = 'refund' OR EXCLUDED.resolution_target = 'refund'
                THEN 'refund'
              ELSE stripe_payment_incidents.resolution_target
            END,
            status = CASE
              WHEN COALESCE(stripe_payment_incidents.order_id, EXCLUDED.order_id) IS NOT NULL
                AND (
                  COALESCE(stripe_payment_incidents.refund_id, EXCLUDED.refund_id) IS NOT NULL
                  OR stripe_payment_incidents.status = 'refunded'
                  OR EXCLUDED.failure_code = 'legacy_refund_unverified'
                )
                THEN 'manual_review'
              WHEN EXCLUDED.status = 'manual_review' AND stripe_payment_incidents.status <> 'resolved'
                THEN 'manual_review'
              WHEN stripe_payment_incidents.status IN ('detected', 'retrying_order', 'refund_pending', 'refund_failed')
                THEN stripe_payment_incidents.status
              WHEN EXCLUDED.status IN ('detected', 'retrying_order', 'refund_pending', 'refund_failed')
                AND stripe_payment_incidents.status NOT IN ('order_created', 'refunded', 'resolved')
                AND EXCLUDED.failure_code IS DISTINCT FROM 'legacy_refund_unverified'
                THEN EXCLUDED.status
              ELSE stripe_payment_incidents.status
            END,
            failure_code = CASE
              WHEN COALESCE(stripe_payment_incidents.order_id, EXCLUDED.order_id) IS NOT NULL
                AND (
                  COALESCE(stripe_payment_incidents.refund_id, EXCLUDED.refund_id) IS NOT NULL
                  OR stripe_payment_incidents.status = 'refunded'
                  OR EXCLUDED.failure_code = 'legacy_refund_unverified'
                )
                THEN 'order_created_after_refund'
              ELSE COALESCE(stripe_payment_incidents.failure_code, EXCLUDED.failure_code)
            END,
            last_error = COALESCE(stripe_payment_incidents.last_error, EXCLUDED.last_error),
            resolved_at = CASE
              WHEN (
                COALESCE(stripe_payment_incidents.order_id, EXCLUDED.order_id) IS NOT NULL
                AND (
                  COALESCE(stripe_payment_incidents.refund_id, EXCLUDED.refund_id) IS NOT NULL
                  OR stripe_payment_incidents.status = 'refunded'
                  OR EXCLUDED.failure_code = 'legacy_refund_unverified'
                )
              ) OR (EXCLUDED.status = 'manual_review' AND stripe_payment_incidents.status <> 'resolved')
                THEN NULL
              ELSE COALESCE(stripe_payment_incidents.resolved_at, EXCLUDED.resolved_at)
            END,
            updated_at = now()
      `)
    }

    initializedDbs.add(key)
  })()

  initializingDbs.set(key, task)
  try {
    await task
  } finally {
    initializingDbs.delete(key)
  }
}

function summarizeStripeIntentObject(
  intent: Stripe.PaymentIntent,
  extraRefunds?: Stripe.Refund[],
): ReconcileStripeIntentSummary {
  const latestCharge =
    intent.latest_charge && typeof intent.latest_charge === "object"
      ? (intent.latest_charge as Stripe.Charge)
      : null
  let amountRefunded = latestCharge?.amount_refunded ?? 0
  let terminalFailedRefundCount = 0
  let hasPendingRefund = false
  let latestRefundId: string | null = latestCharge?.refunds?.data?.[0]?.id ?? null

  if (Array.isArray(extraRefunds)) {
    // 若传入了完整 refunds 列表，以实际退款对象状态为准（可准确反映异步失败/撤回）
    let succeededTotal = 0
    let lastSucceededId: string | null = null
    let firstPendingId: string | null = null
    // Stripe 默认倒序返回，反转为时间正序后取最后一笔成功退款
    const chronological = [...extraRefunds].reverse()
    for (const refund of chronological) {
      if (refund.status === "succeeded") {
        succeededTotal += refund.amount
        lastSucceededId = refund.id
      } else if (refund.status === "pending" || (refund.status as string) === "requires_action") {
        hasPendingRefund = true
        if (!firstPendingId) firstPendingId = refund.id
      } else if (refund.status === "failed" || refund.status === "canceled") {
        terminalFailedRefundCount += 1
      }
    }
    amountRefunded = succeededTotal
    latestRefundId = firstPendingId ?? lastSucceededId ?? extraRefunds[0]?.id ?? latestRefundId
  }

  const rawSessionId = intent.metadata?.session_id
  return {
    id: intent.id,
    status: intent.status,
    currency: String(intent.currency || "myr").toLowerCase(),
    amount: intent.amount ?? 0,
    amountReceived: intent.amount_received ?? 0,
    amountRefunded,
    terminalFailedRefundCount,
    hasPendingRefund,
    latestRefundId,
    sessionId: typeof rawSessionId === "string" && rawSessionId.trim() ? rawSessionId.trim() : null,
    createdUnix: intent.created ?? Math.floor(Date.now() / 1000),
  }
}

export function createStripeReconcileAdapter(apiKey: string): StripeReconcileAdapter {
  const client = new Stripe(apiKey, {
    apiVersion: STRIPE_RECONCILE_API_VERSION as any,
  })

  return {
    async listSucceededIntents({ createdGte, createdLte }) {
      if (createdLte < createdGte) return []
      const matched: ReconcileStripeIntentSummary[] = []
      let startingAfter: string | undefined

      for (let page = 0; page < 20; page++) {
        const res = await client.paymentIntents.list({
          created: { gte: createdGte, lte: createdLte },
          limit: 100,
          expand: ["data.latest_charge"],
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        })

        for (const intent of res.data) {
          if (intent.status === "succeeded" && (intent.amount_received ?? 0) > 0 && intent.metadata?.session_id) {
            matched.push(summarizeStripeIntentObject(intent))
          }
        }

        if (!res.has_more || res.data.length === 0) break
        startingAfter = res.data[res.data.length - 1].id
      }
      return matched
    },

    async retrieveIntentSummary(paymentIntentId: string) {
      const intent = await client.paymentIntents.retrieve(paymentIntentId, {
        expand: ["latest_charge"],
      })
      let refunds: Stripe.Refund[] | undefined
      if (intent.status === "succeeded") {
        refunds = []
        for await (const refund of client.refunds.list({
          payment_intent: paymentIntentId,
          limit: 100,
        })) {
          refunds.push(refund)
        }
      }
      return summarizeStripeIntentObject(intent, refunds)
    },

    async createRefund({ paymentIntentId, amountSmallestUnit, idempotencyKey, sessionId, incidentId }) {
      try {
        const created = await client.refunds.create(
          {
            payment_intent: paymentIntentId,
            amount: amountSmallestUnit,
            reason: "requested_by_customer",
            metadata: {
              reconcile_incident_id: incidentId,
              ...(sessionId ? { session_id: sessionId } : {}),
            },
          },
          { idempotencyKey },
        )
        const normalizedStatus =
          created.status === "succeeded" ||
          created.status === "pending" ||
          created.status === "failed" ||
          created.status === "canceled"
            ? created.status
            : "pending"
        return {
          id: created.id,
          status: normalizedStatus,
          amount: created.amount,
        }
      } catch (err: any) {
        const code = err?.code ?? err?.raw?.code
        if (code === "charge_already_refunded") {
          const refundList = await client.refunds.list({ payment_intent: paymentIntentId, limit: 10 })
          const succeeded = refundList.data.find((r) => r.status === "succeeded")
          return {
            id: succeeded?.id || `already_refunded:${paymentIntentId}`,
            status: "succeeded",
            amount: succeeded?.amount ?? amountSmallestUnit,
          }
        }
        throw err
      }
    },
  }
}

type LocalPaymentContext = {
  session: {
    id: string
    payment_collection_id: string
    provider_id: string
    currency_code: string
    amount: number
    status: string
    deleted_at: string | Date | null
  } | null
  activeSessionIds: string[]
  payment: {
    id: string
    payment_collection_id: string
    payment_session_id: string | null
    amount: number
    currency_code: string
    captured_at: string | Date | null
    canceled_at: string | Date | null
    deleted_at: string | Date | null
  } | null
  refunds: Array<{
    id: string
    status: string
    amount: number
    idempotency_key: string | null
    deleted_at: string | Date | null
  }>
  cart: {
    id: string
    currency_code: string
    completed_at: string | Date | null
    deleted_at: string | Date | null
  } | null
  order: {
    id: string
    display_id: number
    status: string
    canceled_at: string | Date | null
  } | null
  otherCapturedPaymentIdsOnCollection: string[]
}

// 查询本地 HL 数据库中与该笔 Stripe PaymentIntent 关联的完整链路（含已软删除会话与失败退款补偿记录）
async function loadLocalPaymentContext(
  db: ReconcileQueryRunner,
  paymentIntentId: string,
  sessionIdHint: string | null,
): Promise<LocalPaymentContext> {
  let sessionRow: any = null
  if (sessionIdHint) {
    const { rows } = await db.raw(
      `SELECT id, payment_collection_id, provider_id, currency_code, amount, status, deleted_at
       FROM payment_session
       WHERE id = ?
       LIMIT 1`,
      [sessionIdHint],
    )
    sessionRow = rows[0] ?? null
  }
  if (!sessionRow) {
    const { rows } = await db.raw(
      `SELECT id, payment_collection_id, provider_id, currency_code, amount, status, deleted_at
       FROM payment_session
       WHERE provider_id = ? AND data->>'id' = ?
       ORDER BY deleted_at NULLS FIRST, created_at DESC
       LIMIT 1`,
      [STRIPE_PROVIDER, paymentIntentId],
    )
    sessionRow = rows[0] ?? null
  }

  let paymentRow: any = null
  if (sessionRow?.id) {
    const { rows } = await db.raw(
      `SELECT id, payment_collection_id, payment_session_id, amount, currency_code, captured_at, canceled_at, deleted_at
       FROM payment
       WHERE payment_session_id = ?
       ORDER BY deleted_at NULLS FIRST, created_at DESC
       LIMIT 1`,
      [sessionRow.id],
    )
    paymentRow = rows[0] ?? null
  }
  if (!paymentRow) {
    const { rows } = await db.raw(
      `SELECT id, payment_collection_id, payment_session_id, amount, currency_code, captured_at, canceled_at, deleted_at
       FROM payment
       WHERE provider_id = ? AND data->>'id' = ?
       ORDER BY deleted_at NULLS FIRST, created_at DESC
       LIMIT 1`,
      [STRIPE_PROVIDER, paymentIntentId],
    )
    paymentRow = rows[0] ?? null
  }

  const collectionId: string | null =
    sessionRow?.payment_collection_id ?? paymentRow?.payment_collection_id ?? null

  let activeSessionIds: string[] = []
  let otherCapturedPaymentIdsOnCollection: string[] = []
  if (collectionId) {
    const activeRes = await db.raw(
      `SELECT id FROM payment_session WHERE payment_collection_id = ? AND deleted_at IS NULL`,
      [collectionId],
    )
    activeSessionIds = activeRes.rows.map((r: any) => String(r.id))

    const otherPayRes = await db.raw(
      `SELECT id, data->>'id' AS pi_id
       FROM payment
       WHERE payment_collection_id = ?
         AND deleted_at IS NULL
         AND canceled_at IS NULL
         AND captured_at IS NOT NULL`,
      [collectionId],
    )
    otherCapturedPaymentIdsOnCollection = otherPayRes.rows
      .filter((r: any) => r.pi_id && r.pi_id !== paymentIntentId && r.id !== paymentRow?.id)
      .map((r: any) => String(r.id))
  }

  let refunds: LocalPaymentContext["refunds"] = []
  if (paymentRow?.id) {
    const refundRes = await db.raw(
      `SELECT id, status, amount, idempotency_key, deleted_at
       FROM refund
       WHERE payment_id = ?
       ORDER BY created_at ASC`,
      [paymentRow.id],
    )
    refunds = refundRes.rows.map((r: any) => ({
      id: String(r.id),
      status: String(r.status),
      amount: Number(r.amount),
      idempotency_key: r.idempotency_key ? String(r.idempotency_key) : null,
      deleted_at: r.deleted_at ?? null,
    }))
  }

  let cartRow: any = null
  if (collectionId) {
    const cartRes = await db.raw(
      `SELECT c.id, c.currency_code, c.completed_at, c.deleted_at
       FROM cart_payment_collection cpc
       JOIN cart c ON c.id = cpc.cart_id
       WHERE cpc.payment_collection_id = ?
       ORDER BY cpc.deleted_at NULLS FIRST, c.deleted_at NULLS FIRST
       LIMIT 1`,
      [collectionId],
    )
    cartRow = cartRes.rows[0] ?? null
  }

  let orderRow: any = null
  if (cartRow?.id) {
    const orderRes = await db.raw(
      `SELECT o.id, o.display_id, o.status, o.canceled_at
       FROM order_cart oc
       JOIN "order" o ON o.id = oc.order_id
       WHERE oc.cart_id = ? AND oc.deleted_at IS NULL AND o.deleted_at IS NULL
       LIMIT 1`,
      [cartRow.id],
    )
    orderRow = orderRes.rows[0] ?? null
  }
  if (!orderRow && collectionId) {
    const orderByColRes = await db.raw(
      `SELECT o.id, o.display_id, o.status, o.canceled_at
       FROM order_payment_collection opc
       JOIN "order" o ON o.id = opc.order_id
       WHERE opc.payment_collection_id = ? AND opc.deleted_at IS NULL AND o.deleted_at IS NULL
       LIMIT 1`,
      [collectionId],
    )
    orderRow = orderByColRes.rows[0] ?? null
  }

  return {
    session: sessionRow
      ? {
          id: String(sessionRow.id),
          payment_collection_id: String(sessionRow.payment_collection_id),
          provider_id: String(sessionRow.provider_id),
          currency_code: String(sessionRow.currency_code).toLowerCase(),
          amount: Number(sessionRow.amount),
          status: String(sessionRow.status),
          deleted_at: sessionRow.deleted_at ?? null,
        }
      : null,
    activeSessionIds,
    payment: paymentRow
      ? {
          id: String(paymentRow.id),
          payment_collection_id: String(paymentRow.payment_collection_id),
          payment_session_id: paymentRow.payment_session_id ? String(paymentRow.payment_session_id) : null,
          amount: Number(paymentRow.amount),
          currency_code: String(paymentRow.currency_code).toLowerCase(),
          captured_at: paymentRow.captured_at ?? null,
          canceled_at: paymentRow.canceled_at ?? null,
          deleted_at: paymentRow.deleted_at ?? null,
        }
      : null,
    refunds,
    cart: cartRow
      ? {
          id: String(cartRow.id),
          currency_code: String(cartRow.currency_code).toLowerCase(),
          completed_at: cartRow.completed_at ?? null,
          deleted_at: cartRow.deleted_at ?? null,
        }
      : null,
    order: orderRow
      ? {
          id: String(orderRow.id),
          display_id: Number(orderRow.display_id),
          status: String(orderRow.status),
          canceled_at: orderRow.canceled_at ?? null,
        }
      : null,
    otherCapturedPaymentIdsOnCollection,
  }
}

async function appendIncidentEvent(
  trx: ReconcileQueryRunner,
  params: {
    incidentId: string
    actorType: "system" | "admin"
    actorId: string
    action: string
    fromStatus: string | null
    toStatus: string
    reason: string
    idempotencyKey?: string | null
    requestFingerprint?: string | null
    details?: Record<string, unknown> | null
  },
): Promise<void> {
  await trx.raw(
    `INSERT INTO stripe_payment_incident_events (
       incident_id, actor_type, actor_id, action, from_status, to_status,
       idempotency_key, request_fingerprint, reason, details
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)`,
    [
      params.incidentId,
      params.actorType,
      params.actorId,
      params.action,
      params.fromStatus,
      params.toStatus,
      params.idempotencyKey ?? null,
      params.requestFingerprint ?? null,
      params.reason,
      params.details ? JSON.stringify(params.details) : null,
    ],
  )
}

async function upsertDetectedIncident(
  db: ReconcileDb,
  summary: ReconcileStripeIntentSummary,
  ctx: LocalPaymentContext,
  source: DetectionSource,
  initialStatus: IncidentStatus = "detected",
  initialTarget: ResolutionTarget = "auto",
  extra?: {
    refundId?: string | null
    failureCode?: string | null
    lastError?: string | null
    resolvedAt?: Date | null
  },
): Promise<IncidentRow> {
  return db.transaction(async (trx) => {
    const existingRes = await trx.raw(
      `SELECT * FROM stripe_payment_incidents WHERE payment_intent_id = ? FOR UPDATE`,
      [summary.id],
    )
    const amountCaptured = summary.amountReceived > 0 ? summary.amountReceived : summary.amount
    const sessionId = ctx.session?.id ?? summary.sessionId
    const collectionId = ctx.session?.payment_collection_id ?? ctx.payment?.payment_collection_id ?? null
    const paymentId = ctx.payment?.id ?? null
    const cartId = ctx.cart?.id ?? null

    if (existingRes.rows.length > 0) {
      const current = existingRes.rows[0] as IncidentRow
      const nextTarget: ResolutionTarget =
        current.resolution_target === "refund" || initialTarget === "refund"
          ? "refund"
          : current.resolution_target
      const updatedRes = await trx.raw(
        `UPDATE stripe_payment_incidents
         SET payment_session_id = COALESCE(payment_session_id, ?),
             payment_collection_id = COALESCE(payment_collection_id, ?),
             payment_id = COALESCE(?, payment_id),
             cart_id = COALESCE(cart_id, ?),
             amount_captured = ?,
             amount_refunded = ?,
             refund_id = COALESCE(?, refund_id),
             resolution_target = ?,
             updated_at = now()
         WHERE id = ?
         RETURNING *`,
        [
          sessionId,
          collectionId,
          paymentId,
          cartId,
          amountCaptured,
          summary.amountRefunded,
          extra?.refundId ?? summary.latestRefundId,
          nextTarget,
          current.id,
        ],
      )
      return updatedRes.rows[0] as IncidentRow
    }

    const id = `spi_${randomUUID().replaceAll("-", "")}`
    const insertedRes = await trx.raw(
      `INSERT INTO stripe_payment_incidents (
         id, payment_intent_id, payment_session_id, payment_collection_id, payment_id,
         cart_id, order_id, order_display_id, refund_id, currency_code,
         amount_captured, amount_refunded, status, detection_source, resolution_target,
         failure_code, last_error, resolved_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
      [
        id,
        summary.id,
        sessionId,
        collectionId,
        paymentId,
        cartId,
        extra?.refundId ?? summary.latestRefundId,
        summary.currency,
        amountCaptured,
        summary.amountRefunded,
        initialStatus,
        source,
        initialTarget,
        extra?.failureCode ?? null,
        extra?.lastError ?? null,
        extra?.resolvedAt ?? null,
      ],
    )
    const created = insertedRes.rows[0] as IncidentRow
    await appendIncidentEvent(trx, {
      incidentId: created.id,
      actorType: "system",
      actorId: `reconcile:${source}`,
      action: initialStatus === "refunded" ? "refunded" : "detected",
      fromStatus: null,
      toStatus: initialStatus,
      reason:
        initialStatus === "refunded"
          ? "Stripe payment was already refunded during compensation"
          : "Detected succeeded Stripe payment without a linked HL order",
      details: {
        paymentIntentId: summary.id,
        cartId,
        paymentSessionId: sessionId,
        amountCaptured,
        amountRefunded: summary.amountRefunded,
      },
    })
    return created
  })
}

function classifyOrderFailure(error: unknown): {
  code: string
  unfulfillable: boolean
  message: string
} {
  const message = sanitizeErrorMessage(error)
  const lower = message.toLowerCase()

  if (
    lower.includes("inventory") ||
    lower.includes("stock") ||
    lower.includes("not have the required inventory") ||
    lower.includes("insufficient")
  ) {
    return { code: "insufficient_inventory", unfulfillable: true, message }
  }
  if (MedusaError.isMedusaError(error as any)) {
    const type = (error as MedusaError).type
    if (
      type === MedusaError.Types.INVALID_DATA ||
      type === MedusaError.Types.NOT_ALLOWED ||
      type === MedusaError.Types.NOT_FOUND ||
      type === MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR ||
      type === MedusaError.Types.PAYMENT_REQUIRES_MORE_ERROR
    ) {
      return { code: `commerce_${type}`, unfulfillable: true, message }
    }
  }
  if (
    lower.includes("missing or invalid") ||
    lower.includes("does not match cart") ||
    lower.includes("refunded by reconciliation") ||
    lower.includes("shipping") ||
    lower.includes("sales channel") ||
    lower.includes("region") ||
    lower.includes("published")
  ) {
    return { code: "invalid_cart_state", unfulfillable: true, message }
  }
  return { code: "order_workflow_error", unfulfillable: false, message }
}

async function withOptionalLock<T>(
  container: any,
  keys: string | string[],
  fn: () => Promise<T>,
  options: { timeout?: number; ttl?: number } = {},
): Promise<T> {
  let locking: any = null
  try {
    locking = container.resolve(Modules.LOCKING)
  } catch {
    locking = null
  }
  if (!locking || typeof locking.execute !== "function") {
    return fn()
  }
  return locking.execute(keys, fn, {
    timeout: options.timeout ?? 30,
    ttl: options.ttl ?? 120,
  })
}

function resolveLogger(container: any): {
  info(msg: string): void
  warn(msg: string): void
  error(msg: string): void
} {
  try {
    const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
    if (logger && typeof logger.error === "function") return logger
  } catch {
    // ignore in unit test harnesses without logger registration
  }
  return { info() {}, warn() {}, error() {} }
}

async function markIncidentOrderCreated(
  db: ReconcileDb,
  incidentId: string,
  order: { id: string; display_id: number },
  actor: { type: "system" | "admin"; id: string; reason: string },
): Promise<IncidentRow> {
  return db.transaction(async (trx) => {
    const currentRes = await trx.raw(
      `SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`,
      [incidentId],
    )
    const current = currentRes.rows[0] as IncidentRow
    if (current.status === "order_created") return current

    const updatedRes = await trx.raw(
      `UPDATE stripe_payment_incidents
       SET status = 'order_created',
           order_id = ?,
           order_display_id = ?,
           failure_code = NULL,
           last_error = NULL,
           lease_expires_at = NULL,
           resolved_at = COALESCE(resolved_at, now()),
           updated_at = now()
       WHERE id = ?
       RETURNING *`,
      [order.id, order.display_id, incidentId],
    )
    const updated = updatedRes.rows[0] as IncidentRow
    await appendIncidentEvent(trx, {
      incidentId,
      actorType: actor.type,
      actorId: actor.id,
      action: "order_created",
      fromStatus: current.status,
      toStatus: "order_created",
      reason: actor.reason,
      details: { orderId: order.id, orderDisplayId: order.display_id },
    })
    return updated
  })
}

async function markIncidentRefunded(
  db: ReconcileDb,
  incidentId: string,
  params: {
    amountRefunded: number
    refundId: string | null
    paymentId?: string | null
    actorType: "system" | "admin"
    actorId: string
    reason: string
  },
): Promise<IncidentRow> {
  return db.transaction(async (trx) => {
    const currentRes = await trx.raw(
      `SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`,
      [incidentId],
    )
    const current = currentRes.rows[0] as IncidentRow
    if (params.amountRefunded < current.amount_captured || current.amount_captured <= 0) {
      throw new Error(
        `Stripe confirmed refunded amount (${params.amountRefunded}) is less than captured amount (${current.amount_captured})`,
      )
    }
    if (current.status === "refunded") return current

    const updatedRes = await trx.raw(
      `UPDATE stripe_payment_incidents
       SET status = 'refunded',
           resolution_target = 'refund',
           amount_refunded = ?,
           refund_id = COALESCE(?, refund_id),
           payment_id = COALESCE(?, payment_id),
           failure_code = NULL,
           last_error = NULL,
           lease_expires_at = NULL,
           resolved_at = COALESCE(resolved_at, now()),
           updated_at = now()
       WHERE id = ?
       RETURNING *`,
      [params.amountRefunded, params.refundId, params.paymentId ?? null, incidentId],
    )
    const updated = updatedRes.rows[0] as IncidentRow
    await appendIncidentEvent(trx, {
      incidentId,
      actorType: params.actorType,
      actorId: params.actorId,
      action: "refunded",
      fromStatus: current.status,
      toStatus: "refunded",
      reason: params.reason,
      details: {
        refundId: updated.refund_id,
        amountRefunded: updated.amount_refunded,
      },
    })
    return updated
  })
}

// 执行安全幂等全额或差额退款（持有购物车锁并写入持久化 metadata 锁防止迟到回调建单）
async function executeIdempotentRefund(params: {
  container: any
  db: ReconcileDb
  adapter: StripeReconcileAdapter
  incident: IncidentRow
  summary: ReconcileStripeIntentSummary
  settings: ReconciliationSettings
  actorType: "system" | "admin"
  actorId: string
  reason: string
  failureCodeHint?: string | null
  now?: Date
}): Promise<IncidentRow> {
  const { container, db, adapter, incident, settings, actorType, actorId, reason, failureCodeHint } = params
  const nowMs = (params.now ?? new Date()).getTime()
  const lockKeys = incident.cart_id
    ? [incident.cart_id, `stripe-reconcile-refund:${incident.payment_intent_id}`]
    : [`stripe-reconcile-refund:${incident.payment_intent_id}`]

  return withOptionalLock(container, lockKeys, async () => {
    // 1. 退款前实时向 Stripe 与本地数据库做二次核对
    const freshSummary = await adapter.retrieveIntentSummary(incident.payment_intent_id)
    const amountCaptured = freshSummary.amountReceived > 0 ? freshSummary.amountReceived : freshSummary.amount
    if (freshSummary.amountRefunded >= amountCaptured && amountCaptured > 0) {
      return markIncidentRefunded(db, incident.id, {
        amountRefunded: freshSummary.amountRefunded,
        refundId: freshSummary.latestRefundId,
        actorType,
        actorId,
        reason: "Verified full refund already completed on Stripe",
      })
    }
    if (freshSummary.hasPendingRefund) {
      return db.transaction(async (trx) => {
        const cur = (
          await trx.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`, [incident.id])
        ).rows[0] as IncidentRow
        const nextAt = new Date(nowMs + 60_000)
        const upd = await trx.raw(
          `UPDATE stripe_payment_incidents
           SET status = 'refund_pending',
               resolution_target = 'refund',
               refund_id = COALESCE(?, refund_id),
               next_attempt_at = ?,
               lease_expires_at = NULL,
               updated_at = now()
           WHERE id = ?
           RETURNING *`,
          [freshSummary.latestRefundId, nextAt.toISOString(), incident.id],
        )
        await appendIncidentEvent(trx, {
          incidentId: incident.id,
          actorType,
          actorId,
          action: "refund_scheduled",
          fromStatus: cur.status,
          toStatus: "refund_pending",
          reason: "Refund is currently pending settlement on Stripe",
          details: { refundId: freshSummary.latestRefundId },
        })
        return upd.rows[0] as IncidentRow
      })
    }

    const localCtx = await loadLocalPaymentContext(
      db,
      incident.payment_intent_id,
      incident.payment_session_id ?? freshSummary.sessionId,
    )

    // 如果订单已经由当前这笔支付成功创建（非多笔重复扣款），终止退款并收敛为 order_created
    if (localCtx.order && localCtx.otherCapturedPaymentIdsOnCollection.length === 0) {
      return markIncidentOrderCreated(db, incident.id, localCtx.order, {
        type: actorType,
        id: actorId,
        reason: "Order was already placed for this payment before refund execution",
      })
    }

    // 在购物车尚未成单时写入持久化退款锁 metadata，防止未来迟到的 Webhook 重投再次完成该购物车
    if (localCtx.cart && !localCtx.order && !localCtx.cart.completed_at) {
      await db.raw(
        `UPDATE cart
         SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(?::text, to_jsonb(now()))
         WHERE id = ? AND (COALESCE(metadata, '{}'::jsonb) -> ?::text) IS NULL`,
        [REFUND_LOCK_METADATA_KEY, localCtx.cart.id, REFUND_LOCK_METADATA_KEY],
      )
    }

    const idemKey = refundIdempotencyKeyForIntent(
      incident.payment_intent_id,
      freshSummary.amountRefunded,
      freshSummary.terminalFailedRefundCount,
    )
    const remainingSmallest = Math.max(0, amountCaptured - freshSummary.amountRefunded)
    let paymentModule: any = null
    try {
      paymentModule = container.resolve(Modules.PAYMENT)
    } catch {
      paymentModule = null
    }

    let stripeRefundId: string | null = null
    let verified: ReconcileStripeIntentSummary | undefined
    try {
      let localPaymentId = localCtx.payment?.id ?? null
      let localPaymentCaptured = Boolean(localCtx.payment?.captured_at)

      // 若本地 payment_session 仍未删除且尚无已捕获 payment 行，尝试补齐本地授权捕获账本后再通过 HL Payment Module 退款
      if (
        (!localPaymentId || !localPaymentCaptured) &&
        paymentModule &&
        localCtx.session &&
        !localCtx.session.deleted_at &&
        typeof paymentModule.authorizePaymentSession === "function"
      ) {
        try {
          const authorizedPayment = await paymentModule.authorizePaymentSession(localCtx.session.id, {})
          if (authorizedPayment?.id) {
            localPaymentId = String(authorizedPayment.id)
            localPaymentCaptured = Boolean(
              authorizedPayment.captured_at ||
                (Array.isArray(authorizedPayment.captures) && authorizedPayment.captures.length > 0),
            )
          }
        } catch {
          // 会话状态无法通过本地模块补齐时，直接走下方 Stripe 权威退款
        }
      }

      let usedPaymentModule = false

      if (
        localPaymentId &&
        localPaymentCaptured &&
        paymentModule &&
        typeof paymentModule.refundPayment === "function" &&
        incident.refund_attempt_count === 0 &&
        freshSummary.amountRefunded === 0 &&
        freshSummary.terminalFailedRefundCount === 0
      ) {
        try {
          const majorAmount = fromSmallestUnit(amountCaptured, freshSummary.currency)
          await paymentModule.refundPayment({
            payment_id: localPaymentId,
            amount: majorAmount,
            idempotency_key: idemKey,
            created_by: actorId,
            note: reason,
          })
          usedPaymentModule = true
        } catch (moduleErr: any) {
          if (!MedusaError.isMedusaError(moduleErr) ||
            (moduleErr.type !== MedusaError.Types.INVALID_DATA &&
              moduleErr.type !== MedusaError.Types.UNEXPECTED_STATE)) {
            throw moduleErr
          }
        }
      }

      if (!usedPaymentModule) {
        const refundRes = await adapter.createRefund({
          paymentIntentId: incident.payment_intent_id,
          amountSmallestUnit: remainingSmallest,
          idempotencyKey: idemKey,
          sessionId: incident.payment_session_id ?? freshSummary.sessionId,
          incidentId: incident.id,
        })
        stripeRefundId = refundRes.id
      }

      // 两条退款路径都回查 Stripe。只累计状态为 succeeded 的退款对象。
      verified = await adapter.retrieveIntentSummary(incident.payment_intent_id)
      stripeRefundId = verified.latestRefundId ?? stripeRefundId
      const confirmedAmountRefunded = verified.amountRefunded
      const fullRefundConfirmed = amountCaptured > 0 && confirmedAmountRefunded >= amountCaptured

      // 若该未完成购物车的旧支付会话仍处于 pending，将其标记为 canceled 以便买家返回时自动新建干净的支付会话
      if (localCtx.session && !localCtx.session.deleted_at && localCtx.session.status === "pending") {
        await db.raw(
          `UPDATE payment_session SET status = 'canceled', updated_at = now() WHERE id = ? AND status = 'pending'`,
          [localCtx.session.id],
        )
      }

      if (!fullRefundConfirmed && verified.hasPendingRefund) {
        return db.transaction(async (trx) => {
          const cur = (
            await trx.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`, [incident.id])
          ).rows[0] as IncidentRow
          const nextAt = new Date(nowMs + 60_000)
          const upd = await trx.raw(
            `UPDATE stripe_payment_incidents
             SET status = 'refund_pending',
                 resolution_target = 'refund',
                 amount_refunded = ?,
                 payment_id = COALESCE(?, payment_id),
                 refund_id = COALESCE(?, refund_id),
                 next_attempt_at = ?,
                 lease_expires_at = NULL,
                 updated_at = now()
             WHERE id = ?
             RETURNING *`,
            [confirmedAmountRefunded, localPaymentId, stripeRefundId, nextAt.toISOString(), incident.id],
          )
          await appendIncidentEvent(trx, {
            incidentId: incident.id,
            actorType,
            actorId,
            action: "refund_scheduled",
            fromStatus: cur.status,
            toStatus: "refund_pending",
            reason,
            details: { refundId: stripeRefundId, idempotencyKey: idemKey, amountRefunded: confirmedAmountRefunded },
          })
          return upd.rows[0] as IncidentRow
        })
      }

      if (!fullRefundConfirmed) {
        throw new Error(
          `Stripe refund not confirmed (${stripeRefundId ?? incident.payment_intent_id}, refunded=${confirmedAmountRefunded}/${amountCaptured})`,
        )
      }

      return markIncidentRefunded(db, incident.id, {
        amountRefunded: confirmedAmountRefunded,
        refundId: stripeRefundId,
        paymentId: localPaymentId,
        actorType,
        actorId,
        reason,
      })
    } catch (refundError) {
      const sanitized = sanitizeErrorMessage(refundError)
      const failureCode = failureCodeHint || "stripe_refund_error"
      const logger = resolveLogger(container)

      if (!verified) {
        try {
          verified = await adapter.retrieveIntentSummary(incident.payment_intent_id)
        } catch {
          // 回查不可用时沿用退款前已确认的金额。
        }
      }
      const latestKnownRefunded = verified?.amountRefunded ?? freshSummary.amountRefunded

      return db.transaction(async (trx) => {
        const cur = (
          await trx.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`, [incident.id])
        ).rows[0] as IncidentRow
        const nextCount = cur.refund_attempt_count + 1
        const exhausted = nextCount >= settings.maxRefundAttempts
        const nextStatus: IncidentStatus = exhausted ? "manual_review" : "refund_failed"
        const backoffSec =
          REFUND_BACKOFF_SECONDS[Math.min(nextCount - 1, REFUND_BACKOFF_SECONDS.length - 1)]
        const nextAt = new Date(nowMs + backoffSec * 1000)

        const upd = await trx.raw(
          `UPDATE stripe_payment_incidents
           SET status = ?,
               resolution_target = 'refund',
               amount_refunded = ?,
               refund_attempt_count = ?,
               failure_code = ?,
               last_error = ?,
               next_attempt_at = ?,
               lease_expires_at = NULL,
               updated_at = now()
           WHERE id = ?
           RETURNING *`,
          [nextStatus, latestKnownRefunded, nextCount, failureCode, sanitized, nextAt.toISOString(), incident.id],
        )
        await appendIncidentEvent(trx, {
          incidentId: incident.id,
          actorType,
          actorId,
          action: exhausted ? "escalated_manual" : "refund_attempt_failed",
          fromStatus: cur.status,
          toStatus: nextStatus,
          reason: sanitized,
          details: {
            attempt: nextCount,
            maxAttempts: settings.maxRefundAttempts,
            failureCode,
            refundId: stripeRefundId ?? verified?.latestRefundId ?? null,
            amountRefunded: latestKnownRefunded,
            idempotencyKey: idemKey,
            nextAttemptAt: nextAt.toISOString(),
          },
        })
        if (exhausted) {
          logger.error(
            `Stripe payment ${incident.payment_intent_id} escalated to manual_review after ${nextCount} failed refund attempts: ${sanitized}`,
          )
        }
        return upd.rows[0] as IncidentRow
      })
    }
  })
}

// 对单笔已扣款 PaymentIntent 执行完整的定位、建单恢复或退款闭环决策
export async function reconcileSingleStripeIntent(params: {
  container: any
  db: ReconcileDb
  adapter: StripeReconcileAdapter
  paymentIntentId: string
  preloadedSummary?: ReconcileStripeIntentSummary
  source: DetectionSource
  settings: ReconciliationSettings
  forceOrderAttempt?: boolean
  forceRefund?: boolean
  actorType?: "system" | "admin"
  actorId?: string
  reason?: string
  completeCart?: (cartId: string) => Promise<void>
  now?: Date
}): Promise<{
  status: IncidentStatus | "ignored"
  incident?: IncidentRow
}> {
  const {
    container,
    db,
    adapter,
    paymentIntentId,
    source,
    settings,
    forceOrderAttempt = false,
    forceRefund = false,
    actorType = "system",
    actorId = `reconcile:${source}`,
  } = params
  const now = params.now ?? new Date()
  const logger = resolveLogger(container)

  return withOptionalLock(container, `stripe-reconcile:${paymentIntentId}`, async () => {
    const summary = params.preloadedSummary ?? (await adapter.retrieveIntentSummary(paymentIntentId))
    const amountCaptured = summary.amountReceived > 0 ? summary.amountReceived : summary.amount
    if (summary.status !== "succeeded" || amountCaptured <= 0) {
      return { status: "ignored" }
    }

    const existingIncidentRes = await db.raw(
      `SELECT * FROM stripe_payment_incidents WHERE payment_intent_id = ?`,
      [paymentIntentId],
    )
    let existingIncident = (existingIncidentRes.rows[0] as IncidentRow | undefined) ?? undefined

    const localCtx = await loadLocalPaymentContext(
      db,
      paymentIntentId,
      existingIncident?.payment_session_id ?? summary.sessionId,
    )

    // 跨环境安全护栏：若本库既无对应 payment_session 也无 payment（例如共用 Stripe 沙盒的其他环境交易），绝不自动退款
    if (!localCtx.session && !localCtx.payment) {
      if (!existingIncident) {
        return { status: "ignored" }
      }
      if (
        !(terminalIncidentStatuses as readonly string[]).includes(existingIncident.status) &&
        existingIncident.status !== "manual_review"
      ) {
        const manual = await db.transaction(async (trx) => {
          const cur = (
            await trx.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`, [
              existingIncident!.id,
            ])
          ).rows[0] as IncidentRow
          const upd = await trx.raw(
            `UPDATE stripe_payment_incidents
             SET status = 'manual_review',
                 failure_code = 'payment_session_not_found',
                 last_error = 'Local payment session was not found in HL database',
                 updated_at = now()
             WHERE id = ?
             RETURNING *`,
            [cur.id],
          )
          await appendIncidentEvent(trx, {
            incidentId: cur.id,
            actorType,
            actorId,
            action: "escalated_manual",
            fromStatus: cur.status,
            toStatus: "manual_review",
            reason: "Local payment session was not found in HL database",
          })
          return upd.rows[0] as IncidentRow
        })
        logger.error(
          `Stripe payment ${paymentIntentId} escalated to manual_review: payment session not found`,
        )
        return { status: manual.status, incident: manual }
      }
      return { status: existingIncident.status, incident: existingIncident }
    }

    // 情况 1：HL 本地已有关联订单 -> 检查是否为退款后异常成单、正常成单或重复扣款
    if (localCtx.order) {
      if (localCtx.otherCapturedPaymentIdsOnCollection.length === 0) {
        // 防资损告警：此前已登记为 refunded 但后来又出现了关联订单，必须转 manual_review 供人工核查，禁止自动覆盖为 order_created
        if (existingIncident && existingIncident.status === "refunded" && existingIncident.refund_id) {
          const conflictIncident = await db.transaction(async (trx) => {
            const cur = (
              await trx.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`, [
                existingIncident!.id,
              ])
            ).rows[0] as IncidentRow
            const upd = await trx.raw(
              `UPDATE stripe_payment_incidents
               SET status = 'manual_review',
                   order_id = ?,
                   order_display_id = ?,
                   failure_code = ?,
                   last_error = ?,
                   resolved_at = NULL,
                   updated_at = now()
               WHERE id = ?
               RETURNING *`,
              [
                localCtx.order!.id,
                localCtx.order!.display_id,
                ORDER_AFTER_REFUND_CODE,
                `Order #${localCtx.order!.display_id} appeared after refund ${cur.refund_id}`,
                cur.id,
              ],
            )
            await appendIncidentEvent(trx, {
              incidentId: cur.id,
              actorType,
              actorId,
              action: "escalated_manual",
              fromStatus: cur.status,
              toStatus: "manual_review",
              reason: `Order #${localCtx.order!.display_id} appeared after refund ${cur.refund_id}`,
              details: { orderId: localCtx.order!.id, refundId: cur.refund_id },
            })
            return upd.rows[0] as IncidentRow
          })
          logger.error(
            `Stripe payment ${paymentIntentId} escalated to manual_review: order ${localCtx.order.id} created after refund`,
          )
          return { status: conflictIncident.status, incident: conflictIncident }
        }

        if (existingIncident) {
          if (
            existingIncident.status === "manual_review" &&
            existingIncident.failure_code === ORDER_AFTER_REFUND_CODE &&
            actorType === "system"
          ) {
            return { status: existingIncident.status, incident: existingIncident }
          }
          if (existingIncident.status === "resolved") {
            return { status: existingIncident.status, incident: existingIncident }
          }
          const updated = await markIncidentOrderCreated(db, existingIncident.id, localCtx.order, {
            type: actorType,
            id: actorId,
            reason: params.reason || "Matched existing HL order for Stripe payment",
          })
          return { status: updated.status, incident: updated }
        }
        return { status: "ignored" }
      }

      // 同一购物车已由另一笔已捕获支付成单，当前 PaymentIntent 属于重复扣款，必须退回
      const incident = await upsertDetectedIncident(db, summary, localCtx, source, "refund_pending", "refund")
      const refunded = await executeIdempotentRefund({
        container,
        db,
        adapter,
        incident,
        summary,
        settings,
        actorType,
        actorId,
        reason: params.reason || "Duplicate Stripe payment on an already completed cart",
        failureCodeHint: "cart_already_completed_other_payment",
        now,
      })
      return { status: refunded.status, incident: refunded }
    }

    // 情况 2：Stripe 侧已全额退款且无订单 -> 登记或收敛至 refunded 终态以便完整追踪定位
    if (summary.amountRefunded >= amountCaptured) {
      if (existingIncident) {
        if (existingIncident.status === "resolved") {
          return { status: existingIncident.status, incident: existingIncident }
        }
        const updated = await markIncidentRefunded(db, existingIncident.id, {
          amountRefunded: summary.amountRefunded,
          refundId: summary.latestRefundId,
          paymentId: localCtx.payment?.id ?? null,
          actorType,
          actorId,
          reason: params.reason || "Confirmed full refund on Stripe",
        })
        return { status: updated.status, incident: updated }
      }
      const recorded = await upsertDetectedIncident(
        db,
        summary,
        localCtx,
        source,
        "refunded",
        "refund",
        {
          refundId: summary.latestRefundId,
          resolvedAt: now,
        },
      )
      return { status: recorded.status, incident: recorded }
    }

    // 若台账此前为 refunded，但实时复核发现 Stripe 退款被异步撤回/失败（amountRefunded < amountCaptured），重新打开补退
    if (existingIncident && existingIncident.status === "refunded") {
      existingIncident = await db.transaction(async (trx) => {
        const cur = (
          await trx.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`, [
            existingIncident!.id,
          ])
        ).rows[0] as IncidentRow
        const upd = await trx.raw(
          `UPDATE stripe_payment_incidents
           SET status = 'refund_pending',
               resolution_target = 'refund',
               amount_refunded = ?,
               resolved_at = NULL,
               updated_at = now()
           WHERE id = ?
           RETURNING *`,
          [summary.amountRefunded, cur.id],
        )
        await appendIncidentEvent(trx, {
          incidentId: cur.id,
          actorType,
          actorId,
          action: "refund_reversed",
          fromStatus: "refunded",
          toStatus: "refund_pending",
          reason: `Stripe refunded amount reverted to ${summary.amountRefunded} of ${amountCaptured}`,
        })
        return upd.rows[0] as IncidentRow
      })
    }

    // 情况 3：已付款且无订单 -> 100% 写入/更新唯一异常追踪台账
    const incident = await upsertDetectedIncident(
      db,
      summary,
      localCtx,
      source,
      "detected",
      forceRefund ? "refund" : "auto",
    )

    if (incident.status === "resolved") {
      return { status: incident.status, incident }
    }

    // 处于 manual_review 时，系统自动轮询不再覆盖，仅在管理员显式调用动作时继续处理
    if (incident.status === "manual_review" && actorType === "system") {
      return { status: incident.status, incident }
    }

    // 处于退避等待期时，系统自动轮询保持原状态
    if (
      actorType === "system" &&
      (incident.status === "retrying_order" || incident.status === "refund_failed") &&
      new Date(incident.next_attempt_at).getTime() > now.getTime()
    ) {
      return { status: incident.status, incident }
    }

    // 判定是否必须走退款路径（而非尝试恢复建单）
    let mustRefundReason: { code: string; reason: string } | null = null
    if (forceRefund || incident.resolution_target === "refund") {
      mustRefundReason = {
        code: incident.failure_code || "refund_locked",
        reason: params.reason || "Incident is locked to refund resolution",
      }
    } else if (localCtx.refunds.length > 0 || summary.amountRefunded > 0 || summary.hasPendingRefund) {
      mustRefundReason = {
        code: "previous_refund_compensation_attempted",
        reason: "Order completion previously triggered refund compensation; continuing refund to completion",
      }
    } else if (!localCtx.cart || localCtx.cart.deleted_at) {
      mustRefundReason = {
        code: "cart_missing_or_deleted",
        reason: "Associated cart is missing or deleted; refunding unfulfilled payment",
      }
    } else if (
      !localCtx.session ||
      localCtx.session.deleted_at !== null ||
      localCtx.activeSessionIds.length !== 1 ||
      localCtx.activeSessionIds[0] !== localCtx.session.id
    ) {
      mustRefundReason = {
        code: "session_superseded",
        reason: "Payment session was superseded or deleted; refunding orphaned payment",
      }
    } else {
      const sessionExpectedSmallest = toSmallestUnit(localCtx.session.amount, localCtx.session.currency_code)
      if (
        localCtx.session.currency_code !== summary.currency ||
        sessionExpectedSmallest !== amountCaptured
      ) {
        mustRefundReason = {
          code: "payment_amount_mismatch",
          reason: "Captured Stripe amount or currency does not match payment session; refunding payment",
        }
      } else if (!forceOrderAttempt && incident.order_attempt_count >= settings.maxOrderAttempts) {
        mustRefundReason = {
          code: incident.failure_code || "order_attempts_exhausted",
          reason: "Automatic order completion retries exhausted; falling back to full refund",
        }
      }
    }

    if (mustRefundReason && !forceOrderAttempt) {
      const refunded = await executeIdempotentRefund({
        container,
        db,
        adapter,
        incident,
        summary,
        settings,
        actorType,
        actorId,
        reason: mustRefundReason.reason,
        failureCodeHint: mustRefundReason.code,
        now,
      })
      return { status: refunded.status, incident: refunded }
    }

    if (!localCtx.cart) {
      const refunded = await executeIdempotentRefund({
        container,
        db,
        adapter,
        incident,
        summary,
        settings,
        actorType,
        actorId,
        reason: "Cart unavailable for order recovery; issuing full refund",
        failureCodeHint: "cart_missing_or_deleted",
        now,
      })
      return { status: refunded.status, incident: refunded }
    }

    // 情况 4：符合建单恢复条件（典型如回调中断或瞬时抖动）-> 执行幂等 completeCartWorkflow
    try {
      if (params.completeCart) {
        await params.completeCart(localCtx.cart.id)
      } else {
        await completeCartWorkflow(container).run({
          input: { id: localCtx.cart.id },
        })
      }

      const afterOrderCtx = await loadLocalPaymentContext(db, paymentIntentId, localCtx.session?.id ?? summary.sessionId)
      if (!afterOrderCtx.order) {
        throw new Error("Order completion returned without creating an order link")
      }

      const completed = await markIncidentOrderCreated(db, incident.id, afterOrderCtx.order, {
        type: actorType,
        id: actorId,
        reason: params.reason || "Recovered order via Stripe payment reconciliation",
      })
      return { status: completed.status, incident: completed }
    } catch (orderError) {
      const classified = classifyOrderFailure(orderError)

      // completeCartWorkflow 失败时，HL 内置的 compensatePaymentIfNeededStep 可能刚刚执行了退款
      const postFailureSummary = await adapter.retrieveIntentSummary(paymentIntentId)
      const postFailureCtx = await loadLocalPaymentContext(
        db,
        paymentIntentId,
        localCtx.session?.id ?? summary.sessionId,
      )

      if (postFailureCtx.order && postFailureCtx.otherCapturedPaymentIdsOnCollection.length === 0) {
        const completed = await markIncidentOrderCreated(db, incident.id, postFailureCtx.order, {
          type: actorType,
          id: actorId,
          reason: "Concurrent completion placed order during reconciliation attempt",
        })
        return { status: completed.status, incident: completed }
      }

      if (postFailureSummary.amountRefunded >= amountCaptured) {
        const refunded = await markIncidentRefunded(db, incident.id, {
          amountRefunded: postFailureSummary.amountRefunded,
          refundId: postFailureSummary.latestRefundId,
          paymentId: postFailureCtx.payment?.id ?? null,
          actorType,
          actorId,
          reason: `Order completion failed (${classified.code}) and HL compensation refunded payment`,
        })
        return { status: refunded.status, incident: refunded }
      }

      const nextOrderAttempts = incident.order_attempt_count + 1
      const shouldRefundNow =
        classified.unfulfillable ||
        postFailureCtx.refunds.length > 0 ||
        postFailureSummary.hasPendingRefund ||
        nextOrderAttempts >= settings.maxOrderAttempts

      if (shouldRefundNow) {
        const lockedIncident = await db.transaction(async (trx) => {
          const cur = (
            await trx.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`, [incident.id])
          ).rows[0] as IncidentRow
          const upd = await trx.raw(
            `UPDATE stripe_payment_incidents
             SET status = 'refund_pending',
                 resolution_target = 'refund',
                 order_attempt_count = ?,
                 failure_code = ?,
                 last_error = ?,
                 updated_at = now()
             WHERE id = ?
             RETURNING *`,
            [nextOrderAttempts, classified.code, classified.message, incident.id],
          )
          await appendIncidentEvent(trx, {
            incidentId: incident.id,
            actorType,
            actorId,
            action: "order_attempt_failed",
            fromStatus: cur.status,
            toStatus: "refund_pending",
            reason: classified.message,
            details: {
              failureCode: classified.code,
              orderAttemptCount: nextOrderAttempts,
              transition: "fallback_to_refund",
            },
          })
          return upd.rows[0] as IncidentRow
        })

        const refunded = await executeIdempotentRefund({
          container,
          db,
          adapter,
          incident: lockedIncident,
          summary: postFailureSummary,
          settings,
          actorType,
          actorId,
          reason: `Auto-refund after order completion failure (${classified.code})`,
          failureCodeHint: classified.code,
          now,
        })
        return { status: refunded.status, incident: refunded }
      }

      const backoffSec =
        ORDER_BACKOFF_SECONDS[Math.min(nextOrderAttempts - 1, ORDER_BACKOFF_SECONDS.length - 1)]
      const nextAt = new Date(now.getTime() + backoffSec * 1000)

      const retrying = await db.transaction(async (trx) => {
        const cur = (
          await trx.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`, [incident.id])
        ).rows[0] as IncidentRow
        const upd = await trx.raw(
          `UPDATE stripe_payment_incidents
           SET status = 'retrying_order',
               order_attempt_count = ?,
               failure_code = ?,
               last_error = ?,
               next_attempt_at = ?,
               lease_expires_at = NULL,
               updated_at = now()
           WHERE id = ?
           RETURNING *`,
          [nextOrderAttempts, classified.code, classified.message, nextAt.toISOString(), incident.id],
        )
        await appendIncidentEvent(trx, {
          incidentId: incident.id,
          actorType,
          actorId,
          action: "order_attempt_failed",
          fromStatus: cur.status,
          toStatus: "retrying_order",
          reason: classified.message,
          details: {
            failureCode: classified.code,
            orderAttemptCount: nextOrderAttempts,
            nextAttemptAt: nextAt.toISOString(),
          },
        })
        return upd.rows[0] as IncidentRow
      })

      return { status: retrying.status, incident: retrying }
    }
  })
}

function resolveStripeReconcileAdapter(
  container: any,
  explicitAdapter?: StripeReconcileAdapter,
): StripeReconcileAdapter {
  if (explicitAdapter) return explicitAdapter
  try {
    const override = container?.resolve?.(STRIPE_RECONCILE_ADAPTER_TOKEN)
    if (override && typeof override.retrieveIntentSummary === "function") {
      return override as StripeReconcileAdapter
    }
  } catch {
    // 生产环境未注册测试覆盖桩时走真实 Stripe 适配器
  }
  const payments = paymentConfig()
  if (payments.mode !== "stripe") {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "Stripe mode is not active")
  }
  return createStripeReconcileAdapter((payments as { apiKey: string }).apiKey)
}

async function runReconciliationCore(
  container: any,
  options: ReconcileRunOptions = {},
): Promise<ReconcileRunSummary> {
  const payments = paymentConfig()
  let containerAdapter: StripeReconcileAdapter | undefined
  try {
    const candidate = container?.resolve?.(STRIPE_RECONCILE_ADAPTER_TOKEN)
    if (candidate && typeof candidate.retrieveIntentSummary === "function") {
      containerAdapter = candidate as StripeReconcileAdapter
    }
  } catch {
    containerAdapter = undefined
  }
  if (payments.mode !== "stripe" && !options.adapter && !containerAdapter) {
    return {
      skipped: true,
      reason: "checkout_payment_mode_is_not_stripe",
      scannedIntents: 0,
      processedIncidents: 0,
      errorCount: 0,
      outcomes: [],
    }
  }

  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as ReconcileDb
  const logger = resolveLogger(container)
  await ensureStripeReconciliationSchema(db)

  const settings = reconciliationConfig()
  const now = options.now ?? new Date()
  const nowUnix = Math.floor(now.getTime() / 1000)
  const graceSeconds = options.graceSeconds ?? settings.graceSeconds
  const lookbackSeconds = options.lookbackSeconds ?? settings.lookbackSeconds
  const source: DetectionSource = options.source ?? "scheduled_reconcile"
  const adapter = resolveStripeReconcileAdapter(container, options.adapter ?? containerAdapter)

  const candidateMap = new Map<string, ReconcileStripeIntentSummary | undefined>()

  if (options.paymentIntentId) {
    if (!isValidPaymentIntentId(options.paymentIntentId)) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Invalid Stripe payment intent ID")
    }
    candidateMap.set(options.paymentIntentId, undefined)
  } else if (options.cartId) {
    const cartPiRes = await db.raw(
      `SELECT DISTINCT COALESCE(ps.data->>'id', p.data->>'id') AS pi_id
       FROM cart_payment_collection cpc
       LEFT JOIN payment_session ps ON ps.payment_collection_id = cpc.payment_collection_id AND ps.provider_id = ?
       LEFT JOIN payment p ON p.payment_collection_id = cpc.payment_collection_id AND p.provider_id = ?
       WHERE cpc.cart_id = ?`,
      [STRIPE_PROVIDER, STRIPE_PROVIDER, options.cartId],
    )
    for (const row of cartPiRes.rows) {
      if (isValidPaymentIntentId(row.pi_id)) {
        candidateMap.set(row.pi_id, undefined)
      }
    }
    const existingCartIncidents = await db.raw(
      `SELECT payment_intent_id FROM stripe_payment_incidents WHERE cart_id = ?`,
      [options.cartId],
    )
    for (const row of existingCartIncidents.rows) {
      if (isValidPaymentIntentId(row.payment_intent_id)) {
        candidateMap.set(row.payment_intent_id, undefined)
      }
    }
  } else {
    const cpRes = await db.raw(
      `SELECT last_stripe_created_gte FROM stripe_payment_reconcile_checkpoint WHERE consumer = ?`,
      [STRIPE_RECONCILE_CONSUMER],
    )
    const savedGte = cpRes.rows[0] ? Number(cpRes.rows[0].last_stripe_created_gte) : 0
    const createdLte = Math.max(0, nowUnix - graceSeconds)
    const defaultStart = Math.max(0, nowUnix - lookbackSeconds)
    const createdGte =
      options.lookbackSeconds !== undefined || savedGte <= 0
        ? defaultStart
        : Math.max(defaultStart, savedGte - settings.overlapSeconds)

    await db.raw(
      `INSERT INTO stripe_payment_reconcile_checkpoint (consumer, last_stripe_created_gte, last_run_at, updated_at)
       VALUES (?, ?, ?, now())
       ON CONFLICT (consumer) DO UPDATE SET last_run_at = EXCLUDED.last_run_at, updated_at = now()`,
      [STRIPE_RECONCILE_CONSUMER, savedGte > 0 ? savedGte : createdGte, now.toISOString()],
    )

    try {
      // 源 A：从 Stripe 权威账本批量拉取窗口内已扣款的 PaymentIntents（覆盖回调中断、本地仍为 pending 的孤儿付款）
      const stripeSucceeded = await adapter.listSucceededIntents({ createdGte, createdLte })
      for (const item of stripeSucceeded) {
        candidateMap.set(item.id, item)
      }

      // 源 B1：异常追踪台账中所有到期且未处于终态的记录（超出扫描时间窗口的历史未结案记录仍会逐笔复查直至闭环）
      const dueIncidents = await db.raw(
        `SELECT payment_intent_id
         FROM stripe_payment_incidents
         WHERE status IN ('detected', 'retrying_order', 'refund_pending', 'refund_failed')
           AND next_attempt_at <= ?::timestamptz
         ORDER BY next_attempt_at ASC
         LIMIT 200`,
        [now.toISOString()],
      )
      for (const row of dueIncidents.rows) {
        if (isValidPaymentIntentId(row.payment_intent_id)) {
          // 强制传 undefined 以从 retrieveIntentSummary 拉取实时全量 refunds 状态
          candidateMap.set(row.payment_intent_id, undefined)
        }
      }

      // 源 B2：本地 payment 表已存在 Stripe 记录但无有效订单且未在终态结案
      const localUnlinked = await db.raw(
        `SELECT DISTINCT p.data->>'id' AS pi_id
         FROM payment p
         LEFT JOIN cart_payment_collection cpc
           ON cpc.payment_collection_id = p.payment_collection_id AND cpc.deleted_at IS NULL
         LEFT JOIN order_cart oc
           ON oc.cart_id = cpc.cart_id AND oc.deleted_at IS NULL
         LEFT JOIN "order" o
           ON o.id = oc.order_id AND o.deleted_at IS NULL
         LEFT JOIN stripe_payment_incidents spi
           ON spi.payment_intent_id = p.data->>'id'
         WHERE p.provider_id = ?
           AND p.deleted_at IS NULL
           AND p.canceled_at IS NULL
           AND p.created_at <= ?::timestamptz
           AND o.id IS NULL
           AND (spi.id IS NULL OR spi.status NOT IN ('order_created', 'refunded', 'resolved', 'manual_review'))
         LIMIT 200`,
        [STRIPE_PROVIDER, new Date(now.getTime() - graceSeconds * 1000).toISOString()],
      )
      for (const row of localUnlinked.rows) {
        if (isValidPaymentIntentId(row.pi_id) && !candidateMap.has(row.pi_id)) {
          candidateMap.set(row.pi_id, undefined)
        }
      }

      await db.raw(
        `UPDATE stripe_payment_reconcile_checkpoint
         SET last_stripe_created_gte = GREATEST(last_stripe_created_gte, ?),
             last_finished_at = now(),
             last_error = NULL,
             updated_at = now()
         WHERE consumer = ?`,
        [createdLte, STRIPE_RECONCILE_CONSUMER],
      )
    } catch (scanErr) {
      const msg = sanitizeErrorMessage(scanErr)
      await db.raw(
        `UPDATE stripe_payment_reconcile_checkpoint
         SET last_error = ?, updated_at = now()
         WHERE consumer = ?`,
        [msg, STRIPE_RECONCILE_CONSUMER],
      )
      throw scanErr
    }
  }

  const outcomes: ReconcileRunSummary["outcomes"] = []
  let errorCount = 0

  for (const [piId, preloaded] of candidateMap.entries()) {
    try {
      // 对预加载摘要若显示可能有退款记录，传 undefined 触发完整 refunds.list 核验
      const summaryForRun =
        preloaded && preloaded.amountRefunded === 0 ? preloaded : undefined
      const res = await reconcileSingleStripeIntent({
        container,
        db,
        adapter,
        paymentIntentId: piId,
        preloadedSummary: summaryForRun,
        source,
        settings,
        completeCart: options.completeCart,
        now,
      })
      outcomes.push({
        paymentIntentId: piId,
        incidentId: res.incident?.id,
        status: res.status,
        orderDisplayId: res.incident?.order_display_id ?? null,
        refundId: res.incident?.refund_id ?? null,
        failureCode: res.incident?.failure_code ?? null,
      })
    } catch (itemErr) {
      errorCount += 1
      logger.error(
        `Failed to reconcile Stripe payment ${piId}: ${sanitizeErrorMessage(itemErr)}`,
      )
      outcomes.push({
        paymentIntentId: piId,
        status: "error",
        failureCode: "reconcile_item_error",
      })
    }
  }

  return {
    skipped: false,
    scannedIntents: candidateMap.size,
    processedIncidents: outcomes.filter((o) => o.status !== "ignored" && o.status !== "error").length,
    errorCount,
    outcomes,
  }
}

// 统一对账任务入口（支持定时任务 skipIfRunning 单实例防重叠保护）
export async function runStripePaymentReconciliation(
  container: any,
  options: ReconcileRunOptions = {},
): Promise<ReconcileRunSummary> {
  if (!options.skipIfRunning) {
    return runReconciliationCore(container, options)
  }
  let entered = false
  try {
    return await withOptionalLock(
      container,
      STRIPE_RECONCILE_RUN_LOCK_KEY,
      async () => {
        entered = true
        return runReconciliationCore(container, options)
      },
      { timeout: 1, ttl: 120 },
    )
  } catch (err) {
    if (!entered) {
      return {
        skipped: true,
        reason: "reconciliation_already_running",
        scannedIntents: 0,
        processedIncidents: 0,
        errorCount: 0,
        outcomes: [],
      }
    }
    throw err
  }
}

// 供结账完成路由在建单失败时非阻塞即时触发
export async function inspectCartStripePayments(
  container: any,
  cartId: string,
  adapter?: StripeReconcileAdapter,
): Promise<ReconcileRunSummary> {
  return runStripePaymentReconciliation(container, {
    source: "checkout_complete_hook",
    cartId,
    graceSeconds: 0,
    adapter,
  })
}

export async function getCartLatestStripeIncidentStatus(
  db: ReconcileQueryRunner,
  cartId: string,
): Promise<{ status: IncidentStatus; failureCode: string | null } | null> {
  await ensureStripeReconciliationSchema(db)
  const res = await db.raw(
    `SELECT status, failure_code
     FROM stripe_payment_incidents
     WHERE cart_id = ?
     ORDER BY updated_at DESC
     LIMIT 1`,
    [cartId],
  )
  if (!res.rows.length) return null
  return {
    status: res.rows[0].status as IncidentStatus,
    failureCode: res.rows[0].failure_code ?? null,
  }
}

export async function listStripeIncidents(
  db: ReconcileQueryRunner,
  filters: {
    status?: string
    paymentIntentId?: string
    cartId?: string
    limit?: number
    offset?: number
  } = {},
) {
  await ensureStripeReconciliationSchema(db)
  const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 100)
  const offset = Math.max(Number(filters.offset ?? 0), 0)

  const whereParts: string[] = []
  const bindings: unknown[] = []

  if (filters.status && filters.status !== "all") {
    if (filters.status === "open") {
      whereParts.push(`status IN ('detected', 'retrying_order', 'refund_pending', 'refund_failed', 'manual_review')`)
    } else if ((allIncidentStatuses as readonly string[]).includes(filters.status)) {
      whereParts.push(`status = ?`)
      bindings.push(filters.status)
    } else {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Invalid incident status filter")
    }
  }

  if (filters.paymentIntentId) {
    if (!isValidPaymentIntentId(filters.paymentIntentId)) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Invalid paymentIntentId filter")
    }
    whereParts.push(`payment_intent_id = ?`)
    bindings.push(filters.paymentIntentId)
  }

  if (filters.cartId) {
    if (!/^cart_[A-Za-z0-9]{1,64}$/.test(filters.cartId)) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Invalid cartId filter")
    }
    whereParts.push(`cart_id = ?`)
    bindings.push(filters.cartId)
  }

  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : ""

  const [listRes, countRes, summaryRes, checkpointRes] = await Promise.all([
    db.raw(
      `SELECT *
       FROM stripe_payment_incidents
       ${whereSql}
       ORDER BY
         CASE WHEN status IN ('refund_failed', 'manual_review', 'detected', 'retrying_order', 'refund_pending') THEN 0 ELSE 1 END ASC,
         updated_at DESC,
         id DESC
       LIMIT ? OFFSET ?`,
      [...bindings, limit, offset],
    ),
    db.raw(`SELECT COUNT(*)::int AS total FROM stripe_payment_incidents ${whereSql}`, bindings),
    db.raw(`SELECT status, COUNT(*)::int AS count FROM stripe_payment_incidents GROUP BY status`),
    db.raw(
      `SELECT consumer, last_stripe_created_gte, last_run_at, last_finished_at, last_error, updated_at
       FROM stripe_payment_reconcile_checkpoint
       WHERE consumer = ?`,
      [STRIPE_RECONCILE_CONSUMER],
    ),
  ])

  const countsByStatus: Record<string, number> = {}
  let openTotal = 0
  for (const s of allIncidentStatuses) countsByStatus[s] = 0
  for (const row of summaryRes.rows) {
    countsByStatus[row.status] = Number(row.count)
    if ((openIncidentStatuses as readonly string[]).includes(row.status)) {
      openTotal += Number(row.count)
    }
  }

  return {
    incidents: listRes.rows as IncidentRow[],
    total: Number(countRes.rows[0]?.total ?? 0),
    counts: {
      open: openTotal,
      byStatus: countsByStatus,
    },
    checkpoint: checkpointRes.rows[0] ?? null,
  }
}

export async function getStripeIncidentDetail(db: ReconcileQueryRunner, incidentId: string) {
  await ensureStripeReconciliationSchema(db)
  if (!isValidIncidentId(incidentId)) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "Incident not found")
  }
  const [incidentRes, eventsRes] = await Promise.all([
    db.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ?`, [incidentId]),
    db.raw(
      `SELECT id, actor_type, actor_id, action, from_status, to_status, idempotency_key, reason, details, created_at
       FROM stripe_payment_incident_events
       WHERE incident_id = ?
       ORDER BY id ASC`,
      [incidentId],
    ),
  ])
  if (!incidentRes.rows.length) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "Incident not found")
  }
  return {
    incident: incidentRes.rows[0] as IncidentRow,
    events: eventsRes.rows,
  }
}

function fingerprintAdminRequest(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex")
}

async function checkAdminIdempotency(
  db: ReconcileDb,
  params: {
    actorId: string
    action: string
    incidentId: string
    idempotencyKey: string
    fingerprint: string
  },
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const existing = await db.raw(
    `SELECT request_fingerprint, details
     FROM stripe_payment_incident_events
     WHERE actor_id = ? AND action = ? AND incident_id = ? AND idempotency_key = ?
     LIMIT 1`,
    [params.actorId, params.action, params.incidentId, params.idempotencyKey],
  )
  if (!existing.rows.length) return null
  const row = existing.rows[0]
  if (row.request_fingerprint !== params.fingerprint) {
    throw new MedusaError(
      MedusaError.Types.CONFLICT,
      "Idempotency key was already used with a different request payload",
    )
  }
  if (row.details?.adminResponse) {
    return row.details.adminResponse as { status: number; body: Record<string, unknown> }
  }
  return null
}

async function recordAdminActionResponse(
  db: ReconcileDb,
  params: {
    incidentId: string
    actorId: string
    action: string
    fromStatus: string
    toStatus: string
    idempotencyKey: string
    fingerprint: string
    reason: string
    response: { status: number; body: Record<string, unknown> }
  },
): Promise<void> {
  await db.transaction(async (trx) => {
    await appendIncidentEvent(trx, {
      incidentId: params.incidentId,
      actorType: "admin",
      actorId: params.actorId,
      action: params.action,
      fromStatus: params.fromStatus,
      toStatus: params.toStatus,
      idempotencyKey: params.idempotencyKey,
      requestFingerprint: params.fingerprint,
      reason: params.reason,
      details: { adminResponse: params.response },
    })
  })
}

export async function adminRetryIncidentAction(params: {
  container: any
  incidentId: string
  mode: "retry_order" | "retry_refund"
  actorId: string
  idempotencyKey: string
  reason: string
  adapter?: StripeReconcileAdapter
  completeCart?: (cartId: string) => Promise<void>
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { container, incidentId, mode, actorId, idempotencyKey, reason } = params
  if (!isValidIncidentId(incidentId)) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "Incident not found")
  }
  const trimmedKey = idempotencyKey?.trim()
  const trimmedReason = reason?.trim()
  if (!trimmedKey || trimmedKey.length > 200 || !trimmedReason || trimmedReason.length > 500) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "Idempotency-Key and reason are required")
  }

  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as ReconcileDb
  await ensureStripeReconciliationSchema(db)

  const actionName = mode === "retry_order" ? "admin_retry_order" : "admin_retry_refund"
  const fingerprint = fingerprintAdminRequest([mode, trimmedReason])
  const cached = await checkAdminIdempotency(db, {
    actorId,
    action: actionName,
    incidentId,
    idempotencyKey: trimmedKey,
    fingerprint,
  })
  if (cached) return cached

  const currentRes = await db.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ?`, [incidentId])
  if (!currentRes.rows.length) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "Incident not found")
  }
  const current = currentRes.rows[0] as IncidentRow

  if ((terminalIncidentStatuses as readonly string[]).includes(current.status)) {
    throw new MedusaError(
      MedusaError.Types.CONFLICT,
      `Incident is already in terminal status ${current.status}`,
    )
  }

  if (mode === "retry_order" && current.resolution_target === "refund") {
    throw new MedusaError(
      MedusaError.Types.CONFLICT,
      "Cannot retry order creation after refund compensation has started",
    )
  }

  const adapter = resolveStripeReconcileAdapter(container, params.adapter)

  const outcome = await reconcileSingleStripeIntent({
    container,
    db,
    adapter,
    paymentIntentId: current.payment_intent_id,
    source: "admin_action",
    settings: reconciliationConfig(),
    forceOrderAttempt: mode === "retry_order",
    forceRefund: mode === "retry_refund",
    actorType: "admin",
    actorId,
    reason: trimmedReason,
    completeCart: params.completeCart,
  })

  const response = {
    status: 200,
    body: {
      incident: outcome.incident,
      status: outcome.status,
    },
  }

  await recordAdminActionResponse(db, {
    incidentId,
    actorId,
    action: actionName,
    fromStatus: current.status,
    toStatus: outcome.incident?.status ?? current.status,
    idempotencyKey: trimmedKey,
    fingerprint,
    reason: trimmedReason,
    response,
  })

  return response
}

export async function adminResolveIncident(params: {
  container: any
  incidentId: string
  actorId: string
  idempotencyKey: string
  outcome: "order_created" | "refunded" | "resolved"
  reference: string
  reason: string
  orderId?: string
  refundId?: string
  adapter?: StripeReconcileAdapter
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { container, incidentId, actorId, idempotencyKey, outcome, reference, reason } = params
  if (!isValidIncidentId(incidentId)) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "Incident not found")
  }
  const trimmedKey = idempotencyKey?.trim()
  const trimmedRef = reference?.trim()
  const trimmedReason = reason?.trim()
  if (
    !trimmedKey ||
    trimmedKey.length > 200 ||
    !trimmedRef ||
    trimmedRef.length > 300 ||
    !trimmedReason ||
    trimmedReason.length > 500 ||
    !["order_created", "refunded", "resolved"].includes(outcome)
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Idempotency-Key, valid outcome, traceable reference and reason are required",
    )
  }

  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as ReconcileDb
  await ensureStripeReconciliationSchema(db)

  const fingerprint = fingerprintAdminRequest([
    outcome,
    trimmedRef,
    trimmedReason,
    params.orderId ?? null,
    params.refundId ?? null,
  ])
  const cached = await checkAdminIdempotency(db, {
    actorId,
    action: "admin_resolve",
    incidentId,
    idempotencyKey: trimmedKey,
    fingerprint,
  })
  if (cached) return cached

  let stripeConfirmedRefunded: { amountRefunded: number; latestRefundId: string | null } | null = null
  if (outcome === "refunded") {
    const preCheck = await db.raw(`SELECT * FROM stripe_payment_incidents WHERE id = ?`, [incidentId])
    if (!preCheck.rows.length) {
      throw new MedusaError(MedusaError.Types.NOT_FOUND, "Incident not found")
    }
    const preRow = preCheck.rows[0] as IncidentRow
    const adapter = resolveStripeReconcileAdapter(container, params.adapter)
    const verified = await adapter.retrieveIntentSummary(preRow.payment_intent_id)
    const captured = verified.amountReceived > 0 ? verified.amountReceived : preRow.amount_captured
    if (verified.amountRefunded < captured || captured <= 0) {
      throw new MedusaError(
        MedusaError.Types.CONFLICT,
        `Stripe confirmed refunded amount (${verified.amountRefunded}) is less than captured amount (${captured})`,
      )
    }
    stripeConfirmedRefunded = {
      amountRefunded: verified.amountRefunded,
      latestRefundId: verified.latestRefundId,
    }
  }

  return db.transaction(async (trx) => {
    const curRes = await trx.raw(
      `SELECT * FROM stripe_payment_incidents WHERE id = ? FOR UPDATE`,
      [incidentId],
    )
    if (!curRes.rows.length) {
      throw new MedusaError(MedusaError.Types.NOT_FOUND, "Incident not found")
    }
    const cur = curRes.rows[0] as IncidentRow
    if ((terminalIncidentStatuses as readonly string[]).includes(cur.status)) {
      throw new MedusaError(
        MedusaError.Types.CONFLICT,
        `Incident is already in terminal status ${cur.status}`,
      )
    }

    let orderDisplayId = cur.order_display_id
    let verifiedOrderId = params.orderId?.trim() || cur.order_id
    if (outcome === "order_created") {
      if (!verifiedOrderId) {
        throw new MedusaError(MedusaError.Types.INVALID_DATA, "orderId is required when resolving as order_created")
      }
      const orderCheck = await trx.raw(
        `SELECT id, display_id FROM "order" WHERE id = ? AND deleted_at IS NULL`,
        [verifiedOrderId],
      )
      if (!orderCheck.rows.length) {
        throw new MedusaError(MedusaError.Types.CONFLICT, "Referenced order does not exist in HL")
      }
      orderDisplayId = Number(orderCheck.rows[0].display_id)
    }

    const verifiedRefundId =
      params.refundId?.trim() ||
      (outcome === "refunded" ? stripeConfirmedRefunded?.latestRefundId || trimmedRef : cur.refund_id)
    const nextAmountRefunded =
      outcome === "refunded"
        ? Math.max(cur.amount_captured, stripeConfirmedRefunded?.amountRefunded ?? 0)
        : cur.amount_refunded

    const updRes = await trx.raw(
      `UPDATE stripe_payment_incidents
       SET status = ?,
           order_id = COALESCE(?, order_id),
           order_display_id = COALESCE(?, order_display_id),
           refund_id = COALESCE(?, refund_id),
           amount_refunded = ?,
           failure_code = NULL,
           last_error = NULL,
           lease_expires_at = NULL,
           resolved_at = COALESCE(resolved_at, now()),
           updated_at = now()
       WHERE id = ?
       RETURNING *`,
      [
        outcome,
        verifiedOrderId,
        orderDisplayId,
        verifiedRefundId,
        nextAmountRefunded,
        incidentId,
      ],
    )
    const updated = updRes.rows[0] as IncidentRow
    const response = {
      status: 200,
      body: { incident: updated, status: updated.status },
    }
    await appendIncidentEvent(trx, {
      incidentId,
      actorType: "admin",
      actorId,
      action: "admin_resolve",
      fromStatus: cur.status,
      toStatus: updated.status,
      idempotencyKey: trimmedKey,
      requestFingerprint: fingerprint,
      reason: trimmedReason,
      details: {
        reference: trimmedRef,
        outcome,
        adminResponse: response,
      },
    })
    return response
  })
}
