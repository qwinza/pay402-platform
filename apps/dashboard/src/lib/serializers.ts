import { getGatewayPublicUrl } from "./config";
import { computePercentClamped, formatMicroUsdcToUsd } from "./money";
import type { PolicyLiveRedisState } from "./redis";

export interface PaidRouteDbRow {
  id: string;
  account_id: string;
  slug: string;
  protocol: "rest" | "mcp";
  upstream_url: string;
  http_method: string | null;
  path_pattern: string | null;
  mcp_tool_name: string | null;
  price_micro_usdc: string;
  platform_fee_bps: number;
  network: string;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export function serializeRoute(row: PaidRouteDbRow) {
  const gatewayBase = getGatewayPublicUrl();
  const gatewayUrl =
    row.protocol === "mcp"
      ? `${gatewayBase}/mcp/${row.slug}`
      : `${gatewayBase}/p/${row.slug}`;

  return {
    id: row.id,
    slug: row.slug,
    protocol: row.protocol,
    upstream_url: row.upstream_url,
    http_method: row.http_method,
    path_pattern: row.path_pattern,
    mcp_tool_name: row.mcp_tool_name,
    price_micro_usdc: String(row.price_micro_usdc),
    price_usd: formatMicroUsdcToUsd(String(row.price_micro_usdc), 2),
    platform_fee_bps: row.platform_fee_bps,
    network: row.network,
    is_active: row.is_active,
    gateway_url: gatewayUrl,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

/**
 * Policy row strictly WITHOUT `policy_api_key_hash`.
 */
export interface AgentPolicyDbRow {
  id: string;
  account_id: string;
  name: string;
  agent_wallet: string;
  max_per_call_micro: string;
  daily_limit_micro: string;
  max_rpm: number;
  loop_threshold_10s: number;
  allowed_route_slugs: string[];
  is_frozen: boolean;
  created_at: Date;
  updated_at: Date;
}

export function serializePolicy(row: AgentPolicyDbRow, live?: PolicyLiveRedisState) {
  const dailyLimitMicro = BigInt(String(row.daily_limit_micro));
  const dailySpentMicro = live?.dailySpentMicro ?? 0n;
  const dailyRemainingMicro =
    dailyLimitMicro > dailySpentMicro ? dailyLimitMicro - dailySpentMicro : 0n;
  const redisFrozen = live?.redisFrozen ?? false;

  return {
    id: row.id,
    name: row.name,
    agent_wallet: row.agent_wallet,
    max_per_call_micro: String(row.max_per_call_micro),
    max_per_call_usd: formatMicroUsdcToUsd(String(row.max_per_call_micro), 2),
    daily_limit_micro: dailyLimitMicro.toString(),
    daily_limit_usd: formatMicroUsdcToUsd(dailyLimitMicro, 2),
    daily_spent_micro: dailySpentMicro.toString(),
    daily_spent_usd: formatMicroUsdcToUsd(dailySpentMicro, 2),
    daily_remaining_micro: dailyRemainingMicro.toString(),
    daily_remaining_usd: formatMicroUsdcToUsd(dailyRemainingMicro, 2),
    daily_utilization_pct: computePercentClamped(dailySpentMicro, dailyLimitMicro),
    max_rpm: row.max_rpm,
    loop_threshold_10s: row.loop_threshold_10s,
    allowed_route_slugs: row.allowed_route_slugs,
    is_frozen: row.is_frozen,
    redis_frozen: redisFrozen,
    effective_frozen: row.is_frozen || redisFrozen,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

