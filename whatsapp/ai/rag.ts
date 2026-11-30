import { readFileSync, readdirSync } from "node:fs";

export type Passage = { id: string; title: string; text: string; source: string };
export type Embed = (input: string[]) => Promise<number[][]>;
export type Rerank = (query: string, choices: Passage[]) => Promise<string | undefined>;

const stop = new Set("a an and are can for how i in is it me of on or the to what when which you your".split(" "));
function tokens(text: string) {
  return (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(token => !stop.has(token)).map(token => token.length > 4 ? token.replace(/s$/, "") : token);
}

function cosine(left: number[], right: number[]) {
  if (left.length !== right.length || !left.length) return 0;
  const dot = left.reduce((total, item, i) => total + item * right[i], 0);
  const denominator = Math.hypot(...left) * Math.hypot(...right);
  return denominator ? Math.max(-1, Math.min(1, dot / denominator)) : 0;
}

export function createRag({ embed, rerank }: { embed?: Embed; rerank?: Rerank } = {}) {
  const dir = new URL("../knowledge/", import.meta.url);
  const passages = readdirSync(dir).filter(file => file.endsWith(".md")).sort().flatMap(source =>
    readFileSync(new URL(source, dir), "utf8").split(/^## /m).slice(1).map(section => {
      const [heading, ...lines] = section.trim().split(/\r?\n/);
      const [id, title] = heading.split(" | ");
      if (!id || !title || !lines.length) throw new Error("Invalid knowledge heading");
      return { id, title, text: lines.join("\n").trim(), source };
    }),
  );
  const index = passages.map(passage => {
    const terms = tokens(`${passage.title} ${passage.title} ${passage.text}`);
    const counts = new Map<string, number>();
    for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
    return { passage, length: terms.length, counts };
  });
  const averageLength = index.reduce((sum, entry) => sum + entry.length, 0) / index.length;
  const df = new Map<string, number>();
  for (const { counts } of index) {
    for (const term of counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  }
  let embeddings: Promise<number[][] | undefined> | undefined;
  return {
    get: (id: string) => passages.find(passage => passage.id === id),
    async search(query: string, limit = 3, restrict?: (passage: Passage) => boolean) {
      const terms = new Set(tokens(query));
      const candidates = index.map(({ passage, counts, length }, i) => {
        let score = 0;
        for (const term of terms) {
          const tf = counts.get(term) ?? 0;
          const frequency = df.get(term) ?? 0;
          const idf = Math.log(1 + (index.length - frequency + 0.5) / (frequency + 0.5));
          score += idf * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * length / averageLength));
        }
        return { passage, score, i };
      }).filter(entry => entry.score > 0 && (!restrict || restrict(entry.passage))).sort((a, b) => b.score - a.score).slice(0, 6);
      // 外部服务只接收命中知识库的检索词，原始对话、号码和凭证留在本地。
      const externalQuery = [...terms].filter(term => df.has(term) && /^\p{L}+$/u.test(term)).slice(0, 32).join(" ");
      if (embed && externalQuery && candidates.length > 1) {
        embeddings ??= embed(passages.map(p => `${p.title}\n${p.text}`)).catch(() => undefined);
        const [vectors, [question]] = await Promise.all([embeddings, embed([externalQuery]).catch(() => [])]);
        if (vectors && question) {
          const best = candidates[0].score;
          for (const entry of candidates) if (vectors[entry.i]) entry.score += best * 0.2 * cosine(question, vectors[entry.i]);
          candidates.sort((a, b) => b.score - a.score);
        }
        if (!vectors) embeddings = undefined;
      }
      const choices = candidates.map(entry => entry.passage);
      if (rerank && externalQuery && choices.length > 1) {
        const selected = await rerank(externalQuery, choices).catch(() => undefined);
        const index = choices.findIndex(passage => passage.id === selected);
        if (index > 0) choices.unshift(...choices.splice(index, 1));
      }
      return choices.slice(0, Math.max(0, Math.min(6, limit)));
    },
  };
}
