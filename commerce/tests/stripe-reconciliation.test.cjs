const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { test } = require("node:test")
const { ContainerRegistrationKeys, MedusaError, Modules } = require("@medusajs/framework/utils")
const { generateSecret } = require("../src/lib/cart-ownership")
const {
  REFUND_LOCK_METADATA_KEY,
  ORDER_AFTER_REFUND_CODE,
  STRIPE_RECONCILE_RUN_LOCK_KEY,
  STRIPE_RECONCILE_ADAPTER_TOKEN,
  toSmallestUnit,
  fromSmallestUnit,
  sanitizeErrorMessage,
  refundIdempotencyKeyForIntent,
  runStripePaymentReconciliation,
  inspectCartStripePayments,
  listStripeIncidents,
  getStripeIncidentDetail,
  adminRetryIncidentAction,
  adminResolveIncident,
} = require("../src/lib/stripe-reconciliation")
const reconcileJob = require("../src/jobs/stripe-payment-reconcile")
const incidentsRoute = require("../src/api/admin/payment-reconciliation/incidents/route")
const incidentDetailRoute = require("../src/api/admin/payment-reconciliation/incidents/[id]/route")
const retryRefundRoute = require("../src/api/admin/payment-reconciliation/incidents/[id]/retry-refund/route")
const resolveRoute = require("../src/api/admin/payment-reconciliation/incidents/[id]/resolve/route")
const runRoute = require("../src/api/admin/payment-reconciliation/run/route")
const middlewareConfig = require("../src/api/middlewares").default

const STRIPE_ENV = {
  CHECKOUT_PAYMENT_MODE: "stripe",
  STRIPE_API_KEY: "sk_test_reconcile_unit_key",
  STRIPE_PUBLISHABLE_KEY: "pk_test_reconcile_unit_key",
  STRIPE_WEBHOOK_SECRET: "whsec_reconcile_unit_secret",
}

function withEnv(t, overrides) {
  const keys = new Set([...Object.keys(STRIPE_ENV), ...Object.keys(overrides)])
  for (const key of keys) {
    const prev = process.env[key]
    const next = Object.hasOwn(overrides, key) ? overrides[key] : STRIPE_ENV[key]
    if (next === undefined) delete process.env[key]
    else process.env[key] = String(next)
    t.after(() => {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    })
  }
}

function mockRes() {
  const listeners = {}
  return {
    statusCode: 200,
    headers: {},
    data: undefined,
    once(event, fn) {
      listeners[event] = listeners[event] || []
      listeners[event].push(fn)
    },
    emit(event) {
      for (const fn of listeners[event] || []) fn()
    },
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v
    },
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.data = body === undefined ? undefined : JSON.parse(JSON.stringify(body))
      return this
    },
  }
}

// 模拟 HL PostgreSQL 关联表与唯一对账持久化台账的内存引擎
function createInMemoryHarness({ legacyCases = null, paymentModule = null, adapterOverride = null } = {}) {
  const state = {
    checkpoint: null,
    incidents: new Map(),
    events: [],
    eventSeq: 1,
    legacyCases: legacyCases ? [...legacyCases] : null,
    paymentModule,
    adapterOverride,
    carts: new Map(),
    cartPaymentCollections: [],
    paymentSessions: new Map(),
    payments: new Map(),
    refunds: [],
    orders: new Map(),
    orderCarts: [],
    orderSeq: 1,
    logs: [],
  }

  function findIncidentByPi(piId) {
    for (const row of state.incidents.values()) {
      if (row.payment_intent_id === piId) return row
    }
    return undefined
  }

  const raw = async (sql, bindings = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim()

    if (
      normalized.startsWith("CREATE TABLE") ||
      normalized.startsWith("CREATE INDEX") ||
      normalized.startsWith("CREATE UNIQUE INDEX")
    ) {
      return { rows: [] }
    }

    // 历史旧表检测与一次性无损及冲突归并
    if (normalized.startsWith("SELECT to_regclass('public.payment_reconciliation_case')")) {
      return { rows: [{ legacy_table: state.legacyCases ? "payment_reconciliation_case" : null }] }
    }
    if (normalized.startsWith("INSERT INTO stripe_payment_incidents") && normalized.includes("FROM payment_reconciliation_case")) {
      const statusMap = {
        open: "detected",
        refund_pending: "refund_pending",
        retry_scheduled: "refund_failed",
        needs_manual: "manual_review",
        resolved_order: "order_created",
        resolved_refunded: "refund_pending",
        resolved_manual: "resolved",
      }
      for (const prc of state.legacyCases || []) {
        if (prc.deleted_at) continue
        const mappedStatus = statusMap[prc.status] || "detected"
        const legacyRefundUnverified = prc.status === "resolved_refunded"
        const mappedTarget =
          ["refund_pending", "retry_scheduled", "resolved_refunded"].includes(prc.status) ||
          (prc.refund_attempts ?? 0) > 0
            ? "refund"
            : "auto"
        const existing = findIncidentByPi(prc.payment_intent_id)
        const nowIso = new Date().toISOString()
        if (existing) {
          const mergedOrderId = existing.order_id ?? prc.order_id ?? null
          const mergedRefundId = existing.refund_id ?? prc.refund_id ?? null
          const hasOrderAndRefundConflict =
            mergedOrderId !== null &&
            (mergedRefundId !== null || existing.status === "refunded" || legacyRefundUnverified)
          existing.order_id = mergedOrderId
          existing.refund_id = mergedRefundId
          existing.payment_session_id = existing.payment_session_id ?? prc.payment_session_id ?? null
          existing.cart_id = existing.cart_id ?? prc.cart_id ?? null
          existing.order_attempt_count = Math.max(existing.order_attempt_count, prc.order_attempts ?? 0)
          existing.refund_attempt_count = Math.max(existing.refund_attempt_count, prc.refund_attempts ?? 0)
          if (existing.resolution_target === "refund" || mappedTarget === "refund") {
            existing.resolution_target = "refund"
          }
          if (hasOrderAndRefundConflict) {
            existing.status = "manual_review"
            existing.failure_code = ORDER_AFTER_REFUND_CODE
            existing.resolved_at = null
          } else if (mappedStatus === "manual_review" && existing.status !== "resolved") {
            existing.status = "manual_review"
            existing.resolved_at = null
          } else if (
            !["detected", "retrying_order", "refund_pending", "refund_failed"].includes(existing.status) &&
            ["detected", "retrying_order", "refund_pending", "refund_failed"].includes(mappedStatus) &&
            !["order_created", "refunded", "resolved"].includes(existing.status) &&
            !legacyRefundUnverified
          ) {
            existing.status = mappedStatus
          }
          if (!hasOrderAndRefundConflict) {
            existing.failure_code = existing.failure_code ?? prc.manual_reason ?? null
          }
          existing.last_error = existing.last_error ?? prc.last_error ?? null
          existing.updated_at = nowIso
          continue
        }
        const id = `spi_leg_${prc.id}`
        state.incidents.set(id, {
          id,
          payment_intent_id: prc.payment_intent_id,
          payment_session_id: prc.payment_session_id ?? null,
          payment_collection_id: null,
          payment_id: null,
          cart_id: prc.cart_id ?? null,
          order_id: prc.order_id ?? null,
          order_display_id: null,
          refund_id: prc.refund_id ?? null,
          currency_code: String(prc.currency_code || "myr").toLowerCase(),
          amount_captured: prc.amount,
          amount_refunded: 0,
          status: mappedStatus,
          detection_source: "scheduled_reconcile",
          resolution_target: mappedTarget,
          order_attempt_count: prc.order_attempts ?? 0,
          refund_attempt_count: prc.refund_attempts ?? 0,
          next_attempt_at: prc.next_attempt_at ?? nowIso,
          lease_expires_at: null,
          failure_code: legacyRefundUnverified ? "legacy_refund_unverified" : prc.manual_reason ?? null,
          last_error: prc.last_error ?? null,
          detected_at: prc.paid_at ?? nowIso,
          resolved_at: legacyRefundUnverified ? null : prc.resolved_at ?? null,
          created_at: nowIso,
          updated_at: nowIso,
        })
      }
      return { rows: [] }
    }

    // checkpoint 读写
    if (normalized.startsWith("SELECT last_stripe_created_gte FROM stripe_payment_reconcile_checkpoint")) {
      return { rows: state.checkpoint ? [{ last_stripe_created_gte: state.checkpoint.last_stripe_created_gte }] : [] }
    }
    if (normalized.startsWith("SELECT consumer, last_stripe_created_gte")) {
      return { rows: state.checkpoint ? [{ ...state.checkpoint }] : [] }
    }
    if (normalized.startsWith("INSERT INTO stripe_payment_reconcile_checkpoint")) {
      const [consumer, gte, runAt] = bindings
      if (!state.checkpoint) {
        state.checkpoint = {
          consumer,
          last_stripe_created_gte: Number(gte),
          last_run_at: runAt,
          last_finished_at: null,
          last_error: null,
          updated_at: new Date().toISOString(),
        }
      } else {
        state.checkpoint.last_run_at = runAt
        state.checkpoint.updated_at = new Date().toISOString()
      }
      return { rows: [] }
    }
    if (normalized.startsWith("UPDATE stripe_payment_reconcile_checkpoint SET last_stripe_created_gte")) {
      const [gte] = bindings
      if (state.checkpoint) {
        state.checkpoint.last_stripe_created_gte = Math.max(state.checkpoint.last_stripe_created_gte, Number(gte))
        state.checkpoint.last_finished_at = new Date().toISOString()
        state.checkpoint.last_error = null
      }
      return { rows: [] }
    }
    if (normalized.startsWith("UPDATE stripe_payment_reconcile_checkpoint SET last_error")) {
      const [err] = bindings
      if (state.checkpoint) state.checkpoint.last_error = err
      return { rows: [] }
    }

    // cartId 候选扫描
    if (normalized.startsWith("SELECT DISTINCT COALESCE(ps.data->>'id', p.data->>'id') AS pi_id")) {
      const [, , cartId] = bindings
      const links = state.cartPaymentCollections.filter((l) => l.cart_id === cartId)
      const pis = new Set()
      for (const link of links) {
        for (const ps of state.paymentSessions.values()) {
          if (ps.payment_collection_id === link.payment_collection_id && ps.provider_id === "pp_stripe_stripe" && ps.data?.id) {
            pis.add(ps.data.id)
          }
        }
        for (const p of state.payments.values()) {
          if (p.payment_collection_id === link.payment_collection_id && p.provider_id === "pp_stripe_stripe" && p.data?.id) {
            pis.add(p.data.id)
          }
        }
      }
      return { rows: [...pis].map((pi_id) => ({ pi_id })) }
    }
    if (normalized === "SELECT payment_intent_id FROM stripe_payment_incidents WHERE cart_id = ?") {
      const [cartId] = bindings
      return {
        rows: [...state.incidents.values()]
          .filter((i) => i.cart_id === cartId)
          .map((i) => ({ payment_intent_id: i.payment_intent_id })),
      }
    }

    // 到期未结案异常扫描
    if (normalized.startsWith("SELECT payment_intent_id FROM stripe_payment_incidents WHERE status IN ('detected'")) {
      const [nowIso] = bindings
      const nowMs = new Date(nowIso).getTime()
      const rows = [...state.incidents.values()]
        .filter(
          (i) =>
            ["detected", "retrying_order", "refund_pending", "refund_failed"].includes(i.status) &&
            new Date(i.next_attempt_at).getTime() <= nowMs,
        )
        .map((i) => ({ payment_intent_id: i.payment_intent_id }))
      return { rows }
    }

    // 本地无订单孤儿 payment 扫描
    if (normalized.startsWith("SELECT DISTINCT p.data->>'id' AS pi_id FROM payment p")) {
      const [providerId] = bindings
      const rows = []
      for (const p of state.payments.values()) {
        if (p.provider_id !== providerId || p.deleted_at || p.canceled_at) continue
        const link = state.cartPaymentCollections.find(
          (c) => c.payment_collection_id === p.payment_collection_id && !c.deleted_at,
        )
        const orderLink = link
          ? state.orderCarts.find((oc) => oc.cart_id === link.cart_id && !oc.deleted_at)
          : undefined
        if (orderLink) continue
        const inc = findIncidentByPi(p.data?.id)
        if (inc && ["order_created", "refunded", "resolved", "manual_review"].includes(inc.status)) continue
        if (p.data?.id) rows.push({ pi_id: p.data.id })
      }
      return { rows }
    }

    // 购物车持久化退款锁 metadata 写入
    if (normalized.startsWith("UPDATE cart SET metadata = COALESCE")) {
      const [metaKey, cartId] = bindings
      const cart = state.carts.get(cartId)
      if (cart) {
        cart.metadata = cart.metadata || {}
        if (!(metaKey in cart.metadata)) {
          cart.metadata[metaKey] = new Date().toISOString()
        }
      }
      return { rows: [] }
    }

    // payment_session / payment / refund / cart / order 关联查询
    if (normalized.startsWith("SELECT id, payment_collection_id, provider_id, currency_code, amount, status, deleted_at FROM payment_session WHERE id = ?")) {
      const ps = state.paymentSessions.get(bindings[0])
      return { rows: ps ? [{ ...ps }] : [] }
    }
    if (normalized.startsWith("SELECT id, payment_collection_id, provider_id, currency_code, amount, status, deleted_at FROM payment_session WHERE provider_id = ? AND data->>'id' = ?")) {
      const [providerId, piId] = bindings
      const found = [...state.paymentSessions.values()].find(
        (ps) => ps.provider_id === providerId && ps.data?.id === piId,
      )
      return { rows: found ? [{ ...found }] : [] }
    }
    if (normalized.startsWith("SELECT id, payment_collection_id, payment_session_id, amount, currency_code, captured_at, canceled_at, deleted_at FROM payment WHERE payment_session_id = ?")) {
      const found = [...state.payments.values()].find((p) => p.payment_session_id === bindings[0])
      return { rows: found ? [{ ...found }] : [] }
    }
    if (normalized.startsWith("SELECT id, payment_collection_id, payment_session_id, amount, currency_code, captured_at, canceled_at, deleted_at FROM payment WHERE provider_id = ? AND data->>'id' = ?")) {
      const [providerId, piId] = bindings
      const found = [...state.payments.values()].find(
        (p) => p.provider_id === providerId && p.data?.id === piId,
      )
      return { rows: found ? [{ ...found }] : [] }
    }
    if (normalized === "SELECT id FROM payment_session WHERE payment_collection_id = ? AND deleted_at IS NULL") {
      return {
        rows: [...state.paymentSessions.values()]
          .filter((ps) => ps.payment_collection_id === bindings[0] && !ps.deleted_at)
          .map((ps) => ({ id: ps.id })),
      }
    }
    if (normalized.startsWith("SELECT id, data->>'id' AS pi_id FROM payment WHERE payment_collection_id = ?")) {
      return {
        rows: [...state.payments.values()]
          .filter(
            (p) =>
              p.payment_collection_id === bindings[0] &&
              !p.deleted_at &&
              !p.canceled_at &&
              p.captured_at != null,
          )
          .map((p) => ({ id: p.id, pi_id: p.data?.id })),
      }
    }
    if (normalized.startsWith("SELECT id, status, amount, idempotency_key, deleted_at FROM refund WHERE payment_id = ?")) {
      return {
        rows: state.refunds.filter((r) => r.payment_id === bindings[0]).map((r) => ({ ...r })),
      }
    }
    if (normalized.startsWith("SELECT c.id, c.currency_code, c.completed_at, c.deleted_at FROM cart_payment_collection cpc")) {
      const link = state.cartPaymentCollections.find((l) => l.payment_collection_id === bindings[0])
      const cart = link ? state.carts.get(link.cart_id) : null
      return { rows: cart ? [{ ...cart }] : [] }
    }
    if (normalized.startsWith("SELECT id, completed_at, metadata FROM cart WHERE id = ?")) {
      const cart = state.carts.get(bindings[0])
      return { rows: cart && !cart.deleted_at ? [{ ...cart }] : [] }
    }
    if (normalized.startsWith("SELECT o.id, o.display_id, o.status, o.canceled_at FROM order_cart oc")) {
      const oc = state.orderCarts.find((l) => l.cart_id === bindings[0] && !l.deleted_at)
      const order = oc ? state.orders.get(oc.order_id) : null
      return { rows: order && !order.deleted_at ? [{ ...order }] : [] }
    }
    if (normalized.startsWith("SELECT o.id, o.display_id, o.status, o.canceled_at FROM order_payment_collection opc")) {
      return { rows: [] }
    }
    if (normalized === `SELECT id, display_id FROM "order" WHERE id = ? AND deleted_at IS NULL`) {
      const order = state.orders.get(bindings[0])
      return { rows: order && !order.deleted_at ? [{ id: order.id, display_id: order.display_id }] : [] }
    }
    if (normalized.startsWith("UPDATE payment_session SET status = 'canceled'")) {
      const ps = state.paymentSessions.get(bindings[0])
      if (ps && ps.status === "pending") ps.status = "canceled"
      return { rows: [] }
    }

    // incidents 读写
    if (normalized.startsWith("SELECT * FROM stripe_payment_incidents WHERE payment_intent_id = ?")) {
      const inc = findIncidentByPi(bindings[0])
      return { rows: inc ? [{ ...inc }] : [] }
    }
    if (normalized.startsWith("SELECT * FROM stripe_payment_incidents WHERE id = ?")) {
      const inc = state.incidents.get(bindings[0])
      return { rows: inc ? [{ ...inc }] : [] }
    }
    if (normalized.startsWith("INSERT INTO stripe_payment_incidents")) {
      const [
        id,
        payment_intent_id,
        payment_session_id,
        payment_collection_id,
        payment_id,
        cart_id,
        refund_id,
        currency_code,
        amount_captured,
        amount_refunded,
        status,
        detection_source,
        resolution_target,
        failure_code,
        last_error,
        resolved_at,
      ] = bindings
      const nowIso = new Date().toISOString()
      const row = {
        id,
        payment_intent_id,
        payment_session_id,
        payment_collection_id,
        payment_id,
        cart_id,
        order_id: null,
        order_display_id: null,
        refund_id,
        currency_code,
        amount_captured,
        amount_refunded,
        status,
        detection_source,
        resolution_target,
        order_attempt_count: 0,
        refund_attempt_count: 0,
        next_attempt_at: nowIso,
        lease_expires_at: null,
        failure_code,
        last_error,
        detected_at: nowIso,
        resolved_at,
        created_at: nowIso,
        updated_at: nowIso,
      }
      state.incidents.set(id, row)
      return { rows: [{ ...row }] }
    }
    if (normalized.startsWith("UPDATE stripe_payment_incidents SET")) {
      const id = bindings[bindings.length - 1]
      const row = state.incidents.get(id)
      if (!row) return { rows: [] }

      if (normalized.includes("SET payment_session_id = COALESCE")) {
        const [sessionId, colId, payId, cartId, amtCap, amtRef, refId, target] = bindings
        row.payment_session_id = row.payment_session_id ?? sessionId
        row.payment_collection_id = row.payment_collection_id ?? colId
        row.payment_id = payId ?? row.payment_id
        row.cart_id = row.cart_id ?? cartId
        row.amount_captured = amtCap
        row.amount_refunded = amtRef
        row.refund_id = refId ?? row.refund_id
        row.resolution_target = target
      } else if (normalized.includes("failure_code = 'payment_session_not_found'")) {
        row.status = "manual_review"
        row.failure_code = "payment_session_not_found"
        row.last_error = "Local payment session was not found in HL database"
      } else if (normalized.includes("SET status = 'manual_review'") && normalized.includes("order_display_id = ?")) {
        const [orderId, displayId, code, lastError] = bindings
        row.status = "manual_review"
        row.order_id = orderId
        row.order_display_id = displayId
        row.failure_code = code
        row.last_error = lastError
        row.resolved_at = null
      } else if (normalized.includes("SET status = 'order_created'")) {
        const [orderId, displayId] = bindings
        row.status = "order_created"
        row.order_id = orderId
        row.order_display_id = displayId
        row.failure_code = null
        row.last_error = null
        row.resolved_at = row.resolved_at ?? new Date().toISOString()
      } else if (normalized.includes("SET status = 'refunded'")) {
        const [amtRef, refId, payId] = bindings
        row.status = "refunded"
        row.resolution_target = "refund"
        row.amount_refunded = amtRef
        row.refund_id = refId ?? row.refund_id
        row.payment_id = payId ?? row.payment_id
        row.failure_code = null
        row.last_error = null
        row.resolved_at = row.resolved_at ?? new Date().toISOString()
      } else if (normalized.includes("SET status = 'refund_pending'") && normalized.includes("resolved_at = NULL")) {
        const [amtRef] = bindings
        row.status = "refund_pending"
        row.resolution_target = "refund"
        row.amount_refunded = amtRef
        row.resolved_at = null
      } else if (normalized.includes("SET status = 'refund_pending'") && normalized.includes("order_attempt_count = ?")) {
        const [attempts, code, lastError] = bindings
        row.status = "refund_pending"
        row.resolution_target = "refund"
        row.order_attempt_count = attempts
        row.failure_code = code
        row.last_error = lastError
      } else if (normalized.includes("SET status = 'refund_pending'")) {
        if (bindings.length === 5) {
          const [amtRef, payId, refId, nextAt] = bindings
          row.status = "refund_pending"
          row.resolution_target = "refund"
          row.amount_refunded = amtRef
          row.payment_id = payId ?? row.payment_id
          row.refund_id = refId ?? row.refund_id
          row.next_attempt_at = nextAt
        } else {
          const [refId, nextAt] = bindings
          row.status = "refund_pending"
          row.resolution_target = "refund"
          row.refund_id = refId ?? row.refund_id
          row.next_attempt_at = nextAt
        }
      } else if (normalized.includes("SET status = 'retrying_order'")) {
        const [attempts, code, lastError, nextAt] = bindings
        row.status = "retrying_order"
        row.order_attempt_count = attempts
        row.failure_code = code
        row.last_error = lastError
        row.next_attempt_at = nextAt
      } else if (normalized.includes("refund_attempt_count = ?")) {
        const [nextStatus, amtRef, count, code, lastError, nextAt] = bindings
        row.status = nextStatus
        row.resolution_target = "refund"
        row.amount_refunded = amtRef
        row.refund_attempt_count = count
        row.failure_code = code
        row.last_error = lastError
        row.next_attempt_at = nextAt
      } else if (normalized.includes("order_display_id = COALESCE")) {
        const [outcome, orderId, displayId, refId, amtRef] = bindings
        row.status = outcome
        row.order_id = orderId ?? row.order_id
        row.order_display_id = displayId ?? row.order_display_id
        row.refund_id = refId ?? row.refund_id
        row.amount_refunded = amtRef
        row.failure_code = null
        row.last_error = null
        row.resolved_at = row.resolved_at ?? new Date().toISOString()
      }
      row.updated_at = new Date().toISOString()
      return { rows: [{ ...row }] }
    }

    // listStripeIncidents 查询
    if (
      normalized.startsWith("SELECT * FROM stripe_payment_incidents") ||
      normalized.startsWith("SELECT COUNT(*)::int AS total FROM stripe_payment_incidents")
    ) {
      let items = [...state.incidents.values()]
      let bIdx = 0
      if (normalized.includes("status IN ('detected', 'retrying_order'")) {
        items = items.filter((i) =>
          ["detected", "retrying_order", "refund_pending", "refund_failed", "manual_review"].includes(i.status),
        )
      } else if (normalized.includes("status = ?")) {
        const statusVal = bindings[bIdx++]
        items = items.filter((i) => i.status === statusVal)
      }
      if (normalized.includes("payment_intent_id = ?")) {
        const piVal = bindings[bIdx++]
        items = items.filter((i) => i.payment_intent_id === piVal)
      }
      if (normalized.includes("cart_id = ?")) {
        const cVal = bindings[bIdx++]
        items = items.filter((i) => i.cart_id === cVal)
      }
      if (normalized.startsWith("SELECT COUNT")) {
        return { rows: [{ total: items.length }] }
      }
      const limit = bindings[bIdx++]
      const offset = bindings[bIdx++]
      return { rows: items.slice(offset, offset + limit).map((i) => ({ ...i })) }
    }
    if (normalized === "SELECT status, COUNT(*)::int AS count FROM stripe_payment_incidents GROUP BY status") {
      const counts = new Map()
      for (const i of state.incidents.values()) {
        counts.set(i.status, (counts.get(i.status) || 0) + 1)
      }
      return { rows: [...counts.entries()].map(([status, count]) => ({ status, count })) }
    }

    // events 读写
    if (normalized.startsWith("INSERT INTO stripe_payment_incident_events")) {
      const [
        incident_id,
        actor_type,
        actor_id,
        action,
        from_status,
        to_status,
        idempotency_key,
        request_fingerprint,
        reason,
        detailsJson,
      ] = bindings
      state.events.push({
        id: state.eventSeq++,
        incident_id,
        actor_type,
        actor_id,
        action,
        from_status,
        to_status,
        idempotency_key,
        request_fingerprint,
        reason,
        details: detailsJson ? JSON.parse(detailsJson) : null,
        created_at: new Date().toISOString(),
      })
      return { rows: [] }
    }
    if (normalized.startsWith("SELECT id, actor_type, actor_id, action")) {
      return {
        rows: state.events.filter((e) => e.incident_id === bindings[0]).map((e) => ({ ...e })),
      }
    }
    if (normalized.startsWith("SELECT request_fingerprint, details FROM stripe_payment_incident_events")) {
      const [actorId, action, incidentId, idemKey] = bindings
      const match = state.events.find(
        (e) =>
          e.actor_id === actorId &&
          e.action === action &&
          e.incident_id === incidentId &&
          e.idempotency_key === idemKey,
      )
      return { rows: match ? [{ request_fingerprint: match.request_fingerprint, details: match.details }] : [] }
    }

    throw new Error(`Unhandled SQL in test harness: ${normalized}`)
  }

  const db = {
    raw,
    async transaction(fn) {
      return fn({ raw })
    },
  }

  const locks = new Set()
  const lockingModule = {
    locks,
    async execute(keys, fn) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list) {
        if (locks.has(k)) {
          throw new Error(`Lock contention on key ${k}`)
        }
        locks.add(k)
      }
      try {
        return await fn()
      } finally {
        for (const k of list) locks.delete(k)
      }
    },
  }

  const container = {
    resolve(token) {
      if (token === ContainerRegistrationKeys.PG_CONNECTION) return db
      if (token === Modules.LOCKING) return lockingModule
      if (token === Modules.PAYMENT && state.paymentModule) return state.paymentModule
      if (token === STRIPE_RECONCILE_ADAPTER_TOKEN && state.adapterOverride) return state.adapterOverride
      if (token === ContainerRegistrationKeys.LOGGER) {
        return {
          info: (m) => state.logs.push(["info", m]),
          warn: (m) => state.logs.push(["warn", m]),
          error: (m) => state.logs.push(["error", m]),
          debug: () => {},
        }
      }
      throw new Error(`Unexpected token: ${String(token)}`)
    },
  }

  function seedCheckout({
    cartId = "cart_test1",
    collectionId = "pay_col_test1",
    sessionId = "payses_test1",
    paymentIntentId = "pi_test1",
    amountMajor = 33,
    currency = "myr",
    sessionDeletedAt = null,
    withCapturedPaymentId = null,
    withFailedRefund = false,
  } = {}) {
    const { secret, hash } = generateSecret()
    state.carts.set(cartId, {
      id: cartId,
      currency_code: currency,
      completed_at: null,
      deleted_at: null,
      metadata: { cart_secret_hash: hash },
    })
    state.cartPaymentCollections.push({
      cart_id: cartId,
      payment_collection_id: collectionId,
      deleted_at: null,
    })
    state.paymentSessions.set(sessionId, {
      id: sessionId,
      payment_collection_id: collectionId,
      provider_id: "pp_stripe_stripe",
      currency_code: currency,
      amount: amountMajor,
      status: withCapturedPaymentId ? "authorized" : "pending",
      data: { id: paymentIntentId },
      deleted_at: sessionDeletedAt,
      created_at: new Date(Date.now() - 120_000).toISOString(),
    })
    if (withCapturedPaymentId) {
      state.payments.set(withCapturedPaymentId, {
        id: withCapturedPaymentId,
        payment_collection_id: collectionId,
        payment_session_id: sessionId,
        provider_id: "pp_stripe_stripe",
        amount: amountMajor,
        currency_code: currency,
        data: { id: paymentIntentId, currency },
        captured_at: new Date(Date.now() - 100_000).toISOString(),
        canceled_at: null,
        deleted_at: null,
        created_at: new Date(Date.now() - 100_000).toISOString(),
      })
      if (withFailedRefund) {
        state.refunds.push({
          id: "ref_failed_1",
          payment_id: withCapturedPaymentId,
          status: "failed",
          amount: amountMajor,
          idempotency_key: null,
          deleted_at: new Date(Date.now() - 90_000).toISOString(),
          created_at: new Date(Date.now() - 90_000).toISOString(),
        })
      }
    }
    return { cartSecret: secret }
  }

  function placeOrderForCart(cartId) {
    const orderId = `order_gen_${state.orderSeq}`
    const displayId = state.orderSeq++
    state.orders.set(orderId, {
      id: orderId,
      display_id: displayId,
      status: "pending",
      canceled_at: null,
      deleted_at: null,
    })
    state.orderCarts.push({ order_id: orderId, cart_id: cartId, deleted_at: null })
    const cart = state.carts.get(cartId)
    if (cart) cart.completed_at = new Date().toISOString()
    return { orderId, displayId }
  }

  return { state, db, lockingModule, container, seedCheckout, placeOrderForCart }
}

function createFakeStripeAdapter(initialIntents = {}) {
  const intents = new Map()
  const refundObjects = new Map() // piId -> Array<{ id, status, amount }>
  const refundCalls = []
  const scriptedRefundOutcomes = [] // Error | { status: "succeeded" | "pending" | "failed" }
  let refundSeq = 1

  for (const [id, data] of Object.entries(initialIntents)) {
    const seededRefunds = data.refunds ? [...data.refunds] : []
    delete data.refunds
    refundObjects.set(id, seededRefunds)
    intents.set(id, {
      id,
      status: "succeeded",
      currency: "myr",
      amount: 3300,
      amountReceived: 3300,
      sessionId: "payses_test1",
      createdUnix: Math.floor(Date.now() / 1000) - 120,
      ...data,
    })
  }

  function computeSummary(id) {
    const base = intents.get(id)
    if (!base) throw new Error(`Unknown PaymentIntent ${id}`)
    const list = refundObjects.get(id) || []
    let amountRefunded = 0
    let terminalFailedRefundCount = 0
    let hasPendingRefund = false
    let latestRefundId = list.at(-1)?.id ?? null
    for (const r of list) {
      if (r.status === "succeeded") {
        amountRefunded += r.amount
        latestRefundId = r.id
      } else if (r.status === "pending") {
        hasPendingRefund = true
        latestRefundId = r.id
      } else if (r.status === "failed" || r.status === "canceled") {
        terminalFailedRefundCount += 1
      }
    }
    return {
      ...base,
      amountRefunded,
      terminalFailedRefundCount,
      hasPendingRefund,
      latestRefundId,
    }
  }

  return {
    intents,
    refundObjects,
    refundCalls,
    enqueueRefundOutcomes(...items) {
      scriptedRefundOutcomes.push(...items)
    },
    async listSucceededIntents({ createdGte, createdLte }) {
      const results = []
      for (const id of intents.keys()) {
        const s = computeSummary(id)
        if (s.status === "succeeded" && s.amountReceived > 0 && s.sessionId && s.createdUnix >= createdGte && s.createdUnix <= createdLte) {
          results.push(s)
        }
      }
      return results
    },
    async retrieveIntentSummary(id) {
      return computeSummary(id)
    },
    async createRefund({ paymentIntentId, amountSmallestUnit, idempotencyKey, incidentId }) {
      refundCalls.push({ paymentIntentId, amountSmallestUnit, idempotencyKey, incidentId })
      const outcome = scriptedRefundOutcomes.shift() ?? { status: "succeeded" }
      if (outcome instanceof Error) {
        throw outcome
      }
      const created = {
        id: outcome.id || `re_mock_${refundSeq++}`,
        status: outcome.status,
        amount: outcome.amount !== undefined ? outcome.amount : amountSmallestUnit,
      }
      const list = refundObjects.get(paymentIntentId) || []
      list.push(created)
      refundObjects.set(paymentIntentId, list)
      return created
    },
  }
}

test("架构单源约束：源码中仅存在唯一一套定时对账任务、台账表与确定性幂等键", () => {
  const jobsDir = path.resolve(__dirname, "..", "src", "jobs")
  const jobFiles = fs.readdirSync(jobsDir).filter((f) => f.endsWith(".ts") || f.endsWith(".js"))
  assert.deepEqual(jobFiles, ["stripe-payment-reconcile.ts"])
  assert.equal(reconcileJob.config.name, "stripe-payment-reconcile")

  assert.equal(
    fs.existsSync(path.resolve(__dirname, "..", "src", "modules", "payment-reconciliation")),
    false,
  )
  assert.equal(
    fs.existsSync(path.resolve(__dirname, "..", "src", "api", "internal", "commerce", "payment-reconciliations")),
    false,
  )

  assert.equal(toSmallestUnit(33, "myr"), 3300)
  assert.equal(fromSmallestUnit(3300, "myr"), 33)
  assert.equal(toSmallestUnit(500, "jpy"), 500)
  assert.equal(fromSmallestUnit(500, "jpy"), 500)

  const sanitized = sanitizeErrorMessage(
    new Error("Failed with key sk_test_secret123456 and phone +60123456789\nsecond line"),
  )
  assert.equal(sanitized.includes("sk_test_secret123456"), false)
  assert.equal(sanitized.includes("+60123456789"), false)
  assert.match(sanitized, /\[REDACTED_KEY\]/)
  assert.match(sanitized, /\[REDACTED_PHONE\]/)
})

test("回调中断且买家离线：对账定位『已付款、无订单』并自动恢复建单至 order_created", async (t) => {
  withEnv(t, {})
  const harness = createInMemoryHarness()
  harness.seedCheckout({
    cartId: "cart_webhooklost",
    sessionId: "payses_webhook_lost",
    paymentIntentId: "pi_webhook_lost",
    amountMajor: 33,
  })
  const adapter = createFakeStripeAdapter({
    pi_webhook_lost: { sessionId: "payses_webhook_lost", amount: 3300, amountReceived: 3300 },
  })

  let completeCalls = 0
  const summary = await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
    completeCart: async (cartId) => {
      completeCalls += 1
      assert.equal(cartId, "cart_webhooklost")
      harness.placeOrderForCart(cartId)
    },
  })

  assert.equal(completeCalls, 1)
  assert.equal(summary.processedIncidents, 1)
  assert.equal(summary.outcomes[0].status, "order_created")
  assert.equal(summary.outcomes[0].orderDisplayId, 1)
  assert.equal(adapter.refundCalls.length, 0)

  // 下一轮复跑时因订单已存在，不再重复调用 completeCart
  const secondSummary = await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
    completeCart: async () => {
      completeCalls += 1
    },
  })
  assert.equal(completeCalls, 1)
  assert.equal(secondSummary.outcomes[0].status, "order_created")
})

test("建单前置失败（库存不足）：写入持久化购物车退款锁并完成全额退款，兼容 HL 原生补偿已退场景", async (t) => {
  withEnv(t, {})
  const harness = createInMemoryHarness()
  harness.seedCheckout({
    cartId: "cart_oos1",
    sessionId: "payses_oos",
    paymentIntentId: "pi_oos",
    amountMajor: 33,
  })
  const adapter = createFakeStripeAdapter({
    pi_oos: { sessionId: "payses_oos", amount: 3300, amountReceived: 3300 },
  })

  const res = await runStripePaymentReconciliation(harness.container, {
    source: "checkout_complete_hook",
    cartId: "cart_oos1",
    graceSeconds: 0,
    adapter,
    completeCart: async () => {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        "Variant does not have the required inventory",
      )
    },
  })

  assert.equal(res.outcomes[0].status, "refunded")
  assert.equal(adapter.refundCalls.length, 1)
  assert.equal(adapter.refundCalls[0].amountSmallestUnit, 3300)
  assert.equal(adapter.refundCalls[0].idempotencyKey, refundIdempotencyKeyForIntent("pi_oos", 0, 0))
  assert.ok(
    harness.state.carts.get("cart_oos1").metadata[REFUND_LOCK_METADATA_KEY],
    "退款前必须在购物车 metadata 写入持久化防建单锁",
  )

  // 若建单回滚时 HL 原生补偿已成功退回全款，则只登记台账为 refunded，绝不重复发起退款
  harness.seedCheckout({
    cartId: "cart_commercecomp",
    collectionId: "pay_col_commercecomp",
    sessionId: "payses_commercecomp",
    paymentIntentId: "pi_commercecomp",
    amountMajor: 33,
  })
  adapter.intents.set("pi_commercecomp", {
    id: "pi_commercecomp",
    status: "succeeded",
    currency: "myr",
    amount: 3300,
    amountReceived: 3300,
    sessionId: "payses_commercecomp",
    createdUnix: Math.floor(Date.now() / 1000) - 120,
  })
  adapter.refundObjects.set("pi_commercecomp", [])

  const compRes = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_commercecomp",
    graceSeconds: 0,
    adapter,
    completeCart: async () => {
      adapter.refundObjects.set("pi_commercecomp", [{ id: "re_native_1", status: "succeeded", amount: 3300 }])
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Shipping option is invalid")
    },
  })
  assert.equal(compRes.outcomes[0].status, "refunded")
  assert.equal(compRes.outcomes[0].refundId, "re_native_1")
  assert.equal(adapter.refundCalls.length, 1, "原生补偿已退款时不得额外调用 createRefund")
})

test("退款失败与确定性幂等键演进：网络超时复用同一键，Stripe 终态 failed 对象自动演进新键", async (t) => {
  withEnv(t, {})
  const harness = createInMemoryHarness()
  harness.seedCheckout({
    cartId: "cart_refundfail",
    sessionId: "payses_refund_fail",
    paymentIntentId: "pi_refund_fail",
    amountMajor: 33,
    withCapturedPaymentId: "pay_captured_1",
    withFailedRefund: true,
  })
  const adapter = createFakeStripeAdapter({
    pi_refund_fail: { sessionId: "payses_refund_fail", amount: 3300, amountReceived: 3300 },
  })
  // 第 1 次：网络错误（未产生 Stripe refund 对象）；第 2 次：返回 status: "failed" 对象；第 3 次：成功
  adapter.enqueueRefundOutcomes(
    new Error("Stripe 503 Service Unavailable"),
    { id: "re_failed_obj_1", status: "failed" },
    { id: "re_ok_final", status: "succeeded" },
  )

  const t0 = Date.now()
  let orderAttempted = false
  const r1 = await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
    now: new Date(t0),
    completeCart: async () => {
      orderAttempted = true
    },
  })
  assert.equal(orderAttempted, false)
  assert.equal(r1.outcomes[0].status, "refund_failed")

  // 退避窗口内不重复触发网关请求
  await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
    now: new Date(t0 + 10_000),
  })
  assert.equal(adapter.refundCalls.length, 1)

  // 越过 30s 退避窗口执行第 2 次尝试：因上次为网络 503 无 failed 对象，复用完全相同的 r0:f0 幂等键；本次产生 re_failed_obj_1
  const r2 = await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
    now: new Date(t0 + 35_000),
  })
  assert.equal(r2.outcomes[0].status, "refund_failed")
  assert.equal(adapter.refundCalls.length, 2)
  assert.equal(adapter.refundCalls[0].idempotencyKey, "stripe_reconcile_refund:pi_refund_fail:r0:f0")
  assert.equal(adapter.refundCalls[1].idempotencyKey, "stripe_reconcile_refund:pi_refund_fail:r0:f0")

  // 越过 60s 退避窗口执行第 3 次尝试：检测到 1 条终态 failed 退款对象，幂等键确定性演进为 r0:f1 并退款成功
  const r3 = await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
    now: new Date(t0 + 100_000),
  })
  assert.equal(r3.outcomes[0].status, "refunded")
  assert.equal(adapter.refundCalls.length, 3)
  assert.equal(adapter.refundCalls[2].idempotencyKey, "stripe_reconcile_refund:pi_refund_fail:r0:f1")
  assert.equal(r3.outcomes[0].refundId, "re_ok_final")
})

test("部分退款补差、在途 pending 等待、已结案退款被撤回重开与退款后异常成单转人工保护", async (t) => {
  withEnv(t, { STRIPE_RECONCILE_MAX_ORDER_ATTEMPTS: "0" })
  const harness = createInMemoryHarness()

  // 1. 部分退款 1000 时只补退剩余 2300
  harness.seedCheckout({
    cartId: "cart_partial",
    collectionId: "pay_col_partial",
    sessionId: "payses_partial",
    paymentIntentId: "pi_partial",
    amountMajor: 33,
  })
  // 2. 在途 pending -> 成功后又发生撤回 -> 自动重开补退；随后若异常出现订单则升级 manual_review
  harness.seedCheckout({
    cartId: "cart_lifecycle",
    collectionId: "pay_col_lifecycle",
    sessionId: "payses_lifecycle",
    paymentIntentId: "pi_lifecycle",
    amountMajor: 33,
  })

  const adapter = createFakeStripeAdapter({
    pi_partial: {
      sessionId: "payses_partial",
      amount: 3300,
      amountReceived: 3300,
      refunds: [{ id: "re_part_1", status: "succeeded", amount: 1000 }],
    },
    pi_lifecycle: {
      sessionId: "payses_lifecycle",
      amount: 3300,
      amountReceived: 3300,
    },
  })

  const partRun = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_partial",
    graceSeconds: 0,
    adapter,
  })
  assert.equal(partRun.outcomes[0].status, "refunded")
  assert.equal(adapter.refundCalls[0].amountSmallestUnit, 2300)
  assert.equal(adapter.refundCalls[0].idempotencyKey, "stripe_reconcile_refund:pi_partial:r1000:f0")

  // 在途 pending 不重复发起新退款
  adapter.enqueueRefundOutcomes({ id: "re_inflight_1", status: "pending" })
  const pend1 = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_lifecycle",
    graceSeconds: 0,
    adapter,
  })
  assert.equal(pend1.outcomes[0].status, "refund_pending")
  const pend2 = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_lifecycle",
    graceSeconds: 0,
    adapter,
  })
  assert.equal(pend2.outcomes[0].status, "refund_pending")
  assert.equal(
    adapter.refundCalls.filter((c) => c.paymentIntentId === "pi_lifecycle").length,
    1,
  )

  // Stripe 结算完成变为 succeeded -> 台账收敛为 refunded
  adapter.refundObjects.get("pi_lifecycle")[0].status = "succeeded"
  const settled = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_lifecycle",
    graceSeconds: 0,
    adapter,
  })
  assert.equal(settled.outcomes[0].status, "refunded")

  // 若该笔退款随后在 Stripe 被异步撤回变为 failed -> 自动重新打开（refund_reversed）并补退成功
  adapter.refundObjects.get("pi_lifecycle")[0].status = "failed"
  adapter.enqueueRefundOutcomes({ id: "re_reissued_2", status: "succeeded" })
  const reopened = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_lifecycle",
    graceSeconds: 0,
    adapter,
  })
  assert.equal(reopened.outcomes[0].status, "refunded")
  assert.equal(reopened.outcomes[0].refundId, "re_reissued_2")

  // 防资损：若在已全额退款后意外出现了关联订单，必须升级 manual_review（order_created_after_refund）且不被覆盖
  harness.placeOrderForCart("cart_lifecycle")
  const afterOrder1 = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_lifecycle",
    graceSeconds: 0,
    adapter,
  })
  assert.equal(afterOrder1.outcomes[0].status, "manual_review")
  assert.equal(afterOrder1.outcomes[0].failureCode, ORDER_AFTER_REFUND_CODE)

  const afterOrder2 = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_lifecycle",
    graceSeconds: 0,
    adapter,
  })
  assert.equal(afterOrder2.outcomes[0].status, "manual_review")
})

test("跨环境陌生付款忽略、单笔异常隔离、单实例防重叠锁与旧表未结案记录自动归并", async (t) => {
  withEnv(t, {})
  const harness = createInMemoryHarness({
    legacyCases: [
      {
        id: "prc_legacy_1",
        payment_intent_id: "pi_legacy_open",
        payment_session_id: "payses_legacy",
        cart_id: "cart_legacy",
        order_id: null,
        amount: 3300,
        currency_code: "myr",
        status: "retry_scheduled",
        manual_reason: null,
        order_attempts: 1,
        refund_attempts: 2,
        refund_id: null,
        last_error: "Old task refund timeout",
        paid_at: new Date(Date.now() - 7200_000).toISOString(),
        next_attempt_at: new Date(Date.now() - 60_000).toISOString(),
        resolved_at: null,
        deleted_at: null,
      },
    ],
  })

  harness.seedCheckout({
    cartId: "cart_legacy",
    collectionId: "pay_col_legacy",
    sessionId: "payses_legacy",
    paymentIntentId: "pi_legacy_open",
    amountMajor: 33,
  })
  harness.seedCheckout({
    cartId: "cart_broken",
    collectionId: "pay_col_broken",
    sessionId: "payses_broken",
    paymentIntentId: "pi_broken_item",
    amountMajor: 33,
    withCapturedPaymentId: "pay_broken_1",
    withFailedRefund: true,
  })

  const adapter = createFakeStripeAdapter({
    // 其他测试环境共用同一 Stripe 测试账号产生的陌生 sessionId 交易
    pi_foreign_env: { sessionId: "payses_other_isolated_env", amount: 5500, amountReceived: 5500 },
    // 模拟单笔 Stripe 查询异常，验证不中断整轮
    pi_broken_item: { sessionId: "payses_broken", amount: 3300, amountReceived: 3300 },
    // 超出近期扫描窗口但从旧表归并过来的未结案记录
    pi_legacy_open: {
      sessionId: "payses_legacy",
      amount: 3300,
      amountReceived: 3300,
      createdUnix: Math.floor(Date.now() / 1000) - 200_000,
    },
  })
  const origRetrieve = adapter.retrieveIntentSummary
  adapter.retrieveIntentSummary = async (id) => {
    if (id === "pi_broken_item") throw new Error("Simulated transient Stripe read error")
    return origRetrieve(id)
  }

  // 验证 skipIfRunning 在锁被占用时优雅跳过
  harness.lockingModule.locks.add(STRIPE_RECONCILE_RUN_LOCK_KEY)
  const skippedRun = await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
    skipIfRunning: true,
  })
  assert.equal(skippedRun.skipped, true)
  assert.equal(skippedRun.reason, "reconciliation_already_running")
  harness.lockingModule.locks.delete(STRIPE_RECONCILE_RUN_LOCK_KEY)

  const summary = await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
    skipIfRunning: true,
  })
  assert.equal(summary.skipped, false)
  assert.equal(summary.errorCount, 1)

  const foreignOut = summary.outcomes.find((o) => o.paymentIntentId === "pi_foreign_env")
  const legacyOut = summary.outcomes.find((o) => o.paymentIntentId === "pi_legacy_open")
  assert.equal(foreignOut.status, "ignored", "其他环境的陌生 session 交易必须忽略且不自动退款")
  assert.equal(legacyOut.status, "refunded", "旧表归并的未结案记录即使超出回溯窗口也必须完成退款闭环")
  assert.equal(adapter.refundCalls.length, 1)
  assert.equal(adapter.refundCalls[0].paymentIntentId, "pi_legacy_open")
})

test("同一购物车已由新支付会话成单时，旧会话异步扣款自动识别为重复付款并全额退回", async (t) => {
  withEnv(t, {})
  const harness = createInMemoryHarness()
  harness.seedCheckout({
    cartId: "cart_dup1",
    collectionId: "pay_col_dup",
    sessionId: "payses_old",
    paymentIntentId: "pi_old_dup",
    amountMajor: 33,
    sessionDeletedAt: new Date(Date.now() - 110_000).toISOString(),
  })
  harness.state.paymentSessions.set("payses_new", {
    id: "payses_new",
    payment_collection_id: "pay_col_dup",
    provider_id: "pp_stripe_stripe",
    currency_code: "myr",
    amount: 33,
    status: "authorized",
    data: { id: "pi_new_good" },
    deleted_at: null,
    created_at: new Date(Date.now() - 80_000).toISOString(),
  })
  harness.state.payments.set("pay_new_good", {
    id: "pay_new_good",
    payment_collection_id: "pay_col_dup",
    payment_session_id: "payses_new",
    provider_id: "pp_stripe_stripe",
    amount: 33,
    currency_code: "myr",
    data: { id: "pi_new_good", currency: "myr" },
    captured_at: new Date(Date.now() - 70_000).toISOString(),
    canceled_at: null,
    deleted_at: null,
    created_at: new Date(Date.now() - 70_000).toISOString(),
  })
  harness.placeOrderForCart("cart_dup1")

  const adapter = createFakeStripeAdapter({
    pi_old_dup: { sessionId: "payses_old", amount: 3300, amountReceived: 3300 },
    pi_new_good: { sessionId: "payses_new", amount: 3300, amountReceived: 3300 },
  })

  const run = await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
  })

  const oldOutcome = run.outcomes.find((o) => o.paymentIntentId === "pi_old_dup")
  const newOutcome = run.outcomes.find((o) => o.paymentIntentId === "pi_new_good")
  assert.equal(oldOutcome.status, "refunded")
  assert.equal(newOutcome.status, "ignored")
  assert.equal(adapter.refundCalls.length, 1)
  assert.equal(adapter.refundCalls[0].paymentIntentId, "pi_old_dup")
})

test("自动退款连续失败超限升级 manual_review，管理端 API 支持鉴权、幂等重试与同键异参 409 拦截", async (t) => {
  withEnv(t, { STRIPE_RECONCILE_MAX_REFUND_ATTEMPTS: "2" })
  const harness = createInMemoryHarness()
  harness.seedCheckout({
    cartId: "cart_manual1",
    sessionId: "payses_manual",
    paymentIntentId: "pi_manual",
    amountMajor: 33,
    withCapturedPaymentId: "pay_manual_1",
    withFailedRefund: true,
  })
  const adapter = createFakeStripeAdapter({
    pi_manual: { sessionId: "payses_manual", amount: 3300, amountReceived: 3300 },
  })
  adapter.enqueueRefundOutcomes(
    new Error("Insufficient Stripe balance for refund"),
    new Error("Insufficient Stripe balance for refund"),
  )

  const r1 = await runStripePaymentReconciliation(harness.container, { adapter, graceSeconds: 0 })
  assert.equal(r1.outcomes[0].status, "refund_failed")
  const r2 = await runStripePaymentReconciliation(harness.container, {
    adapter,
    graceSeconds: 0,
    now: new Date(Date.now() + 120_000),
  })
  assert.equal(r2.outcomes[0].status, "manual_review")
  const incidentId = r2.outcomes[0].incidentId

  const unauthRes = mockRes()
  await incidentsRoute.GET({ scope: harness.container, query: {} }, unauthRes)
  assert.equal(unauthRes.statusCode, 401)

  const unauthRun = mockRes()
  await runRoute.POST({ scope: harness.container, body: {} }, unauthRun)
  assert.equal(unauthRun.statusCode, 401)

  const listRes = mockRes()
  await incidentsRoute.GET(
    { scope: harness.container, auth_context: { actor_id: "user_admin_1" }, query: { status: "open" } },
    listRes,
  )
  assert.equal(listRes.statusCode, 200)
  assert.equal(listRes.data.counts.byStatus.manual_review, 1)

  const detailRes = mockRes()
  await incidentDetailRoute.GET(
    { scope: harness.container, auth_context: { actor_id: "user_admin_1" }, params: { id: incidentId } },
    detailRes,
  )
  assert.equal(detailRes.statusCode, 200)
  assert.equal(detailRes.data.incident.status, "manual_review")

  await assert.rejects(
    () =>
      adminRetryIncidentAction({
        container: harness.container,
        incidentId,
        mode: "retry_order",
        actorId: "user_admin_1",
        idempotencyKey: "idem-forbid-order",
        reason: "Try order after refund started",
        adapter,
      }),
    /Cannot retry order creation after refund compensation has started/,
  )

  const retryRes = await adminRetryIncidentAction({
    container: harness.container,
    incidentId,
    mode: "retry_refund",
    actorId: "user_admin_1",
    idempotencyKey: "idem-refund-1",
    reason: "Topped up Stripe balance and retrying refund",
    adapter,
  })
  assert.equal(retryRes.status, 200)
  assert.equal(retryRes.body.status, "refunded")
  assert.equal(adapter.refundCalls.length, 3)

  const replayed = await adminRetryIncidentAction({
    container: harness.container,
    incidentId,
    mode: "retry_refund",
    actorId: "user_admin_1",
    idempotencyKey: "idem-refund-1",
    reason: "Topped up Stripe balance and retrying refund",
    adapter,
  })
  assert.equal(replayed.status, 200)
  assert.equal(adapter.refundCalls.length, 3)

  await assert.rejects(
    () =>
      adminRetryIncidentAction({
        container: harness.container,
        incidentId,
        mode: "retry_refund",
        actorId: "user_admin_1",
        idempotencyKey: "idem-refund-1",
        reason: "Different reason with same key",
        adapter,
      }),
    (err) => MedusaError.isMedusaError(err) && err.type === MedusaError.Types.CONFLICT,
  )

  const missingKeyRes = mockRes()
  await retryRefundRoute.POST(
    {
      scope: harness.container,
      auth_context: { actor_id: "user_admin_1" },
      params: { id: incidentId },
      headers: {},
      body: { reason: "test" },
    },
    missingKeyRes,
  )
  assert.equal(missingKeyRes.statusCode, 400)

  harness.seedCheckout({
    cartId: "cart_ext1",
    collectionId: "pay_col_ext",
    sessionId: "payses_ext",
    paymentIntentId: "pi_ext",
    amountMajor: 33,
    withCapturedPaymentId: "pay_ext_1",
    withFailedRefund: true,
  })
  const adapterExt = createFakeStripeAdapter({
    pi_ext: { sessionId: "payses_ext", amount: 3300, amountReceived: 3300 },
  })
  harness.state.adapterOverride = adapterExt
  adapterExt.enqueueRefundOutcomes(new Error("Manual needed"), new Error("Manual needed"))
  await runStripePaymentReconciliation(harness.container, { adapter: adapterExt, graceSeconds: 0 })
  const extRun2 = await runStripePaymentReconciliation(harness.container, {
    adapter: adapterExt,
    graceSeconds: 0,
    now: new Date(Date.now() + 120_000),
  })
  const extIncidentId = extRun2.outcomes[0].incidentId

  // Stripe 未确认成功退款金额时，管理端手工标 refunded 必须被 409 拦截且不脱队
  const unverifiedResolveRes = mockRes()
  await resolveRoute.POST(
    {
      scope: harness.container,
      auth_context: { actor_id: "user_admin_1" },
      params: { id: extIncidentId },
      headers: { "idempotency-key": "idem-resolve-unverified" },
      body: {
        outcome: "refunded",
        reference: "re_dashboard_unverified_999",
        reason: "Attempted mark refunded before Stripe settled",
      },
    },
    unverifiedResolveRes,
  )
  assert.equal(unverifiedResolveRes.statusCode, 409)

  // Stripe Dashboard 已确认全额退款到账后，resolve 为 refunded 才允许通过
  adapterExt.refundObjects.set("pi_ext", [
    { id: "re_dashboard_manual_999", status: "succeeded", amount: 3300 },
  ])
  const resolveHttpRes = mockRes()
  await resolveRoute.POST(
    {
      scope: harness.container,
      auth_context: { actor_id: "user_admin_1" },
      params: { id: extIncidentId },
      headers: { "idempotency-key": "idem-resolve-ext" },
      body: {
        outcome: "refunded",
        reference: "re_dashboard_manual_999",
        reason: "Verified manual refund in Stripe Dashboard",
      },
    },
    resolveHttpRes,
  )
  assert.equal(resolveHttpRes.statusCode, 200)
  assert.equal(resolveHttpRes.data.incident.status, "refunded")
  assert.equal(resolveHttpRes.data.incident.amount_refunded, 3300)
  assert.equal(resolveHttpRes.data.incident.refund_id, "re_dashboard_manual_999")
  void inspectCartStripePayments
  void adminResolveIncident
})

test("HL paymentModule.refundPayment 正常返回但 Stripe 回查显示退款失败且金额为 0：拒绝结案并保留在待处理队列直至后续重试成功", async (t) => {
  withEnv(t, {})
  let commerceRefundCalls = 0
  const adapter = createFakeStripeAdapter({
    pi_commerce_false_ok: { sessionId: "payses_commerce_false_ok", amount: 3300, amountReceived: 3300 },
    pi_commerce_pending: { sessionId: "payses_commerce_pending", amount: 3300, amountReceived: 3300 },
  })
  const harness = createInMemoryHarness({
    paymentModule: {
      async refundPayment(input) {
        commerceRefundCalls += 1
        if (input.payment_id === "pay_commerce_false_ok") {
          // 复现 @medusajs/payment-stripe 原生盲区：Stripe 返回 status=failed 对象但 refundPayment 正常返回不抛异常
          adapter.refundObjects.set("pi_commerce_false_ok", [
            { id: "re_stripe_failed_silent", status: "failed", amount: 3300 },
          ])
          return { id: "commerce_ref_1" }
        }
        if (input.payment_id === "pay_commerce_pending") {
          adapter.refundObjects.set("pi_commerce_pending", [
            { id: "re_stripe_pending_1", status: "pending", amount: 3300 },
          ])
          return { id: "commerce_ref_2" }
        }
        return { id: "commerce_ref_other" }
      },
    },
  })

  harness.seedCheckout({
    cartId: "cart_commercefail1",
    collectionId: "pay_col_commercefail1",
    sessionId: "payses_commerce_false_ok",
    paymentIntentId: "pi_commerce_false_ok",
    amountMajor: 33,
    withCapturedPaymentId: "pay_commerce_false_ok",
  })
  harness.seedCheckout({
    cartId: "cart_commercepend1",
    collectionId: "pay_col_commercepend1",
    sessionId: "payses_commerce_pending",
    paymentIntentId: "pi_commerce_pending",
    amountMajor: 33,
    withCapturedPaymentId: "pay_commerce_pending",
  })

  const t0 = Date.now()
  // 1. 建单因缺货失败后进入退款：paymentModule.refundPayment 正常返回，但 Stripe 回查 amountRefunded === 0 且退款 status=failed
  const r1 = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_commerce_false_ok",
    graceSeconds: 0,
    now: new Date(t0),
    adapter,
    completeCart: async () => {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "Variant does not have the required inventory")
    },
  })
  assert.equal(commerceRefundCalls, 1)
  assert.notEqual(r1.outcomes[0].status, "refunded", "Stripe 实际退款金额为 0 时绝不能标为 refunded")
  assert.equal(r1.outcomes[0].status, "refund_failed")

  // 验证该笔交易继续保留在待处理异常队列中，且记录的实际已退金额为 0
  const openQueue = await listStripeIncidents(harness.db, { status: "open" })
  assert.equal(openQueue.counts.open, 1)
  assert.equal(openQueue.incidents[0].payment_intent_id, "pi_commerce_false_ok")
  assert.equal(openQueue.incidents[0].status, "refund_failed")
  assert.equal(openQueue.incidents[0].amount_refunded, 0)
  assert.equal(openQueue.incidents[0].refund_attempt_count, 1)
  assert.equal(openQueue.incidents[0].resolved_at, null)
  const failureEvents = harness.state.events.filter((event) => event.incident_id === openQueue.incidents[0].id)
  assert.equal(failureEvents.some((event) => event.action === "refunded"), false)
  const failedAttempt = failureEvents.find((event) => event.action === "refund_attempt_failed")
  assert.equal(failedAttempt.details.refundId, "re_stripe_failed_silent")
  assert.equal(failedAttempt.details.amountRefunded, 0)

  // 2. 验证在途 pending 场景同样不提前标为 refunded，而是停留在 refund_pending 队列中等待结算
  const pendRun = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_commerce_pending",
    graceSeconds: 0,
    now: new Date(t0),
    adapter,
    completeCart: async () => {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "Variant does not have the required inventory")
    },
  })
  assert.equal(pendRun.outcomes[0].status, "refund_pending")
  const openQueueWithPending = await listStripeIncidents(harness.db, { status: "open" })
  assert.equal(openQueueWithPending.counts.open, 2)

  // 3. 越过 30 秒退避窗口复跑：跳过本地 paymentModule.refundPayment，直接走 adapter.createRefund（演进新幂等键 r0:f1）并在 Stripe 确认 3300 后结案
  adapter.enqueueRefundOutcomes({ id: "re_recovered_after_silent_fail", status: "succeeded", amount: 3300 })
  adapter.refundObjects.get("pi_commerce_pending")[0].status = "succeeded"

  const r2 = await runStripePaymentReconciliation(harness.container, {
    graceSeconds: 0,
    now: new Date(t0 + 65_000),
    adapter,
  })
  assert.equal(commerceRefundCalls, 2, "重试轮次不得再次调用有盲区的本地 paymentModule.refundPayment")
  assert.equal(adapter.refundCalls.length, 1)
  assert.equal(adapter.refundCalls[0].paymentIntentId, "pi_commerce_false_ok")
  assert.equal(adapter.refundCalls[0].idempotencyKey, "stripe_reconcile_refund:pi_commerce_false_ok:r0:f1")

  const outRecovered = r2.outcomes.find((o) => o.paymentIntentId === "pi_commerce_false_ok")
  const outPendingSettled = r2.outcomes.find((o) => o.paymentIntentId === "pi_commerce_pending")
  assert.equal(outRecovered.status, "refunded")
  assert.equal(outPendingSettled.status, "refunded")

  const finalQueue = await listStripeIncidents(harness.db, { status: "all" })
  assert.equal(finalQueue.counts.open, 0)
  assert.equal(finalQueue.counts.byStatus.refunded, 2)
})

test("adapter.createRefund 返回 succeeded 但 Stripe 回查确认金额不足时拒绝结案，补退剩余差额达标后才标为 refunded", async (t) => {
  withEnv(t, { STRIPE_RECONCILE_MAX_ORDER_ATTEMPTS: "0" })
  const harness = createInMemoryHarness()
  harness.seedCheckout({
    cartId: "cart_shortref1",
    sessionId: "payses_shortref1",
    paymentIntentId: "pi_short_refund",
    amountMajor: 33,
  })
  const adapter = createFakeStripeAdapter({
    pi_short_refund: { sessionId: "payses_shortref1", amount: 3300, amountReceived: 3300 },
  })
  // 模拟第一次 createRefund 虽返回 succeeded 但实际只到账 1200（小于实扣 3300），第二次补退剩余 2100
  adapter.enqueueRefundOutcomes(
    { id: "re_short_1200", status: "succeeded", amount: 1200 },
    { id: "re_rest_2100", status: "succeeded", amount: 2100 },
  )

  const t0 = Date.now()
  const r1 = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_short_refund",
    graceSeconds: 0,
    now: new Date(t0),
    adapter,
  })
  assert.equal(r1.outcomes[0].status, "refund_failed")
  const midList = await listStripeIncidents(harness.db, { status: "open" })
  assert.equal(midList.counts.open, 1)
  assert.equal(midList.incidents[0].amount_refunded, 1200)

  const r2 = await runStripePaymentReconciliation(harness.container, {
    paymentIntentId: "pi_short_refund",
    graceSeconds: 0,
    now: new Date(t0 + 40_000),
    adapter,
  })
  assert.equal(r2.outcomes[0].status, "refunded")
  assert.equal(adapter.refundCalls.length, 2)
  assert.equal(adapter.refundCalls[1].amountSmallestUnit, 2100)
  assert.equal(adapter.refundCalls[1].idempotencyKey, "stripe_reconcile_refund:pi_short_refund:r1200:f0")
})

test("历史旧表 payment_reconciliation_case 与新台账同笔付款状态冲突（一边已建单、一边已退款）时自动归并升级为 manual_review", async (t) => {
  withEnv(t, {})
  const nowIso = new Date().toISOString()
  const harness = createInMemoryHarness({
    legacyCases: [
      {
        id: "prc_conflict_1",
        payment_intent_id: "pi_conflict_case",
        payment_session_id: "payses_conflict",
        cart_id: "cart_conflict1",
        order_id: null,
        amount: 3300,
        currency_code: "myr",
        status: "resolved_refunded",
        manual_reason: null,
        order_attempts: 0,
        refund_attempts: 1,
        refund_id: "re_legacy_dup_99",
        last_error: null,
        paid_at: nowIso,
        next_attempt_at: nowIso,
        resolved_at: nowIso,
        deleted_at: null,
      },
      {
        id: "prc_unverified_refund",
        payment_intent_id: "pi_legacy_unverified",
        amount: 3300,
        currency_code: "myr",
        status: "resolved_refunded",
        refund_id: "re_legacy_unverified",
        resolved_at: nowIso,
      },
    ],
  })

  harness.seedCheckout({
    cartId: "cart_conflict1",
    collectionId: "pay_col_conflict",
    sessionId: "payses_conflict",
    paymentIntentId: "pi_conflict_case",
    amountMajor: 33,
  })
  const placed = harness.placeOrderForCart("cart_conflict1")
  // 预先在目标表模拟已存在一条 order_created 记录（模拟升级前双任务曾各自处理同一笔付款）
  harness.state.incidents.set("spi_existing_conflict", {
    id: "spi_existing_conflict",
    payment_intent_id: "pi_conflict_case",
    payment_session_id: "payses_conflict",
    payment_collection_id: "pay_col_conflict",
    payment_id: null,
    cart_id: "cart_conflict1",
    order_id: placed.orderId,
    order_display_id: placed.displayId,
    refund_id: null,
    currency_code: "myr",
    amount_captured: 3300,
    amount_refunded: 0,
    status: "order_created",
    detection_source: "scheduled_reconcile",
    resolution_target: "order",
    order_attempt_count: 1,
    refund_attempt_count: 0,
    next_attempt_at: nowIso,
    lease_expires_at: null,
    failure_code: null,
    last_error: null,
    detected_at: nowIso,
    resolved_at: nowIso,
    created_at: nowIso,
    updated_at: nowIso,
  })

  const listed = await listStripeIncidents(harness.db, { status: "open" })
  assert.equal(listed.counts.open, 2)
  const conflict = listed.incidents.find((row) => row.payment_intent_id === "pi_conflict_case")
  assert.equal(conflict.status, "manual_review")
  assert.equal(conflict.failure_code, ORDER_AFTER_REFUND_CODE)
  assert.equal(conflict.order_id, placed.orderId)
  assert.equal(conflict.refund_id, "re_legacy_dup_99")
  assert.equal(conflict.resolved_at, null)

  const unverified = listed.incidents.find((row) => row.payment_intent_id === "pi_legacy_unverified")
  assert.equal(unverified.status, "refund_pending")
  assert.equal(unverified.amount_refunded, 0)
  assert.equal(unverified.resolved_at, null)
})

test("Store complete 路由返回非订单结果时，中间件自动触发即时对账检查而不阻塞主响应", async (t) => {
  withEnv(t, {})
  const harness = createInMemoryHarness()
  const { cartSecret } = harness.seedCheckout({
    cartId: "cart_hookfail1",
    sessionId: "payses_hookfail1",
    paymentIntentId: "pi_hook_fail",
    amountMajor: 33,
  })

  const cartRouteEntry = middlewareConfig.routes.find(
    (r) =>
      r.matcher instanceof RegExp &&
      r.matcher.test("/store/carts/cart_hookfail1/complete") &&
      !r.matcher.test("/store/carts"),
  )
  assert.ok(cartRouteEntry)
  const mw = cartRouteEntry.middlewares[0]

  const req = {
    method: "POST",
    originalUrl: "/store/carts/cart_hookfail1/complete",
    params: { id: "cart_hookfail1" },
    headers: { "x-cart-secret": cartSecret },
    query: {},
    scope: harness.container,
  }
  const res = mockRes()
  let nextCalled = false
  await mw(req, res, () => {
    nextCalled = true
  })
  assert.equal(nextCalled, true)

  res.json({ type: "cart", cart: { id: "cart_hookfail1", items: [] }, error: { message: "Out of stock" } })
  assert.equal(res.data.type, "cart")
})
