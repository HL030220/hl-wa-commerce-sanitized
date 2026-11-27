import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { createActivationEnvelope } from "../activation-envelope.ts";
import { createPostgresWebhookStore } from "../db.ts";
import { createInbound } from "../inbound.ts";
import { parseActivationToken } from "../inbound-rules.ts";
import type { MuteCache } from "../conversations.ts";
import { createCommerceClient, type ActivationResult } from "../commerce.ts";

const database = process.env.WA_TEST_DATABASE_URL;
const code = "0123-4567-89AB-CDEF";

test("激活口令解析和边界", () => {
  assert.equal(parseActivationToken(`Code: ${code.toLowerCase()}`), "0123456789ABCDEF");
  assert.equal(parseActivationToken("X0123456789ABCDEFZ"), null);
});

test("激活客户端验证响应和错误状态", async (t) => {
  let status = 200;
  let response: unknown = { result: "verified", orderId: "order_1", orderNumber: 12 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    assert.equal(new URL(String(input)).pathname, "/internal/commerce/wa-activations/consume");
    return new Response(JSON.stringify(response), { status, headers: { "content-type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const client = createCommerceClient("http://127.0.0.1:12345", "test");
  assert.deepEqual(await client.consumeActivation("0123456789ABCDEF", "+60123456789"), { result: "verified", orderId: "order_1", orderNumber: "12" });
  for (const invalid of [{ result: "verified", orderId: "order_1", orderNumber: "12" }, { result: "already_verified", orderNumber: 12 }, { result: "unknown" }]) {
    response = invalid;
    await assert.rejects(client.consumeActivation("0123456789ABCDEF", "+60123456789"), /Invalid commerce activation response/);
  }
  status = 503;
  await assert.rejects(client.consumeActivation("0123456789ABCDEF", "+60123456789"), /Commerce activation unavailable/);
});

test("激活入站、限频、静音和异常", { skip: !database && "需要 WA_TEST_DATABASE_URL" }, async (t) => {
  const url = new URL(database!);
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname));
  const schema = `wa_activation_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: url.href });
  await admin.query(`CREATE SCHEMA ${schema}`);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: url.href });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
  const activationEnvelope = createActivationEnvelope(randomUUID());
  const store = createPostgresWebhookStore(pool, activationEnvelope);
  let muted = false;
  let calls = 0;
  let classifications = 0;
  const confirmations: string[] = [];
  let outcome: ActivationResult | Error = { result: "verified", orderId: "order_1", orderNumber: "12" };
  const mute = { isMuted: async () => muted, sync: async () => {} } as unknown as MuteCache;
  const handler = createInbound(pool, mute, async () => null, async () => { classifications++; return "handoff"; }, {
    activationEnvelope,
    activation: { consume: async (token, sender) => {
      calls++; assert.equal(token, "0123456789ABCDEF"); assert.equal(sender, "+60123456789");
      if (outcome instanceof Error) throw outcome;
      return outcome;
    }, enqueueConfirmation: async id => { confirmations.push(id); } },
  });
  async function receive(sender: string | null = "+60123456789") {
    const id = randomUUID();
    await store.persist([{ type: "inbound_text", provider: "meta_cloud", accountId: "123", messageId: id,
      occurredAt: new Date().toISOString(), text: `Code: ${code}`,
      ...(sender ? { senderE164: sender } : { senderE164: null, handoffReason: "unverified_sender" as const }),
    }]);
    const { rows: [pending] } = await pool.query("SELECT normalized_payload FROM wa_webhook_events WHERE normalized_payload->>'messageId' = $1", [id]);
    assert.equal(JSON.stringify(pending.normalized_payload).includes(code), false);
    assert.equal(typeof pending.normalized_payload.activationEnvelope, sender ? "string" : "undefined");
    assert.equal(await handler.runOnce(), true);
    const { rows: [row] } = await pool.query(`SELECT e.status, e.processing_reason, e.normalized_payload, n.payload FROM wa_webhook_events e
      LEFT JOIN wa_notifications n ON n.business_key = 'ai_reply:' || e.id::text WHERE e.normalized_payload->>'messageId' = $1`, [id]);
    assert.equal(row.normalized_payload.activationEnvelope, undefined);
    return row;
  }
  let row = await receive();
  assert.equal(row.processing_reason, "wa_activation_verified");
  assert.match(JSON.stringify(row.payload), /order #12/i);
  assert.doesNotMatch(JSON.stringify(row.payload), /[\u4e00-\u9fff]/);
  assert.deepEqual(confirmations, ["order_1"]);
  outcome = { result: "mismatch_pending", orderNumber: "12" };
  row = await receive();
  assert.equal(row.processing_reason, "wa_activation_mismatch_pending");
  assert.match(JSON.stringify(row.payload), /differs from the phone number entered at checkout/);
  assert.doesNotMatch(JSON.stringify(row.payload), /[\u4e00-\u9fff]/);
  outcome = new Error("unavailable");
  row = await receive();
  assert.equal(row.status, "processed");
  assert.equal(row.processing_reason, "wa_activation_error");
  assert.match(JSON.stringify(row.payload), /Unable to complete verification right now/);
  assert.doesNotMatch(JSON.stringify(row.payload), /[\u4e00-\u9fff]/);
  muted = true;
  outcome = { result: "already_verified", orderId: "order_1", orderNumber: "12" };
  row = await receive();
  assert.equal(row.payload, null);
  assert.deepEqual(confirmations, ["order_1", "order_1"]);
  muted = false;
  for (let i = 0; i < 5; i++) {
    outcome = { result: i % 2 ? "expired" : "invalid" };
    row = await receive();
    assert.equal(row.processing_reason, `wa_activation_${outcome.result}`);
  }
  const before = calls;
  row = await receive();
  assert.equal(row.processing_reason, "wa_activation_throttled");
  assert.equal(row.payload, null);
  assert.equal(calls, before);
  row = await receive(null);
  assert.equal(row.processing_reason, "unverified_sender");
  assert.equal(calls, before);
  assert.equal(classifications, 0);
});
