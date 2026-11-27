import assert from "node:assert/strict";
import { test } from "node:test";
import { Script } from "node:vm";
import type { AddressInfo } from "node:net";
import { createNotificationServer } from "./notification-api.ts";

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
    assert.match(html, /WhatsApp Support Console/);
    assert.match(html, /Auto-refresh every 4s/);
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
