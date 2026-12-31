/**
 * Control Plane environment configuration.
 * Strictly isolated from any signing credentials or relayer keys.
 */

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return fallback;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getDatabaseUrl(): string {
  return (
    process.env.DATABASE_URL?.trim() ||
    "postgres://pay402:pay402_dev_password@127.0.0.1:5432/pay402_dev"
  );
}

export function getRedisUrl(): string {
  return process.env.REDIS_URL?.trim() || "redis://127.0.0.1:6379";
}

export function getGatewayPublicUrl(): string {
  const raw = process.env.PAY402_GATEWAY_PUBLIC_URL?.trim() || "http://127.0.0.1:8080";
  return raw.replace(/\/+$/, "");
}

export function getDefaultNetwork(): string {
  return process.env.PAY402_DEFAULT_NETWORK?.trim() || "base-sepolia";
}

export function allowLocalUpstream(): boolean {
  return parseBooleanEnv(process.env.PAY402_ALLOW_LOCAL_UPSTREAM, false);
}

export function isCookieSecure(): boolean {
  return parseBooleanEnv(
    process.env.PAY402_COOKIE_SECURE,
    process.env.NODE_ENV === "production",
  );
}

export function getLoginRateLimitPerMin(): number {
  return parsePositiveIntEnv(process.env.PAY402_AUTH_LOGIN_MAX_PER_MIN, 5);
}

export function getRegisterRateLimitPerMin(): number {
  return parsePositiveIntEnv(process.env.PAY402_AUTH_REGISTER_MAX_PER_MIN, 10);
}

