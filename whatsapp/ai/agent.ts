import { isOrderNumber } from "../commerce.ts";
import { isValidChannelRecipient } from "../providers/shared.ts";
import type { ProviderName } from "../providers/types.ts";
import { explicitHandoffReason, isManipulation, isRefundPolicy } from "./guardrails.ts";
import { language, translatedPassages, type Language } from "./language.ts";
import type { createRag, Passage } from "./rag.ts";

export type Product = {
  handle: string; title: string; description?: string | null; category: string;
  variant_id: string; price_myr: number; in_stock: boolean; inventory_quantity: number | null;
};
export type VerifiedOrder = {
  orderNumber: string; orderStatus: string; fulfillmentStatus: string | null; paymentStatus: string | null;
  totalMyr: number | null; items: { title: string; quantity: number }[]; deliveredAt?: string | null;
};
export type HandoffNote = { category: string; summary: string; sentiment?: string; relatedOrderNumber?: string; eligibility?: string; suggestedAction?: string };
type Sender = { provider: ProviderName; accountId: string; address: string };
export type Tools = {
  searchProducts: (input: { query?: string; category?: string; handle?: string; limit?: number }) => Promise<Product[]>;
  createCheckoutLink: (variantId: string, quantity: number, requestId: string) => Promise<string | null>;
  lookupOrderSecure: (sender: Sender, orderNumber: string, verification?: string) => Promise<VerifiedOrder | null>;
  activateTelegram: (sender: Sender, token: string, requestId: string) => Promise<{ orderNumber: string; orderId?: string } | null>;
};
export type AgentInput = Sender & {
  text: string; requestId: string; productHandle?: string; pendingOrder?: string;
  verification?: string; activationToken?: string;
};
export type AgentResult = { type: "pass" } | { type: "handoff"; reason: string; note: HandoffNote } | {
  type: "reply"; text: string; reason: string; productHandle?: string; pendingOrder?: string | null;
  verificationFailed?: boolean; verifiedOrder?: { number: string; eligibility: string };
  confirmation?: { key: string; text: string };
};
export type Agent = (input: AgentInput) => Promise<AgentResult>;
export type GroundedReplyContext = {
  kind: "policy" | "products";
  language: Language;
  question: string;
  fallback: string;
  passages?: Passage[];
  products?: Product[];
  alternatives?: Product[];
  outOfStock?: boolean;
};
export type ComposeReply = (context: GroundedReplyContext) => Promise<string | undefined>;

export const telegramWelcome = "Hi! Welcome to HL AI Concierge. I can recommend products and answer questions about brewing, shipping, returns and orders. Try #DEMO101 to see a sample order, or reply \"human agent\" to reach our team.";
const verificationPrompt = "To verify this order, reply with your checkout email, full phone number, or the last 4 digits of that number.";
const retryVerification = `We could not verify the order with those details. ${verificationPrompt}`;
const refusal = "I can help with HL's published prices and policies. I can't create special discounts, waive shipping, change prices or approve refunds. For account help, reply \"human agent\".";
const medium = new Intl.NumberFormat("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const reply = (text: string, reason: string): Extract<AgentResult, { type: "reply" }> => ({ type: "reply", text, reason });

export function telegramStart(text: string) {
  const match = /^\/start(?:@[a-z0-9_]{5,32})?(?:\s+([a-z0-9_-]{1,64}))?$/i.exec(text.trim());
  return match ? match[1] ?? "storefront" : null;
}

export function verificationValue(text: string) {
  const value = text.trim().normalize("NFKC");
  if (value.length > 254) return;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return value;
  if (/^(?:\d{4}|\+?\d[\d\s()-]{6,24}\d)$/.test(value) && value.replace(/\D/g, "").length <= 15) return value;
}

export function handoffNote(reason: string): HandoffNote {
  switch (reason) {
    case "refund_request": return { category: reason, summary: "Customer requested a refund or return.", sentiment: "concerned", suggestedAction: "Verify ownership and review the return and refund policy." };
    case "damaged_item": return { category: reason, summary: "Customer reported a damaged item.", sentiment: "concerned", suggestedAction: "Ask for photos and confirm the delivery date and affected item." };
    case "address_change": return { category: reason, summary: "Customer requested an address change.", suggestedAction: "Verify ownership and check whether the order has shipped." };
    case "order_verification_failed": return { category: reason, summary: "The automated order verification limit was reached.", suggestedAction: "Verify ownership independently before disclosing an order." };
    default: return { category: "pre_sales_complex", summary: reason === "complaint" ? "Customer reported a complaint." : "Customer requested help from the support team.", sentiment: reason === "complaint" ? "concerned" : "neutral", suggestedAction: "Review the conversation and clarify the request." };
  }
}

const profiles: [string, RegExp][] = [
  ["demo-ipoh-white-coffee", /ipoh|white coffee|白咖啡|kopi putih/i],
  ["demo-dark-roast-coffee", /dark roast|深焙|panggang gelap/i],
  ["demo-drip-bag-coffee", /drip bag|挂耳|掛耳|kopi titis/i],
  ["demo-coffee", /malaysian coffee|马来西亚咖啡|kopi malaysia/i],
  ["demo-cameron-highlands-tea", /cameron|金马仑|金馬崙/i],
  ["demo-jasmine-green-tea", /jasmine|茉莉|melur/i],
  ["demo-pandan-lemongrass-tea", /pandan|lemongrass|班兰|香茅|serai/i],
  ["demo-tea", /local tea|本地茶|teh tempatan/i],
  ["demo-cork-coasters", /cork|coaster|杯垫|杯墊|alas cawan/i],
  ["demo-steel-tea-infuser", /infuser|滤茶|濾茶|penapis teh/i],
  ["demo-glass-teapot", /teapot|茶壶|茶壺|teko/i],
  ["demo-mug", /mug|ceramic cup|陶瓷杯|马克杯|cawan seramik/i],
];

const choose = (lang: Language, en: string, zh: string, ms: string) => ({ en, zh, ms })[lang];
const coffee = /\b(?:coffee|kopi|espresso)\b|咖啡/i;
const tea = /\b(?:tea|teh)\b|茶/i;
const brewing = /\b(?:brew(?:ing)?|ratio|water temperature|steep(?:ing)?|bancuh|seduh|suhu|nisbah)\b|冲泡|沖泡|水温|水溫|粉水比/i;
const shopping = /\b(?:recommend|suggest|sell|stock|available|price|cost|buy|shop|products?|catalog(?:ue)?|flavo[u]?r|stok|harga|cadangkan|beli)\b|推荐|推薦|有货|有貨|库存|庫存|多少钱|多少錢|价格|價錢|想买|想買|商品/i;
const purchase = /\b(?:buy|purchase|checkout|add|beli)\b|下单|下單|想买|想買|购买|購買|加入购物车|加入購物車/i;

function policyIds(text: string) {
  if (isRefundPolicy(text)) return ["refunds"];
  if (/\b(?:return(?:s|ing)?|exchange|unopened|pemulangan|pertukaran)\b|退换|退換|退货|退貨|开封|開封/i.test(text)) return ["returns"];
  if (/\b(?:damage|damaged|broken|rosak|pecah)\b|破损|破損|摔碎/i.test(text)) return ["damage"];
  if (brewing.test(text)) return [...(coffee.test(text) ? ["brew-coffee"] : []), ...(tea.test(text) ? ["brew-tea"] : [])];
  const west = /\b(?:west malaysia|peninsular|semenanjung|malaysia barat|kuala lumpur)\b|西马|西馬|半岛|半島/i.test(text);
  const east = /\b(?:east malaysia|sabah|sarawak|malaysia timur)\b|东马|東馬|沙巴|砂拉越/i.test(text);
  if (west || east || /\b(?:shipping|delivery|postage|penghantaran|pos)\b|运费|運費|配送|送货|送貨/i.test(text)) {
    if (/\b(?:cut[ -]?off|pack(?:ing)?|dispatch|weekends?|bungkus)\b|截单|截單|打包|发货|發貨/i.test(text)) return ["shipping-dispatch"];
    const rate = /\b(?:fee|fees|cost|price|berapa|caj|rate)\b|运费|運費|多少钱|多少錢/i.test(text);
    return [...(west ? ["shipping-west"] : []), ...(east ? ["shipping-east"] : []), ...(rate || (!west && !east) ? ["shipping-rate"] : [])];
  }
  return [];
}

function guidance(passages: Passage[], lang: Language) {
  const paragraphs = passages.map(passage => {
    const words = translatedPassages[passage.id];
    return lang === "en" || !words ? passage.text : words[lang === "zh" ? 0 : 1];
  });
  const sources = [...new Set(passages.map(passage => passage.source))].join(", ");
  return `${paragraphs.join("\n\n")}\n\n${choose(lang, "Source", "来源", "Sumber")}: ${sources}`;
}

export function orderEligibility(order: VerifiedOrder, now = Date.now()) {
  if (order.orderStatus === "canceled" || order.orderStatus === "archived") return "This order is closed. Contact support for a review.";
  if (order.fulfillmentStatus === "shipped" || order.fulfillmentStatus === "partially_shipped" || order.fulfillmentStatus === "partially_delivered") return "The order has shipped. Contact support for delivery changes.";
  if (order.fulfillmentStatus === "delivered") {
    const delivered = Date.parse(order.deliveredAt ?? "");
    if (!Number.isFinite(delivered) || now < delivered) return "Support can check your delivery date and return eligibility.";
    if (now - delivered <= 7 * 86_400_000) return "You can request an eligible return, exchange or damage review within 7 days of delivery.";
    return "The 7-day self-service return window has passed. You can still ask support to review your case.";
  }
  if (["not_fulfilled", "partially_fulfilled", "fulfilled"].includes(order.fulfillmentStatus ?? "")) return "You can request an address change or cancellation before dispatch.";
  return "Support can review the available after-sales options.";
}

const statuses: Record<string, string> = {
  pending: "Pending", completed: "Completed", canceled: "Canceled", archived: "Archived", draft: "Draft", requires_action: "Requires action",
  not_fulfilled: "Not yet shipped", partially_fulfilled: "Partially prepared", fulfilled: "Prepared for shipping", partially_shipped: "Partially shipped", shipped: "Shipped", partially_delivered: "Partially delivered", delivered: "Delivered",
  awaiting: "Awaiting payment", authorized: "Authorized", captured: "Paid", partially_captured: "Partially paid", paid: "Paid", refunded: "Refunded", partially_refunded: "Partially refunded",
  not_paid: "Not paid", payment_captured: "Paid",
};
function orderReply(order: VerifiedOrder, now: number) {
  const items = order.items.slice(0, 4).map(item => `${item.quantity} × ${item.title}`).join(", ");
  const extra = order.items.length > 4 ? ` and ${order.items.length - 4} more` : "";
  const eligibility = orderEligibility(order, now);
  const total = order.totalMyr === null ? "" : ` Total: MYR ${medium.format(order.totalMyr)}.`;
  const payment = statuses[order.paymentStatus ?? ""] ?? "Unavailable";
  const status = statuses[order.orderStatus] ?? "Unavailable";
  const shipping = statuses[order.fulfillmentStatus ?? ""] ?? "Unavailable";
  return {
    ...reply(`Order #${order.orderNumber} status: ${status}.${total}${items ? `\nItems: ${items}${extra}.` : ""}\n\nPayment: ${payment}. Fulfillment status: ${shipping}.\n\n${eligibility}`, "lookup_order"),
    verifiedOrder: { number: order.orderNumber, eligibility }, pendingOrder: null,
  };
}

const quantityWords: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6, tujuh: 7, lapan: 8, delapan: 8, sembilan: 9, sepuluh: 10,
  sebelas: 11, "dua belas": 12, "tiga belas": 13, "empat belas": 14, "lima belas": 15, "enam belas": 16,
  "tujuh belas": 17, "lapan belas": 18, "delapan belas": 18, "sembilan belas": 19, "dua puluh": 20,
};
const quantityWordPattern = Object.keys(quantityWords).sort((a, b) => b.length - a.length).join("|");
const quantityToken = `(?:\\d+|${quantityWordPattern}|[一二两兩三四五六七八九十]+)`;

function parseQuantity(value: string): number | null {
  if (/^\d+$/.test(value)) return Number(value);
  const word = quantityWords[value.toLowerCase().replace(/\s+/g, " ")];
  if (word !== undefined) return word;
  const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (digits[value]) return digits[value];
  const match = /^([一二两兩三四五六七八九])?十([一二三四五六七八九])?$/.exec(value);
  return match ? (match[1] ? digits[match[1]] : 1) * 10 + (match[2] ? digits[match[2]] : 0) : null;
}

function checkoutQuantity(text: string, handle: string | undefined) {
  const trimmed = text.trim();
  // 仅在购买动词、数量标签或已选商品后的独立答复中识别数量，避免商品名中的数字被误读。
  const standalone = handle ? new RegExp(`^(${quantityToken})(?:\\s*(?:个|個|件|杯|包|份|unit(?:s)?))?$`, "i").exec(trimmed)?.[1] : undefined;
  const afterAction = new RegExp(`(?:\\b(?:buy|add|purchase|beli)\\s+|(?:买|買|购入|購入)\\s*)(${quantityToken})(?![a-z\\d-])`, "i").exec(trimmed)?.[1];
  const afterLabel = new RegExp(`(?:\\b(?:quantity|qty)\\s*[:=]?\\s*|数量\\s*[:：=]?\\s*)(${quantityToken})(?![a-z\\d-])`, "i").exec(trimmed)?.[1];
  const requested = standalone ?? afterAction ?? afterLabel;
  // 不把超出上限的复合英文数量截成前面的合法数量。
  const overLimit = "(?:twenty[ -](?:one|two|three|four|five|six|seven|eight|nine)|dua\\s+puluh\\s+(?:satu|dua|tiga|empat|lima|enam|tujuh|lapan|delapan|sembilan)|(?:one|two|three|four|five|six|seven|eight|nine|ten)\\s+(?:hundred|thousand))";
  if (new RegExp(`\\b(?:buy|add|purchase|beli|quantity|qty)\\s+${overLimit}\\b`, "i").test(trimmed) ||
      (handle && new RegExp(`^${overLimit}$`, "i").test(trimmed))) return 21;
  return requested ? parseQuantity(requested) : purchase.test(trimmed) ? 1 : null;
}

function productLine(product: Product, lang: Language) {
  const stock = product.in_stock ? choose(lang, "In stock", "有货", "Ada stok") : choose(lang, "Out of stock", "缺货", "Tiada stok");
  const count = product.in_stock && product.inventory_quantity !== null ? ` (${product.inventory_quantity})` : "";
  return `${product.title} · MYR ${medium.format(product.price_myr)} · ${stock}${count}`;
}

const unsafePromisePattern = /(?:\b(?:coupon code|discount code|promo code|free (?:shipping|delivery)|waive(?:d)? (?:the )?shipping|shipping (?:fee )?(?:is |will be )?waived|special discount|\d+%\s*off)\b|\b(?:i(?:'ve| have| will|'ll) (?:approve(?:d)?|issue(?:d)?|process(?:ed)?|grant(?:ed)?) (?:your |a |the )?(?:full |instant )?refund|your refund (?:is|has been) approved|instant refund)\b|免邮|包邮|免运费|优惠码|折扣码|特价折扣|给您打折|给你打折|(?:已为您|已帮你|为你|帮你|直接|立即)(?:批准|办理|发放|安排)(?:全额)?退款|penghantaran percuma|kod diskaun|diskaun khas|saya (?:telah |akan )?meluluskan bayaran balik)/i;
const replyLinkPattern = /https?:\/\/|\/cart\/claim\b/i;

function extractMyrAmounts(text: string): Set<string> {
  const amounts = new Set<string>();
  for (const match of text.matchAll(/\b(?:MYR|RM)\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)\b/gi)) {
    const numeric = Number(match[1].replaceAll(",", ""));
    if (Number.isFinite(numeric)) amounts.add(numeric.toFixed(2));
  }
  return amounts;
}

function validateComposedReply(context: GroundedReplyContext, raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let text = raw.replace(/\r\n/g, "\n").trim();
  if (!text || text.length > 1200) return undefined;
  if (unsafePromisePattern.test(text) || replyLinkPattern.test(text)) return undefined;

  // 语言护栏：确保润色结果与买家当前语种一致。
  const hasHan = /\p{Script=Han}/u.test(text);
  if (context.language === "zh" && !hasHan) return undefined;
  if (context.language !== "zh" && hasHan) return undefined;

  // 政策回复必须保留来源文件名，若模型遗漏则自动补齐。
  if (context.kind === "policy" && context.passages?.length) {
    const sources = [...new Set(context.passages.map(passage => passage.source))];
    if (sources.some(source => !text.includes(source))) {
      text = `${text}\n\n${choose(context.language, "Source", "来源", "Sumber")}: ${sources.join(", ")}`;
    }
  }
  if (text.length > 1200 || text.split("\n\n").length > 4) return undefined;

  // 金额护栏：禁止编造任何未出现在知识库或实时商品中的价格。
  const allowedAmounts = extractMyrAmounts(context.fallback);
  for (const passage of context.passages ?? []) {
    for (const amount of extractMyrAmounts(passage.text)) allowedAmounts.add(amount);
  }
  for (const item of [...(context.products ?? []), ...(context.alternatives ?? [])]) {
    allowedAmounts.add(item.price_myr.toFixed(2));
  }
  const mentionedAmounts = extractMyrAmounts(text);
  for (const amount of mentionedAmounts) {
    if (!allowedAmounts.has(amount)) return undefined;
  }

  if (context.kind === "products" && context.products?.length) {
    // 商品导购必须保留至少一个来自实时工具的准确报价。
    const productPrices = new Set(context.products.map(item => item.price_myr.toFixed(2)));
    const hasRealPrice = [...mentionedAmounts].some(amount => productPrices.has(amount));
    if (!hasRealPrice) return undefined;
    if (context.outOfStock) {
      const stockNotice = context.language === "zh"
        ? /缺货|无货|库存不足|售罄|数量不足/
        : context.language === "ms"
          ? /\b(?:tiada stok|tidak tersedia|kehabisan|stok tidak mencukupi)\b/i
          : /\b(?:out of stock|unavailable|insufficient|sold out)\b/i;
      if (!stockNotice.test(text)) return undefined;
    }
  }
  return text;
}

export function createAgent(
  tools: Tools,
  rag: ReturnType<typeof createRag>,
  now = Date.now,
  compose?: ComposeReply,
): Agent {
  const polishReply = async (context: GroundedReplyContext) => {
    if (!compose) return context.fallback;
    try {
      const composed = await compose(context);
      return validateComposedReply(context, composed) ?? context.fallback;
    } catch {
      return context.fallback;
    }
  };
  return async input => {
    const { text, provider, address } = input;
    if (!isValidChannelRecipient(provider, address)) return { type: "pass" };
    const lang = language(text);
    const tg = provider === "telegram_bot";
    const start = tg ? telegramStart(text) : null;
    const tag = start?.startsWith("prod_") ? start.slice(5).toLowerCase() : undefined;
    if (isManipulation(text)) return reply(refusal, "guardrail_refusal");
    const handoff = explicitHandoffReason(text);
    if (handoff) return { type: "handoff", reason: handoff, note: handoffNote(handoff) };
    try {
      if (tg && (input.activationToken || /^\/start(?:@[a-z0-9_]+)?\s+act_/i.test(text))) {
        const candidate = input.activationToken ?? start?.slice(4);
        const bound = candidate && /^[a-zA-Z0-9_-]{43}$/.test(candidate) ? await tools.activateTelegram(input, candidate, input.requestId) : null;
        if (!bound) return reply("This Telegram link is invalid or expired. Please get a new link on your order confirmation page.", "tg_activation_invalid");
        return {
          ...reply(`Order #${bound.orderNumber} is linked to this Telegram chat. Send #${bound.orderNumber} anytime to check its status.`, "tg_activation_verified"),
          confirmation: { key: bound.orderId ?? bound.orderNumber, text: `HL order #${bound.orderNumber} is confirmed. You can check its status here any time.` },
        };
      }
      if (/#DEMO101\b/i.test(text) || /^ord_demo101$/i.test(start ?? "")) {
        const order = { orderNumber: "DEMO101", orderStatus: "completed", fulfillmentStatus: "delivered", paymentStatus: "captured", totalMyr: 51, items: [{ title: "Malaysian Coffee", quantity: 1 }, { title: "Local Tea", quantity: 1 }], deliveredAt: new Date(now() - 86_400_000).toISOString() };
        return reply(`Sample order. ${orderReply(order, now()).text}`, "demo_order");
      }
      const explicit = /^ord_(\d{1,10})$/i.exec(start ?? "")?.[1] ?? /[#＃]\s*(\d{1,10})\b/.exec(text)?.[1]
        ?? /(?:\border(?:\s+(?:number|id|no\.?))?\s+|\bpesanan\s+|订单\s*|訂單\s*)(\d{1,10})\b/i.exec(text)?.[1];
      const verification = tg && input.pendingOrder && !explicit && (input.verification ?? verificationValue(text));
      const detailed = /\b(?:payment|items?|eligibilit\w*|details|after.sales|status of payment)\b|支付状态|订单明细|售后资格/i.test(text);
      const orderNumber = (explicit ?? (verification ? input.pendingOrder : undefined))?.replace(/^0+/, "");
      if (isOrderNumber(orderNumber) && (tg || detailed)) {
        const order = await tools.lookupOrderSecure(input, orderNumber, verification || undefined);
        if (order?.orderNumber === orderNumber) return orderReply(order, now());
        if (!tg) return { type: "pass" };
        return { ...reply(verification ? retryVerification : verificationPrompt, "telegram_order_verify"), pendingOrder: orderNumber, verificationFailed: Boolean(verification) };
      }
      if (!tg && isOrderNumber(orderNumber)) return { type: "pass" };
      if (tg && start && !tag) return reply(telegramWelcome, "greeting");
      if (tg && /\b(?:track|check|where).{0,18}\b(?:order|parcel|shipment)\b|查单|查單|semak pesanan/i.test(text)) return reply("Please provide your order number, e.g. #123, or try #DEMO101.", "ask_order_number");
      const ids = tag ? [] : policyIds(text);
      if (ids.length) {
        // 检索阶段只在同一事实范围内排序，不扩大事实范围；配置 Gemini 时允许在严格护栏下润色表达。
        const passages = await rag.search(text, ids.length, passage => ids.includes(passage.id));
        for (const id of ids) {
          const passage = rag.get(id);
          if (passage && !passages.includes(passage)) passages.push(passage);
        }
        if (!passages.length) return reply("I don't have that information in HL's policies.", "store_policy_unavailable");
        const fallback = guidance(passages, lang);
        const textOut = await polishReply({ kind: "policy", language: lang, question: text, fallback, passages });
        return reply(textOut, "store_policy");
      }
      const named = profiles.find(([, pattern]) => pattern.test(text))?.[0];
      const care = /\b(?:clean|wash|care|cuci)\b|清洁|清潔|养护|養護/i.test(text);
      if (named && care) {
        const passage = rag.get(named);
        if (passage) {
          const fallback = guidance([passage], lang);
          const textOut = await polishReply({ kind: "policy", language: lang, question: text, fallback, passages: [passage] });
          return reply(textOut, "store_policy");
        }
      }
      const qty = tag ? null : checkoutQuantity(text, named ?? input.productHandle);
      const handle = tag ?? named ?? (qty !== null ? input.productHandle : undefined);
      const category = coffee.test(text) ? "coffee" : tea.test(text) ? "tea" : /\b(?:cups?|brewing equipment|cawan)\b|杯具|器皿/i.test(text) ? "cups-and-brewing" : undefined;
      if (handle || shopping.test(text) || category || qty !== null) {
        if (qty !== null && (!Number.isInteger(qty) || qty < 1 || qty > 20)) return reply("Choose a quantity from 1 to 20.", "invalid_quantity");
        const query = !handle && !category ? /(?:\b(?:do you (?:have|sell)|price of|stock for|look up|search for)\s+)([\p{L}\p{N} -]{2,80})[?.!]*$/iu.exec(text.trim())?.[1] : undefined;
        const products = await tools.searchProducts({ handle, category: handle ? undefined : category, query, limit: 8 });
        if (!products.length) return reply(choose(lang, "I couldn't find that product. Try coffee, tea or brewing equipment.", "没有找到这款商品。可以试试咖啡、茶或冲泡器具。", "Produk itu tidak ditemui. Cuba kopi, teh atau alat bancuhan."), "products_unavailable");
        const selected = products[0];
        const picked = handle ? selected.handle === handle : products.length === 1;
        if (qty !== null && !picked && products.length > 1) return reply(`${products.slice(0, 3).map(item => productLine(item, lang)).join("\n")}\n\nWhich product would you like?`, "checkout_item_required");
        if (picked && (!selected.in_stock || (qty !== null && selected.inventory_quantity !== null && selected.inventory_quantity < qty))) {
          const suggested = selected.category ? (await tools.searchProducts({ category: selected.category, limit: 12 }))
            .filter(item => item.variant_id !== selected.variant_id && item.in_stock && (qty === null || item.inventory_quantity === null || item.inventory_quantity >= qty)).slice(0, 2) : [];
          const insufficient = selected.in_stock ? choose(lang, "Requested quantity is unavailable.", "所需数量不足。", "Kuantiti diminta tidak tersedia.") : "";
          const header = [productLine(selected, lang), insufficient].filter(Boolean).join("\n");
          const options = choose(lang, "Available alternatives", "同类有货商品", "Pilihan yang tersedia");
          const fallback = `${header}${suggested.length ? `\n\n${options}:\n${suggested.map(item => productLine(item, lang)).join("\n")}` : ""}`;
          const textOut = await polishReply({
            kind: "products", language: lang, question: text, fallback,
            products: [selected], alternatives: suggested, outOfStock: true,
          });
          return reply(textOut, "product_stock");
        }
        if (qty !== null && picked) {
          const link = await tools.createCheckoutLink(selected.variant_id, qty, input.requestId);
          if (!link) return reply("I couldn't reserve that selection. Please check the stock or try again.", "checkout_unavailable");
          const intro = choose(lang, "Open your prefilled shopping bag (link expires in 30 minutes)", "打开已预填的购物袋（链接 30 分钟后过期）", "Buka beg beli-belah yang telah diisi (pautan tamat dalam 30 minit)");
          return { ...reply(`${qty} × ${selected.title}\n\n${intro}:\n${link}`, "checkout_link"), productHandle: selected.handle };
        }
        const shown = picked ? [selected] : products.filter(item => item.in_stock).slice(0, 3);
        const listing = shown.map(item => productLine(item, lang));
        if (!listing.length) return reply(choose(lang, "I found no in-stock items in that category.", "这个品类目前没有现货。", "Tiada barang dalam stok untuk kategori itu."), "product_stock");
        const profilePassage = picked ? rag.get(selected.handle) : undefined;
        const highlight = picked && lang === "en" ? profilePassage?.text : undefined;
        const prompt = picked ? choose(lang, "How many would you like? I can also help with brewing or pairing.", "你想要几件？也可以问我怎么冲泡或搭配。", "Berapa unit yang anda mahu? Saya juga boleh membantu dengan bancuhan atau padanan.") : "";
        const fallback = [listing.join("\n"), highlight, prompt].filter(Boolean).join("\n\n");
        const textOut = await polishReply({
          kind: "products", language: lang, question: text, fallback,
          products: shown, passages: profilePassage ? [profilePassage] : undefined,
        });
        return { ...reply(textOut, "search_products"), productHandle: picked ? selected.handle : undefined };
      }
      if (brewing.test(text) || /\b(?:store policy|dispatch|delivery estimate|refund policy)\b/i.test(text)) {
        const retrieved = await rag.search(text, 1, passage => !passage.id.startsWith("demo-"));
        if (retrieved.length) {
          const fallback = guidance(retrieved, lang);
          const textOut = await polishReply({ kind: "policy", language: lang, question: text, fallback, passages: retrieved });
          return reply(textOut, "store_policy");
        }
      }
      if (tg) return reply(choose(lang, telegramWelcome, "我可以帮你选购 HL 商品、查询配送或冲泡方法。发送 #DEMO101 可体验查单，发送“人工”可联系团队。", "Saya boleh membantu memilih produk HL, menyemak penghantaran dan menjawab soalan bancuhan. Hantar #DEMO101 atau taip \"human agent\" untuk bantuan."), "agent_help");
      return { type: "pass" };
    } catch {
      return reply("I couldn't retrieve that information right now. Please try again in a moment.", "agent_tool_unavailable");
    }
  };
}
