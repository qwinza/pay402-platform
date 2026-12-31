import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { allowLocalUpstream, getDefaultNetwork } from "@/lib/config";
import { assertCsrf } from "@/lib/csrf";
import { insertAuditEvent, queryDashboard } from "@/lib/db";
import { apiError, isPgErrorCode, readJsonBody } from "@/lib/http";
import { type PaidRouteDbRow, serializeRoute } from "@/lib/serializers";
import { validateRouteCreateInput } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  try {
    const res = await queryDashboard<PaidRouteDbRow>(
      `
      SELECT
        id, account_id, slug, protocol, upstream_url, http_method,
        path_pattern, mcp_tool_name, price_micro_usdc::text AS price_micro_usdc,
        platform_fee_bps, network, is_active, created_at, updated_at
      FROM paid_routes
      WHERE account_id = $1
      ORDER BY created_at DESC
      `,
      [auth.session.accountId],
    );
    return NextResponse.json({ routes: res.rows.map(serializeRoute) });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to load routes");
  }
}

export async function POST(request: Request) {
  const csrfError = assertCsrf(request);
  if (csrfError) return csrfError;

  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const validated = validateRouteCreateInput(
    parsed.data,
    allowLocalUpstream(),
    getDefaultNetwork(),
  );
  if (!validated.ok) {
    return apiError(400, "VALIDATION_ERROR", validated.error);
  }
  const input = validated.value;

  try {
    const res = await queryDashboard<PaidRouteDbRow>(
      `
      INSERT INTO paid_routes (
        account_id, slug, protocol, upstream_url, http_method,
        path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps,
        network, is_active
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8::bigint, $9,
        $10, $11
      )
      RETURNING
        id, account_id, slug, protocol, upstream_url, http_method,
        path_pattern, mcp_tool_name, price_micro_usdc::text AS price_micro_usdc,
        platform_fee_bps, network, is_active, created_at, updated_at
      `,
      [
        auth.session.accountId,
        input.slug,
        input.protocol,
        input.upstream_url,
        input.http_method,
        input.path_pattern,
        input.mcp_tool_name,
        input.price_micro_usdc.toString(),
        input.platform_fee_bps,
        input.network,
        input.is_active,
      ],
    );
    const created = res.rows[0];
    if (!created) {
      return apiError(500, "INTERNAL_ERROR", "route creation returned no row");
    }

    await insertAuditEvent({
      accountId: auth.session.accountId,
      actorType: "dashboard_user",
      eventType: "route_created",
      metadata: {
        route_id: created.id,
        slug: created.slug,
        protocol: created.protocol,
        price_micro_usdc: String(created.price_micro_usdc),
        platform_fee_bps: created.platform_fee_bps,
      },
    });

    return NextResponse.json({ route: serializeRoute(created) }, { status: 201 });
  } catch (err) {
    if (isPgErrorCode(err, "23505")) {
      return apiError(409, "SLUG_ALREADY_EXISTS", "a route with this slug already exists");
    }
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to create route");
  }
}

