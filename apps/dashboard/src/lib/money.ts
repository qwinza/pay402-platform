/**
 * Exact integer-only micro-USDC currency utilities.
 * 1 USDC = 1_000_000 micro-USDC (BigInt).
 * Zero decimal binary math is used anywhere in this module.
 */

export const MICRO_PER_USDC = 1_000_000n;
export const MAX_MICRO_USDC = 9_223_372_036_854_775_807n; // PostgreSQL BIGINT max
export const MAX_FEE_BPS = 500;
const BPS_DENOMINATOR = 10_000n;

const USD_DECIMAL_REGEX = /^\d+(?:\.\d{1,6})?$/;
const UNSIGNED_INT_REGEX = /^\d+$/;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyError";
  }
}

/**
 * Parses a strict USD decimal string (up to 6 fractional digits) into BigInt micro-USDC.
 * Rejects negatives, scientific notation, more than 6 fractional digits, blanks, and overflow.
 */
export function parseUsdToMicroUsdc(input: string): bigint {
  if (typeof input !== "string") {
    throw new MoneyError("USD amount must be a string");
  }
  const trimmed = input.trim();
  if (!USD_DECIMAL_REGEX.test(trimmed)) {
    throw new MoneyError(
      "USD amount must be a non-negative decimal with at most 6 fractional digits",
    );
  }

  const dotIndex = trimmed.indexOf(".");
  const wholePart = dotIndex === -1 ? trimmed : trimmed.slice(0, dotIndex);
  const fracRaw = dotIndex === -1 ? "" : trimmed.slice(dotIndex + 1);
  const fracPadded = fracRaw.padEnd(6, "0");

  const whole = BigInt(wholePart);
  const frac = BigInt(fracPadded);
  const total = whole * MICRO_PER_USDC + frac;

  if (total > MAX_MICRO_USDC) {
    throw new MoneyError("amount exceeds PostgreSQL BIGINT maximum");
  }
  return total;
}

/**
 * Parses a non-negative integer micro-USDC representation into BigInt.
 */
export function parseMicroUsdcString(input: string | bigint): bigint {
  if (typeof input === "bigint") {
    if (input < 0n) {
      throw new MoneyError("micro-USDC amount cannot be negative");
    }
    if (input > MAX_MICRO_USDC) {
      throw new MoneyError("amount exceeds PostgreSQL BIGINT maximum");
    }
    return input;
  }
  if (typeof input !== "string") {
    throw new MoneyError("micro-USDC amount must be a string or bigint");
  }
  const trimmed = input.trim();
  if (!UNSIGNED_INT_REGEX.test(trimmed)) {
    throw new MoneyError("micro-USDC amount must be a non-negative integer string");
  }
  const value = BigInt(trimmed);
  if (value > MAX_MICRO_USDC) {
    throw new MoneyError("amount exceeds PostgreSQL BIGINT maximum");
  }
  return value;
}

/**
 * Formats integer micro-USDC into a canonical decimal USD string using pure BigInt arithmetic.
 */
export function formatMicroUsdcToUsd(
  microInput: bigint | string,
  minDecimals = 2,
): string {
  const micro = parseMicroUsdcString(microInput);
  const safeMinDecimals = Math.max(0, Math.min(6, Math.trunc(minDecimals)));
  const whole = micro / MICRO_PER_USDC;
  const frac = micro % MICRO_PER_USDC;

  let fracStr = frac.toString().padStart(6, "0");
  while (fracStr.length > safeMinDecimals && fracStr.endsWith("0")) {
    fracStr = fracStr.slice(0, -1);
  }

  return fracStr.length > 0 ? `${whole.toString()}.${fracStr}` : whole.toString();
}

/**
 * Splits gross amount into provider payout and platform fee using exact BigInt math.
 * Matches PaymentSplitter.sol and crates/pay402-core/src/money.rs (zero dust loss).
 */
export function calculateFeeSplit(
  amountMicro: bigint,
  feeBps: number,
): { providerAmount: bigint; platformFee: bigint } {
  if (amountMicro < 0n) {
    throw new MoneyError("amount cannot be negative");
  }
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_FEE_BPS) {
    throw new MoneyError(`fee_bps must be an integer between 0 and ${MAX_FEE_BPS}`);
  }
  const platformFee = (amountMicro * BigInt(feeBps)) / BPS_DENOMINATOR;
  const providerAmount = amountMicro - platformFee;
  return { providerAmount, platformFee };
}

/**
 * Computes integer percentage (0..100) for UI progress indicators without binary fractions.
 */
export function computePercentClamped(spentMicro: bigint | string, limitMicro: bigint | string): number {
  const spent = parseMicroUsdcString(spentMicro);
  const limit = parseMicroUsdcString(limitMicro);
  if (limit === 0n) {
    return spent > 0n ? 100 : 0;
  }
  const pct = (spent * 100n) / limit;
  if (pct >= 100n) {
    return 100;
  }
  return Number.parseInt(pct.toString(), 10);
}

