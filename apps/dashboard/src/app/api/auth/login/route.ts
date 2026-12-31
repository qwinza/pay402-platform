import { NextResponse } from "next/server";
import {
  buildSessionCookieOptions,
  createSession,
  SESSION_COOKIE_NAME,
  verifyPassword,
} from "@/lib/auth";
import { getLoginRateLimitPerMin } from "@/lib/config";
import { assertCsrf } from "@/lib/csrf";
import { insertAuditEvent, queryDashboard } from "@/lib/db";
import { apiError, readJsonBody } from "@/lib/http";
import { checkAuthRateLimit, extractClientIp } from "@/lib/rate-limit";
import { validateEmail } from "@/lib/validation";

export const runtime = "nodejs";

interface LoginAccountRow {
  id: string;
  email: string;
  payout_wallet: string | null;
  password_hash: string | null;
  created_at: Date;
}

export async function POST(request: Request) {
  const csrfError = assertCsrf(request);
  if (csrfError) return csrfError;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  if (!parsed.data || typeof parsed.data !== "object") {
    return apiError(400, "VALIDATION_ERROR", "request body must be a JSON object");
  }
  const body = parsed.data as Record<string, unknown>;

  const email = validateEmail(body.email);
  if (!email.ok) return apiError(400, "VALIDATION_ERROR", email.error);
  if (typeof body.password !== "string" || body.password.length === 0) {
    return apiError(400, "VALIDATION_ERROR", "password is required");
  }

  const clientIp = extractClientIp(request);
  const perAccountLimit = getLoginRateLimitPerMin();
  const perIpLimit = Math.max(perAccountLimit * 6, 30);

  try {
    const [ipRl, acctRl] = await Promise.all([
      checkAuthRateLimit({
        action: "login-ip",
        key: clientIp,
        maxRequests: perIpLimit,
        windowSecs: 60,
      }),
      checkAuthRateLimit({
        action: "login-acct",
        key: `${clientIp}:${email.value}`,
        maxRequests: perAccountLimit,
        windowSecs: 60,
      }),
    ]);

    if (!ipRl.allowed || !acctRl.allowed) {
      const retryAfter = Math.max(ipRl.retryAfterSecs, acctRl.retryAfterSecs, 1);
      return NextResponse.json(
        { errorCode: "RATE_LIMITED", message: "too many login attempts; please retry later" },
        {
          status: 429,
          headers: { "Retry-After": String(retryAfter) },
        },
      );
    }
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "rate limiter unavailable");
  }

  let account: LoginAccountRow | undefined;
  try {
    const res = await queryDashboard<LoginAccountRow>(
      `
      SELECT id, email, payout_wallet, password_hash, created_at
      FROM accounts
      WHERE email = $1
      LIMIT 1
      `,
      [email.value],
    );
    account = res.rows[0];
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "authentication store unavailable");
  }

  const passwordValid = await verifyPassword(body.password, account?.password_hash ?? null);
  if (!account || !passwordValid) {
    try {
      await insertAuditEvent({
        accountId: account?.id ?? null,
        actorType: "dashboard_user",
        eventType: "login_failed",
        metadata: { email: email.value },
      });
    } catch {
      // Do not leak internal errors during failed login.
    }
    return apiError(401, "INVALID_CREDENTIALS", "invalid email or password");
  }

  try {
    const { rawToken } = await createSession(account.id);
    await insertAuditEvent({
      accountId: account.id,
      actorType: "dashboard_user",
      eventType: "login_succeeded",
      metadata: { email: account.email },
    });

    const response = NextResponse.json({
      account: {
        id: account.id,
        email: account.email,
        payout_wallet: account.payout_wallet,
        created_at:
          account.created_at instanceof Date
            ? account.created_at.toISOString()
            : String(account.created_at),
      },
    });
    response.cookies.set(SESSION_COOKIE_NAME, rawToken, buildSessionCookieOptions());
    return response;
  } catch {
    return apiError(503, "SERVICE_UNAVAILABLE", "failed to create session");
  }
}

