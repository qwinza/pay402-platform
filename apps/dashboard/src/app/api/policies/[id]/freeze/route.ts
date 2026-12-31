import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { assertCsrf } from "@/lib/csrf";
import { insertAuditEvent, queryDashboard } from "@/lib/db";
import { apiError, readJsonBody } from "@/lib/http";
import { getPoliciesLiveState, setPolicyFrozenInRedis } from "@/lib/redis";
import { type AgentPolicyDbRow, serializePolicy } from "@/lib/serializers";
import { isValidUuid } from "@/lib/validation";

export const runtime = "nodejs";

export async function POST(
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
  if (typeof body.frozen !== "boolean") {
    return apiError(400, "VALIDATION_ERROR", "frozen must be a boolean");
  }
  const frozen = body.frozen;

  let updated: AgentPolicyDbRow | undefined;
  try {
    const res = await queryDashboard<AgentPolicyDbRow>(
      `
      UPDATE agent_policies
      SET is_frozen = $1, updated_at = NOW()
      WHERE id = $2 AND account_id = $3
      RETURNING
        id, account_id, name, agent_wallet,
        max_per_call_micro::text AS max_per_call_micro,
        daily_limit_micro::text AS daily_limit_micro,
        max_rpm, loop_threshold_10s, allowed_route_slugs,
        is_frozen, created_at, updated_at
      `,
      [frozen, id, auth.session.accountId],
    );
    updated = res.rows[0];
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to update policy freeze state");
  }

  if (!updated) {
    return apiError(404, "NOT_FOUND", "policy not found");
  }

  // Fail-safe Redis sync: return 503 if instant kill-switch cannot be propagated to data plane.
  try {
    await setPolicyFrozenInRedis(updated.id, frozen);
  } catch {
    return apiError(
      503,
      "KILL_SWITCH_SYNC_FAILED",
      "database updated, but failed to sync instant kill-switch with Redis data plane",
    );
  }

  try {
    await insertAuditEvent({
      accountId: auth.session.accountId,
      actorType: "dashboard_user",
      eventType: frozen ? "policy_frozen" : "policy_unfrozen",
      metadata: {
        policy_id: updated.id,
        name: updated.name,
        frozen,
      },
    });
  } catch {
    // Freeze is already active in DB and Redis.
  }

  let liveState;
  try {
    const map = await getPoliciesLiveState([updated.id]);
    liveState = map.get(updated.id);
  } catch {
    liveState = { dailySpentMicro: 0n, redisFrozen: frozen };
  }

  return NextResponse.json({
    policy: serializePolicy(updated, liveState),
    redis_synced: true,
  });
}

