import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { queryDashboard } from "@/lib/db";
import { apiError } from "@/lib/http";
import { formatMicroUsdcToUsd } from "@/lib/money";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface OverviewAggRow {
  gross_volume_micro: string;
  platform_fee_micro: string;
  settled_count: string;
  blocked_count: string;
}

interface CountRow {
  active_routes: string;
  total_routes: string;
}

interface PolicyCountRow {
  active_policies: string;
  frozen_policies: string;
}

interface RecentLedgerRow {
  id: string;
  request_id: string;
  route_slug: string | null;
  policy_name: string | null;
  amount_micro_usdc: string;
  fee_micro_usdc: string;
  latest_status: string;
  tx_hash: string | null;
  block_reason: string | null;
  latency_ms: number | null;
  created_at: Date;
}

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  const accountId = auth.session.accountId;

  try {
    const [aggRes, routeCountRes, policyCountRes, recentRes] = await Promise.all([
      queryDashboard<OverviewAggRow>(
        `
        SELECT
          COALESCE(SUM(CASE WHEN v.latest_status = 'settled' THEN v.amount_micro_usdc ELSE 0 END), 0)::text AS gross_volume_micro,
          COALESCE(SUM(CASE WHEN v.latest_status = 'settled' THEN v.fee_micro_usdc ELSE 0 END), 0)::text AS platform_fee_micro,
          COUNT(*) FILTER (WHERE v.latest_status = 'settled')::text AS settled_count,
          COUNT(*) FILTER (WHERE v.latest_status = 'blocked_firewall')::text AS blocked_count
        FROM v_payment_ledger_latest v
        LEFT JOIN paid_routes r ON r.id = v.route_id
        LEFT JOIN agent_policies p ON p.id = v.policy_id
        WHERE r.account_id = $1 OR p.account_id = $1
        `,
        [accountId],
      ),
      queryDashboard<CountRow>(
        `
        SELECT
          COUNT(*) FILTER (WHERE is_active = TRUE)::text AS active_routes,
          COUNT(*)::text AS total_routes
        FROM paid_routes
        WHERE account_id = $1
        `,
        [accountId],
      ),
      queryDashboard<PolicyCountRow>(
        `
        SELECT
          COUNT(*) FILTER (WHERE is_frozen = FALSE)::text AS active_policies,
          COUNT(*) FILTER (WHERE is_frozen = TRUE)::text AS frozen_policies
        FROM agent_policies
        WHERE account_id = $1
        `,
        [accountId],
      ),
      queryDashboard<RecentLedgerRow>(
        `
        SELECT
          v.id,
          v.request_id,
          r.slug AS route_slug,
          p.name AS policy_name,
          v.amount_micro_usdc::text AS amount_micro_usdc,
          v.fee_micro_usdc::text AS fee_micro_usdc,
          v.latest_status,
          v.tx_hash,
          v.block_reason,
          v.latency_ms,
          v.created_at
        FROM v_payment_ledger_latest v
        LEFT JOIN paid_routes r ON r.id = v.route_id
        LEFT JOIN agent_policies p ON p.id = v.policy_id
        WHERE r.account_id = $1 OR p.account_id = $1
        ORDER BY v.created_at DESC
        LIMIT 8
        `,
        [accountId],
      ),
    ]);

    const agg = aggRes.rows[0];
    const rc = routeCountRes.rows[0];
    const pc = policyCountRes.rows[0];

    const grossMicro = BigInt(agg?.gross_volume_micro ?? "0");
    const feeMicro = BigInt(agg?.platform_fee_micro ?? "0");
    const providerRevenueMicro = grossMicro - feeMicro;

    return NextResponse.json({
      kpis: {
        gross_volume_micro: grossMicro.toString(),
        gross_volume_usd: formatMicroUsdcToUsd(grossMicro, 2),
        platform_fee_micro: feeMicro.toString(),
        platform_fee_usd: formatMicroUsdcToUsd(feeMicro, 2),
        provider_revenue_micro: providerRevenueMicro.toString(),
        provider_revenue_usd: formatMicroUsdcToUsd(providerRevenueMicro, 2),
        settled_count: Number.parseInt(agg?.settled_count ?? "0", 10),
        blocked_count: Number.parseInt(agg?.blocked_count ?? "0", 10),
        active_routes: Number.parseInt(rc?.active_routes ?? "0", 10),
        total_routes: Number.parseInt(rc?.total_routes ?? "0", 10),
        active_policies: Number.parseInt(pc?.active_policies ?? "0", 10),
        frozen_policies: Number.parseInt(pc?.frozen_policies ?? "0", 10),
      },
      recent_ledger: recentRes.rows.map((row) => ({
        id: row.id,
        request_id: row.request_id,
        route_slug: row.route_slug,
        policy_name: row.policy_name,
        amount_micro_usdc: String(row.amount_micro_usdc),
        amount_usd: formatMicroUsdcToUsd(String(row.amount_micro_usdc), 2),
        fee_micro_usdc: String(row.fee_micro_usdc),
        fee_usd: formatMicroUsdcToUsd(String(row.fee_micro_usdc), 2),
        latest_status: row.latest_status,
        tx_hash: row.tx_hash,
        block_reason: row.block_reason,
        latency_ms: row.latency_ms,
        created_at:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      })),
    });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to load overview metrics");
  }
}

