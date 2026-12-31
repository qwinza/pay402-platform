import { describe, expect, it } from "vitest";
import {
  calculateFeeSplit,
  computePercentClamped,
  formatMicroUsdcToUsd,
  MAX_MICRO_USDC,
  MoneyError,
  parseMicroUsdcString,
  parseUsdToMicroUsdc,
} from "@/lib/money";

describe("money.ts zero-float integer utilities", () => {
  it("parses valid USD decimal strings into exact BigInt micro-USDC", () => {
    expect(parseUsdToMicroUsdc("0")).toBe(0n);
    expect(parseUsdToMicroUsdc("0.000001")).toBe(1n);
    expect(parseUsdToMicroUsdc("0.005")).toBe(5_000n);
    expect(parseUsdToMicroUsdc("1")).toBe(1_000_000n);
    expect(parseUsdToMicroUsdc("12.345678")).toBe(12_345_678n);
    expect(parseUsdToMicroUsdc("  99.10  ")).toBe(99_100_000n);
    expect(parseUsdToMicroUsdc("0.1")).toBe(100_000n);
    expect(parseUsdToMicroUsdc("9223372036854.775807")).toBe(MAX_MICRO_USDC);
  });

  it("rejects negative, scientific, >6 decimals, non-numeric, and overflow values", () => {
    const invalid = [
      "",
      "   ",
      "-1",
      "-0.01",
      "1.1234567",
      "1e-5",
      "1E3",
      "abc",
      "12.34.56",
      ".5",
      "5.",
      "$1.00",
      "1,000.00",
      "9223372036854.775808",
    ];
    for (const bad of invalid) {
      expect(() => parseUsdToMicroUsdc(bad), `expected reject for '${bad}'`).toThrow(MoneyError);
    }
  });

  it("formats micro-USDC into canonical USD strings cleanly", () => {
    expect(formatMicroUsdcToUsd(0n)).toBe("0.00");
    expect(formatMicroUsdcToUsd(1n)).toBe("0.000001");
    expect(formatMicroUsdcToUsd(5_000n)).toBe("0.005");
    expect(formatMicroUsdcToUsd(1_000_000n)).toBe("1.00");
    expect(formatMicroUsdcToUsd(12_345_678n)).toBe("12.345678");
    expect(formatMicroUsdcToUsd("1050000", 2)).toBe("1.05");
    expect(formatMicroUsdcToUsd("1000000", 0)).toBe("1");
    expect(formatMicroUsdcToUsd(MAX_MICRO_USDC)).toBe("9223372036854.775807");
  });

  it("parses unsigned micro-USDC strings safely", () => {
    expect(parseMicroUsdcString("0")).toBe(0n);
    expect(parseMicroUsdcString("1000000")).toBe(1_000_000n);
    expect(() => parseMicroUsdcString("-1")).toThrow(MoneyError);
    expect(() => parseMicroUsdcString("1.5")).toThrow(MoneyError);
    expect(() => parseMicroUsdcString("9223372036854775808")).toThrow(MoneyError);
  });

  it("splits fees accurately with zero dust loss", () => {
    const s1 = calculateFeeSplit(1_000_000n, 150);
    expect(s1.platformFee).toBe(15_000n);
    expect(s1.providerAmount).toBe(985_000n);
    expect(s1.platformFee + s1.providerAmount).toBe(1_000_000n);

    const dust = calculateFeeSplit(1n, 500);
    expect(dust.platformFee).toBe(0n);
    expect(dust.providerAmount).toBe(1n);

    expect(() => calculateFeeSplit(1_000_000n, 501)).toThrow(MoneyError);
    expect(() => calculateFeeSplit(-1n, 150)).toThrow(MoneyError);
  });

  it("computes clamped integer percentages", () => {
    expect(computePercentClamped(0n, 1_000_000n)).toBe(0);
    expect(computePercentClamped(250_000n, 1_000_000n)).toBe(25);
    expect(computePercentClamped(1_500_000n, 1_000_000n)).toBe(100);
    expect(computePercentClamped(0n, 0n)).toBe(0);
  });
});

