import { createServer, type Server } from "node:http";
import { once } from "node:events";

export type MockOutcome = "accepted" | "rate_limited" | "rejected" | "lost";
export type MockRequest = { path: string; body: Record<string, unknown>; headers: Record<string, string | string[] | undefined> };

// 每次实际收到 HTTP 请求才计数；lost 模拟请求已到达但响应丢失。
export async function startMockGateway() {
  const requests: MockRequest[] = [];
  const outcomes: MockOutcome[] = [];
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    let body: Record<string, unknown>;
    try { body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>; }
    catch { response.writeHead(400).end(); return; }
    const path = request.url ?? "";
    requests.push({ path, body, headers: request.headers });
    const outcome = outcomes.shift() ?? "accepted";
    if (outcome === "lost") { request.socket.destroy(); return; }
    response.setHeader("content-type", "application/json");
    if (outcome === "rate_limited") { response.writeHead(429).end(JSON.stringify({ error: { code: 130429 } })); return; }
    if (outcome === "rejected") { response.writeHead(401).end(JSON.stringify({ error: { code: 190 } })); return; }
    const id = String(requests.length);
    response.end(JSON.stringify(path.includes("sendText") ? { key: { id: `mock-${id}` } } : { messages: [{ id: `wamid.mock${id}` }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock gateway failed to listen");
  const url = `http://127.0.0.1:${address.port}`;
  // Meta 的真实 URL 固定为 Graph，只有测试注入的 fetch 进行本机重定向。
  const localFetch: typeof fetch = (input, init) => {
    const original = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    return fetch(`${url}${original.pathname}`, init);
  };
  return { url, requests, outcomes, localFetch, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}
