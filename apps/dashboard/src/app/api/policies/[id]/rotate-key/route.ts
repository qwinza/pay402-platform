import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { assertCsrf } from "@/lib/csrf";
import { insertAuditEvent, queryDashboard } from "@/lib/db";
import { apiError } from "@/lib/http";
import { generatePolicyApiKey } from "@/lib/policy-keys";
import { getPoliciesLiveState } from "@/lib/redis";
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

  const { rawKey, keyHash } = generatePolicyApiKey();

  try {
    const res = await queryDashboard<AgentPolicyDbRow>(
      `
      UPDATE agent_policies
      SET policy_api_key_hash = $1, updated_at = NOW()
      WHERE id = $2 AND account_id = $3
      RETURNING
        id, account_id, name, agent_wallet,
        max_per_call_micro::text AS max_per_call_micro,
        daily_limit_micro::text AS daily_limit_micro,
        max_rpm, loop_threshold_10s, allowed_route_slugs,
        is_frozen, created_at, updated_at
      `,
      [keyHash, id, auth.session.accountId],
    );
    const updated = res.rows[0];
    if (!updated) {
      return apiError(404, "NOT_FOUND", "policy not found");
    }

    await insertAuditEvent({
      accountId: auth.session.accountId,
      actorType: "dashboard_user",
      eventType: "policy_key_rotated",
      metadata: {
        policy_id: updated.id,
        name: updated.name,
      },
    });

    const liveMap = await getPoliciesLiveState([updated.id]);
    // One-time reveal: rawKey is returned once and never stored or logged.
    return NextResponse.json({
      policy: serializePolicy(updated, liveMap.get(updated.id)),
      policy_api_key: rawKey,
    });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to rotate policy key");
  }
}

