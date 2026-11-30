import assert from "node:assert/strict";
import { test } from "node:test";
import { applyHandoffAction, openHandoff } from "./handoffs.ts";
import type { Pool, PoolClient } from "pg";

test("转人工写入结构化备注并向原 Telegram 会话排队发送确认", async () => {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const client = { query: async (sql: string, values: unknown[] = []) => {
    queries.push({ sql, values });
    if (sql.includes("UPDATE wa_conversations")) return { rows: [{ version: "2" }], rowCount: 1 };
    if (sql.includes("INSERT INTO wa_notifications")) return { rows: [{ id: "notification" }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  } } as unknown as PoolClient;
  await openHandoff(client, { id: "12", conversation_key: "conversation", normalized_payload: {
    provider: "telegram_bot", accountId: "123", type: "inbound_text", messageId: "update:12",
    occurredAt: "2023-11-14T22:13:20.000Z", senderE164: "tg:987", text: "I need help",
  } }, "refund_request", { category: "refund_request", summary: "Customer requests a refund", eligibility: "Not determined" });
  const audit = queries.find(query => query.sql.includes("INSERT INTO wa_admin_actions"));
  assert.ok(audit);
  assert.match((audit.values[5] as { support_note: string }).support_note, /Channel: Telegram\nCategory: refund_request/);
  assert.match((audit.values[5] as { support_note: string }).support_note, /Customer request: Customer requests a refund/);
  const notification = queries.find(query => query.sql.includes("INSERT INTO wa_notifications"));
  assert.ok(notification);
  assert.equal(notification.values[5], "telegram_bot");
  assert.equal(notification.values[7], "tg:987");
});

test("Telegram 禁用后拒绝回复入队，但允许备注及恢复 AI", async () => {
  const queries: string[] = [];
  const client = { release() {}, query: async (sql: string) => {
    queries.push(sql);
    if (sql.includes("SELECT conversation_key FROM wa_handoffs")) return { rows: [{ conversation_key: "conversation" }] };
    if (sql.includes("SELECT * FROM wa_handoffs")) return { rows: [{ status: "open", trigger_event_id: "12" }] };
    if (sql.includes("SELECT normalized_payload FROM wa_webhook_events")) return { rows: [{ normalized_payload: { provider: "telegram_bot", accountId: "123", senderE164: "tg:987" } }] };
    if (sql.includes("UPDATE wa_conversations")) return { rows: [{ version: "2" }] };
    return { rows: [], rowCount: 1 };
  } };
  const pool = { connect: async () => client } as unknown as Pool;
  let synced = false;
  const mute = { sync: async () => { synced = true; } } as never;
  const reply = await applyHandoffAction(pool, mute, "id", "operator", "reply", { action: "reply", reason: "Support", text: "Hello" }, false);
  assert.deepEqual(reply, { status: 409, body: { error: "Telegram channel is currently disabled" } });
  assert.equal(queries.some(sql => sql.includes("INSERT INTO wa_notifications")), false);
  const note = await applyHandoffAction(pool, mute, "id", "operator", "note", { action: "note", supportNote: "Follow up" }, false);
  assert.equal(note.status, 200);
  const close = await applyHandoffAction(pool, mute, "id", "operator", "close", { action: "close", reason: "Resolved" }, false);
  assert.equal(close.status, 200);
  assert.equal(synced, true);
});
