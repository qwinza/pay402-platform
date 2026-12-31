import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { assertCsrf } from "@/lib/csrf";
import { insertAuditEvent, queryDashboard } from "@/lib/db";
import { apiError, readJsonBody } from "@/lib/http";
import { getPoliciesLiveState, utcDateKey } from "@/lib/redis";
import { type AgentPolicyDbRow, serializePolicy } from "@/lib/serializers";
import {
  isValidUuid,
  validateAllowedRouteSlugs,
  validatePolicyMicroField,
  validatePositiveInt,
} from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return apiError(404, "NOT_FOUND", "policy not found");
  }

  try {
    const res = await queryDashboard<AgentPolicyDbRow>(
      `
      SELECT
        id, account_id, name, agent_wallet,
        max_per_call_micro::text AS max_per_call_micro,
        daily_limit_micro::text AS daily_limit_micro,
        max_rpm, loop_threshold_10s, allowed_route_slugs,
        is_frozen, created_at, updated_at
      FROM agent_policies
      WHERE id = $1 AND account_id = $2
      LIMIT 1
      `,
      [id, auth.session.accountId],
    );
    const row = res.rows[0];
    if (!row) {
      return apiError(404, "NOT_FOUND", "policy not found");
    }
    const utcDate = utcDateKey();
    const liveMap = await getPoliciesLiveState([row.id], utcDate);
    return NextResponse.json({
      utc_date: utcDate,
      policy: serializePolicy(row, liveMap.get(row.id)),
    });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to load policy");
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
    return apiError(404, "NOT_FOUND", "policy not found");
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  if (!parsed.data || typeof parsed.data !== "object") {
    return apiError(400, "VALIDATION_ERROR", "request body must be a JSON object");
  }
  const body = parsed.data as Record<string, unknown>;

  let existing: AgentPolicyDbRow | undefined;
  try {
    const res = await queryDashboard<AgentPolicyDbRow>(
      `
      SELECT
        id, account_id, name, agent_wallet,
        max_per_call_micro::text AS max_per_call_micro,
        daily_limit_micro::text AS daily_limit_micro,
        max_rpm, loop_threshold_10s, allowed_route_slugs,
        is_frozen, created_at, updated_at
      FROM agent_policies
      WHERE id = $1 AND account_id = $2
      LIMIT 1
      `,
      [id, auth.session.accountId],
    );
    existing = res.rows[0];
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to load policy");
  }

  if (!existing) {
    return apiError(404, "NOT_FOUND", "policy not found");
  }

  let name = existing.name;
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || body.name.trim().length < 2 || body.name.trim().length > 80) {
      return apiError(400, "VALIDATION_ERROR", "name must be between 2 and 80 characters");
    }
    name = body.name.trim();
  }

  let maxPerCallMicro = BigInt(existing.max_per_call_micro);
  if (body.max_per_call_usd !== undefined || body.max_per_call_micro !== undefined) {
    const validated = validatePolicyMicroField(
      body.max_per_call_usd,
      body.max_per_call_micro,
      "max_per_call",
    );
    if (!validated.ok) return apiError(400, "VALIDATION_ERROR", validated.error);
    maxPerCallMicro = validated.value;
  }

  let dailyLimitMicro = BigInt(existing.daily_limit_micro);
  if (body.daily_limit_usd !== undefined || body.daily_limit_micro !== undefined) {
    const validated = validatePolicyMicroField(
      body.daily_limit_usd,
      body.daily_limit_micro,
      "daily_limit",
    );
    if (!validated.ok) return apiError(400, "VALIDATION_ERROR", validated.error);
    dailyLimitMicro = validated.value;
  }

  if (dailyLimitMicro < maxPerCallMicro) {
    return apiError(
      400,
      "VALIDATION_ERROR",
      "daily_limit_micro must be greater than or equal to max_per_call_micro",
    );
  }

  let maxRpm = existing.max_rpm;
  if (body.max_rpm !== undefined) {
    const validated = validatePositiveInt(body.max_rpm, "max_rpm", 10_000);
    if (!validated.ok) return apiError(400, "VALIDATION_ERROR", validated.error);
    maxRpm = validated.value;
  }

  let loopThreshold = existing.loop_threshold_10s;
  if (body.loop_threshold_10s !== undefined) {
    const validated = validatePositiveInt(body.loop_threshold_10s, "loop_threshold_10s", 1_000);
    if (!validated.ok) return apiError(400, "VALIDATION_ERROR", validated.error);
    loopThreshold = validated.value;
  }

  let allowedRouteSlugs = existing.allowed_route_slugs;
  if (body.allowed_route_slugs !== undefined) {
    const validated = validateAllowedRouteSlugs(body.allowed_route_slugs);
    if (!validated.ok) return apiError(400, "VALIDATION_ERROR", validated.error);
    allowedRouteSlugs = validated.value;
  }

  try {
    const updatedRes = await queryDashboard<AgentPolicyDbRow>(
      `
      UPDATE agent_policies
      SET
        name = $1,
        max_per_call_micro = $2::bigint,
        daily_limit_micro = $3::bigint,
        max_rpm = $4,
        loop_threshold_10s = $5,
        allowed_route_slugs = $6::text[],
        updated_at = NOW()
      WHERE id = $7 AND account_id = $8
      RETURNING
        id, account_id, name, agent_wallet,
        max_per_call_micro::text AS max_per_call_micro,
        daily_limit_micro::text AS daily_limit_micro,
        max_rpm, loop_threshold_10s, allowed_route_slugs,
        is_frozen, created_at, updated_at
      `,
      [
        name,
        maxPerCallMicro.toString(),
        dailyLimitMicro.toString(),
        maxRpm,
        loopThreshold,
        allowedRouteSlugs,
        id,
        auth.session.accountId,
      ],
    );
    const updated = updatedRes.rows[0];
    if (!updated) {
      return apiError(404, "NOT_FOUND", "policy not found");
    }

    await insertAuditEvent({
      accountId: auth.session.accountId,
      actorType: "dashboard_user",
      eventType: "policy_updated",
      metadata: {
        policy_id: updated.id,
        name: updated.name,
        daily_limit_micro: String(updated.daily_limit_micro),
        max_per_call_micro: String(updated.max_per_call_micro),
        max_rpm: updated.max_rpm,
        loop_threshold_10s: updated.loop_threshold_10s,
      },
    });

    const liveMap = await getPoliciesLiveState([updated.id]);
    return NextResponse.json({ policy: serializePolicy(updated, liveMap.get(updated.id)) });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to update policy");
  }
}

