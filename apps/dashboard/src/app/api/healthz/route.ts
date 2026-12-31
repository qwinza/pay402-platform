import { NextResponse } from "next/server";
import { queryDashboard } from "@/lib/db";
import { getRedisClient } from "@/lib/redis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  let dbOk = false;
  let redisOk = false;

  try {
    await queryDashboard("SELECT 1");
    dbOk = true;
  } catch {
    dbOk = false;
  }

  try {
    const pong = await getRedisClient().ping();
    redisOk = pong === "PONG";
  } catch {
    redisOk = false;
  }

  const healthy = dbOk && redisOk;
  return NextResponse.json(
    {
      status: healthy ? "ok" : "degraded",
      service: "pay402-dashboard",
      checks: {
        postgres: dbOk ? "ok" : "error",
        redis: redisOk ? "ok" : "error",
      },
    },
    { status: healthy ? 200 : 503 },
  );
}

