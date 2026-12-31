import { NextResponse } from "next/server";
import {
  buildSessionCookieOptions,
  extractSessionTokenFromRequest,
  revokeSessionByToken,
  SESSION_COOKIE_NAME,
} from "@/lib/auth";
import { assertCsrf } from "@/lib/csrf";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const csrfError = assertCsrf(request);
  if (csrfError) return csrfError;

  const rawToken = extractSessionTokenFromRequest(request);
  if (rawToken) {
    try {
      await revokeSessionByToken(rawToken);
    } catch {
      // Still clear cookie client-side.
    }
  }

  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE_NAME, "", buildSessionCookieOptions(0));
  return response;
}

