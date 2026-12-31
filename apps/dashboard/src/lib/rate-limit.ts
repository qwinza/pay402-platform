import { randomUUID } from "node:crypto";
import { getRedisClient } from "./redis";

/**
 * Atomic sliding-window rate limiter implemented in Redis Lua.
 * Single round-trip, zero GET-then-SET race conditions.
 */
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now_ms = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local max_requests = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now_ms - window_ms)
local count = redis.call('ZCARD', key)
if count >= max_requests then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    local retry_ms = window_ms
    if #oldest == 2 then
        retry_ms = math.max(1000, window_ms - (now_ms - tonumber(oldest[2])))
    end
    return { 0, 0, math.ceil(retry_ms / 1000) }
end

redis.call('ZADD', key, now_ms, member)
redis.call('PEXPIRE', key, window_ms + 5000)
return { 1, max_requests - count - 1, 0 }
`;

export interface RateLimitOptions {
  action: string;
  key: string;
  maxRequests: number;
  windowSecs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSecs: number;
}

export async function checkAuthRateLimit(
  options: RateLimitOptions,
): Promise<RateLimitResult> {
  const redis = getRedisClient();
  const redisKey = `rl:${options.action}:${options.key}`;
  const nowMs = Date.now();
  const windowMs = options.windowSecs * 1000;
  const member = `${nowMs}:${randomUUID()}`;

  const raw = (await redis.eval(
    SLIDING_WINDOW_LUA,
    1,
    redisKey,
    String(nowMs),
    String(windowMs),
    String(options.maxRequests),
    member,
  )) as [number | string, number | string, number | string];

  const allowed = Number(raw[0]) === 1;
  const remaining = Math.max(0, Number.parseInt(String(raw[1]), 10) || 0);
  const retryAfterSecs = Math.max(0, Number.parseInt(String(raw[2]), 10) || 0);

  return { allowed, remaining, retryAfterSecs };
}

export function extractClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) {
      return first;
    }
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) {
    return realIp;
  }
  return "local";
}

