import { randomUUID } from "node:crypto";
import {
  assertMicroUsdc,
  computeNonce,
  computeRequestHash,
  extractPathAndQuery,
  MAX_AUTH_WINDOW_SECS,
  MAX_FEE_BPS,
  unixNowMs,
  type PaymentChallenge,
} from "./crypto.js";
import { LocalFirewallError, ProtocolVerificationError } from "./errors.js";

const LOOP_WINDOW_MS = 10_000n;

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => T | Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.tail;
    this.tail = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export interface LocalReservation {
  readonly reservationId: string;
  readonly amountMicroUsdc: bigint;
  readonly url: string;
  readonly requestHash: string;
}

export interface LocalWalletFirewallOptions {
  readonly maxPerCallMicro: bigint;
  readonly sessionBudgetMicro: bigint;
  readonly allowedDomains?: readonly string[];
  readonly allowAnyDomain?: boolean;
  readonly allowedNetworks?: readonly string[];
  readonly allowedAssets?: readonly string[];
  readonly allowAnyAsset?: boolean;
  readonly localLoopThreshold10s?: number;
  readonly nowMsFn?: () => bigint;
}

export class LocalWalletFirewall {
  readonly maxPerCallMicro: bigint;
  readonly sessionBudgetMicro: bigint;
  private readonly allowedDomains: ReadonlySet<string>;
  private readonly allowAnyDomain: boolean;
  private readonly allowedNetworks: ReadonlySet<string>;
  private readonly allowedAssets: ReadonlySet<string>;
  private readonly allowAnyAsset: boolean;
  private readonly loopThreshold: number;
  private readonly nowMsFn: () => bigint;

  private readonly mutex = new AsyncMutex();
  private spent = 0n;
  private readonly activeReservations = new Map<string, LocalReservation>();
  private readonly rolledBackIds = new Set<string>();
  private readonly loopWindows = new Map<string, bigint[]>();

  constructor(options: LocalWalletFirewallOptions) {
    this.maxPerCallMicro = assertMicroUsdc(options.maxPerCallMicro, "maxPerCallMicro");
    this.sessionBudgetMicro = assertMicroUsdc(options.sessionBudgetMicro, "sessionBudgetMicro");
    if (this.sessionBudgetMicro < this.maxPerCallMicro) {
      throw new RangeError("sessionBudgetMicro must be >= maxPerCallMicro");
    }

    this.allowedDomains = new Set(
      (options.allowedDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean),
    );
    this.allowAnyDomain = options.allowAnyDomain ?? false;
    if (this.allowedDomains.size === 0 && !this.allowAnyDomain) {
      throw new Error("allowedDomains must be non-empty unless allowAnyDomain=true");
    }

    this.allowedNetworks = new Set(
      (options.allowedNetworks ?? ["base-sepolia"]).map((n) => n.trim()).filter(Boolean),
    );
    if (this.allowedNetworks.size === 0) {
      throw new Error("allowedNetworks must be non-empty");
    }

    this.allowedAssets = new Set(
      (options.allowedAssets ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean),
    );
    this.allowAnyAsset = options.allowAnyAsset ?? false;
    if (this.allowedAssets.size === 0 && !this.allowAnyAsset) {
      throw new Error("allowedAssets must be non-empty unless allowAnyAsset=true");
    }

    const threshold = options.localLoopThreshold10s ?? 5;
    if (!Number.isInteger(threshold) || threshold <= 0) {
      throw new RangeError("localLoopThreshold10s must be a positive integer");
    }
    this.loopThreshold = threshold;
    this.nowMsFn = options.nowMsFn ?? unixNowMs;
  }

  get spentMicro(): bigint {
    return this.spent;
  }

  get remainingBudgetMicro(): bigint {
    return this.sessionBudgetMicro - this.spent;
  }

  verifyDomain(url: string): void {
    let host: string;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      throw new LocalFirewallError("INVALID_URL", `invalid URL: '${url}'`);
    }
    if (!host) {
      throw new LocalFirewallError("INVALID_URL", `URL has no hostname: '${url}'`);
    }
    if (!this.allowAnyDomain && !this.allowedDomains.has(host)) {
      throw new LocalFirewallError("DOMAIN_NOT_ALLOWED", `domain '${host}' is not allowed`);
    }
  }

  verifyChallengeIntegrity(params: {
    url: string;
    method: string;
    body: Uint8Array;
    mcpTool?: string;
    challenge: PaymentChallenge;
    nowSecs?: bigint;
  }): string {
    const { url, method, body, mcpTool, challenge } = params;
    this.verifyDomain(url);

    if (!this.allowedNetworks.has(challenge.network)) {
      throw new LocalFirewallError(
        "NETWORK_NOT_ALLOWED",
        `network '${challenge.network}' is not in allowedNetworks`,
      );
    }

    if (!this.allowAnyAsset && !this.allowedAssets.has(challenge.asset.toLowerCase())) {
      throw new LocalFirewallError(
        "ASSET_NOT_ALLOWED",
        `asset '${challenge.asset}' is not in allowedAssets`,
      );
    }

    if (challenge.feeBps > MAX_FEE_BPS) {
      throw new ProtocolVerificationError(
        "FEE_BPS_EXCEEDED",
        `challenge feeBps ${challenge.feeBps} exceeds max ${MAX_FEE_BPS}`,
      );
    }

    const now = params.nowSecs ?? this.nowMsFn() / 1000n;
    if (challenge.validBefore <= now) {
      throw new ProtocolVerificationError(
        "CHALLENGE_EXPIRED",
        `challenge validBefore (${challenge.validBefore.toString()}) <= now (${now.toString()})`,
      );
    }
    if (challenge.validBefore > now + MAX_AUTH_WINDOW_SECS) {
      throw new ProtocolVerificationError(
        "INVALID_EXPIRY_WINDOW",
        `challenge validBefore (${challenge.validBefore.toString()}) exceeds now + ${MAX_AUTH_WINDOW_SECS.toString()}`,
      );
    }

    const pathAndQuery = extractPathAndQuery(url);
    const expectedRequestHash = computeRequestHash(method, pathAndQuery, mcpTool, body);
    if (challenge.requestHash.toLowerCase() !== expectedRequestHash.toLowerCase()) {
      throw new ProtocolVerificationError(
        "REQUEST_HASH_MISMATCH",
        "gateway challenge requestHash does not match local request commitment",
      );
    }

    const expectedNonce = computeNonce(
      challenge.chainId,
      challenge.payTo,
      challenge.provider,
      challenge.feeBps,
      expectedRequestHash,
      challenge.salt,
    );
    if (challenge.nonce.toLowerCase() !== expectedNonce.toLowerCase()) {
      throw new ProtocolVerificationError(
        "NONCE_MISMATCH",
        "gateway challenge nonce does not match locally computed bound nonce",
      );
    }

    return expectedRequestHash;
  }

  async verifyAndReserve(params: {
    url: string;
    method: string;
    body: Uint8Array;
    mcpTool?: string;
    challenge: PaymentChallenge;
  }): Promise<LocalReservation> {
    const nowMs = this.nowMsFn();
    if (typeof nowMs !== "bigint") {
      throw new TypeError("nowMsFn must return a bigint");
    }
    const nowSecs = nowMs / 1000n;

    const requestHash = this.verifyChallengeIntegrity({
      ...params,
      nowSecs,
    });

    const amount = assertMicroUsdc(params.challenge.amountMicroUsdc, "amountMicroUsdc");

    return this.mutex.runExclusive(() => {
      if (amount > this.maxPerCallMicro) {
        throw new LocalFirewallError(
          "MAX_PER_CALL_EXCEEDED",
          `amount ${amount.toString()} exceeds local maxPerCallMicro ${this.maxPerCallMicro.toString()}`,
        );
      }

      if (this.spent + amount > this.sessionBudgetMicro) {
        throw new LocalFirewallError(
          "SESSION_BUDGET_EXCEEDED",
          `spend ${(this.spent + amount).toString()} exceeds sessionBudgetMicro ${this.sessionBudgetMicro.toString()}`,
        );
      }

      const windowKey = `${params.url}\n${requestHash}`;
      const cutoff = nowMs - LOOP_WINDOW_MS;
      const existing = this.loopWindows.get(windowKey) ?? [];
      const active = existing.filter((ts) => ts > cutoff);

      if (active.length >= this.loopThreshold) {
        this.loopWindows.set(windowKey, active);
        throw new LocalFirewallError(
          "LOCAL_LOOP_DETECTED",
          `identical request count reached local loop threshold ${this.loopThreshold} within 10s`,
        );
      }

      active.push(nowMs);
      this.loopWindows.set(windowKey, active);
      this.spent += amount;

      const reservation: LocalReservation = {
        reservationId: randomUUID(),
        amountMicroUsdc: amount,
        url: params.url,
        requestHash,
      };
      this.activeReservations.set(reservation.reservationId, reservation);
      return reservation;
    });
  }

  async rollback(reservationId: string): Promise<boolean> {
    return this.mutex.runExclusive(() => {
      if (this.rolledBackIds.has(reservationId)) {
        return false;
      }
      const reservation = this.activeReservations.get(reservationId);
      if (!reservation) {
        return false;
      }
      this.activeReservations.delete(reservationId);
      this.rolledBackIds.add(reservationId);
      const nextSpent = this.spent - reservation.amountMicroUsdc;
      this.spent = nextSpent < 0n ? 0n : nextSpent;
      return true;
    });
  }
}

