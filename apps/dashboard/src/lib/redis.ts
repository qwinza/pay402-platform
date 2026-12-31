import Redis from "ioredis";
import { getRedisUrl } from "./config";

const globalForRedis = globalThis as typeof globalThis & {
  __pay402Redis?: Redis;
};

export function getRedisClient(): Redis {
  if (!globalForRedis.__pay402Redis) {
    globalForRedis.__pay402Redis = new Redis(getRedisUrl(), {
      maxRetriesPerRequest: 2,
      connectTimeout: 3_000,
      commandTimeout: 3_000,
      enableReadyCheck: true,
    });
  }
  return globalForRedis.__pay402Redis;
}

/**
 * Formats UTC date matching `services/proxy/src/firewall.rs::utc_date_key` (`YYYY-MM-DD`).
 */
export function utcDateKey(now: Date = new Date()): string {
  const year = now.getUTCFullYear().toString().padStart(4, "0");
  const month = (now.getUTCMonth() + 1).toString().padStart(2, "0");
  const day = now.getUTCDate().toString().padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function frozenRedisKey(policyId: string): string {
  return `fw:frozen:${policyId}`;
}

export function dailyRedisKey(policyId: string, utcDate: string = utcDateKey()): string {
  return `fw:daily:${policyId}:${utcDate}`;
}

/**
 * Synchronizes the instant kill-switch state directly with Redis.
 * - `frozen === true`: `SET fw:frozen:{policy_id} "1"` without TTL (stays frozen until explicit unfreeze)
 * - `frozen === false`: `DEL fw:frozen:{policy_id}`
 */
export async function setPolicyFrozenInRedis(
  policyId: string,
  frozen: boolean,
): Promise<void> {
  const redis = getRedisClient();
  const key = frozenRedisKey(policyId);
  if (frozen) {
    await redis.set(key, "1");
  } else {
    await redis.del(key);
  }
}

export interface PolicyLiveRedisState {
  dailySpentMicro: bigint;
  redisFrozen: boolean;
}

/**
 * Fetches live daily spend and Redis kill-switch state in one batched `MGET`.
 */
export async function getPoliciesLiveState(
  policyIds: string[],
  utcDate: string = utcDateKey(),
): Promise<Map<string, PolicyLiveRedisState>> {
  const result = new Map<string, PolicyLiveRedisState>();
  if (policyIds.length === 0) {
    return result;
  }

  const keys: string[] = [];
  for (const id of policyIds) {
    keys.push(dailyRedisKey(id, utcDate), frozenRedisKey(id));
  }

  const redis = getRedisClient();
  const values = await redis.mget(...keys);

  for (let i = 0; i < policyIds.length; i += 1) {
    const id = policyIds[i];
    if (!id) {
      continue;
    }
    const rawDaily = values[i * 2];
    const rawFrozen = values[i * 2 + 1];

    let dailySpentMicro = 0n;
    if (typeof rawDaily === "string" && /^\d+$/.test(rawDaily.trim())) {
      dailySpentMicro = BigInt(rawDaily.trim());
    }
    result.set(id, {
      dailySpentMicro,
      redisFrozen: rawFrozen === "1",
    });
  }

  return result;
}

