import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import {
  assertMicroUsdc,
  CHAIN_ID_BASE_MAINNET,
  CHAIN_ID_BASE_SEPOLIA,
  computeNonce,
  computeRequestHash,
  DEFAULT_USDC_ASSETS_BY_CHAIN,
  extractPathAndQuery,
  KILL_SWITCH_ENV_VAR,
  MAX_AUTH_WINDOW_SECS,
  MAX_FEE_BPS,
  normalizeNetworkAndChainId,
  unixNowMs,
  ZERO_ADDRESS,
  type PaymentChallenge,
} from "./crypto.js";
import { LocalFirewallError, ProtocolVerificationError } from "./errors.js";

const LOOP_WINDOW_MS = 10_000n;
const UINT_STR_RE = /^\d+$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const TRUTHY_KILL_SWITCH = new Set(["1", "true", "yes", "on"]);

const CHAIN_DEFAULT_NETWORK_NAME: ReadonlyMap<bigint, string> = new Map([
  [CHAIN_ID_BASE_MAINNET, "base"],
  [CHAIN_ID_BASE_SEPOLIA, "base-sepolia"],
]);

export type FirewallMode = "gateway" | "agnostic";
export type FirewallDecision = "ALLOW" | "BLOCKED";

export interface FirewallDecisionEvent {
  readonly timestamp: string;
  readonly timestampMs: bigint;
  readonly url: string;
  readonly amountMicroUsdc: bigint;
  readonly decision: FirewallDecision;
  readonly reason: string;
  readonly network?: string;
  readonly chainId?: bigint;
  readonly asset?: string;
  readonly requestHash?: string;
}

export type OnDecisionCallback = (event: FirewallDecisionEvent) => void;

export interface SpendStateStore {
  getDailySpend(utcDate: string): bigint;
  addDailySpend(utcDate: string, amountMicro: bigint): bigint;
  subtractDailySpend(utcDate: string, amountMicro: bigint): bigint;
}

function utcIsoFromMs(tsMs: bigint): string {
  const safeMs = Number(tsMs);
  return new Date(safeMs).toISOString();
}

function utcDateFromMs(tsMs: bigint): string {
  return utcIsoFromMs(tsMs).slice(0, 10);
}

export class InMemorySpendStore implements SpendStateStore {
  private readonly dailySpent = new Map<string, bigint>();

  getDailySpend(utcDate: string): bigint {
    return this.dailySpent.get(utcDate) ?? 0n;
  }

  addDailySpend(utcDate: string, amountMicro: bigint): bigint {
    const amount = assertMicroUsdc(amountMicro, "amountMicro");
    const updated = (this.dailySpent.get(utcDate) ?? 0n) + amount;
    this.dailySpent.set(utcDate, updated);
    return updated;
  }

  subtractDailySpend(utcDate: string, amountMicro: bigint): bigint {
    const amount = assertMicroUsdc(amountMicro, "amountMicro");
    const next = (this.dailySpent.get(utcDate) ?? 0n) - amount;
    const updated = next < 0n ? 0n : next;
    this.dailySpent.set(utcDate, updated);
    return updated;
  }
}

export class JsonFileSpendStore implements SpendStateStore {
  readonly filePath: string;
  private readonly nowMsFn: () => bigint;
  private readonly dailySpent = new Map<string, bigint>();

  constructor(filePath: string, nowMsFn: () => bigint = unixNowMs) {
    this.filePath = filePath;
    this.nowMsFn = nowMsFn;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) {
      return;
    }
    let parsedUnknown: unknown;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      parsedUnknown = JSON.parse(raw);
    } catch (err) {
      throw new LocalFirewallError(
        "STATE_STORE_CORRUPT",
        `failed to parse spend state file '${this.filePath}': ${String(err)}`,
      );
    }

    if (!parsedUnknown || typeof parsedUnknown !== "object" || Array.isArray(parsedUnknown)) {
      throw new LocalFirewallError(
        "STATE_STORE_CORRUPT",
        `spend state file '${this.filePath}' must contain a JSON object`,
      );
    }
    const parsed = parsedUnknown as Record<string, unknown>;
    if (parsed.version !== 1) {
      throw new LocalFirewallError(
        "STATE_STORE_CORRUPT",
        `spend state file '${this.filePath}' has unsupported version`,
      );
    }
    const dailyRaw = parsed.dailySpentMicroUsdc;
    if (!dailyRaw || typeof dailyRaw !== "object" || Array.isArray(dailyRaw)) {
      throw new LocalFirewallError(
        "STATE_STORE_CORRUPT",
        `spend state file '${this.filePath}' missing 'dailySpentMicroUsdc' object`,
      );
    }

    for (const [dayKey, valRaw] of Object.entries(dailyRaw as Record<string, unknown>)) {
      if (!dayKey) {
        throw new LocalFirewallError(
          "STATE_STORE_CORRUPT",
          "spend state contains empty UTC date key",
        );
      }
      if (typeof valRaw === "string" && UINT_STR_RE.test(valRaw)) {
        this.dailySpent.set(dayKey, BigInt(valRaw));
      } else if (typeof valRaw === "number" && Number.isSafeInteger(valRaw) && valRaw >= 0) {
        this.dailySpent.set(dayKey, BigInt(valRaw));
      } else {
        throw new LocalFirewallError(
          "STATE_STORE_CORRUPT",
          `spend state value for '${dayKey}' must be a non-negative integer string`,
        );
      }
    }
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const sortedEntries = [...this.dailySpent.entries()].sort(([a], [b]) => a.localeCompare(b));
    const dailyObj: Record<string, string> = {};
    for (const [k, v] of sortedEntries) {
      dailyObj[k] = v.toString();
    }
    const serialized =
      JSON.stringify(
        {
          version: 1,
          dailySpentMicroUsdc: dailyObj,
          updatedAt: utcIsoFromMs(this.nowMsFn()),
        },
        null,
        2,
      ) + "\n";

    const tmpPath = join(dir, `.pay402-state-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw err;
    }
  }

  getDailySpend(utcDate: string): bigint {
    return this.dailySpent.get(utcDate) ?? 0n;
  }

  addDailySpend(utcDate: string, amountMicro: bigint): bigint {
    const amount = assertMicroUsdc(amountMicro, "amountMicro");
    const updated = (this.dailySpent.get(utcDate) ?? 0n) + amount;
    this.dailySpent.set(utcDate, updated);
    this.persist();
    return updated;
  }

  subtractDailySpend(utcDate: string, amountMicro: bigint): bigint {
    const amount = assertMicroUsdc(amountMicro, "amountMicro");
    const next = (this.dailySpent.get(utcDate) ?? 0n) - amount;
    const updated = next < 0n ? 0n : next;
    this.dailySpent.set(utcDate, updated);
    this.persist();
    return updated;
  }
}

function classifyIpv4(ip: string): "loopback" | "blocked" | "public" {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return "blocked";
  }
  const a = parts[0]!;
  const b = parts[1]!;
  if (a === 127) return "loopback";
  if (a === 0) return "blocked";
  if (a === 10) return "blocked";
  if (a === 169 && b === 254) return "blocked";
  if (a === 172 && b >= 16 && b <= 31) return "blocked";
  if (a === 192 && b === 168) return "blocked";
  if (a === 100 && b >= 64 && b <= 127) return "blocked";
  if (a >= 224) return "blocked";
  return "public";
}

function classifyIpv6(rawIp: string): "loopback" | "blocked" | "public" {
  const ip = rawIp.toLowerCase();
  if (ip === "::1" || ip === "0:0:0:0:0:0:0:1") return "loopback";
  if (ip === "::" || ip === "0:0:0:0:0:0:0:0") return "blocked";

  const mappedMatch = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mappedMatch && mappedMatch[1]) {
    return classifyIpv4(mappedMatch[1]);
  }
  const mappedHexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mappedHexMatch && mappedHexMatch[1] && mappedHexMatch[2]) {
    const hi = Number.parseInt(mappedHexMatch[1], 16);
    const lo = Number.parseInt(mappedHexMatch[2], 16);
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return classifyIpv4(v4);
  }

  // Unique local addresses (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  if (ip.startsWith("fc") || ip.startsWith("fd")) return "blocked";
  if (/^fe[89ab]/.test(ip)) return "blocked";
  if (ip.startsWith("ff")) return "blocked";
  return "public";
}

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
  readonly utcDate?: string;
}

export interface LocalWalletFirewallOptions {
  readonly mode?: FirewallMode;
  readonly maxPerCallMicro?: bigint;
  readonly maxPerCallMicroUsdc?: bigint;
  readonly sessionBudgetMicro?: bigint;
  readonly dailyLimitMicroUsdc?: bigint;
  readonly dailyLimitMicro?: bigint;
  readonly allowedDomains?: readonly string[];
  readonly allowAnyDomain?: boolean;
  readonly allowedNetworks?: readonly string[];
  readonly allowedChainIds?: readonly bigint[];
  readonly allowedAssets?: readonly string[];
  readonly allowAnyAsset?: boolean;
  readonly allowInsecureLocalhost?: boolean;
  readonly localLoopThreshold10s?: number;
  readonly stateFile?: string;
  readonly spendStore?: SpendStateStore;
  readonly onDecision?: OnDecisionCallback;
  readonly killSwitchEnvVar?: string;
  readonly nowMsFn?: () => bigint;
}

export class LocalWalletFirewall {
  readonly mode: FirewallMode;
  readonly maxPerCallMicro: bigint;
  readonly maxPerCallMicroUsdc: bigint;
  readonly sessionBudgetMicro: bigint;
  readonly dailyLimitMicroUsdc?: bigint;
  private readonly allowedDomains: ReadonlySet<string>;
  private readonly allowAnyDomain: boolean;
  private readonly allowedNetworks: ReadonlySet<string>;
  private readonly allowedChainIdSet: ReadonlySet<bigint>;
  private readonly allowedAssetSet: ReadonlySet<string>;
  private readonly allowAnyAsset: boolean;
  private readonly allowInsecureLocalhost: boolean;
  private readonly loopThreshold: number;
  private readonly nowMsFn: () => bigint;
  private readonly spendStore: SpendStateStore;
  private readonly onDecision?: OnDecisionCallback;
  private readonly killSwitchEnvVar: string;

  private frozen = false;
  private freezeReason = "manual freeze";
  private readonly mutex = new AsyncMutex();
  private spent = 0n;
  private readonly activeReservations = new Map<string, LocalReservation>();
  private readonly rolledBackIds = new Set<string>();
  private readonly loopWindows = new Map<string, bigint[]>();

  constructor(options: LocalWalletFirewallOptions) {
    const mode: FirewallMode = options.mode ?? "gateway";
    if (mode !== "gateway" && mode !== "agnostic") {
      throw new Error(`mode must be 'gateway' or 'agnostic' (got '${String(mode)}')`);
    }
    this.mode = mode;

    const rawMaxPerCall = options.maxPerCallMicroUsdc ?? options.maxPerCallMicro;
    if (rawMaxPerCall === undefined) {
      throw new TypeError("maxPerCallMicro (or maxPerCallMicroUsdc) is required");
    }
    this.maxPerCallMicro = assertMicroUsdc(rawMaxPerCall, "maxPerCallMicro");
    this.maxPerCallMicroUsdc = this.maxPerCallMicro;

    const rawDailyLimit = options.dailyLimitMicroUsdc ?? options.dailyLimitMicro;
    if (rawDailyLimit !== undefined) {
      this.dailyLimitMicroUsdc = assertMicroUsdc(rawDailyLimit, "dailyLimitMicroUsdc");
    }

    const rawSessionBudget = options.sessionBudgetMicro ?? this.dailyLimitMicroUsdc;
    if (rawSessionBudget === undefined) {
      throw new TypeError("sessionBudgetMicro (or dailyLimitMicroUsdc) is required");
    }
    this.sessionBudgetMicro = assertMicroUsdc(rawSessionBudget, "sessionBudgetMicro");

    if (this.sessionBudgetMicro < this.maxPerCallMicro) {
      throw new RangeError("sessionBudgetMicro must be >= maxPerCallMicro");
    }
    if (this.dailyLimitMicroUsdc !== undefined && this.dailyLimitMicroUsdc < this.maxPerCallMicro) {
      throw new RangeError("dailyLimitMicroUsdc must be >= maxPerCallMicro");
    }

    this.allowedDomains = new Set(
      (options.allowedDomains ?? [])
        .map((d) => d.trim().toLowerCase().replace(/^\[|\]$/g, ""))
        .filter(Boolean),
    );
    this.allowAnyDomain = options.allowAnyDomain ?? false;
    if (this.allowedDomains.size === 0 && !this.allowAnyDomain) {
      throw new Error("allowedDomains must be non-empty unless allowAnyDomain=true");
    }

    this.allowInsecureLocalhost = options.allowInsecureLocalhost ?? mode === "gateway";

    const resolvedNetworks = new Set<string>();
    const resolvedChainIds = new Set<bigint>();

    if (options.allowedChainIds !== undefined) {
      for (const cid of options.allowedChainIds) {
        if (typeof cid !== "bigint" || cid <= 0n) {
          throw new TypeError("allowedChainIds entries must be positive bigints");
        }
        resolvedChainIds.add(cid);
      }
    }

    if (options.allowedNetworks !== undefined) {
      for (const net of options.allowedNetworks) {
        const cleaned = net.trim();
        if (!cleaned) continue;
        resolvedNetworks.add(cleaned);
        try {
          const normalized = normalizeNetworkAndChainId(cleaned);
          resolvedNetworks.add(normalized.network);
          if (options.allowedChainIds === undefined) {
            resolvedChainIds.add(normalized.chainId);
          }
        } catch {
          // Keep custom gateway network label.
        }
      }
    } else if (options.allowedChainIds !== undefined) {
      for (const cid of resolvedChainIds) {
        resolvedNetworks.add(CHAIN_DEFAULT_NETWORK_NAME.get(cid) ?? `eip155:${cid.toString()}`);
      }
    } else if (mode === "agnostic") {
      resolvedChainIds.add(CHAIN_ID_BASE_MAINNET);
      resolvedChainIds.add(CHAIN_ID_BASE_SEPOLIA);
      resolvedNetworks.add("base");
      resolvedNetworks.add("base-sepolia");
    } else {
      resolvedNetworks.add("base-sepolia");
      resolvedChainIds.add(CHAIN_ID_BASE_SEPOLIA);
    }

    if (resolvedNetworks.size === 0) {
      throw new Error("allowedNetworks must be non-empty");
    }
    if (options.allowedChainIds !== undefined && resolvedChainIds.size === 0) {
      throw new Error("allowedChainIds must be non-empty");
    }

    this.allowedNetworks = resolvedNetworks;
    this.allowedChainIdSet = resolvedChainIds;

    const explicitAssets = new Set(
      (options.allowedAssets ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean),
    );
    this.allowAnyAsset = options.allowAnyAsset ?? false;
    if (explicitAssets.size > 0) {
      this.allowedAssetSet = explicitAssets;
    } else if (mode === "agnostic" && !this.allowAnyAsset) {
      const defaults = new Set<string>();
      for (const cid of this.allowedChainIdSet) {
        const usdc = DEFAULT_USDC_ASSETS_BY_CHAIN.get(cid);
        if (usdc) defaults.add(usdc);
      }
      if (defaults.size === 0) {
        throw new Error("allowedAssets must be non-empty for custom chain IDs");
      }
      this.allowedAssetSet = defaults;
    } else if (!this.allowAnyAsset) {
      throw new Error("allowedAssets must be non-empty unless allowAnyAsset=true");
    } else {
      this.allowedAssetSet = new Set<string>();
    }

    const threshold = options.localLoopThreshold10s ?? 5;
    if (!Number.isInteger(threshold) || threshold <= 0) {
      throw new RangeError("localLoopThreshold10s must be a positive integer");
    }
    this.loopThreshold = threshold;
    this.nowMsFn = options.nowMsFn ?? unixNowMs;
    this.onDecision = options.onDecision;
    this.killSwitchEnvVar = options.killSwitchEnvVar ?? KILL_SWITCH_ENV_VAR;

    if (options.stateFile !== undefined && options.spendStore !== undefined) {
      throw new Error("pass either stateFile or spendStore, not both");
    }
    if (options.stateFile !== undefined) {
      this.spendStore = new JsonFileSpendStore(options.stateFile, this.nowMsFn);
    } else if (options.spendStore !== undefined) {
      this.spendStore = options.spendStore;
    } else {
      this.spendStore = new InMemorySpendStore();
    }
  }

  get spentMicro(): bigint {
    return this.spent;
  }

  get remainingBudgetMicro(): bigint {
    return this.sessionBudgetMicro - this.spent;
  }

  get dailySpentMicro(): bigint {
    return this.spendStore.getDailySpend(utcDateFromMs(this.currentMs()));
  }

  get dailyRemainingMicro(): bigint | undefined {
    if (this.dailyLimitMicroUsdc === undefined) {
      return undefined;
    }
    const remaining = this.dailyLimitMicroUsdc - this.dailySpentMicro;
    return remaining < 0n ? 0n : remaining;
  }

  get allowedChainIds(): ReadonlySet<bigint> {
    return this.allowedChainIdSet;
  }

  get allowedAssets(): ReadonlySet<string> {
    return this.allowedAssetSet;
  }

  private envKillSwitchActive(): boolean {
    const val = (process.env[this.killSwitchEnvVar] ?? "").trim().toLowerCase();
    return TRUTHY_KILL_SWITCH.has(val);
  }

  get isFrozen(): boolean {
    return this.frozen || this.envKillSwitchActive();
  }

  freeze(reason = "manual freeze"): void {
    this.frozen = true;
    this.freezeReason = reason.trim() || "manual freeze";
  }

  unfreeze(): void {
    this.frozen = false;
    this.freezeReason = "manual freeze";
  }

  nowMs(): bigint {
    return this.currentMs();
  }

  private currentMs(): bigint {
    const nowMs = this.nowMsFn();
    if (typeof nowMs !== "bigint") {
      throw new TypeError("nowMsFn must return a bigint");
    }
    return nowMs;
  }

  private emitDecision(event: Omit<FirewallDecisionEvent, "timestamp" | "timestampMs">, nowMs: bigint): void {
    if (!this.onDecision) {
      return;
    }
    const fullEvent: FirewallDecisionEvent = {
      timestamp: utcIsoFromMs(nowMs),
      timestampMs: nowMs,
      ...event,
    };
    if (event.decision === "BLOCKED") {
      try {
        this.onDecision(fullEvent);
      } catch {
        // Preserve the original security error even if audit hook fails.
      }
    } else {
      this.onDecision(fullEvent);
    }
  }

  verifyNotFrozen(url = ""): void {
    if (this.frozen) {
      this.emitDecision(
        { url, amountMicroUsdc: 0n, decision: "BLOCKED", reason: "KILL_SWITCH_ACTIVE" },
        this.currentMs(),
      );
      throw new LocalFirewallError(
        "KILL_SWITCH_ACTIVE",
        `local firewall kill-switch is active (${this.freezeReason})`,
      );
    }
    if (this.envKillSwitchActive()) {
      this.emitDecision(
        { url, amountMicroUsdc: 0n, decision: "BLOCKED", reason: "KILL_SWITCH_ACTIVE" },
        this.currentMs(),
      );
      throw new LocalFirewallError(
        "KILL_SWITCH_ACTIVE",
        `local firewall kill-switch is active via env var ${this.killSwitchEnvVar}`,
      );
    }
  }

  private checkDomainAndScheme(url: string): void {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new LocalFirewallError("INVALID_URL", `invalid URL: '${url}'`);
    }
    const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      throw new LocalFirewallError(
        "INSECURE_SCHEME",
        `unsupported URL scheme '${scheme}'; only https is allowed`,
      );
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!host) {
      throw new LocalFirewallError("INVALID_URL", `URL has no hostname: '${url}'`);
    }

    const ipFamily = isIP(host);
    const isIpLiteral = ipFamily !== 0;
    let isLoopbackIp = false;
    if (isIpLiteral) {
      const cls = ipFamily === 4 ? classifyIpv4(host) : classifyIpv6(host);
      if (cls === "blocked") {
        throw new LocalFirewallError("SSRF_BLOCKED", `blocked non-public IP literal '${host}'`);
      }
      isLoopbackIp = cls === "loopback";
    }

    const isLoopbackHost = isLoopbackIp || LOOPBACK_HOSTS.has(host);
    if (isLoopbackIp && !this.allowInsecureLocalhost) {
      if (this.allowAnyDomain || this.mode === "agnostic") {
        throw new LocalFirewallError(
          "SSRF_BLOCKED",
          `loopback IP '${host}' is blocked unless allowInsecureLocalhost=true`,
        );
      }
    }

    if (!this.allowAnyDomain && !this.allowedDomains.has(host)) {
      throw new LocalFirewallError("DOMAIN_NOT_ALLOWED", `domain '${host}' is not allowed`);
    }

    if (scheme === "http" && !(this.allowInsecureLocalhost && isLoopbackHost)) {
      throw new LocalFirewallError(
        "INSECURE_SCHEME",
        `insecure http:// scheme is blocked for '${host}'; use https://`,
      );
    }

    if (this.mode === "agnostic" && isLoopbackHost && !isIpLiteral && !this.allowInsecureLocalhost) {
      throw new LocalFirewallError(
        "SSRF_BLOCKED",
        `loopback host '${host}' is blocked unless allowInsecureLocalhost=true`,
      );
    }
  }

  verifyDomain(url: string): void {
    try {
      this.checkDomainAndScheme(url);
    } catch (err) {
      if (err instanceof LocalFirewallError) {
        this.emitDecision(
          { url, amountMicroUsdc: 0n, decision: "BLOCKED", reason: err.reason },
          this.currentMs(),
        );
      }
      throw err;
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
    this.checkDomainAndScheme(url);

    const fmt = challenge.challengeFormat ?? "pay402-v1";
    if (fmt === "x402" && this.mode === "gateway") {
      throw new ProtocolVerificationError(
        "UNSUPPORTED_PROTOCOL_VERSION",
        "gateway mode only accepts pay402-v1 challenges (use mode='agnostic' for x402)",
      );
    }

    if (this.mode === "agnostic") {
      if (!this.allowedChainIdSet.has(challenge.chainId)) {
        throw new LocalFirewallError(
          "CHAIN_NOT_ALLOWED",
          `chainId ${challenge.chainId.toString()} is not in allowedChainIds`,
        );
      }
    }

    if (!this.allowedNetworks.has(challenge.network)) {
      throw new LocalFirewallError(
        "NETWORK_NOT_ALLOWED",
        `network '${challenge.network}' is not in allowedNetworks`,
      );
    }

    const assetLower = challenge.asset.toLowerCase();
    if (!this.allowAnyAsset) {
      if (!this.allowedAssetSet.has(assetLower)) {
        throw new LocalFirewallError(
          "ASSET_NOT_ALLOWED",
          `asset '${challenge.asset}' is not in allowedAssets`,
        );
      }
      for (const [knownChainId, knownUsdc] of DEFAULT_USDC_ASSETS_BY_CHAIN.entries()) {
        if (assetLower === knownUsdc && challenge.chainId !== knownChainId) {
          throw new LocalFirewallError(
            "ASSET_NOT_ALLOWED",
            `USDC asset '${challenge.asset}' does not match chainId ${challenge.chainId.toString()}`,
          );
        }
      }
    }

    const now = params.nowSecs ?? this.currentMs() / 1000n;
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

    if (fmt === "x402") {
      const scheme = (challenge.scheme ?? "exact").toLowerCase();
      if (scheme !== "exact") {
        throw new ProtocolVerificationError(
          "UNSUPPORTED_PAYMENT_SCHEME",
          `unsupported x402 scheme '${scheme}'`,
        );
      }
      if (challenge.payTo.toLowerCase() === ZERO_ADDRESS) {
        throw new ProtocolVerificationError("INVALID_PAY_TO", "x402 payTo address must be non-zero");
      }
      return expectedRequestHash;
    }

    if (challenge.feeBps > MAX_FEE_BPS) {
      throw new ProtocolVerificationError(
        "FEE_BPS_EXCEEDED",
        `challenge feeBps ${challenge.feeBps} exceeds max ${MAX_FEE_BPS}`,
      );
    }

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
    const nowMs = this.currentMs();
    const nowSecs = nowMs / 1000n;
    const utcDate = utcDateFromMs(nowMs);
    let amount = 0n;
    let requestHash: string | undefined;

    try {
      if (this.frozen) {
        throw new LocalFirewallError(
          "KILL_SWITCH_ACTIVE",
          `local firewall kill-switch is active (${this.freezeReason})`,
        );
      }
      if (this.envKillSwitchActive()) {
        throw new LocalFirewallError(
          "KILL_SWITCH_ACTIVE",
          `local firewall kill-switch is active via env var ${this.killSwitchEnvVar}`,
        );
      }

      amount = assertMicroUsdc(params.challenge.amountMicroUsdc, "amountMicroUsdc");

      requestHash = this.verifyChallengeIntegrity({
        ...params,
        nowSecs,
      });

      return await this.mutex.runExclusive(() => {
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

        if (this.dailyLimitMicroUsdc !== undefined) {
          const currentDaily = this.spendStore.getDailySpend(utcDate);
          if (currentDaily + amount > this.dailyLimitMicroUsdc) {
            throw new LocalFirewallError(
              "DAILY_LIMIT_EXCEEDED",
              `daily spend ${(currentDaily + amount).toString()} exceeds dailyLimitMicroUsdc ${this.dailyLimitMicroUsdc.toString()}`,
            );
          }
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
        this.spendStore.addDailySpend(utcDate, amount);

        const reservation: LocalReservation = {
          reservationId: randomUUID(),
          amountMicroUsdc: amount,
          url: params.url,
          requestHash: requestHash!,
          utcDate,
        };
        this.activeReservations.set(reservation.reservationId, reservation);

        try {
          this.emitDecision(
            {
              url: params.url,
              amountMicroUsdc: amount,
              decision: "ALLOW",
              reason: "OK",
              network: params.challenge.network,
              chainId: params.challenge.chainId,
              asset: params.challenge.asset.toLowerCase(),
              requestHash,
            },
            nowMs,
          );
        } catch (err) {
          // Fail-closed rollback if ALLOW audit hook throws.
          this.activeReservations.delete(reservation.reservationId);
          const nextSpent = this.spent - amount;
          this.spent = nextSpent < 0n ? 0n : nextSpent;
          this.spendStore.subtractDailySpend(utcDate, amount);
          active.pop();
          throw err;
        }

        return reservation;
      });
    } catch (err) {
      const reason =
        err instanceof LocalFirewallError || err instanceof ProtocolVerificationError
          ? err.reason
          : err instanceof Error
            ? err.name
            : "ERROR";
      this.emitDecision(
        {
          url: params.url,
          amountMicroUsdc: amount,
          decision: "BLOCKED",
          reason,
          network: params.challenge.network,
          chainId: params.challenge.chainId,
          asset: params.challenge.asset.toLowerCase(),
          requestHash,
        },
        nowMs,
      );
      throw err;
    }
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
      if (reservation.utcDate) {
        this.spendStore.subtractDailySpend(reservation.utcDate, reservation.amountMicroUsdc);
      }
      return true;
    });
  }
}
