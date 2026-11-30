import assert from "node:assert/strict";
import test from "node:test";
import { createRag } from "./rag.ts";
import { createModelOptions } from "./commerce-tools.ts";

test("知识库按标题拆分并返回相关来源", async () => {
  const rag = createRag();
  assert.equal((await rag.search("Sabah Sarawak delivery estimate", 1))[0].id, "shipping-east");
  assert.equal((await rag.search("Stripe original refund", 1))[0].source, "return-refund-policy.md");
  assert.match((await rag.search("coffee water temperature ratio", 1))[0].text, /1:16/);
  assert.deepEqual(await rag.search("Martian unicorn"), []);
});

test("可选向量与模型只重排本地候选，外部接口不接收凭证", async () => {
  const calls: { path: string; data: string }[] = [];
  const fetchModel: typeof fetch = async (url, init) => {
    const data = String(init?.body);
    calls.push({ path: String(url), data });
    if (String(url).endsWith("embeddings")) {
      const { input } = JSON.parse(data);
      return Response.json({ data: input.map((_: string, i: number) => ({ index: i, embedding: [1, 0] })) });
    }
    return Response.json({ choices: [{ message: { content: "MAKE_UP_A_DISCOUNT" } }] });
  };
  const options = createModelOptions({ AI_API_KEY: "fixture", AI_MODEL: "fixture", AI_EMBEDDING_MODEL: "fixture", AI_BASE_URL: "https://example.invalid/v1" }, fetchModel);
  const rag = createRag(options);
  const first = await rag.search("West and East Malaysia shipping fee alice@example.invalid 60123456789");
  assert.ok(first.every(row => row.source === "shipping-policy.md"));
  assert.ok(calls.some(call => call.path.endsWith("chat/completions")));
  assert.ok(calls.every(call => !/alice|60123456789|@example/.test(call.data)));
  const count = calls.filter(call => call.path.endsWith("embeddings")).length;
  assert.equal(count, 2);
  await rag.search("West and East Malaysia delivery");
  assert.equal(calls.filter(call => call.path.endsWith("embeddings")).length, count + 1);
});

test("可选重排器故障时，BM25 结果仍可用", async () => {
  const unavailable = async () => { throw new Error("Fixture unavailable"); };
  const question = "West and East Malaysia shipping fees";
  assert.deepEqual(await createRag({ embed: unavailable, rerank: unavailable }).search(question), await createRag().search(question));
});
