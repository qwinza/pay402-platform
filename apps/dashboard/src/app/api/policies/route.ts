import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { assertCsrf } from "@/lib/csrf";
import { insertAuditEvent, queryDashboard } from "@/lib/db";
import { apiError, readJsonBody } from "@/lib/http";
import { generatePolicyApiKey } from "@/lib/policy-keys";
import { getPoliciesLiveState, utcDateKey } from "@/lib/redis";
import { type AgentPolicyDbRow, serializePolicy } from "@/lib/serializers";
import { validatePolicyCreateInput } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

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
      WHERE account_id = $1
      ORDER BY created_at DESC
      `,
      [auth.session.accountId],
    );

    const utcDate = utcDateKey();
    const ids = res.rows.map((row) => row.id);
    const liveMap = await getPoliciesLiveState(ids, utcDate);

    return NextResponse.json({
      utc_date: utcDate,
      policies: res.rows.map((row) => serializePolicy(row, liveMap.get(row.id))),
    });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to load agent policies");
  }
}

export async function POST(request: Request) {
  const csrfError = assertCsrf(request);
  if (csrfError) return csrfError;

  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const validated = validatePolicyCreateInput(parsed.data);
  if (!validated.ok) {
    return apiError(400, "VALIDATION_ERROR", validated.error);
  }
  const input = validated.value;
  const { rawKey, keyHash } = generatePolicyApiKey();

  try {
    const res = await queryDashboard<AgentPolicyDbRow>(
      `
      INSERT INTO agent_policies (
        account_id, name, agent_wallet, policy_api_key_hash,
        max_per_call_micro, daily_limit_micro, max_rpm,
        loop_threshold_10s, allowed_route_slugs, is_frozen
      ) VALUES (
        $1, $2, $3, $4,
        $5::bigint, $6::bigint, $7,
        $8, $9::text[], FALSE
      )
      RETURNING
        id, account_id, name, agent_wallet,
        max_per_call_micro::text AS max_per_call_micro,
        daily_limit_micro::text AS daily_limit_micro,
        max_rpm, loop_threshold_10s, allowed_route_slugs,
        is_frozen, created_at, updated_at
      `,
      [
        auth.session.accountId,
        input.name,
        input.agent_wallet,
        keyHash,
        input.max_per_call_micro.toString(),
        input.daily_limit_micro.toString(),
        input.max_rpm,
        input.loop_threshold_10s,
        input.allowed_route_slugs,
      ],
    );
    const created = res.rows[0];
    if (!created) {
      return apiError(500, "INTERNAL_ERROR", "policy creation returned no row");
    }

    await insertAuditEvent({
      accountId: auth.session.accountId,
      actorType: "dashboard_user",
      eventType: "policy_created",
      metadata: {
        policy_id: created.id,
        name: created.name,
        agent_wallet: created.agent_wallet,
        daily_limit_micro: String(created.daily_limit_micro),
        max_per_call_micro: String(created.max_per_call_micro),
      },
    });

    // One-time key reveal: rawKey is returned here and NEVER persisted or returned again.
    return NextResponse.json(
      {
        policy: serializePolicy(created),
        policy_api_key: rawKey,
      },
      { status: 201 },
    );
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to create agent policy");
  }
}

