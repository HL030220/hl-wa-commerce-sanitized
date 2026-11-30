import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebhookError, type ProviderName, type WebhookEvent, type WhatsAppProvider } from "./providers/types.ts";

const maxBodyBytes = 4 * 1024 * 1024;

export const webhookPaths: Readonly<Record<ProviderName, string>> = {
  meta_cloud: "/webhooks/whatsapp/meta",
  evolution: "/webhooks/whatsapp/evolution",
  telegram_bot: "/webhooks/telegram",
};

export interface WebhookStore {
  persist(events: readonly WebhookEvent[]): Promise<void>;
}

async function rawBody(request: IncomingMessage): Promise<Buffer | undefined> {
  if (Number(request.headers["content-length"]) > maxBodyBytes) return;

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function respond(response: ServerResponse, status: number, body?: string) {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  response.end(body);
}

async function handleWebhook(
  request: IncomingMessage,
  response: ServerResponse,
  provider: WhatsAppProvider,
  store: WebhookStore,
): Promise<void> {
  const url = URL.parse(request.url ?? "/", "http://localhost");
  if (!url) return respond(response, 400);
  if (url.pathname !== webhookPaths[provider.provider]) {
    return respond(response, 404);
  }
  if (provider.provider === "meta_cloud" && request.method === "GET") {
    return respond(response, 200, provider.verifyChallenge(url.searchParams));
  }
  if (request.method !== "POST") {
    response.setHeader("allow", provider.provider === "meta_cloud" ? "GET, POST" : "POST");
    return respond(response, 405);
  }

  const body = await rawBody(request);
  if (!body) {
    response.setHeader("connection", "close");
    return respond(response, 413);
  }
  const headers = new Headers();
  for (const [name, values] of Object.entries(request.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value);
  }
  const payload = provider.verifyWebhook(headers, body);
  const events = provider.normalizeWebhook(payload);
  if (events.length > 0) {
    try {
      await store.persist(events);
    } catch {
      console.error("WhatsApp webhook storage failed", provider.provider);
      return respond(response, 503);
    }
  }
  respond(response, 200);
}

// 每个监听器只处理一种通道，公网代理应只转发 Meta 监听器。
export function createWebhookServer(provider: WhatsAppProvider, store: WebhookStore) {
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    void handleWebhook(request, response, provider, store).catch((error: unknown) => {
      if (response.destroyed) return;
      if (error instanceof WebhookError) return respond(response, error.status);
      console.error("WhatsApp webhook processing failed", provider.provider);
      respond(response, 500);
    });
  });
}
