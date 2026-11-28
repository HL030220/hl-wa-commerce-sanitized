import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Redis } from "ioredis";
import { constantTimeEqual, objectRecord } from "./providers/shared.ts";

export const operatorPermissions = ["notifications:read", "notifications:write", "handoffs:read", "handoffs:write"] as const;
type Permission = typeof operatorPermissions[number];
export type Operator = { id: string; token: string; passwordHash?: string; permissions: readonly Permission[] };
export type AdminRedis = Pick<Redis, "del" | "eval" | "get" | "getdel" | "set">;

const usernamePattern = /^[a-zA-Z0-9_.@-]{1,128}$/;
const passwordHashPattern = /^scrypt\$([a-f0-9]{32})\$([a-f0-9]{64})$/;
const sessionPattern = /^wa_session_[a-zA-Z0-9_-]{43}$/;
const challengePattern = /^wa_challenge_[a-zA-Z0-9_-]{43}$/;
const sessionSeconds = 8 * 60 * 60;
const challengeSeconds = 5 * 60;
const accountWindow = 10 * 60;
const dummyHash = "scrypt$" + randomBytes(16).toString("hex") + "$" + "0".repeat(64);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const sessionKey = (token: string) => "wa:admin:session:" + digest(token);
const challengeKey = (challenge: string) => "wa:admin:challenge:" + digest(challenge);

// 先限制全局尝试次数，再为用户名计数，避免随机用户名无限创建键。
const rateLimitScript = `
local function increment(key, seconds)
  local count = redis.call("INCR", key)
  if count == 1 then redis.call("EXPIRE", key, seconds) end
  return count
end
if increment(KEYS[1], 60) > 60 then return redis.call("TTL", KEYS[1]) + 1 end
if increment(KEYS[2], ARGV[1]) > 8 then return redis.call("TTL", KEYS[2]) + 1 end
return 0
`;

export function parseOperators(raw: string | undefined, internalTokens: readonly string[]): Operator[] {
  if (!raw?.trim()) return [];
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error("Invalid WA_ADMIN_OPERATORS_JSON"); }
  if (!Array.isArray(data)) throw new Error("Invalid WA_ADMIN_OPERATORS_JSON");
  const ids = new Set<string>();
  const tokens = new Set(internalTokens);
  const operators = data.map((entry: unknown): Operator => {
    const operator = objectRecord(entry);
    if (!operator || typeof operator.id !== "string" || !usernamePattern.test(operator.id) ||
      !Array.isArray(operator.permissions) || !operator.permissions.length ||
      operator.permissions.some(value => !operatorPermissions.some(permission => permission === value)) ||
      ids.has(operator.id)) throw new Error("Invalid WhatsApp operator configuration");
    const { id, token, passwordHash, permissions } = operator;
    if (typeof token !== "string" || token.length < 32 || !/^\S+$/.test(token) || tokens.has(token) ||
      (passwordHash !== undefined && (typeof passwordHash !== "string" || !passwordHashPattern.test(passwordHash)))) {
      throw new Error("Invalid WhatsApp operator credentials");
    }
    ids.add(id);
    tokens.add(token);
    return { id, token, passwordHash, permissions };
  });
  if (operators.some(operator => operator.passwordHash) && operators.some(operator => !operator.passwordHash)) {
    throw new Error("Every WhatsApp operator needs a password hash when two-step sign-in is enabled");
  }
  return operators;
}

function validPassword(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 1024;
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 ** 2 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashAdminPassword(password: string): Promise<string> {
  if (!validPassword(password) || [...password].length < 15) throw new Error("Use a password of at least 15 characters and at most 1024 UTF-8 bytes");
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return ["scrypt", salt.toString("hex"), key.toString("hex")].join("$");
}

async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const match = passwordHashPattern.exec(hash);
  if (!match) throw new Error("Invalid WhatsApp password hash");
  return timingSafeEqual(await derive(password, Buffer.from(match[1], "hex")), Buffer.from(match[2], "hex"));
}

export function createOperatorAuth(operators: readonly Operator[], redis?: AdminRedis) {
  const accounts = new Map(operators.filter(operator => operator.passwordHash).map(operator => [operator.id, operator]));
  if (accounts.size && !redis) throw new Error("WhatsApp two-step sign-in requires Redis");
  const sessionRedis = accounts.size ? redis : undefined;
  const credentialVersion = (operator: Operator) => operator.id + ":" + digest(operator.passwordHash + ":" + operator.token);
  function resolveOperator(value: string | null) {
    if (!value) return;
    const operator = accounts.get(value.split(":", 1)[0]);
    if (operator && value === credentialVersion(operator)) return operator;
  }
  return {
    passwordEnabled: Boolean(sessionRedis),
    async authenticate(token: string) {
      if (!token) return;
      if (!sessionRedis) return operators.find(operator => constantTimeEqual(token, operator.token));
      if (sessionPattern.test(token)) return resolveOperator(await sessionRedis.get(sessionKey(token)));
    },
    async login(username: unknown, password: unknown) {
      if (!sessionRedis) return { status: 404, body: { error: "Not found" } };
      if (typeof username !== "string" || !usernamePattern.test(username) || !validPassword(password)) {
        return { status: 400, body: { error: "Enter a valid username and password" } };
      }
      const retryAfter = Number(await sessionRedis.eval(rateLimitScript, 2,
        "wa:admin:{login}:global", "wa:admin:{login}:" + digest(username), accountWindow));
      if (retryAfter > 0) return { status: 429, body: { error: "Too many sign-in attempts. Try again later" }, retryAfter };
      const operator = accounts.get(username);
      const valid = await verifyPassword(password, operator?.passwordHash ?? dummyHash);
      if (!valid || !operator) return { status: 401, body: { error: "Invalid username or password" } };
      const challenge = "wa_challenge_" + randomBytes(32).toString("base64url");
      if (await sessionRedis.set(challengeKey(challenge), credentialVersion(operator), "EX", challengeSeconds, "NX") !== "OK") {
        throw new Error("Unable to create WhatsApp sign-in challenge");
      }
      return { status: 200, body: { challenge } };
    },
    async verifyToken(challenge: unknown, enteredToken: unknown) {
      if (!sessionRedis) return { status: 404, body: { error: "Not found" } };
      if (typeof challenge !== "string" || !challengePattern.test(challenge) || typeof enteredToken !== "string" || !enteredToken) {
        return { status: 400, body: { error: "Enter an operator token after verifying your account" } };
      }
      // 原子消费挑战，避免重放或并发兑换。输错令牌时须重新验证账号和密码。
      const operator = resolveOperator(await sessionRedis.getdel(challengeKey(challenge)));
      if (!operator || !constantTimeEqual(enteredToken, operator.token)) {
        return { status: 401, body: { error: "Invalid operator token or expired sign-in. Sign in again" } };
      }
      const token = "wa_session_" + randomBytes(32).toString("base64url");
      if (await sessionRedis.set(sessionKey(token), credentialVersion(operator), "EX", sessionSeconds, "NX") !== "OK") {
        throw new Error("Unable to create WhatsApp operator session");
      }
      return { status: 200, body: { token } };
    },
    async logout(token: string) {
      if (!sessionRedis) return { status: 404, body: { error: "Not found" } };
      if (sessionPattern.test(token)) await sessionRedis.del(sessionKey(token));
      return { status: 200, body: { signedOut: true } };
    },
  };
}

if (import.meta.main) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1026) throw new Error("Password exceeds the input limit");
    chunks.push(chunk);
  }
  const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  console.log(await hashAdminPassword(password));
}
