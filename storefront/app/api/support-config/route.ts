import { noStoreJson } from "../../lib/hl-bff";

export const dynamic = "force-dynamic";
export function GET() {
  const runtimeEnv = process.env;
  const raw = (runtimeEnv.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME?.trim()
    || runtimeEnv.TG_BOT_USERNAME?.trim()
    || runtimeEnv.NEXT_PUBLIC_TG_BOT_USERNAME?.trim()
    || "").replace(/^@/, "");
  const tokenConfigured = Boolean(runtimeEnv.TELEGRAM_BOT_TOKEN?.trim()
    || runtimeEnv.WA_TELEGRAM_BOT_TOKEN?.trim()
    || /^1{1,2}$/.test(runtimeEnv.TELEGRAM_TOKEN_CONFIGURED ?? ""));
  const botUsername = tokenConfigured && /^[A-Za-z0-9_]{5,32}$/.test(raw) ? raw : "";
  const cleanSubtext = (process.env.TG_WIDGET_SUBTEXT || "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").trim();
  const widgetSubtext = Array.from(cleanSubtext).slice(0, 36).join("");
  return noStoreJson({ botUsername, widgetSubtext });
}
