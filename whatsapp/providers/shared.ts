import { createHash, timingSafeEqual } from "node:crypto";
import { WebhookError, type ProviderName, type ProviderOptions, type SendResult } from "./types.ts";

export function parseWebhookBody(rawBody: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    throw new WebhookError(400);
  }
}

export function objectRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value;
  }
}

export function unixSecondsToIso(value: unknown): string | undefined {
  const seconds = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 && seconds < 253402300800) {
    return new Date(seconds * 1000).toISOString();
  }
}

export function constantTimeEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftHash, rightHash);
}

export function isE164(value: string): boolean {
  return /^\+[1-9]\d{1,14}$/.test(value);
}

export function isValidChannelRecipient(provider: ProviderName, address: string): boolean {
  return provider === "telegram_bot" ? /^tg:[1-9]\d{0,18}$/.test(address) : isE164(address);
}

export function getRetryAfterAt(response: Response, now: number): string | undefined {
  const header = response.headers.get("retry-after");
  if (!header) return;
  const milliseconds = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  const retryAt = new Date(milliseconds);
  if (Number.isFinite(retryAt.getTime()) && milliseconds >= now) return retryAt.toISOString();
}

const preDispatchFailures = new Set(["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

export async function postJson(
  options: ProviderOptions,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ response: Response; payload: unknown } | { result: SendResult }> {
  let response: Response;
  try {
    response = await (options.fetch ?? globalThis.fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      redirect: "error",
    });
  } catch (error) {
    const cause = error instanceof Error ? objectRecord(error.cause) : undefined;
    if (typeof cause?.code === "string" && preDispatchFailures.has(cause.code)) {
      return { result: { status: "retryable_rejection", errorCode: "network_before_dispatch" } };
    }
    return { result: { status: "unknown", errorCode: "transport_error" } };
  }

  // 响应正文读取失败仍可能已提交，只保留收到的 HTTP 状态供适配器判断。
  const payload: unknown = await response.json().catch(() => undefined);
  return { response, payload };
}
