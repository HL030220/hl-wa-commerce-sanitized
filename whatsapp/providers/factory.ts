import { createEvolutionProvider } from "./evolution/index.ts";
import { createMetaProvider } from "./meta/index.ts";
import { createTelegramProvider } from "./telegram/index.ts";
import type {
  ProviderIdentity,
  ProviderName,
  ProviderOptions,
  WhatsAppProvider,
} from "./types.ts";

const metaVariables = [
  "WA_META_GRAPH_VERSION",
  "WA_META_APP_SECRET",
  "WA_META_VERIFY_TOKEN",
  "WA_META_ACCESS_TOKEN",
  "WA_META_PHONE_NUMBER_ID",
  "WA_META_ORDER_TEMPLATE_NAME",
  "WA_META_ORDER_TEMPLATE_LANGUAGE",
] as const;

const evolutionVariables = [
  "WA_EVOLUTION_URL",
  "WA_EVOLUTION_API_KEY",
  "WA_EVOLUTION_INSTANCE",
  "WA_EVOLUTION_WEBHOOK_SECRET",
] as const;

type Environment = Readonly<Record<string, string | undefined>>;

export interface ProviderRegistry {
  readonly active: WhatsAppProvider;
  get(provider: ProviderName): WhatsAppProvider | undefined;
  forAccount(identity: ProviderIdentity): WhatsAppProvider | undefined;
}

function readConfig<K extends string>(
  env: Environment,
  variables: readonly K[],
  required: boolean,
): Record<K, string> | undefined {
  const missing = variables.filter((key) => !env[key]?.trim());
  if (missing.length > 0) {
    if (required) throw new Error(`Missing WhatsApp configuration: ${missing.join(", ")}`);
    return;
  }
  return Object.fromEntries(variables.map((key) => [key, env[key]?.trim()])) as Record<K, string>;
}

function evolutionUrl(value: string): string {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid WA_EVOLUTION_URL");
  }
  return url.href.replace(/\/+$/, "");
}

export function createProviderRegistry(env: Environment = process.env, options?: ProviderOptions): ProviderRegistry {
  const activeName = env.WA_PROVIDER;
  if (activeName !== "meta_cloud" && activeName !== "evolution") {
    throw new Error("WA_PROVIDER must be meta_cloud or evolution");
  }

  const providers = new Map<ProviderName, WhatsAppProvider>();
  const telegramToken = env.TELEGRAM_BOT_TOKEN?.trim() || env.WA_TELEGRAM_BOT_TOKEN?.trim();
  const telegramSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim() || env.WA_TELEGRAM_WEBHOOK_SECRET?.trim();
  if (telegramToken) {
    if (!telegramSecret) throw new Error("Missing Telegram configuration");
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(telegramToken)) throw new Error("Invalid WA_TELEGRAM_BOT_TOKEN");
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(telegramSecret)) throw new Error("Invalid WA_TELEGRAM_WEBHOOK_SECRET");
    providers.set("telegram_bot", createTelegramProvider({ botToken: telegramToken, webhookSecret: telegramSecret }, options));
  }
  const meta = readConfig(env, metaVariables, activeName === "meta_cloud");
  if (meta) {
    if (!/^v\d+\.\d+$/.test(meta.WA_META_GRAPH_VERSION)) throw new Error("Invalid WA_META_GRAPH_VERSION");
    if (!/^\d+$/.test(meta.WA_META_PHONE_NUMBER_ID)) throw new Error("Invalid WA_META_PHONE_NUMBER_ID");
    providers.set("meta_cloud", createMetaProvider({
      graphVersion: meta.WA_META_GRAPH_VERSION,
      appSecret: meta.WA_META_APP_SECRET,
      verifyToken: meta.WA_META_VERIFY_TOKEN,
      accessToken: meta.WA_META_ACCESS_TOKEN,
      phoneNumberId: meta.WA_META_PHONE_NUMBER_ID,
      orderTemplateName: meta.WA_META_ORDER_TEMPLATE_NAME,
      orderTemplateLanguage: meta.WA_META_ORDER_TEMPLATE_LANGUAGE,
    }, options));
  }

  const evolution = readConfig(env, evolutionVariables, activeName === "evolution");
  if (evolution) {
    if (evolution.WA_EVOLUTION_WEBHOOK_SECRET === evolution.WA_EVOLUTION_API_KEY) {
      throw new Error("WA_EVOLUTION_WEBHOOK_SECRET must differ from WA_EVOLUTION_API_KEY");
    }
    providers.set("evolution", createEvolutionProvider({
      url: evolutionUrl(evolution.WA_EVOLUTION_URL),
      apiKey: evolution.WA_EVOLUTION_API_KEY,
      instance: evolution.WA_EVOLUTION_INSTANCE,
      webhookSecret: evolution.WA_EVOLUTION_WEBHOOK_SECRET,
    }, options));
  }

  const active = providers.get(activeName);
  if (!active) throw new Error("Active WhatsApp provider is missing");

  return {
    active,
    get: (provider) => providers.get(provider),
    forAccount: ({ provider, accountId }) => {
      const adapter = providers.get(provider);
      return adapter?.accountId === accountId ? adapter : undefined;
    },
  };
}
