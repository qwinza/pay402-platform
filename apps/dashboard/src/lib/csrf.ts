import { NextResponse } from "next/server";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function extractRequestHost(request: Request): string | null {
  const host = request.headers.get("host")?.trim();
  if (host) {
    return host.toLowerCase();
  }
  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return null;
  }
}

function parseHttpOriginHost(rawHeader: string): string | null {
  if (!rawHeader || rawHeader.toLowerCase() === "null") {
    return null;
  }
  try {
    const parsed = new URL(rawHeader);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Verifies Origin / Host (and Sec-Fetch-Site / Referer fallback) on all mutating `/api/*` requests.
 */
export function verifyCsrfOrigin(
  request: Request,
): { ok: true } | { ok: false; reason: string } {
  const method = request.method.toUpperCase();
  if (SAFE_METHODS.has(method)) {
    return { ok: true };
  }

  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return { ok: false, reason: `cross-site request blocked (Sec-Fetch-Site: ${secFetchSite})` };
  }

  const expectedHost = extractRequestHost(request);
  if (!expectedHost) {
    return { ok: false, reason: "missing request Host header" };
  }

  const originHeader = request.headers.get("origin");
  if (originHeader !== null) {
    const originHost = parseHttpOriginHost(originHeader.trim());
    if (!originHost) {
      return { ok: false, reason: "invalid or null Origin header" };
    }
    if (originHost !== expectedHost) {
      return { ok: false, reason: "cross-origin request blocked" };
    }
    return { ok: true };
  }

  const refererHeader = request.headers.get("referer");
  if (refererHeader !== null) {
    const refererHost = parseHttpOriginHost(refererHeader.trim());
    if (!refererHost || refererHost !== expectedHost) {
      return { ok: false, reason: "cross-origin Referer header blocked" };
    }
    return { ok: true };
  }

  // Fail-closed: every mutating request must carry a valid same-origin Origin or Referer.
  return { ok: false, reason: "missing Origin or Referer header on mutating request" };
}

export function assertCsrf(request: Request): NextResponse | null {
  const result = verifyCsrfOrigin(request);
  if (!result.ok) {
    return NextResponse.json(
      { errorCode: "CSRF_ORIGIN_MISMATCH", message: result.reason },
      { status: 403 },
    );
  }
  return null;
}

