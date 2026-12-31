import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { isCookieSecure } from "./config";
import { queryDashboard } from "./db";

export const SESSION_COOKIE_NAME = "pay402_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;

// Dummy hash used when an email is not found so login always pays scrypt work.
const DUMMY_PASSWORD_HASH =
  "scrypt$16384$8$1$00112233445566778899aabbccddeeff$" +
  "00".repeat(SCRYPT_KEYLEN);

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string | null | undefined,
): Promise<boolean> {
  const candidate = storedHash && storedHash.length > 0 ? storedHash : DUMMY_PASSWORD_HASH;
  const parts = candidate.split("$");
  if (parts.length !== 6) {
    return false;
  }
  const [algo, nStr, rStr, pStr, saltHex, hashHex] = parts;
  if (algo !== "scrypt" || !nStr || !rStr || !pStr || !saltHex || !hashHex) {
    return false;
  }
  if (!/^\d+$/.test(nStr) || !/^\d+$/.test(rStr) || !/^\d+$/.test(pStr)) {
    return false;
  }
  if (!/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]+$/i.test(hashHex)) {
    return false;
  }

  const N = Number.parseInt(nStr, 10);
  const r = Number.parseInt(rStr, 10);
  const p = Number.parseInt(pStr, 10);
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(hashHex, "hex");

  try {
    const actual = await scryptAsync(password, salt, expected.length, {
      N,
      r,
      p,
      maxmem: 64 * 1024 * 1024,
    });
    if (actual.length !== expected.length) {
      return false;
    }
    const match = timingSafeEqual(actual, expected);
    return Boolean(storedHash && storedHash.length > 0 && match);
  } catch {
    return false;
  }
}

export function generateSessionToken(): string {
  return randomBytes(32).toString("hex");
}

export function hashSessionToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function buildSessionCookieOptions(maxAgeSeconds: number = SESSION_TTL_SECONDS) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure: isCookieSecure(),
    maxAge: maxAgeSeconds,
  };
}

export function extractSessionTokenFromRequest(request: Request): string | null {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) {
    return null;
  }
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eqIndex = pair.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    const name = pair.slice(0, eqIndex).trim();
    if (name !== SESSION_COOKIE_NAME) {
      continue;
    }
    const value = pair.slice(eqIndex + 1).trim();
    if (/^[0-9a-f]{64}$/i.test(value)) {
      return value;
    }
    return null;
  }
  return null;
}

export interface SessionInfo {
  sessionId: string;
  accountId: string;
  email: string;
  payoutWallet: string | null;
  expiresAt: string;
}

export async function createSession(accountId: string): Promise<{ rawToken: string; expiresAt: Date }> {
  const rawToken = generateSessionToken();
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);

  await queryDashboard(
    `
    INSERT INTO sessions (account_id, token_hash, expires_at)
    VALUES ($1, $2, $3)
    `,
    [accountId, tokenHash, expiresAt.toISOString()],
  );

  return { rawToken, expiresAt };
}

export async function revokeSessionByToken(rawToken: string): Promise<void> {
  const tokenHash = hashSessionToken(rawToken);
  await queryDashboard(
    `
    UPDATE sessions
    SET revoked_at = NOW()
    WHERE token_hash = $1 AND revoked_at IS NULL
    `,
    [tokenHash],
  );
}

interface SessionRow {
  session_id: string;
  account_id: string;
  email: string;
  payout_wallet: string | null;
  expires_at: Date;
}

export async function getSessionByToken(rawToken: string): Promise<SessionInfo | null> {
  const tokenHash = hashSessionToken(rawToken);
  const res = await queryDashboard<SessionRow>(
    `
    SELECT
      s.id AS session_id,
      s.account_id,
      a.email,
      a.payout_wallet,
      s.expires_at
    FROM sessions s
    INNER JOIN accounts a ON a.id = s.account_id
    WHERE s.token_hash = $1
      AND s.revoked_at IS NULL
      AND s.expires_at > NOW()
    LIMIT 1
    `,
    [tokenHash],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    sessionId: row.session_id,
    accountId: row.account_id,
    email: row.email,
    payoutWallet: row.payout_wallet,
    expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
  };
}

export async function requireSession(
  request: Request,
): Promise<{ session: SessionInfo } | { response: NextResponse }> {
  const rawToken = extractSessionTokenFromRequest(request);
  if (!rawToken) {
    return {
      response: NextResponse.json(
        { errorCode: "UNAUTHORIZED", message: "authentication required" },
        { status: 401 },
      ),
    };
  }

  try {
    const session = await getSessionByToken(rawToken);
    if (!session) {
      return {
        response: NextResponse.json(
          { errorCode: "UNAUTHORIZED", message: "session invalid or expired" },
          { status: 401 },
        ),
      };
    }
    return { session };
  } catch {
    return {
      response: NextResponse.json(
        { errorCode: "SERVICE_UNAVAILABLE", message: "session store unavailable" },
        { status: 503 },
      ),
    };
  }
}

