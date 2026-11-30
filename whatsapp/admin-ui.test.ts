import assert from "node:assert/strict";
import { test } from "node:test";
import { Script } from "node:vm";
import type { AddressInfo } from "node:net";
import { hashAdminPassword, parseOperators } from "./admin-auth.ts";
import { createNotificationServer } from "./notification-api.ts";
import { createQueueRedis } from "./send-lock.ts";

test("客服台静态页面只提供空壳，数据接口仍需令牌", async () => {
  const server = createNotificationServer({
    pool: {} as never, queue: {} as never, commerce: {} as never,
    internalToken: "internal-secret", operators: [], mute: {} as never,
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await fetch(`${origin}/admin/whatsapp/ui`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("content-security-policy"), "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const html = await response.text();
    assert.doesNotMatch(html, /innerHTML|internal-secret/);
    assert.match(html, /textContent/);
    assert.match(html, /sessionStorage/);
    assert.match(html, /crypto\.randomUUID\(\)/);
    assert.match(html, /<html lang="en">/);
    assert.match(html, /HL Support Console/);
    assert.match(html, /id="channelFilter" aria-label="Filter by channel" hidden/);
    assert.match(html, /<option value="telegram_bot">Telegram<\/option>/);
    assert.match(html, /provider === "telegram_bot" \? "Telegram"/);
    assert.match(html, /<input id="auto" type="checkbox" checked>Auto-refresh · 4s/);
    assert.match(html, /<form id="tokenLogin"/);
    assert.doesNotMatch(html, /<form id="accountLogin"/);
    assert.doesNotMatch(html, /[\u4e00-\u9fff]/);
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    assert.doesNotThrow(() => new Script(script));
    assert.equal((await fetch(`${origin}/admin/whatsapp/handoffs`)).status, 401);
    assert.equal((await fetch(`${origin}/admin/whatsapp/notifications`)).status, 401);
    assert.equal((await fetch(`${origin}/admin/whatsapp/ui`, { method: "POST" })).status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("启用 Telegram 时显示筛选并按页面生成对应筛选参数", async () => {
  const server = createNotificationServer({ pool: {} as never, queue: {} as never, commerce: {} as never,
    internalToken: "internal-secret", operators: [], mute: {} as never, telegramEnabled: true });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const html = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/whatsapp/ui`)).text();
    assert.match(html, /id="channelFilter" aria-label="Filter by channel">/);
    assert.match(html, /params\.set\(tab === "handoff" \? "channel" : "provider", channel\)/);
    assert.match(html, /<option value="all">All channels<\/option><option value="whatsapp">WhatsApp<\/option><option value="telegram_bot">Telegram<\/option>/);
    assert.doesNotMatch(html, /\$\("channelFilter"\)\.replaceChildren/);
    assert.match(html, /params\.size \? "\?" \+ params\.toString\(\) : ""/);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test("通知及接管列表接受 Telegram 筛选并传给数据库", async () => {
  const captured: unknown[][] = [];
  const pool = { query: async (_sql: string, values: unknown[]) => { captured.push(values); return { rows: [] }; } };
  const token = "f".repeat(32);
  const operators = parseOperators(JSON.stringify([{ id: "support", token, permissions: ["handoffs:read", "notifications:read"] }]), []);
  const server = createNotificationServer({ pool: pool as never, queue: {} as never, commerce: {} as never,
    internalToken: "internal-secret", operators, mute: {} as never, telegramEnabled: true });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await fetch(`${origin}/admin/whatsapp/notifications?provider=telegram_bot`, { headers })).status, 200);
    assert.equal(captured[0][1], "telegram_bot");
    assert.equal((await fetch(`${origin}/admin/whatsapp/handoffs?channel=telegram_bot`, { headers })).status, 200);
    assert.equal(captured[1][3], "telegram_bot");
    assert.equal((await fetch(`${origin}/admin/whatsapp/notifications?provider=whatsapp`, { headers })).status, 200);
    assert.equal(captured[2][1], "whatsapp");
    assert.equal((await fetch(`${origin}/admin/whatsapp/notifications?provider=meta_cloud`, { headers })).status, 200);
    assert.equal(captured[3][1], "meta_cloud");
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test("配置兼容既有部署，并拒绝无令牌、明文密码、内部令牌及两种模式混用", () => {
  const token = "a".repeat(32);
  const operator = { id: "support", token, permissions: ["handoffs:read"] };
  const passwordHash = "scrypt$" + "0".repeat(32) + "$" + "0".repeat(64);
  assert.equal(parseOperators(JSON.stringify([operator]), [])[0].token, token);
  assert.throws(() => parseOperators(JSON.stringify([{ ...operator, passwordHash: "plaintext" }]), []));
  assert.throws(() => parseOperators(JSON.stringify([operator]), [token]));
  assert.throws(() => parseOperators(JSON.stringify([{ ...operator, token: undefined, passwordHash }]), []));
  assert.throws(() => parseOperators(JSON.stringify([{ ...operator, passwordHash }, { ...operator, id: "other", token: "b".repeat(32) }]), []),
    /Every WhatsApp operator needs a password hash/);
});

const redisUrl = process.env.WA_TEST_REDIS_URL;
test("必须依次通过密码和原令牌，挑战只能使用一次且不会扩大客服权限",
  { skip: !redisUrl && "需要 WA_TEST_REDIS_URL" }, async () => {
    const redis = createQueueRedis(redisUrl!);
    redis.on("error", () => { /* 连接失败由 Redis 命令直接报告。 */ });
    const username = "support-" + crypto.randomUUID();
    const password = "fixture password with spaces ";
    const token = "test-legacy-" + "a".repeat(32);
    const otherToken = "test-legacy-" + "b".repeat(32);
    const passwordHash = await hashAdminPassword(password);
    const operators = parseOperators(JSON.stringify([
      { id: username, token, passwordHash, permissions: ["handoffs:read"] },
      { id: username + "-other", token: otherToken, passwordHash, permissions: ["notifications:read"] },
    ]), []);
    const server = createNotificationServer({
      pool: { query: async () => ({ rows: [] }) } as never, queue: {} as never, commerce: {} as never,
      internalToken: "internal-secret", operators, adminRedis: redis, mute: {} as never,
    });
    try {
      if (redis.status !== "ready") {
        await new Promise<void>((resolve, reject) => {
          redis.once("ready", resolve);
          redis.once("error", reject);
        });
      }
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const page = `${origin}/admin/whatsapp/ui`;
      const submit = (body: Record<string, string>) => fetch(page, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const login = (username: string, password: string) => submit({ username, password });
      const verify = (challenge: string, operatorToken: string) => submit({ challenge, operatorToken });
      const call = (path: string, credential: string, method = "GET") =>
        fetch(origin + path, { method, headers: { authorization: "Bearer " + credential } });
      const html = await (await fetch(page)).text();
      assert.match(html, /<form id="accountLogin"/);
      assert.match(html, /<form id="tokenLogin"[^>]* hidden>/);
      assert.match(html, /Verify token and sign in/);
      assert.ok(![username, passwordHash, token].some(credential => html.includes(credential)));
      assert.equal((await call("/admin/whatsapp/handoffs", token)).status, 401);
      assert.equal((await call("/admin/whatsapp/notifications", otherToken)).status, 401);
      assert.equal((await submit({ operatorToken: token })).status, 400);
      const unknown = await login(username + "-unknown", password);
      const invalid = await login(username, password.trimEnd());
      assert.equal(unknown.status, 401);
      assert.equal(invalid.status, 401);
      assert.deepEqual(await unknown.json(), await invalid.json());
      const firstStep = await login(username, password);
      assert.equal(firstStep.status, 200);
      assert.equal(firstStep.headers.get("cache-control"), "no-store");
      const pending = await firstStep.json();
      assert.deepEqual(Object.keys(pending), ["challenge"]);
      assert.match(pending.challenge, /^wa_challenge_/);
      assert.equal((await call("/admin/whatsapp/handoffs", pending.challenge)).status, 401);
      assert.equal((await verify(pending.challenge, otherToken)).status, 401);
      assert.equal((await verify(pending.challenge, token)).status, 401);
      const { challenge } = await (await login(username, password)).json();
      const attempts = await Promise.all([verify(challenge, token), verify(challenge, token)]);
      assert.deepEqual(attempts.map(attempt => attempt.status).sort(), [200, 401]);
      const { token: session } = await attempts.find(attempt => attempt.ok)!.json();
      assert.match(session, /^wa_session_/);
      assert.equal((await call("/admin/whatsapp/handoffs", session)).status, 200);
      assert.equal((await call("/admin/whatsapp/handoffs", session, "POST")).status, 403);
      assert.equal((await call("/admin/whatsapp/notifications", session)).status, 403);
      assert.equal((await call("/internal/order-confirmations", session, "POST")).status, 401);
      assert.equal((await call("/admin/whatsapp/ui", session, "DELETE")).status, 200);
      assert.equal((await call("/admin/whatsapp/handoffs", session)).status, 401);
      for (let attempt = 0; attempt < 5; attempt++) assert.equal((await login(username, "wrong")).status, 401);
      const blocked = await login(username, password);
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get("retry-after")) > 0);
      assert.equal((await call("/admin/whatsapp/handoffs", token)).status, 401);
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      redis.disconnect();
    }
  });
