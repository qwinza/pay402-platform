import { NextResponse } from "next/server";

export async function readJsonBody(request: Request): Promise<
  { ok: true; data: unknown } | { ok: false; response: NextResponse }
> {
  try {
    const data: unknown = await request.json();
    return { ok: true, data };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { errorCode: "INVALID_JSON", message: "request body must be valid JSON" },
        { status: 400 },
      ),
    };
  }
}

export function apiError(status: number, errorCode: string, message: string): NextResponse {
  return NextResponse.json({ errorCode, message }, { status });
}

export function isPgErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

