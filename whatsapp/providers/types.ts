export type ProviderName = "meta_cloud" | "evolution" | "telegram_bot";

export type ProviderIdentity = {
  provider: ProviderName;
  accountId: string;
};

type EventBase = ProviderIdentity & {
  occurredAt: string;
};

export type CtwaReferral = { ctwa_clid: string; source_id: string };

export type InboundTextEvent = EventBase & {
  type: "inbound_text";
  messageId: string;
  text: string;
  senderDisplay?: string;
} & (
  | { senderE164: string; referral?: CtwaReferral }
  | { senderE164: null; senderReference?: string; handoffReason: "unverified_sender" }
);

export type CtwaReferralEvent = EventBase & {
  provider: "meta_cloud";
  type: "ctwa_referral";
  messageId: string;
  senderE164: string;
  referral: CtwaReferral;
};

export type MessageStatusEvent = EventBase & {
  type: "message_status";
  providerMessageId: string;
  attemptId?: string;
  status: "sent" | "delivered" | "read" | "failed";
  errorCode?: string;
};

export type ConnectionEvent = EventBase & {
  type: "connection_status";
  status: "connected" | "connecting" | "disconnected";
};

export type WebhookEvent = InboundTextEvent | CtwaReferralEvent | MessageStatusEvent | ConnectionEvent;

export type OutboundMessage =
  | { type: "text"; text: string }
  | { type: "order_confirmation"; orderNumber: string };

export type SendRequest = {
  accountId: string;
  toE164: string;
  message: OutboundMessage;
  attemptId: string;
  // 由业务服务从同一通道、账号和收件人的可信入站记录读取。
  lastCustomerMessageAt?: string;
};

export type SendResult =
  | { status: "accepted"; providerMessageId: string }
  | { status: "retryable_rejection"; errorCode: string; retryAfterAt?: string }
  | { status: "permanent_rejection" | "unknown"; errorCode: string };

export type MetaConfig = {
  graphVersion: string;
  appSecret: string;
  verifyToken: string;
  accessToken: string;
  phoneNumberId: string;
  orderTemplateName: string;
  orderTemplateLanguage: string;
};

export type EvolutionConfig = {
  url: string;
  apiKey: string;
  instance: string;
  webhookSecret: string;
};

export type TelegramConfig = { botToken: string; webhookSecret: string };

export type ProviderOptions = {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
};

interface ProviderBase extends ProviderIdentity {
  // 认证原始请求后才解码正文，认证失败或格式错误均以 WebhookError 表示。
  verifyWebhook(headers: Headers, rawBody: Uint8Array): unknown;
  normalizeWebhook(payload: unknown): WebhookEvent[];
  send(request: SendRequest): Promise<SendResult>;
}

export interface MetaWhatsAppProvider extends ProviderBase {
  provider: "meta_cloud";
  verifyChallenge(query: URLSearchParams): string;
}

export interface EvolutionWhatsAppProvider extends ProviderBase {
  provider: "evolution";
}

export interface TelegramProvider extends ProviderBase { provider: "telegram_bot" }
export type WhatsAppProvider = MetaWhatsAppProvider | EvolutionWhatsAppProvider | TelegramProvider;

export class WebhookError extends Error {
  readonly status: 400 | 403;

  constructor(status: 400 | 403) {
    super(status === 403 ? "Webhook authentication failed" : "Invalid webhook payload");
    this.status = status;
  }
}
