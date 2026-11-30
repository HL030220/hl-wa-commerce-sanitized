import assert from "node:assert/strict";
import test from "node:test";
import { createAgent, type AgentInput, type Product, type Tools } from "./agent.ts";
import { createRag } from "./rag.ts";

const product: Product = { handle: "demo-ipoh-white-coffee", title: "Ipoh White Coffee", category: "coffee", variant_id: "variant_ipoh", price_myr: 28, in_stock: true, inventory_quantity: 100 };
const input: AgentInput = { text: "", provider: "telegram_bot", accountId: "100", address: "tg:123", requestId: "b".repeat(64) };
function fixture() {
  const calls: { variant: string; quantity: number; requestId: string }[] = [];
  const tools: Tools = {
    async searchProducts() { return [product]; },
    async createCheckoutLink(variant, quantity, requestId) { calls.push({ variant, quantity, requestId }); return "https://example.invalid/cart/claim?token=test"; },
    async lookupOrderSecure() { return null; },
    async activateTelegram() { return null; },
  };
  return { calls, agent: createAgent(tools, createRag()) };
}

test("英文 one 至 twenty 传入真实购物车工具数量", async () => {
  const { calls, agent } = fixture();
  const words = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
  for (const [index, word] of words.entries()) {
    const result = await agent({ ...input, text: `buy ${word} ipoh white coffee` });
    assert.equal(result.type === "reply" && result.reason, "checkout_link", word);
    assert.deepEqual(calls.at(-1), { variant: "variant_ipoh", quantity: index + 1, requestId: input.requestId });
  }
});

test("中文和马来文数量及已选商品的独立答复传入购物车工具", async () => {
  const { calls, agent } = fixture();
  for (const [text, quantity, selected] of [
    ["我想买两杯白咖啡", 2, false], ["购买二杯白咖啡", 2, false], ["想买二十杯白咖啡", 20, false],
    ["beli dua kopi putih", 2, false], ["beli dua belas kopi putih", 12, false], ["两杯", 2, true], ["dua", 2, true], ["2", 2, true],
  ] as const) {
    const result = await agent({ ...input, text, ...(selected ? { productHandle: product.handle } : {}) });
    assert.equal(result.type === "reply" && result.reason, "checkout_link", text);
    assert.deepEqual(calls.at(-1), { variant: "variant_ipoh", quantity, requestId: input.requestId });
  }
});

test("超出数量边界、普通商品咨询及商品名称不会误触发数量下单", async () => {
  const { calls, agent } = fixture();
  for (const text of ["buy 0 ipoh white coffee", "buy 21 ipoh white coffee", "buy twenty one ipoh white coffee", "buy two hundred ipoh white coffee", "beli dua puluh satu kopi putih", "想买二十一杯白咖啡", "想买三十杯白咖啡"]) {
    const result = await agent({ ...input, text });
    assert.equal(result.type === "reply" && result.reason, "invalid_quantity", text);
  }
  for (const text of ["How much is Ipoh White Coffee?", "Is Ipoh White Coffee one of your products?", "白咖啡有货吗？"]) {
    const result = await agent({ ...input, text });
    assert.equal(result.type === "reply" && result.reason, "search_products", text);
  }
  assert.equal(calls.length, 0);
  await agent({ ...input, text: "buy ipoh white coffee" });
  assert.equal(calls[0].quantity, 1);
});
