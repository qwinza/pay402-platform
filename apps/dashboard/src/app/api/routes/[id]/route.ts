import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { allowLocalUpstream } from "@/lib/config";
import { assertCsrf } from "@/lib/csrf";
import { insertAuditEvent, queryDashboard } from "@/lib/db";
import { apiError, readJsonBody } from "@/lib/http";
import { type PaidRouteDbRow, serializeRoute } from "@/lib/serializers";
import {
  isValidUuid,
  validateFeeBps,
  validateRoutePriceInput,
  validateUpstreamUrl,
} from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return apiError(404, "NOT_FOUND", "route not found");
  }

  try {
    const res = await queryDashboard<PaidRouteDbRow>(
      `
      SELECT
        id, account_id, slug, protocol, upstream_url, http_method,
        path_pattern, mcp_tool_name, price_micro_usdc::text AS price_micro_usdc,
        platform_fee_bps, network, is_active, created_at, updated_at
      FROM paid_routes
      WHERE id = $1 AND account_id = $2
      LIMIT 1
      `,
      [id, auth.session.accountId],
    );
    const row = res.rows[0];
    if (!row) {
      return apiError(404, "NOT_FOUND", "route not found");
    }
    return NextResponse.json({ route: serializeRoute(row) });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to load route");
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const csrfError = assertCsrf(request);
  if (csrfError) return csrfError;

  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return apiError(404, "NOT_FOUND", "route not found");
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  if (!parsed.data || typeof parsed.data !== "object") {
    return apiError(400, "VALIDATION_ERROR", "request body must be a JSON object");
  }
  const body = parsed.data as Record<string, unknown>;

  let existing: PaidRouteDbRow | undefined;
  try {
    const res = await queryDashboard<PaidRouteDbRow>(
      `
      SELECT
        id, account_id, slug, protocol, upstream_url, http_method,
        path_pattern, mcp_tool_name, price_micro_usdc::text AS price_micro_usdc,
        platform_fee_bps, network, is_active, created_at, updated_at
      FROM paid_routes
      WHERE id = $1 AND account_id = $2
      LIMIT 1
      `,
      [id, auth.session.accountId],
    );
    existing = res.rows[0];
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to load route");
  }

  if (!existing) {
    return apiError(404, "NOT_FOUND", "route not found");
  }

  let upstreamUrl = existing.upstream_url;
  if (body.upstream_url !== undefined) {
    const validated = validateUpstreamUrl(body.upstream_url, allowLocalUpstream());
    if (!validated.ok) return apiError(400, "VALIDATION_ERROR", validated.error);
    upstreamUrl = validated.value;
  }

  let priceMicroStr = String(existing.price_micro_usdc);
  if (body.price_usd !== undefined || body.price_micro_usdc !== undefined) {
    const validated = validateRoutePriceInput(body);
    if (!validated.ok) return apiError(400, "VALIDATION_ERROR", validated.error);
    priceMicroStr = validated.value.toString();
  }

  let feeBps = existing.platform_fee_bps;
  if (body.platform_fee_bps !== undefined) {
    const validated = validateFeeBps(body.platform_fee_bps);
    if (!validated.ok) return apiError(400, "VALIDATION_ERROR", validated.error);
    feeBps = validated.value;
  }

  let isActive = existing.is_active;
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== "boolean") {
      return apiError(400, "VALIDATION_ERROR", "is_active must be a boolean");
    }
    isActive = body.is_active;
  }

  let httpMethod = existing.http_method;
  if (body.http_method !== undefined && existing.protocol === "rest") {
    if (typeof body.http_method !== "string") {
      return apiError(400, "VALIDATION_ERROR", "http_method must be a string");
    }
    const upper = body.http_method.trim().toUpperCase();
    if (!ALLOWED_HTTP_METHODS.has(upper)) {
      return apiError(400, "VALIDATION_ERROR", "http_method is invalid");
    }
    httpMethod = upper;
  }

  let pathPattern = existing.path_pattern;
  if (body.path_pattern !== undefined && existing.protocol === "rest") {
    if (typeof body.path_pattern !== "string" || body.path_pattern.trim() === "") {
      return apiError(400, "VALIDATION_ERROR", "path_pattern must be a non-empty string");
    }
    pathPattern = body.path_pattern.trim();
  }

  let mcpToolName = existing.mcp_tool_name;
  if (body.mcp_tool_name !== undefined && existing.protocol === "mcp") {
    if (typeof body.mcp_tool_name !== "string" || body.mcp_tool_name.trim() === "") {
      return apiError(400, "VALIDATION_ERROR", "mcp_tool_name must be a non-empty string");
    }
    mcpToolName = body.mcp_tool_name.trim();
  }

  try {
    const updatedRes = await queryDashboard<PaidRouteDbRow>(
      `
      UPDATE paid_routes
      SET
        upstream_url = $1,
        http_method = $2,
        path_pattern = $3,
        mcp_tool_name = $4,
        price_micro_usdc = $5::bigint,
        platform_fee_bps = $6,
        is_active = $7,
        updated_at = NOW()
      WHERE id = $8 AND account_id = $9
      RETURNING
        id, account_id, slug, protocol, upstream_url, http_method,
        path_pattern, mcp_tool_name, price_micro_usdc::text AS price_micro_usdc,
        platform_fee_bps, network, is_active, created_at, updated_at
      `,
      [
        upstreamUrl,
        httpMethod,
        pathPattern,
        mcpToolName,
        priceMicroStr,
        feeBps,
        isActive,
        id,
        auth.session.accountId,
      ],
    );
    const updated = updatedRes.rows[0];
    if (!updated) {
      return apiError(404, "NOT_FOUND", "route not found");
    }

    await insertAuditEvent({
      accountId: auth.session.accountId,
      actorType: "dashboard_user",
      eventType: "route_updated",
      metadata: {
        route_id: updated.id,
        slug: updated.slug,
        price_micro_usdc: String(updated.price_micro_usdc),
        platform_fee_bps: updated.platform_fee_bps,
        is_active: updated.is_active,
      },
    });

    return NextResponse.json({ route: serializeRoute(updated) });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to update route");
  }
}

