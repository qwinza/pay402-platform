import { NextResponse } from "next/server";
import {
  buildSessionCookieOptions,
  createSession,
  hashPassword,
  SESSION_COOKIE_NAME,
} from "@/lib/auth";
import { getRegisterRateLimitPerMin } from "@/lib/config";
import { assertCsrf } from "@/lib/csrf";
import { insertAuditEvent, queryDashboard } from "@/lib/db";
import { apiError, isPgErrorCode, readJsonBody } from "@/lib/http";
import { checkAuthRateLimit, extractClientIp } from "@/lib/rate-limit";
import { validateEmail, validateEvmAddress, validatePassword } from "@/lib/validation";

export const runtime = "nodejs";

interface AccountRow {
  id: string;
  email: string;
  payout_wallet: string | null;
  created_at: Date;
}

export async function POST(request: Request) {
  const csrfError = assertCsrf(request);
  if (csrfError) return csrfError;

  const clientIp = extractClientIp(request);
  try {
    const rl = await checkAuthRateLimit({
      action: "register",
      key: clientIp,
      maxRequests: getRegisterRateLimitPerMin(),
      windowSecs: 60,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { errorCode: "RATE_LIMITED", message: "too many registration attempts" },
        {
          status: 429,
          headers: { "Retry-After": String(rl.retryAfterSecs) },
        },
      );
    }
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "rate limiter unavailable");
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  if (!parsed.data || typeof parsed.data !== "object") {
    return apiError(400, "VALIDATION_ERROR", "request body must be a JSON object");
  }
  const body = parsed.data as Record<string, unknown>;

  const email = validateEmail(body.email);
  if (!email.ok) return apiError(400, "VALIDATION_ERROR", email.error);

  const password = validatePassword(body.password);
  if (!password.ok) return apiError(400, "VALIDATION_ERROR", password.error);

  let payoutWallet: string | null = null;
  if (body.payout_wallet !== undefined && body.payout_wallet !== null && body.payout_wallet !== "") {
    const wallet = validateEvmAddress(body.payout_wallet, "payout_wallet");
    if (!wallet.ok) return apiError(400, "VALIDATION_ERROR", wallet.error);
    payoutWallet = wallet.value;
  }

  const passwordHash = await hashPassword(password.value);

  let account: AccountRow | undefined;
  try {
    const res = await queryDashboard<AccountRow>(
      `
      INSERT INTO accounts (email, password_hash, payout_wallet)
      VALUES ($1, $2, $3)
      RETURNING id, email, payout_wallet, created_at
      `,
      [email.value, passwordHash, payoutWallet],
    );
    account = res.rows[0];
  } catch (err) {
    if (isPgErrorCode(err, "23505")) {
      return apiError(409, "EMAIL_ALREADY_EXISTS", "an account with this email already exists");
    }
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to create account");
  }

  if (!account) {
    return apiError(500, "INTERNAL_ERROR", "account creation returned no row");
  }

  try {
    const { rawToken } = await createSession(account.id);
    await insertAuditEvent({
      accountId: account.id,
      actorType: "dashboard_user",
      eventType: "account_registered",
      metadata: {
        email: account.email,
        has_payout_wallet: Boolean(account.payout_wallet),
      },
    });

    const response = NextResponse.json(
      {
        account: {
          id: account.id,
          email: account.email,
          payout_wallet: account.payout_wallet,
          created_at:
            account.created_at instanceof Date
              ? account.created_at.toISOString()
              : String(account.created_at),
        },
      },
      { status: 201 },
    );
    response.cookies.set(SESSION_COOKIE_NAME, rawToken, buildSessionCookieOptions());
    return response;
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to initialize session");
  }
}

