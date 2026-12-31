import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if ("response" in auth) return auth.response;

  return NextResponse.json({
    account: {
      id: auth.session.accountId,
      email: auth.session.email,
      payout_wallet: auth.session.payoutWallet,
      session_expires_at: auth.session.expiresAt,
    },
  });
}

