import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createMetaProvider } from "./index.ts";
import { metaWebhookSample } from "./fixtures.ts";
import { WebhookError } from "../types.ts";
import type { MetaConfig, ProviderOptions, SendRequest } from "../types.ts";

const config: MetaConfig = { graphVersion: "v26.0", appSecret: "secret", verifyToken: "verify", accessToken: "token", phoneNumberId: "100000000000001", orderTemplateName: "order_confirmation", orderTemplateLanguage: "zh_CN" };
const now = Date.parse("2026-01-02T00:00:00Z");
const request: SendRequest = { accountId: config.phoneNumberId, toE164: "+60123456789", attemptId: "550e8400-e29b-41d4-a716-446655440000", message: { type: "order_confirmation", orderNumber: "123" } };
function signed(value: unknown) {
  const raw = Buffer.from(JSON.stringify(value));
  return { raw, headers: new Headers({ "x-hub-signature-256": `sha256=${createHmac("sha256", config.appSecret).update(raw).digest("hex")}` }) };
}
function statusError(status: number) { return (error: unknown) => error instanceof WebhookError && error.status === status; }

test("challenge 和原始正文签名", () => {
  const provider = createMetaProvider(config);
  assert.equal(provider.verifyChallenge(new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": "verify", "hub.challenge": "abc" })), "abc");
  assert.throws(() => provider.verifyChallenge(new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": "abc" })), statusError(403));
  assert.throws(() => provider.verifyChallenge(new URLSearchParams("hub.mode=subscribe&hub.verify_token=verify&hub.challenge=")), statusError(403));
  assert.throws(() => provider.verifyChallenge(new URLSearchParams("hub.mode=subscribe&hub.mode=subscribe&hub.verify_token=verify&hub.challenge=abc")), statusError(403));
  const { raw, headers } = signed(metaWebhookSample);
  assert.deepEqual(provider.verifyWebhook(headers, raw), metaWebhookSample);
  assert.throws(() => provider.verifyWebhook(headers, Buffer.from(raw.toString() + " ")), statusError(403));
  const wrong = structuredClone(metaWebhookSample);
  wrong.entry[0].changes[0].value.metadata.phone_number_id = "wrong";
  const other = signed(wrong);
  assert.throws(() => provider.verifyWebhook(other.headers, other.raw), statusError(403));
  const bad = Buffer.from("{");
  const badHeaders = new Headers({ "x-hub-signature-256": `sha256=${createHmac("sha256", config.appSecret).update(bad).digest("hex")}` });
  assert.throws(() => provider.verifyWebhook(badHeaders, bad), statusError(400));
});

test("批量入站、回执、回环及未核验身份", () => {
  const provider = createMetaProvider(config);
  const sample = structuredClone(metaWebhookSample);
  sample.entry[0].changes[0].value.messages.push({ from: "60111111111", id: "loop", timestamp: "1700000001", type: "text", text: { body: "loop" } });
  sample.entry[0].changes[0].value.messages.push({ from: "abc@g.us", id: "group", timestamp: "1700000001", type: "text", text: { body: "group" } });
  const events = provider.normalizeWebhook(sample);
  assert.equal(events.length, 3);
  assert.equal(events[0].type, "inbound_text");
  if (events[0].type === "inbound_text") assert.equal(events[0].senderE164, "+60123456789");
  assert.equal(events[2].type, "message_status");
  if (events[2].type === "message_status") assert.equal(events[2].attemptId, request.attemptId);
  const unknown = structuredClone(metaWebhookSample) as any;
  unknown.entry[0].changes[0].value.messages = [{ id: "unknown", timestamp: "1700000001", type: "text", text: { body: "我是 60123456789" }, from_user_id: "user" }];
  const event = provider.normalizeWebhook(unknown)[0];
  assert.equal(event.type, "inbound_text");
  if (event.type === "inbound_text") { assert.equal(event.senderE164, null); if (event.senderE164 === null) assert.equal(event.senderReference, "user"); }
});

test("过滤群组和格式化本方号码，联系人身份只在明确匹配时使用", () => {
  const sample = structuredClone(metaWebhookSample) as any;
  const value = sample.entry[0].changes[0].value;
  value.metadata.display_phone_number = "+60 (11) 111-1111";
  value.messages = [
    { from: "60111111111", id: "self", timestamp: "1700000000", type: "text", text: { body: "self" } },
    { from: "60123456789", group_id: "group", id: "group", timestamp: "1700000000", type: "text", text: { body: "group" } },
    { id: "no-id", timestamp: "1700000000", type: "text", text: { body: "hi" } },
    { from: "opaque", id: "linked", timestamp: "1700000000", type: "text", text: { body: "hi" } },
  ];
  value.contacts = [{ wa_id: "opaque", user_id: "contact-user" }, { user_id: "unrelated" }];
  value.statuses.push({ id: "wamid.group", status: "sent", timestamp: "1700000000", recipient_type: "group" });
  const events = createMetaProvider(config).normalizeWebhook(sample);
  assert.equal(events.length, 3);
  assert.equal(events[0].type, "inbound_text");
  if (events[0].type === "inbound_text" && events[0].senderE164 === null) assert.equal(events[0].senderReference, undefined);
  assert.equal(events[1].type, "inbound_text");
  if (events[1].type === "inbound_text" && events[1].senderE164 === null) assert.equal(events[1].senderReference, "contact-user");
  value.contacts.push({ wa_id: "opaque", user_id: "different" });
  const ambiguous = createMetaProvider(config).normalizeWebhook(sample)[1];
  if (ambiguous.type === "inbound_text" && ambiguous.senderE164 === null) assert.equal(ambiguous.senderReference, undefined);
});

test("签名 Meta 广告 referral 仅绑定可信发信者，媒体消息可单独携带归因", () => {
  const provider = createMetaProvider(config);
  const sample = structuredClone(metaWebhookSample);
  const value = sample.entry[0].changes[0].value;
  const base = value.messages[0];
  const referral = { source_type: "ad", ctwa_clid: "fixture-click", source_id: "12345", source_url: "https://example.invalid/" };
  Object.assign(value, { messages: [
    { ...base, referral },
    { ...base, id: "media", type: "image", referral },
    { ...base, id: "post", referral: { ...referral, source_type: "post" } },
    { ...base, id: "bad", referral: { ...referral, source_id: "invalid" } },
    { ...base, id: "unverified", from: "opaque", referral },
  ], statuses: [] });
  const { raw, headers } = signed(sample);
  const events = provider.normalizeWebhook(provider.verifyWebhook(headers, raw));
  const expected = { ctwa_clid: referral.ctwa_clid, source_id: referral.source_id };
  assert.equal(events[1].type, "ctwa_referral");
  assert.deepEqual(events.map(event => "referral" in event ? event.referral : undefined), [expected, expected, undefined, undefined, undefined]);
});

test("模板、文本窗口及发送结果分类", async () => {
  let sent: any;
  let response = new Response(JSON.stringify({ messages: [{ id: "wamid.good" }] }), { status: 200 });
  const fetcher: typeof fetch = async (_url, init) => { sent = JSON.parse(String(init?.body)); return response.clone(); };
  const options: ProviderOptions = { fetch: fetcher, now: () => now };
  const provider = createMetaProvider(config, options);
  assert.equal((await provider.send(request)).status, "accepted");
  assert.equal(sent.biz_opaque_callback_data, request.attemptId);
  assert.deepEqual(sent.template.components[0].parameters, [{ type: "text", text: "123" }]);
  const text: SendRequest = { ...request, message: { type: "text", text: "hello" }, lastCustomerMessageAt: "2026-01-01T12:00:00Z" };
  assert.equal((await provider.send(text)).status, "accepted");
  assert.equal(sent.text.body, "hello");
  for (const last of [undefined, "2026-01-01T00:00:00Z", "2026-01-03T00:00:00Z"]) assert.equal((await provider.send({ ...text, lastCustomerMessageAt: last })).status, "permanent_rejection");
  response = new Response("{}", { status: 200 });
  assert.equal((await provider.send(request)).status, "unknown");
  response = new Response("{}", { status: 500 });
  assert.equal((await provider.send(request)).status, "unknown");
  response = new Response("{}", { status: 429, headers: { "Retry-After": "30" } });
  assert.equal((await provider.send(request)).status, "retryable_rejection");
  for (const code of [4, 80007, 130429, 131056]) {
    response = new Response(JSON.stringify({ error: { code } }), { status: 400 });
    assert.equal((await provider.send(request)).status, "retryable_rejection");
  }
  response = new Response(JSON.stringify({ error: { code: 130429 } }), { status: 500 });
  assert.equal((await provider.send(request)).status, "unknown");
  response = new Response("{}", { status: 400 });
  assert.equal((await provider.send(request)).status, "permanent_rejection");
  response = new Response(JSON.stringify({ messages: [{ id: "wamid.A+/=" }] }), { status: 200 });
  assert.equal((await provider.send(request)).status, "accepted");
});
