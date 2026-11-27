import { readFile } from "node:fs/promises";
import { createWebhookPool } from "./db.ts";

async function migrate() {
  const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  // 冷启动的整批 DDL 使用独立超时，运行期的回调和队列继续采用短超时。
  const pool = createWebhookPool({ connectionTimeoutMillis: 15_000, statement_timeout: 60_000 });
  try {
    await pool.query(schema);
    console.log("WhatsApp database schema ready");
  } finally {
    await pool.end();
  }
}

migrate().catch(() => {
  console.error("WhatsApp migration failed. Check WA_DATABASE_URL and database permissions");
  process.exitCode = 1;
});
