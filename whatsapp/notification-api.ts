import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createOperatorAuth, type AdminRedis, type Operator } from "./admin-auth.ts";
import { adminUi } from "./admin-ui.ts";
import type { Pool, PoolClient } from "pg";
import { enqueueOrder, isOrderId, type CommerceClient } from "./commerce.ts";
import type { MuteCache } from "./conversations.ts";
import { transaction } from "./db.ts";
import { applyHandoffAction, getHandoff, listHandoffs } from "./handoffs.ts";
import type { createInbound } from "./inbound.ts";
import { constantTimeEqual, objectRecord } from "./providers/shared.ts";
import {
  messageIdAvailable, notificationStatuses, updateNotification,
  type Attempt, type Notification, type Queue,
} from "./queue.ts";
import { uuidPattern } from "./receipts.ts";

type Options = {
  pool: Pool; queue: Queue; commerce: CommerceClient; internalToken: string; operators: readonly Operator[];
  inbound?: ReturnType<typeof createInbound>; mute?: MuteCache; adminRedis?: AdminRedis;
  telegramEnabled?: boolean;
};
type Result = { status: number; body: Record<string, unknown>; retryAfter?: number };
type Resolution = {
  outcome: "accepted" | "delivered" | "not_sent" | "not_delivered";
  evidence: {
    source: "gateway_record" | "recipient_verification"; reference: string; attemptId: string; providerMessageId?: string;
  };
};

const reject = (status: number, error: string): Result => ({ status, body: { error } });
const summaryFields = `id, kind, order_ref, provider, account_id, status, send_cycle,
  attempt_count, active_attempt_id, next_attempt_at, last_error_code, retryable, created_at, updated_at`;

function bearer(request: IncomingMessage) {
  const value = request.headers.authorization;
  return value?.startsWith("Bearer ") ? value.slice(7) : "";
}

async function jsonBody(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 16_384) {
      response.setHeader("connection", "close");
      return;
    }
    chunks.push(chunk);
  }
  try {
    return objectRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    return;
  }
}

function boundedText(value: unknown, max: number) {
  return typeof value === "string" && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : undefined;
}

function parseResolution(body: Record<string, unknown>): Resolution | undefined {
  const outcome = body.outcome;
  if (outcome !== "accepted" && outcome !== "delivered" && outcome !== "not_sent" && outcome !== "not_delivered") return;
  const evidence = objectRecord(body.evidence);
  const source = evidence?.source;
  const reference = boundedText(evidence?.reference, 500);
  const attemptId = evidence?.attemptId;
  const providerMessageId = boundedText(evidence?.providerMessageId, 255);
  if (!reference || typeof attemptId !== "string" || !uuidPattern.test(attemptId) ||
    !(source === "gateway_record" || (source === "recipient_verification" && outcome === "delivered")) ||
    (evidence?.providerMessageId !== undefined && !providerMessageId)) return;
  return { outcome, evidence: { source, reference, attemptId: attemptId.toLowerCase(), providerMessageId } };
}

async function list(pool: Pool, query: URLSearchParams): Promise<Result> {
  const status = query.get("status");
  const provider = query.get("provider");
  const orderRef = query.get("orderRef");
  const from = query.get("from");
  const to = query.get("to");
  const limit = query.get("limit") ?? "50";
  const offset = query.get("offset") ?? "0";
  const validDate = (value: string | null) => value === null ||
    (/^\d{4}-\d{2}-\d{2}(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z)?$/.test(value) && Number.isFinite(Date.parse(value)));
  if ((status !== null && !notificationStatuses.some(value => value === status)) ||
    (provider !== null && !["whatsapp", "meta_cloud", "evolution", "telegram_bot"].includes(provider)) ||
    (orderRef !== null && !/^[a-f0-9]{16}$/.test(orderRef)) || !validDate(from) || !validDate(to) ||
    (from !== null && to !== null && Date.parse(from) >= Date.parse(to)) ||
    !/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100 || !/^\d{1,7}$/.test(offset)) {
    return reject(400, "Invalid notification filters");
  }
  const { rows } = await pool.query(
    `SELECT ${summaryFields} FROM wa_notifications
     WHERE ($1::text IS NULL OR status = $1)
       AND ($2::text IS NULL OR provider = $2 OR ($2 = 'whatsapp' AND provider IN ('meta_cloud', 'evolution')))
       AND ($3::text IS NULL OR order_ref = $3)
       AND ($4::timestamptz IS NULL OR created_at >= $4) AND ($5::timestamptz IS NULL OR created_at < $5)
     ORDER BY created_at DESC, id DESC LIMIT $6 OFFSET $7`,
    [status, provider, orderRef, from ? new Date(from) : null, to ? new Date(to) : null, limit, offset],
  );
  return { status: 200, body: { notifications: rows } };
}

async function detail(pool: Pool, id: string): Promise<Result> {
  return transaction(pool, async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const task = (await client.query(`SELECT ${summaryFields} FROM wa_notifications WHERE id = $1`, [id])).rows[0];
    if (!task) return reject(404, "Notification not found");
    const attempts = await client.query(
      `SELECT id, send_cycle, attempt_no, status, provider, account_id, provider_message_id, error_class,
         error_code, started_at, finished_at, retry_after_at, last_receipt_at
       FROM wa_send_attempts WHERE notification_id = $1 ORDER BY attempt_no`, [id],
    );
    const history = await client.query(
      "SELECT attempt_id, status, reason, created_at FROM wa_notification_history WHERE notification_id = $1 ORDER BY id", [id],
    );
    const audit = await client.query(
      `SELECT actor_id, action, reason, evidence_ref, evidence, result, created_at
       FROM wa_admin_actions WHERE target_id = $1 ORDER BY created_at, actor_id, idempotency_key`, [id],
    );
    return { status: 200, body: { ...task, attempts: attempts.rows, history: history.rows, audit: audit.rows } };
  });
}

async function resolve(client: PoolClient, task: Notification, resolution: Resolution): Promise<Result> {
  if (task.status !== "unknown" || task.active_attempt_id !== resolution.evidence.attemptId) {
    return reject(409, "Resolution requires the active unknown attempt");
  }
  const attempt = (await client.query<Attempt>("SELECT * FROM wa_send_attempts WHERE id = $1", [task.active_attempt_id])).rows[0];
  if (!attempt || attempt.status !== "unknown") return reject(409, "Attempt cannot be resolved");
  const suppliedId = resolution.evidence.providerMessageId;
  const messageId = attempt.provider_message_id ?? suppliedId ?? null;
  if ((attempt.provider_message_id && suppliedId && attempt.provider_message_id !== suppliedId) ||
    (resolution.outcome === "accepted" && !messageId) ||
    (resolution.outcome === "not_delivered" && !messageId) ||
    (resolution.outcome === "not_sent" && messageId) ||
    (messageId && !await messageIdAvailable(client, task, attempt.id, messageId))) {
    return reject(409, "Evidence is inconsistent with the gateway message");
  }
  const status = resolution.outcome === "accepted" || resolution.outcome === "delivered" ? resolution.outcome : "failed";
  const code = status === "failed" ? `verified_${resolution.outcome}` : null;
  await client.query(
    `UPDATE wa_send_attempts SET status = $2, provider_message_id = $3, error_code = $4,
       error_class = $5, finished_at = COALESCE(finished_at, clock_timestamp()) WHERE id = $1`,
    [attempt.id, status, messageId, code, code ? "verified_failure" : null],
  );
  await updateNotification(client, task, status, `operator_verified_${resolution.outcome}`, { code: code ?? undefined, retryable: status === "failed" });
  return { status: 200, body: { taskId: task.id, status } };
}

async function retry(client: PoolClient, queue: Queue, task: Notification): Promise<Result> {
  if (task.status !== "failed" || !task.retryable || !queue.providerAvailable(task)) {
    return reject(409, "Notification is not eligible for retry on its original account");
  }
  await client.query("UPDATE wa_notifications SET send_cycle = send_cycle + 1 WHERE id = $1", [task.id]);
  await updateNotification(client, task, "pending", "operator_retry", { next: new Date(), attemptId: null });
  return { status: 202, body: { taskId: task.id, status: "pending", sendCycle: task.send_cycle + 1 } };
}

async function adminAction(options: Options, actor: Operator, id: string, action: "retry" | "resolve", key: string, body: Record<string, unknown>) {
  const reason = boundedText(body.reason, 500);
  if (!reason) return reject(400, "A reason is required");
  const resolution = action === "resolve" ? parseResolution(body) : undefined;
  const fingerprint = createHash("sha256").update(JSON.stringify([reason, resolution ?? body.evidence ?? null, body.outcome ?? null])).digest("hex");

  return transaction(options.pool, async (client) => {
    const task = (await client.query<Notification>("SELECT * FROM wa_notifications WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!task) return reject(404, "Notification not found");
    const scope = [actor.id, action, id, key];
    const previous = (await client.query<{ request_fingerprint: string; result: Result }>(
      `SELECT request_fingerprint, result FROM wa_admin_actions
       WHERE actor_id = $1 AND action = $2 AND target_id = $3 AND idempotency_key = $4`, scope,
    )).rows[0];
    if (previous) return previous.request_fingerprint === fingerprint
      ? previous.result
      : reject(409, "Idempotency key was used with a different request");

    let result: Result;
    if (action === "retry") result = await retry(client, options.queue, task);
    else if (resolution) result = await resolve(client, task, resolution);
    else result = reject(409, "Traceable evidence is required");
    await client.query(
      `INSERT INTO wa_admin_actions (actor_id, action, target_id, idempotency_key, request_fingerprint, reason, evidence_ref, evidence, result)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [...scope, fingerprint, reason, resolution?.evidence.reference ?? null, resolution?.evidence ?? null, result],
    );
    return result;
  });
}

const handoffPrefix = "/admin/whatsapp/handoffs";
const supportPage = "/admin/whatsapp/ui";

async function handoffRoute(request: IncomingMessage, response: ServerResponse, url: URL, options: Options, actor: Operator | undefined): Promise<Result> {
  if (!options.mute) return reject(404, "Not found");
  if (!actor) return reject(401, "Authentication required");
  if (request.method !== "GET" && request.method !== "POST") return reject(405, "Method not allowed");
  if (!actor.permissions.includes(request.method === "GET" ? "handoffs:read" : "handoffs:write")) return reject(403, "Permission denied");
  const [id, action, ...extra] = url.pathname === handoffPrefix ? [] : url.pathname.slice(handoffPrefix.length + 1).split("/");
  if (extra.length || (id !== undefined && !uuidPattern.test(id))) return reject(404, "Handoff not found");
  if (request.method === "GET" && action === undefined) {
    const status = url.searchParams.get("status") ?? "open";
    const limit = url.searchParams.get("limit") ?? "50";
    const offset = url.searchParams.get("offset") ?? "0";
    const channel = url.searchParams.get("channel") ?? "all";
    if (!["open", "closed", "all"].includes(status) || !/^\d{1,3}$/.test(limit) || Number(limit) < 1 ||
      Number(limit) > 100 || !/^\d{1,7}$/.test(offset) || !["all", "whatsapp", "telegram_bot"].includes(channel)) return reject(400, "Invalid handoff filters");
    return id ? getHandoff(options.pool, id, Number(limit), Number(offset))
      : listHandoffs(options.pool, status, Number(limit), Number(offset), channel);
  }
  if (!id || request.method !== "POST" || (action !== "reply" && action !== "close" && action !== "note")) return reject(404, "Not found");
  const key = boundedText(request.headers["idempotency-key"], 200);
  const body = await jsonBody(request, response);
  const supportNote = body?.supportNote;
  if (action === "note" || (action === "close" && supportNote !== undefined)) {
    if (typeof supportNote !== "string" || supportNote.length > 500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(supportNote)) {
      return reject(400, "Internal note must be text of at most 500 characters");
    }
    if (action === "note") {
      if (!key) return reject(400, "An idempotency key is required");
      return applyHandoffAction(options.pool, options.mute, id, actor.id, key, { action, supportNote: supportNote.trim() });
    }
  }
  const reason = boundedText(body?.reason, 500);
  if (!key || !reason) return reject(400, "An idempotency key and reason are required");
  if (action === "close") return applyHandoffAction(options.pool, options.mute, id, actor.id, key, {
    action, reason, supportNote: typeof supportNote === "string" ? supportNote.trim() : undefined,
  });
  const text = body?.text;
  if (typeof text !== "string" || !text.trim() || text.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
    return reject(400, "Valid reply text is required");
  }
  return applyHandoffAction(options.pool, options.mute, id, actor.id, key, { action, reason, text: text.trim() }, options.telegramEnabled === true);
}

async function route(request: IncomingMessage, response: ServerResponse, options: Options, auth: ReturnType<typeof createOperatorAuth>): Promise<Result> {
  const url = URL.parse(request.url ?? "/", "http://localhost");
  if (!url) return reject(400, "Invalid URL");
  const token = bearer(request);
  if (url.pathname === supportPage && auth.passwordEnabled) {
    if (request.method === "DELETE") return auth.logout(token);
    if (request.method !== "POST") return reject(405, "Method not allowed");
    if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return reject(415, "Content type must be application/json");
    }
    const body = await jsonBody(request, response);
    if (body?.challenge !== undefined) return auth.verifyToken(body.challenge, body.operatorToken);
    return auth.login(body?.username, body?.password);
  }
  if (url.pathname === "/internal/order-confirmations") {
    if (!token || !constantTimeEqual(token, options.internalToken)) return reject(401, "Authentication required");
    if (request.method !== "POST") return reject(405, "Method not allowed");
    const body = await jsonBody(request, response);
    if (!isOrderId(body?.orderId)) return reject(400, "Invalid order ID");
    const result = await enqueueOrder(options.queue, options.commerce, body.orderId);
    if ("taskId" in result) return { status: 202, body: result };
    if (result.status === "missing") return reject(404, "Order not found");
    return { status: 200, body: result };
  }
  if (url.pathname === "/internal/ai/order-lookups") {
    if (!options.inbound) return reject(404, "Not found");
    if (request.method !== "POST") return reject(405, "Method not allowed");
    if (!token) return reject(401, "Task authentication required");
    return options.inbound.lookup(token, await jsonBody(request, response));
  }
  if (url.pathname === handoffPrefix || url.pathname.startsWith(`${handoffPrefix}/`)) {
    return handoffRoute(request, response, url, options, await auth.authenticate(token));
  }
  const prefix = "/admin/whatsapp/notifications";
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return reject(404, "Not found");
  const actor = await auth.authenticate(token);
  if (!actor) return reject(401, "Authentication required");
  if (request.method !== "GET" && request.method !== "POST") return reject(405, "Method not allowed");
  const permission = request.method === "GET" ? "notifications:read" : "notifications:write";
  if (!actor.permissions.includes(permission)) return reject(403, "Permission denied");
  if (url.pathname === prefix && request.method === "GET") return list(options.pool, url.searchParams);
  const [id, action, ...extra] = url.pathname.slice(prefix.length + 1).split("/");
  if (!uuidPattern.test(id) || extra.length) return reject(404, "Notification not found");
  if (request.method === "GET" && action === undefined) return detail(options.pool, id);
  if (request.method !== "POST" || (action !== "retry" && action !== "resolve")) return reject(404, "Not found");
  const key = boundedText(request.headers["idempotency-key"], 200);
  const body = await jsonBody(request, response);
  if (!key || !body) return reject(400, "An idempotency key and JSON body are required");
  return adminAction(options, actor, id, action, key, body);
}

export function createNotificationServer(options: Options) {
  const auth = createOperatorAuth(options.operators, options.adminRedis);
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    const url = URL.parse(request.url ?? "/", "http://localhost");
    if (url?.pathname === supportPage && request.method === "GET") {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      });
      response.end(adminUi(auth.passwordEnabled, options.telegramEnabled === true));
      return;
    }
    const send = (result: Result) => {
      if (response.destroyed) return;
      if (result.retryAfter !== undefined) response.setHeader("retry-after", result.retryAfter);
      response.writeHead(result.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      response.end(JSON.stringify(result.body));
    };
    void route(request, response, options, auth).then(send, () => {
      console.error("WhatsApp notification request failed");
      send(reject(503, "Notification service temporarily unavailable"));
    });
  });
}
