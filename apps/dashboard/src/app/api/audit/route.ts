import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { queryDashboard } from "@/lib/db";
import { apiError } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface AuditRow {
  id: string;
  account_id: string | null;
  actor_type: string;
  event_type: string;
  metadata: Record<string, unknown>;
  created_at: Date;
}

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  const url = new URL(request.url);
  const limitRaw = url.searchParams.get("limit")?.trim() ?? "50";
  const offsetRaw = url.searchParams.get("offset")?.trim() ?? "0";
  if (!/^\d+$/.test(limitRaw) || !/^\d+$/.test(offsetRaw)) {
    return apiError(400, "VALIDATION_ERROR", "limit and offset must be non-negative integers");
  }
  const limit = Math.max(1, Math.min(200, Number.parseInt(limitRaw, 10)));
  const offset = Math.max(0, Number.parseInt(offsetRaw, 10));

  try {
    const res = await queryDashboard<AuditRow>(
      `
      SELECT
        ae.id,
        ae.account_id,
        ae.actor_type,
        ae.event_type,
        ae.metadata,
        ae.created_at
      FROM audit_events ae
      WHERE ae.account_id = $1
         OR (ae.metadata->>'policy_id') IN (
           SELECT id::text FROM agent_policies WHERE account_id = $1
         )
      ORDER BY ae.created_at DESC
      LIMIT $2 OFFSET $3
      `,
      [auth.session.accountId, limit, offset],
    );

    return NextResponse.json({
      limit,
      offset,
      events: res.rows.map((row) => ({
        id: row.id,
        account_id: row.account_id,
        actor_type: row.actor_type,
        event_type: row.event_type,
        metadata: row.metadata,
        created_at:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      })),
    });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to load audit trail");
  }
}

