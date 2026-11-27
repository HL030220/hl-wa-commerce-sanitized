import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";

export interface SendLock {
  acquire(businessKey: string, ttlMs: number): Promise<string | null>;
  release(businessKey: string, token: string): Promise<void>;
}

const releaseIfOwned = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
  end
  return 0
`;

export function createQueueRedis(value: string) {
  const url = URL.parse(value);
  if (!url || !["redis:", "rediss:"].includes(url.protocol)) throw new Error("Invalid WA_REDIS_URL");
  return new Redis(value, {
    connectTimeout: 2_000,
    commandTimeout: 2_000,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false,
  });
}

export function createSendLock(redis: Pick<Redis, "set" | "eval">): SendLock {
  const key = (businessKey: string) => `wa:send:lock:${businessKey}`;
  return {
    async acquire(businessKey, ttlMs) {
      const token = randomUUID();
      return await redis.set(key(businessKey), token, "PX", ttlMs, "NX") === "OK" ? token : null;
    },
    async release(businessKey, token) {
      await redis.eval(releaseIfOwned, 1, key(businessKey), token);
    },
  };
}
