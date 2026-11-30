import { isOrderNumber } from "./commerce.ts";
import type { InboundTextEvent } from "./providers/types.ts";
import { isValidChannelRecipient } from "./providers/shared.ts";
import { explicitHandoffReason } from "./ai/guardrails.ts";

const selfResumeCommands = new Set([
  "0", "ai", "bot", "menu", "自助", "自助查单", "恢复", "恢复ai", "恢复自助", "取消人工", "退出人工",
]);

export function parseActivationToken(text: string): string | null {
  const match = /(?:^|[^0-9A-Z])([0-9A-HJKMNP-TV-Z]{4})-?([0-9A-HJKMNP-TV-Z]{4})-?([0-9A-HJKMNP-TV-Z]{4})-?([0-9A-HJKMNP-TV-Z]{4})(?![0-9A-Z])/i.exec(text);
  return match ? match.slice(1).join("").toUpperCase() : null;
}

export function isSelfResumeCommand(text: string) {
  return selfResumeCommands.has(text.replace(/^[\s「」『』"'。.!！]+|[\s「」『』"'。.!！]+$/g, "").toLowerCase());
}

export function isGreeting(text: string) {
  return /^(?:(?:hi|hello|hey)(?:\s+there)?|good\s+(?:morning|afternoon|evening)|hai|helo|selamat\s+(?:pagi|petang|malam)|你好|您好|嗨)[\s.!?。！？]*(?:👋\p{Emoji_Modifier}?)?$/iu.test(text.trim());
}

export function parseEnglishOrderQuery(text: string) {
  // 整句匹配常见查单问法，其他语句继续交给分类工作流。
  const question = text.trim().replace(/^(?:(?:hi|hello|hey)(?:\s+there)?|good\s+(?:morning|afternoon|evening))[\s,，.!?。！？:：]+/i, "");
  const reference = /^(?:please\s+)?(?:(?:can|could|would)\s+you\s+)?(?:where(?:\s+is|['’]s)|track|check|what(?:\s+is|['’]s)\s+the\s+status\s+of)\s+(.+?)[.?!。？！]*$/i.exec(question)?.[1]
    ?? /^when\s+(?:will\s+(.+?)\s+(?:arrive|be\s+delivered)|is\s+(.+?)\s+(?:arriving|going\s+to\s+arrive))[.?!。？！]*$/i.exec(question)?.slice(1).find(Boolean);
  if (!reference) return null;

  const match = /^(?:(?:my|the)\s+)?(?:order|package|parcel|shipment|delivery)(?:(?:\s+(?:number|no\.?|id))?(?:\s*[#＃:：]\s*|\s+)(\d+))?$/i.exec(reference);
  if (!match) return null;
  const number = match[1]?.replace(/^0+/, "");
  return { orderNumber: isOrderNumber(number) ? number : null };
}

export function ruleHandoffReason(event: InboundTextEvent) {
  if (!event.senderE164 || !isValidChannelRecipient(event.provider, event.senderE164)) return "unverified_sender";
  if (isSelfResumeCommand(event.text)) return null;
  return explicitHandoffReason(event.text);
}
