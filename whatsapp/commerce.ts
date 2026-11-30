import type { Pool } from "pg";
import { isE164, objectRecord } from "./providers/shared.ts";
import type { CtwaReferral } from "./providers/types.ts";
import type { ConfirmationData, Queue } from "./queue.ts";

type Confirmation = { eligible: false } | ({ eligible: true } & ConfirmationData);
type Cursor = { orderId: string; createdAt: string };
type Page = { from: string; before: string; cursorCreatedAt?: string; cursorOrderId?: string; limit: number };
export type OrderSummary = { orderNumber: string; orderStatus: string; fulfillmentStatus: string | null };
export type ActivationResult = { result: "invalid" | "expired" | "mismatch_pending" | "verified" | "already_verified"; orderId?: string; orderNumber?: string };

export interface CommerceClient {
  confirmation(orderId: string): Promise<Confirmation | null>;
  page(query: Page): Promise<Cursor[]>;
}

export function isOrderNumber(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2_147_483_647;
}

export function isOrderId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,255}$/.test(value);
}

const isoUtc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/;

export function createCommerceClient(origin: string, tokenForCommerce: string) {
  const base = URL.parse(origin);
  if (!base || !["http:", "https:"].includes(base.protocol) || base.username || base.password ||
    base.pathname !== "/" || base.search || base.hash) throw new Error("Invalid COMMERCE_INTERNAL_URL");
  const get = (path: string) => fetch(new URL(`/internal/commerce/orders/${path}`, base), {
    headers: { authorization: `Bearer ${tokenForCommerce}` }, redirect: "error", signal: AbortSignal.timeout(5_000),
  });
  return {
    async aiRequest(path: string, queryOrBody?: URLSearchParams | object) {
      const url = new URL(`/internal/commerce/ai/${path}`, base);
      const query = queryOrBody instanceof URLSearchParams;
      if (query) url.search = queryOrBody.toString();
      return fetch(url, {
        method: queryOrBody && !query ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { authorization: `Bearer ${tokenForCommerce}`, "content-type": "application/json" },
        body: queryOrBody && !query ? JSON.stringify(queryOrBody) : undefined,
      });
    },
    async consumeActivation(token: string, senderE164: string, referral?: CtwaReferral): Promise<ActivationResult> {
      const response = await fetch(new URL("/internal/commerce/wa-activations/consume", base), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { authorization: `Bearer ${tokenForCommerce}`, "content-type": "application/json" },
        body: JSON.stringify({ token, senderE164, ...(referral ? { referral } : {}) }),
      });
      if (response.status !== 200) throw new Error("Commerce activation unavailable");
      const data = objectRecord(await response.json());
      const result = data?.result;
      if (result !== "invalid" && result !== "expired" && result !== "mismatch_pending" && result !== "verified" && result !== "already_verified") throw new Error("Invalid commerce activation response");
      const orderNumber = typeof data?.orderNumber === "number" && Number.isSafeInteger(data.orderNumber) ? String(data.orderNumber) : undefined;
      if ((result === "verified" || result === "already_verified") && (!isOrderId(data?.orderId) || !isOrderNumber(orderNumber))) throw new Error("Invalid commerce activation response");
      if (data?.orderId !== undefined && !isOrderId(data.orderId)) throw new Error("Invalid commerce activation response");
      if (data?.orderNumber !== undefined && !isOrderNumber(orderNumber)) throw new Error("Invalid commerce activation response");
      return { result, orderId: data?.orderId as string | undefined, orderNumber: orderNumber as string | undefined };
    },
    async lookupOrder(orderNumber: string, senderE164: string): Promise<OrderSummary | null> {
      const response = await fetch(new URL("/internal/commerce/order-lookups", base), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { authorization: `Bearer ${tokenForCommerce}`, "content-type": "application/json" },
        body: JSON.stringify({ orderNumber, senderE164 }),
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("Commerce order lookup unavailable");
      const data = objectRecord(await response.json());
      const statusCode = (value: unknown): value is string => typeof value === "string" && /^[a-z_]{1,40}$/.test(value);
      if (data?.orderNumber !== orderNumber || !statusCode(data.orderStatus) ||
        (data.fulfillmentStatus !== null && !statusCode(data.fulfillmentStatus))) {
        throw new Error("Invalid commerce order lookup response");
      }
      return { orderNumber, orderStatus: data.orderStatus, fulfillmentStatus: data.fulfillmentStatus };
    },
    async confirmation(orderId: string): Promise<Confirmation | null> {
      const response = await get(`${encodeURIComponent(orderId)}/wa-confirmation`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("Commerce confirmation lookup unavailable");
      const data = objectRecord(await response.json());
      if (data?.eligible === false) return { eligible: false };
      if (data?.eligible !== true || typeof data.orderNumber !== "string" || !/^\d+$/.test(data.orderNumber) ||
        typeof data.recipientE164 !== "string" || !isE164(data.recipientE164)) throw new Error("Invalid commerce confirmation response");
      return { eligible: true, orderNumber: data.orderNumber, recipientE164: data.recipientE164 };
    },
    async page(query: Page): Promise<Cursor[]> {
      const params = new URLSearchParams({ from: query.from, before: query.before, limit: String(query.limit) });
      if (query.cursorCreatedAt && query.cursorOrderId) {
        params.set("cursorCreatedAt", query.cursorCreatedAt);
        params.set("cursorOrderId", query.cursorOrderId);
      }
      const response = await get(`wa-reconcile?${params}`);
      if (!response.ok) throw new Error("Commerce order reconciliation unavailable");
      const data = objectRecord(await response.json());
      if (!Array.isArray(data?.orders) || data.orders.length > query.limit) throw new Error("Invalid commerce reconciliation response");
      return data.orders.map((value: unknown) => {
        const row = objectRecord(value);
        if (!isOrderId(row?.orderId) || typeof row.createdAt !== "string" || !isoUtc.test(row.createdAt)) {
          throw new Error("Invalid commerce reconciliation cursor");
        }
        return { orderId: row.orderId, createdAt: row.createdAt };
      });
    },
  };
}

export async function enqueueOrder(queue: Queue, commerce: CommerceClient, orderId: string) {
  const existing = await queue.findOrder(orderId);
  if (existing) return { taskId: existing };
  const data = await commerce.confirmation(orderId);
  if (data === null) return { status: "missing" } as const;
  if (!data.eligible) return { status: "skipped" } as const;
  return { taskId: await queue.enqueue(orderId, data) };
}

const consumer = "order_confirmation";
const pageSize = 50;

export async function initializeReconcile(pool: Pool, start?: string) {
  if (start && (!isoUtc.test(start) || !Number.isFinite(Date.parse(start)))) throw new Error("Invalid WA_RECONCILE_FROM");
  await pool.query(
    `INSERT INTO wa_order_reconcile_checkpoint (consumer, started_at, window_from)
     SELECT $1, point, point FROM (SELECT COALESCE($2::timestamptz, clock_timestamp()) AS point) AS deployment
     ON CONFLICT (consumer) DO NOTHING`,
    [consumer, start || null],
  );
}

type Checkpoint = { from_at: string; before_at: string; cursor_at: string | null; cursor_id: string | null };
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export async function reconcileOrders(pool: Pool, queue: Queue, commerce: CommerceClient) {
  await pool.query(
    `UPDATE wa_order_reconcile_checkpoint SET window_before = clock_timestamp() - interval '5 seconds'
     WHERE consumer = $1 AND window_before IS NULL AND window_from < clock_timestamp() - interval '5 seconds'`,
    [consumer],
  );
  const { rows: [checkpoint] } = await pool.query<Checkpoint>(
    `SELECT ${utc("window_from")} AS from_at, ${utc("window_before")} AS before_at,
       ${utc("cursor_order_created_at")} AS cursor_at, cursor_order_id AS cursor_id
     FROM wa_order_reconcile_checkpoint WHERE consumer = $1 AND window_before IS NOT NULL`,
    [consumer],
  );
  if (!checkpoint) return 0;

  const orders = await commerce.page({
    from: checkpoint.from_at, before: checkpoint.before_at, limit: pageSize,
    cursorCreatedAt: checkpoint.cursor_at ?? undefined, cursorOrderId: checkpoint.cursor_id ?? undefined,
  });
  for (const { orderId } of orders) await enqueueOrder(queue, commerce, orderId);
  const last = orders.at(-1);
  const full = orders.length === pageSize;

  // 只有整页处理成功才推进；并行扫描同一页时，较慢的 worker 不会覆盖已前进的游标。
  await pool.query(
    `UPDATE wa_order_reconcile_checkpoint
     SET window_from = CASE WHEN $6 THEN window_from ELSE GREATEST(started_at, window_before - interval '5 minutes') END,
       window_before = CASE WHEN $6 THEN window_before ELSE NULL END,
       cursor_order_created_at = CASE WHEN $6 THEN $7::timestamptz ELSE NULL END,
       cursor_order_id = CASE WHEN $6 THEN $8::text ELSE NULL END
     WHERE consumer = $1 AND window_from = $2::timestamptz AND window_before = $3::timestamptz
       AND cursor_order_created_at IS NOT DISTINCT FROM $4::timestamptz
       AND cursor_order_id IS NOT DISTINCT FROM $5::text`,
    [consumer, checkpoint.from_at, checkpoint.before_at, checkpoint.cursor_at, checkpoint.cursor_id,
      full, last?.createdAt ?? null, last?.orderId ?? null],
  );
  return full ? orders.length : 0;
}
