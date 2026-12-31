import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { queryDashboard } from "@/lib/db";
import { apiError } from "@/lib/http";
import { formatMicroUsdcToUsd } from "@/lib/money";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_STATUSES = new Set([
  "challenged",
  "reserved",
  "aborted_upstream_fail",
  "settling",
  "settled",
  "settle_failed_retrying",
  "manual_review",
  "blocked_firewall",
]);

interface LedgerRow {
  id: string;
  request_id: string;
  route_id: string;
  route_slug: string | null;
  policy_id: string | null;
  policy_name: string | null;
  payer_wallet: string | null;
  payee_wallet: string | null;
  network: string;
  amount_micro_usdc: string;
  fee_micro_usdc: string;
  tx_hash: string | null;
  latest_status: string;
  initial_status: string;
  latest_attempt_number: number | null;
  latest_error_code: string | null;
  gas_used: string | null;
  block_reason: string | null;
  upstream_status: number | null;
  latency_ms: number | null;
  created_at: Date;
  updated_at: Date;
}

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  const url = new URL(request.url);
  const statusParam = url.searchParams.get("status")?.trim() ?? "";
  if (statusParam && !ALLOWED_STATUSES.has(statusParam)) {
    return apiError(400, "VALIDATION_ERROR", "invalid ledger status filter");
  }

  const limitRaw = url.searchParams.get("limit")?.trim() ?? "50";
  const offsetRaw = url.searchParams.get("offset")?.trim() ?? "0";
  if (!/^\d+$/.test(limitRaw) || !/^\d+$/.test(offsetRaw)) {
    return apiError(400, "VALIDATION_ERROR", "limit and offset must be non-negative integers");
  }
  const limit = Math.max(1, Math.min(200, Number.parseInt(limitRaw, 10)));
  const offset = Math.max(0, Number.parseInt(offsetRaw, 10));

  try {
    const params: unknown[] = [auth.session.accountId];
    let statusClause = "";
    if (statusParam) {
      params.push(statusParam);
      statusClause = `AND v.latest_status = $${params.length}`;
    }
    params.push(limit, offset);
    const limitIdx = params.length - 1;
    const offsetIdx = params.length;

    const res = await queryDashboard<LedgerRow>(
      `
      SELECT
        v.id,
        v.request_id,
        v.route_id,
        r.slug AS route_slug,
        v.policy_id,
        p.name AS policy_name,
        v.payer_wallet,
        v.payee_wallet,
        v.network,
        v.amount_micro_usdc::text AS amount_micro_usdc,
        v.fee_micro_usdc::text AS fee_micro_usdc,
        v.tx_hash,
        v.latest_status,
        v.initial_status,
        v.latest_attempt_number,
        v.latest_error_code,
        v.gas_used::text AS gas_used,
        v.block_reason,
        v.upstream_status,
        v.latency_ms,
        v.created_at,
        v.updated_at
      FROM v_payment_ledger_latest v
      LEFT JOIN paid_routes r ON r.id = v.route_id
      LEFT JOIN agent_policies p ON p.id = v.policy_id
      WHERE (r.account_id = $1 OR p.account_id = $1)
      ${statusClause}
      ORDER BY v.created_at DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
      `,
      params,
    );

    return NextResponse.json({
      limit,
      offset,
      entries: res.rows.map((row) => ({
        id: row.id,
        request_id: row.request_id,
        route_id: row.route_id,
        route_slug: row.route_slug,
        policy_id: row.policy_id,
        policy_name: row.policy_name,
        payer_wallet: row.payer_wallet,
        payee_wallet: row.payee_wallet,
        network: row.network,
        amount_micro_usdc: String(row.amount_micro_usdc),
        amount_usd: formatMicroUsdcToUsd(String(row.amount_micro_usdc), 2),
        fee_micro_usdc: String(row.fee_micro_usdc),
        fee_usd: formatMicroUsdcToUsd(String(row.fee_micro_usdc), 2),
        tx_hash: row.tx_hash,
        latest_status: row.latest_status,
        initial_status: row.initial_status,
        latest_attempt_number: row.latest_attempt_number,
        latest_error_code: row.latest_error_code,
        gas_used: row.gas_used,
        block_reason: row.block_reason,
        upstream_status: row.upstream_status,
        latency_ms: row.latency_ms,
        created_at:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        updated_at:
          row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      })),
    });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to load payment ledger");
  }
}

