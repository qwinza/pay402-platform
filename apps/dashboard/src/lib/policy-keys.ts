import { createHash, randomBytes } from "node:crypto";

export const POLICY_KEY_PREFIX = "agp_live_";

/**
 * Computes lowercase 64-char SHA-256 hex digest matching
 * `services/proxy/src/firewall.rs::sha256_policy_key`.
 * Callers must never log rawKey.
 */
export function hashPolicyApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

/**
 * Generates a new one-time-reveal agent policy key (`agp_live_<64_hex>`)
 * along with its SHA-256 hash for PostgreSQL storage.
 */
export function generatePolicyApiKey(): { rawKey: string; keyHash: string } {
  const rawKey = `${POLICY_KEY_PREFIX}${randomBytes(32).toString("hex")}`;
  const keyHash = hashPolicyApiKey(rawKey);
  return { rawKey, keyHash };
}

