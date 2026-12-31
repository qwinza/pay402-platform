import { NextResponse } from "next/server";
import { requireSession, verifyPassword } from "@/lib/auth";
import { assertCsrf } from "@/lib/csrf";
import { insertAuditEvent, queryDashboard } from "@/lib/db";
import { apiError, readJsonBody } from "@/lib/http";
import { validateEvmAddress } from "@/lib/validation";

export const runtime = "nodejs";

interface PasswordRow {
  password_hash: string | null;
  payout_wallet: string | null;
}

interface UpdatedAccountRow {
  id: string;
  email: string;
  payout_wallet: string | null;
  updated_at: Date;
}

export async function PATCH(request: Request) {
  const csrfError = assertCsrf(request);
  if (csrfError) return csrfError;

  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  if (!parsed.data || typeof parsed.data !== "object") {
    return apiError(400, "VALIDATION_ERROR", "request body must be a JSON object");
  }
  const body = parsed.data as Record<string, unknown>;

  const wallet = validateEvmAddress(body.payout_wallet, "payout_wallet");
  if (!wallet.ok) return apiError(400, "VALIDATION_ERROR", wallet.error);

  if (typeof body.current_password !== "string" || body.current_password.length === 0) {
    return apiError(400, "VALIDATION_ERROR", "current_password is required to update payout_wallet");
  }

  let existing: PasswordRow | undefined;
  try {
    const res = await queryDashboard<PasswordRow>(
      `SELECT password_hash, payout_wallet FROM accounts WHERE id = $1 LIMIT 1`,
      [auth.session.accountId],
    );
    existing = res.rows[0];
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "account store unavailable");
  }

  const passwordValid = await verifyPassword(body.current_password, existing?.password_hash ?? null);
  if (!passwordValid) {
    try {
      await insertAuditEvent({
        accountId: auth.session.accountId,
        actorType: "dashboard_user",
        eventType: "payout_wallet_update_denied",
        metadata: { reason: "INVALID_CURRENT_PASSWORD" },
      });
    } catch {
      // Preserve 401 response.
    }
    return apiError(401, "INVALID_CREDENTIALS", "current password is incorrect");
  }

  try {
    const updatedRes = await queryDashboard<UpdatedAccountRow>(
      `
      UPDATE accounts
      SET payout_wallet = $1, updated_at = NOW()
      WHERE id = $2
      RETURNING id, email, payout_wallet, updated_at
      `,
      [wallet.value, auth.session.accountId],
    );
    const updated = updatedRes.rows[0];
    if (!updated) {
      return apiError(404, "NOT_FOUND", "account not found");
    }

    await insertAuditEvent({
      accountId: auth.session.accountId,
      actorType: "dashboard_user",
      eventType: "payout_wallet_updated",
      metadata: {
        previous_payout_wallet: existing?.payout_wallet ?? null,
        new_payout_wallet: updated.payout_wallet,
      },
    });

    return NextResponse.json({
      account: {
        id: updated.id,
        email: updated.email,
        payout_wallet: updated.payout_wallet,
        updated_at:
          updated.updated_at instanceof Date
            ? updated.updated_at.toISOString()
            : String(updated.updated_at),
      },
    });
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to update payout_wallet");
  }
}

