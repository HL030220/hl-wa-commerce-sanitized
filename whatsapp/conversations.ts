import type { Pool, PoolClient } from "pg";
import type { Redis } from "ioredis";
import { transaction } from "./db.ts";

const lockKey = (key: string) => `whatsapp-conversation:${key}`;
export type Conversation = { version: string; muted: boolean };

export async function lockConversation(client: PoolClient, key: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey(key)]);
}

// 提交 dispatching 后仍持有会话锁直到网关调用结束。接管可取消此前的 prepared 尝试。
export async function withConversationDispatch<T>(pool: Pool, key: string, run: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  let locked = false;
  let broken = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey(key)]);
    locked = true;
    return await run(client);
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    if (locked && !broken) {
      await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey(key)]).catch(() => { broken = true; });
    }
    client.release(broken);
  }
}

export async function readConversation(client: PoolClient, key: string): Promise<Conversation> {
  const { rows } = await client.query<Conversation>(
    `SELECT version, EXISTS (SELECT 1 FROM wa_handoffs WHERE conversation_key = $1 AND status = 'open') AS muted
     FROM wa_conversations WHERE conversation_key = $1`, [key],
  );
  return rows[0] ?? { version: "0", muted: false };
}

export async function resetOrderMisses(client: PoolClient, key: string) {
  await client.query(
    `UPDATE wa_conversations SET order_miss_count = 0, last_order_miss_at = NULL
     WHERE conversation_key = $1 AND order_miss_count > 0`, [key],
  );
}

export async function recordOrderMiss(client: PoolClient, key: string) {
  const { rows: [state] } = await client.query<{ order_miss_count: number }>(
    `UPDATE wa_conversations SET
       order_miss_count = CASE WHEN last_order_miss_at >= clock_timestamp() - interval '15 minutes'
         THEN order_miss_count + 1 ELSE 1 END,
       last_order_miss_at = clock_timestamp()
     WHERE conversation_key = $1 RETURNING order_miss_count`, [key],
  );
  return state.order_miss_count;
}

export function createMuteCache(pool: Pool, redis: Pick<Redis, "get" | "set" | "del">) {
  const cacheKey = (key: string) => `wa:handoff:${key}`;

  async function isMuted(client: PoolClient, key: string, version: string) {
    if (await redis.get(cacheKey(key)).catch(() => null) === version) return true;
    const { muted } = await readConversation(client, key);
    if (muted) {
      await client.query("UPDATE wa_conversations SET reconcile_mute_at = clock_timestamp() WHERE conversation_key = $1", [key]);
    }
    return muted;
  }

  async function sync(key: string) {
    return transaction(pool, async (client) => {
      await lockConversation(client, key);
      const state = await readConversation(client, key);
      let delay = state.muted ? 300 : null;
      try {
        if (state.muted) await redis.set(cacheKey(key), state.version, "EX", 600);
        else await redis.del(cacheKey(key));
      } catch {
        delay = 5;
      }
      await client.query(
        `UPDATE wa_conversations SET reconcile_mute_at = clock_timestamp() + $2::int * interval '1 second'
         WHERE conversation_key = $1`, [key, delay],
      );
    });
  }

  async function reconcile() {
    const { rows } = await pool.query<{ conversation_key: string }>(
      `SELECT conversation_key FROM wa_conversations WHERE reconcile_mute_at <= clock_timestamp()
       ORDER BY reconcile_mute_at, conversation_key LIMIT 1`,
    );
    if (!rows[0]) return false;
    await sync(rows[0].conversation_key);
    return true;
  }

  return { isMuted, sync, reconcile };
}

export type MuteCache = ReturnType<typeof createMuteCache>;
