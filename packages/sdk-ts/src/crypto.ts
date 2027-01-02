import { createHash, randomBytes } from "node:crypto";
import { encodeAbiParameters, keccak256, parseAbiParameters, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ProtocolError, ProtocolVerificationError } from "./errors.js";

export const PROTOCOL_VERSION = "pay402-v1";
export const MAX_PAYMENT_HEADER_BYTES = 16 * 1024;
export const MAX_FEE_BPS = 500;
export const MAX_AUTH_WINDOW_SECS = 120n;
export const DEFAULT_VALID_AFTER_SKEW_SECS = 15n;

export const HEADER_PAYMENT_REQUIRED = "X-PAYMENT-REQUIRED";
export const HEADER_PAYMENT = "X-PAYMENT";
export const HEADER_PAYMENT_RESPONSE = "X-PAYMENT-RESPONSE";
export const HEADER_AGENT_POLICY_KEY = "X-AGENT-POLICY-KEY";
export const HEADER_FIREWALL_DAILY_REMAINING = "X-FIREWALL-DAILY-REMAINING";

export const HEADER_X402_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_X402_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_X402_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";
export const KILL_SWITCH_ENV_VAR = "PAY402_KILL_SWITCH";

export const CHAIN_ID_BASE_MAINNET = 8453n;
export const CHAIN_ID_BASE_SEPOLIA = 84532n;
export const USDC_BASE_MAINNET = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as const;
export const USDC_BASE_SEPOLIA = "0x036cbd53842c5426634e7929541ec2318f3dcf7e" as const;

export const DEFAULT_USDC_ASSETS_BY_CHAIN: ReadonlyMap<bigint, `0x${string}`> = new Map([
  [CHAIN_ID_BASE_MAINNET, USDC_BASE_MAINNET],
  [CHAIN_ID_BASE_SEPOLIA, USDC_BASE_SEPOLIA],
]);

const DEFAULT_EIP712_DOMAIN_BY_CHAIN: ReadonlyMap<bigint, readonly [string, string]> = new Map([
  [CHAIN_ID_BASE_MAINNET, ["USD Coin", "2"] as const],
  [CHAIN_ID_BASE_SEPOLIA, ["USDC", "2"] as const],
]);

export const ZERO_BYTES32 = `0x${"00".repeat(32)}` as Hex;
export const ZERO_ADDRESS = `0x${"00".repeat(40)}` as `0x${string}`;

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_N_HALF = SECP256K1_N / 2n;

const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX_PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const INTEGER_LITERAL_RE = /^\d+$/;
const CAIP2_EIP155_RE = /^eip155:(\d+)$/;

const NONCE_ABI_PARAMS = parseAbiParameters(
  "uint256 chainId, address splitter, address provider, uint16 feeBps, bytes32 requestHash, bytes32 salt",
);

export function assertMicroUsdc(value: unknown, name = "amountMicroUsdc"): bigint {
  if (typeof value !== "bigint") {
    throw new TypeError(`${name} must be a strict bigint micro-USDC value (got ${typeof value})`);
  }
  if (value < 0n) {
    throw new RangeError(`${name} must be non-negative (got ${value.toString()})`);
  }
  return value;
}

export function unixNowSecs(): bigint {
  return BigInt(Date.now()) / 1000n;
}

export function unixNowMs(): bigint {
  return BigInt(Date.now());
}

function assertAddress(value: unknown, field: string): `0x${string}` {
  if (typeof value !== "string" || !HEX_ADDRESS_RE.test(value)) {
    throw new ProtocolError(`invalid EVM address for field '${field}'`);
  }
  return value.toLowerCase() as `0x${string}`;
}

function assertBytes32(value: unknown, field: string): Hex {
  if (typeof value !== "string" || !HEX_BYTES32_RE.test(value)) {
    throw new ProtocolError(`invalid bytes32 hex for field '${field}'`);
  }
  return value.toLowerCase() as Hex;
}

function parseExactJsonBigInt(rawToken: string, field: string): bigint {
  if (!INTEGER_LITERAL_RE.test(rawToken)) {
    throw new ProtocolError(`field '${field}' must be an unsigned integer literal`);
  }
  return assertMicroUsdc(BigInt(rawToken), field);
}

/**
 * Extracts exact unsigned integer literals from a JSON object string for specified fields
 * before JS `JSON.parse` can lose precision or accept decimal notation on monetary values.
 */
function extractExactJsonIntegerField(jsonText: string, field: string): bigint | undefined {
  const pattern = new RegExp(`"${field}"\\s*:\\s*([^,\\s}\\]]+)`);
  const match = pattern.exec(jsonText);
  if (!match || match[1] === undefined) {
    return undefined;
  }
  return parseExactJsonBigInt(match[1], field);
}

export function normalizeRequestPath(pathAndQuery: string): string {
  const qIndex = pathAndQuery.indexOf("?");
  const rawPath = qIndex >= 0 ? pathAndQuery.slice(0, qIndex) : pathAndQuery;
  const query = qIndex >= 0 ? pathAndQuery.slice(qIndex + 1) : "";

  let collapsed = "";
  let prevSlash = false;
  for (const ch of rawPath) {
    if (ch === "/") {
      if (!prevSlash) {
        collapsed += "/";
      }
      prevSlash = true;
    } else {
      collapsed += ch;
      prevSlash = false;
    }
  }

  if (!collapsed.startsWith("/")) {
    collapsed = "/" + collapsed;
  }
  while (collapsed.length > 1 && collapsed.endsWith("/")) {
    collapsed = collapsed.slice(0, -1);
  }

  return query.length > 0 ? `${collapsed}?${query}` : collapsed;
}

export function extractPathAndQuery(url: string): string {
  const parsed = new URL(url);
  const path = parsed.pathname || "/";
  return parsed.search ? `${path}${parsed.search}` : path;
}

export function computeRequestHash(
  method: string,
  path: string,
  mcpTool: string | undefined,
  body: Uint8Array,
): Hex {
  const normalized = normalizeRequestPath(path);
  const hash = createHash("sha256");
  hash.update(method.trim().toUpperCase(), "ascii");
  hash.update("\n", "utf8");
  hash.update(normalized, "utf8");
  hash.update("\n", "utf8");
  hash.update(mcpTool ?? "", "utf8");
  hash.update("\n", "utf8");
  hash.update(body);
  return `0x${hash.digest("hex")}` as Hex;
}

export function encodeNoncePreimage(
  chainId: bigint,
  splitter: string,
  provider: string,
  feeBps: number,
  requestHash: string,
  salt: string,
): Hex {
  if (typeof chainId !== "bigint" || chainId <= 0n) {
    throw new TypeError("chainId must be a positive bigint");
  }
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_FEE_BPS) {
    throw new RangeError(`feeBps must be an integer in 0..=${MAX_FEE_BPS}`);
  }
  const splitterAddr = assertAddress(splitter, "splitter");
  const providerAddr = assertAddress(provider, "provider");
  const reqHashHex = assertBytes32(requestHash, "requestHash");
  const saltHex = assertBytes32(salt, "salt");

  const encoded = encodeAbiParameters(NONCE_ABI_PARAMS, [
    chainId,
    splitterAddr,
    providerAddr,
    feeBps,
    reqHashHex,
    saltHex,
  ]);
  // 0x + 192 bytes * 2 hex chars = 386 chars
  if (encoded.length !== 386) {
    throw new ProtocolError(`expected 192-byte ABI preimage, got ${(encoded.length - 2) / 2} bytes`);
  }
  return encoded;
}

export function computeNonce(
  chainId: bigint,
  splitter: string,
  provider: string,
  feeBps: number,
  requestHash: string,
  salt: string,
): Hex {
  const preimage = encodeNoncePreimage(chainId, splitter, provider, feeBps, requestHash, salt);
  return keccak256(preimage).toLowerCase() as Hex;
}

export function encodeBase64JsonString(jsonText: string): string {
  const encoded = Buffer.from(jsonText, "utf8").toString("base64");
  if (encoded.length > MAX_PAYMENT_HEADER_BYTES) {
    throw new ProtocolError(
      `encoded payment header (${encoded.length} bytes) exceeds limit ${MAX_PAYMENT_HEADER_BYTES}`,
    );
  }
  return encoded;
}

export function decodeBase64JsonText(encoded: string): string {
  if (typeof encoded !== "string" || encoded.length === 0) {
    throw new ProtocolError("payment header must be a non-empty string");
  }
  if (encoded.length > MAX_PAYMENT_HEADER_BYTES) {
    throw new ProtocolError(
      `payment header (${encoded.length} bytes) exceeds limit ${MAX_PAYMENT_HEADER_BYTES}`,
    );
  }
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length > MAX_PAYMENT_HEADER_BYTES) {
    throw new ProtocolError(
      `decoded payment payload (${decoded.length} bytes) exceeds limit ${MAX_PAYMENT_HEADER_BYTES}`,
    );
  }
  return decoded.toString("utf8");
}

function parseStrictUint(value: unknown, field: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new ProtocolError(`field '${field}' must be non-negative`);
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
      throw new ProtocolError(`field '${field}' must be a non-negative safe integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    if (!INTEGER_LITERAL_RE.test(value)) {
      throw new ProtocolError(`field '${field}' must be a decimal unsigned integer string`);
    }
    return BigInt(value);
  }
  throw new ProtocolError(`field '${field}' must be an unsigned integer`);
}

export function normalizeNetworkAndChainId(network: string): { network: string; chainId: bigint } {
  if (typeof network !== "string" || !network.trim()) {
    throw new ProtocolError("challenge field 'network' must be a non-empty string");
  }
  const raw = network.trim().toLowerCase();
  if (raw === "base" || raw === "base-mainnet" || raw === "eip155:8453") {
    return { network: "base", chainId: CHAIN_ID_BASE_MAINNET };
  }
  if (raw === "base-sepolia" || raw === "eip155:84532") {
    return { network: "base-sepolia", chainId: CHAIN_ID_BASE_SEPOLIA };
  }
  const match = CAIP2_EIP155_RE.exec(raw);
  if (match && match[1] !== undefined) {
    const chainId = BigInt(match[1]);
    if (chainId <= 0n) {
      throw new ProtocolError(`invalid CAIP-2 chain id in network '${network}'`);
    }
    return { network: `eip155:${chainId.toString()}`, chainId };
  }
  throw new ProtocolError(`unsupported payment network '${network}'`);
}

function decodeHeaderOrJsonObject(raw: string): { jsonText: string; parsed: Record<string, unknown> } {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new ProtocolError("payment header must be a non-empty string");
  }
  const trimmed = raw.trim();
  if (Buffer.byteLength(trimmed, "utf8") > MAX_PAYMENT_HEADER_BYTES) {
    throw new ProtocolError(`payment header exceeds limit ${MAX_PAYMENT_HEADER_BYTES} bytes`);
  }
  const jsonText = trimmed.startsWith("{") ? trimmed : decodeBase64JsonText(trimmed);
  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(jsonText);
  } catch (err) {
    throw new ProtocolError(`invalid JSON in payment header: ${String(err)}`);
  }
  if (!parsedUnknown || typeof parsedUnknown !== "object" || Array.isArray(parsedUnknown)) {
    throw new ProtocolError("payment header JSON must be an object");
  }
  return { jsonText, parsed: parsedUnknown as Record<string, unknown> };
}

export interface PaymentChallenge {
  readonly protocolVersion: string;
  readonly requestId: string;
  readonly network: string;
  readonly chainId: bigint;
  readonly asset: `0x${string}`;
  readonly payTo: `0x${string}`;
  readonly provider: `0x${string}`;
  readonly amountMicroUsdc: bigint;
  readonly feeMicroUsdc: bigint;
  readonly feeBps: number;
  readonly requestHash: Hex;
  readonly salt: Hex;
  readonly nonce: Hex;
  readonly validBefore: bigint;
  readonly resource: string;
  readonly eip712Name: string;
  readonly eip712Version: string;
  readonly challengeFormat?: "pay402-v1" | "x402";
  readonly x402Version?: number;
  readonly scheme?: string;
  readonly rawNetwork?: string;
  readonly paymentHeaderName?: string;
}

export function parsePaymentChallengeHeader(headerValue: string): PaymentChallenge {
  const jsonText = decodeBase64JsonText(headerValue);
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ProtocolError("payment challenge JSON must be an object");
    }
    raw = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof ProtocolError) {
      throw err;
    }
    throw new ProtocolError(`invalid JSON in payment challenge: ${String(err)}`);
  }

  if (raw.protocolVersion !== PROTOCOL_VERSION) {
    throw new ProtocolVerificationError(
      "UNSUPPORTED_PROTOCOL_VERSION",
      `expected '${PROTOCOL_VERSION}', got '${String(raw.protocolVersion)}'`,
    );
  }

  const amountMicroUsdc = extractExactJsonIntegerField(jsonText, "amountMicroUsdc");
  const feeMicroUsdc = extractExactJsonIntegerField(jsonText, "feeMicroUsdc");
  const chainId = extractExactJsonIntegerField(jsonText, "chainId");
  const validBefore = extractExactJsonIntegerField(jsonText, "validBefore");
  if (
    amountMicroUsdc === undefined ||
    feeMicroUsdc === undefined ||
    chainId === undefined ||
    validBefore === undefined
  ) {
    throw new ProtocolError("missing integer fields in payment challenge");
  }
  if (chainId <= 0n || validBefore <= 0n) {
    throw new ProtocolError("challenge chainId and validBefore must be positive integers");
  }

  if (typeof raw.feeBps !== "number" || !Number.isInteger(raw.feeBps) || raw.feeBps < 0) {
    throw new ProtocolError("challenge feeBps must be a non-negative integer");
  }

  if (
    typeof raw.requestId !== "string" ||
    typeof raw.network !== "string" ||
    typeof raw.resource !== "string" ||
    typeof raw.eip712Name !== "string" ||
    typeof raw.eip712Version !== "string"
  ) {
    throw new ProtocolError("missing string fields in payment challenge");
  }

  return {
    protocolVersion: raw.protocolVersion,
    requestId: raw.requestId,
    network: raw.network,
    chainId,
    asset: assertAddress(raw.asset, "asset"),
    payTo: assertAddress(raw.payTo, "payTo"),
    provider: assertAddress(raw.provider, "provider"),
    amountMicroUsdc,
    feeMicroUsdc,
    feeBps: raw.feeBps,
    requestHash: assertBytes32(raw.requestHash, "requestHash"),
    salt: assertBytes32(raw.salt, "salt"),
    nonce: assertBytes32(raw.nonce, "nonce"),
    validBefore,
    resource: raw.resource,
    eip712Name: raw.eip712Name,
    eip712Version: raw.eip712Version,
    challengeFormat: "pay402-v1",
    scheme: "exact",
    paymentHeaderName: HEADER_PAYMENT,
  };
}

function parseX402AcceptCandidate(params: {
  accept: Record<string, unknown>;
  x402Version: number;
  paymentHeaderName: string;
  url: string;
  nowSecs: bigint;
  envelopeResource: string;
}): PaymentChallenge {
  const { accept, x402Version, paymentHeaderName, url, nowSecs, envelopeResource } = params;
  const scheme = String(accept.scheme ?? "").trim().toLowerCase();
  if (scheme !== "exact") {
    throw new ProtocolVerificationError(
      "UNSUPPORTED_PAYMENT_SCHEME",
      `unsupported x402 scheme '${scheme}', only 'exact' is allowed`,
    );
  }

  if (typeof accept.network !== "string" || !accept.network.trim()) {
    throw new ProtocolError("missing x402 field 'network'");
  }
  const rawNetwork = accept.network.trim();
  const { network, chainId } = normalizeNetworkAndChainId(rawNetwork);

  let amountMicroUsdc: bigint;
  if ("amount" in accept && accept.amount !== undefined) {
    amountMicroUsdc = parseStrictUint(accept.amount, "amount");
  } else if ("maxAmountRequired" in accept && accept.maxAmountRequired !== undefined) {
    amountMicroUsdc = parseStrictUint(accept.maxAmountRequired, "maxAmountRequired");
  } else {
    throw new ProtocolError("missing x402 amount field ('amount' or 'maxAmountRequired')");
  }

  const asset = assertAddress(accept.asset, "asset");
  const payTo = assertAddress(accept.payTo, "payTo");
  if (payTo === ZERO_ADDRESS) {
    throw new ProtocolError("x402 field 'payTo' must be a non-zero address");
  }

  let validBefore: bigint;
  if ("validBefore" in accept && accept.validBefore !== undefined && accept.validBefore !== null) {
    validBefore = parseStrictUint(accept.validBefore, "validBefore");
    if (validBefore <= 0n) {
      throw new ProtocolError("x402 field 'validBefore' must be positive");
    }
  } else {
    const rawTimeout = accept.maxTimeoutSeconds ?? 60;
    const timeoutSecs = parseStrictUint(rawTimeout, "maxTimeoutSeconds");
    if (timeoutSecs <= 0n) {
      throw new ProtocolError("x402 field 'maxTimeoutSeconds' must be positive");
    }
    const capped = timeoutSecs > MAX_AUTH_WINDOW_SECS ? MAX_AUTH_WINDOW_SECS : timeoutSecs;
    validBefore = nowSecs + capped;
  }

  const extra =
    accept.extra && typeof accept.extra === "object" && !Array.isArray(accept.extra)
      ? (accept.extra as Record<string, unknown>)
      : {};
  const defaults = DEFAULT_EIP712_DOMAIN_BY_CHAIN.get(chainId) ?? (["USD Coin", "2"] as const);
  const eip712Name = typeof extra.name === "string" && extra.name ? extra.name : defaults[0];
  const eip712Version =
    typeof extra.version === "string" && extra.version ? extra.version : defaults[1];

  const nonce: Hex =
    accept.nonce !== undefined && accept.nonce !== null
      ? assertBytes32(accept.nonce, "nonce")
      : (`0x${randomBytes(32).toString("hex")}` as Hex);

  const resource =
    typeof accept.resource === "string" && accept.resource
      ? accept.resource
      : envelopeResource || (url ? extractPathAndQuery(url) : "/");

  return {
    protocolVersion: `x402-v${x402Version}`,
    requestId: typeof accept.requestId === "string" ? accept.requestId : "",
    network,
    chainId,
    asset,
    payTo,
    provider: payTo,
    amountMicroUsdc,
    feeMicroUsdc: 0n,
    feeBps: 0,
    requestHash: ZERO_BYTES32,
    salt: ZERO_BYTES32,
    nonce,
    validBefore,
    resource,
    eip712Name,
    eip712Version,
    challengeFormat: "x402",
    x402Version,
    scheme: "exact",
    rawNetwork,
    paymentHeaderName,
  };
}

function parseX402Envelope(params: {
  data: Record<string, unknown>;
  fromV2Header: boolean;
  url: string;
  nowSecs: bigint;
  allowedChainIds?: ReadonlySet<bigint>;
  allowedAssets?: ReadonlySet<string>;
}): PaymentChallenge {
  const { data, fromV2Header, url, nowSecs, allowedChainIds, allowedAssets } = params;
  let x402Version: number;
  if (data.x402Version !== undefined) {
    if (
      typeof data.x402Version !== "number" ||
      !Number.isInteger(data.x402Version) ||
      data.x402Version <= 0
    ) {
      throw new ProtocolError("x402Version must be a positive integer");
    }
    x402Version = data.x402Version;
  } else {
    x402Version = fromV2Header ? 2 : 1;
  }

  const paymentHeaderName =
    fromV2Header || x402Version >= 2 ? HEADER_X402_PAYMENT_SIGNATURE : HEADER_PAYMENT;

  let envelopeResource = "";
  if (typeof data.resource === "string") {
    envelopeResource = data.resource;
  } else if (
    data.resource &&
    typeof data.resource === "object" &&
    !Array.isArray(data.resource) &&
    typeof (data.resource as Record<string, unknown>).url === "string"
  ) {
    envelopeResource = (data.resource as Record<string, unknown>).url as string;
  }

  let candidatesRaw: unknown[];
  if (Array.isArray(data.accepts)) {
    candidatesRaw = data.accepts;
  } else if ("scheme" in data) {
    candidatesRaw = [data];
  } else {
    throw new ProtocolError("x402 402 challenge missing 'accepts' array");
  }

  const exactCandidates: PaymentChallenge[] = [];
  let lastSchemeErr: ProtocolVerificationError | undefined;
  for (const item of candidatesRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const scheme = String(rec.scheme ?? "").trim().toLowerCase();
    if (scheme !== "exact") {
      lastSchemeErr = new ProtocolVerificationError(
        "UNSUPPORTED_PAYMENT_SCHEME",
        `unsupported x402 scheme '${scheme}', only 'exact' is allowed`,
      );
      continue;
    }
    exactCandidates.push(
      parseX402AcceptCandidate({
        accept: rec,
        x402Version,
        paymentHeaderName,
        url,
        nowSecs,
        envelopeResource,
      }),
    );
  }

  const first = exactCandidates[0];
  if (!first) {
    if (lastSchemeErr) {
      throw lastSchemeErr;
    }
    throw new ProtocolVerificationError(
      "UNSUPPORTED_PAYMENT_SCHEME",
      "x402 challenge contains no supported 'exact' payment options",
    );
  }

  const hasChainFilter = allowedChainIds !== undefined && allowedChainIds.size > 0;
  const hasAssetFilter = allowedAssets !== undefined && allowedAssets.size > 0;
  if (hasChainFilter || hasAssetFilter) {
    for (const candidate of exactCandidates) {
      const chainOk = !hasChainFilter || allowedChainIds.has(candidate.chainId);
      const assetOk = !hasAssetFilter || allowedAssets.has(candidate.asset.toLowerCase());
      if (chainOk && assetOk) {
        return candidate;
      }
    }
  }

  return first;
}

export function parseHttp402Challenge(params: {
  headers: Headers;
  body?: Uint8Array;
  url?: string;
  nowSecs?: bigint;
  allowedChainIds?: ReadonlySet<bigint>;
  allowedAssets?: ReadonlySet<string>;
}): PaymentChallenge {
  const { headers, body, url = "", allowedChainIds, allowedAssets } = params;
  const nowSecs = params.nowSecs ?? unixNowSecs();

  // 1. X-PAYMENT-REQUIRED (Pay402 pay402-v1 or x402)
  const pay402Hdr = headers.get(HEADER_PAYMENT_REQUIRED);
  if (pay402Hdr && pay402Hdr.trim()) {
    const { parsed } = decodeHeaderOrJsonObject(pay402Hdr);
    if ("protocolVersion" in parsed) {
      const b64 = pay402Hdr.trim().startsWith("{")
        ? encodeBase64JsonString(pay402Hdr.trim())
        : pay402Hdr.trim();
      return parsePaymentChallengeHeader(b64);
    }
    return parseX402Envelope({
      data: parsed,
      fromV2Header: false,
      url,
      nowSecs,
      allowedChainIds,
      allowedAssets,
    });
  }

  // 2. PAYMENT-REQUIRED (x402 v2)
  const x402Hdr = headers.get(HEADER_X402_PAYMENT_REQUIRED);
  if (x402Hdr && x402Hdr.trim()) {
    const { parsed } = decodeHeaderOrJsonObject(x402Hdr);
    if ("protocolVersion" in parsed) {
      const b64 = x402Hdr.trim().startsWith("{")
        ? encodeBase64JsonString(x402Hdr.trim())
        : x402Hdr.trim();
      return parsePaymentChallengeHeader(b64);
    }
    return parseX402Envelope({
      data: parsed,
      fromV2Header: true,
      url,
      nowSecs,
      allowedChainIds,
      allowedAssets,
    });
  }

  // 3. HTTP 402 JSON body (`accepts[]`, x402 v1)
  if (body && body.byteLength > 0) {
    if (body.byteLength > MAX_PAYMENT_HEADER_BYTES) {
      throw new ProtocolError(
        `HTTP 402 challenge body (${body.byteLength} bytes) exceeds limit ${MAX_PAYMENT_HEADER_BYTES}`,
      );
    }
    let parsedUnknown: unknown;
    const text = new TextDecoder().decode(body);
    try {
      parsedUnknown = JSON.parse(text);
    } catch (err) {
      throw new ProtocolError(`invalid JSON in HTTP 402 challenge body: ${String(err)}`);
    }
    if (!parsedUnknown || typeof parsedUnknown !== "object" || Array.isArray(parsedUnknown)) {
      throw new ProtocolError("HTTP 402 challenge body must be a JSON object");
    }
    const parsed = parsedUnknown as Record<string, unknown>;
    if ("protocolVersion" in parsed) {
      return parsePaymentChallengeHeader(encodeBase64JsonString(text));
    }
    return parseX402Envelope({
      data: parsed,
      fromV2Header: false,
      url,
      nowSecs,
      allowedChainIds,
      allowedAssets,
    });
  }

  throw new ProtocolError(
    `HTTP 402 response missing ${HEADER_PAYMENT_REQUIRED}, ${HEADER_X402_PAYMENT_REQUIRED}, or x402 body`,
  );
}

function parseGenericPaymentResponse(
  data: Record<string, unknown>,
  fallbackAmountMicro: bigint,
): PaymentResponseHeader {
  const txHashRaw = data.txHash ?? data.transaction;
  let status: string;
  if (typeof data.status === "string" && data.status) {
    status = data.status;
  } else if (data.success === true) {
    status = "settled";
  } else if (data.success === false) {
    status = "failed";
  } else {
    status = "unknown";
  }

  const amountMicroUsdc =
    "amountMicroUsdc" in data && data.amountMicroUsdc !== undefined
      ? parseStrictUint(data.amountMicroUsdc, "amountMicroUsdc")
      : assertMicroUsdc(fallbackAmountMicro, "fallbackAmountMicro");
  const feeMicroUsdc =
    "feeMicroUsdc" in data && data.feeMicroUsdc !== undefined
      ? parseStrictUint(data.feeMicroUsdc, "feeMicroUsdc")
      : 0n;

  return {
    requestId: typeof data.requestId === "string" ? data.requestId : "",
    ledgerId: typeof data.ledgerId === "string" ? data.ledgerId : undefined,
    status,
    txHash: typeof txHashRaw === "string" ? txHashRaw : undefined,
    network: typeof data.network === "string" ? data.network : "",
    payer: typeof data.payer === "string" ? data.payer : "",
    amountMicroUsdc,
    feeMicroUsdc,
  };
}

export function parsePaymentResponseFromHeaders(
  headers: Headers,
  fallbackAmountMicro = 0n,
): PaymentResponseHeader | undefined {
  const pay402Hdr = headers.get(HEADER_PAYMENT_RESPONSE);
  if (pay402Hdr && pay402Hdr.trim()) {
    const { parsed } = decodeHeaderOrJsonObject(pay402Hdr);
    if ("amountMicroUsdc" in parsed && "requestId" in parsed) {
      return parsePaymentResponseHeader(pay402Hdr);
    }
    return parseGenericPaymentResponse(parsed, fallbackAmountMicro);
  }
  const x402Hdr = headers.get(HEADER_X402_PAYMENT_RESPONSE);
  if (x402Hdr && x402Hdr.trim()) {
    const { parsed } = decodeHeaderOrJsonObject(x402Hdr);
    return parseGenericPaymentResponse(parsed, fallbackAmountMicro);
  }
  return undefined;
}

export interface PaymentResponseHeader {
  readonly requestId: string;
  readonly ledgerId?: string;
  readonly status: string;
  readonly txHash?: string;
  readonly network: string;
  readonly payer: string;
  readonly amountMicroUsdc: bigint;
  readonly feeMicroUsdc: bigint;
}

export function parsePaymentResponseHeader(headerValue: string): PaymentResponseHeader {
  const jsonText = decodeBase64JsonText(headerValue);
  const raw = JSON.parse(jsonText) as Record<string, unknown>;
  const amountMicroUsdc = extractExactJsonIntegerField(jsonText, "amountMicroUsdc");
  const feeMicroUsdc = extractExactJsonIntegerField(jsonText, "feeMicroUsdc");
  if (amountMicroUsdc === undefined || feeMicroUsdc === undefined) {
    throw new ProtocolError("missing integer fields in X-PAYMENT-RESPONSE");
  }
  return {
    requestId: String(raw.requestId),
    ledgerId: typeof raw.ledgerId === "string" ? raw.ledgerId : undefined,
    status: String(raw.status),
    txHash: typeof raw.txHash === "string" ? raw.txHash : undefined,
    network: String(raw.network),
    payer: String(raw.payer),
    amountMicroUsdc,
    feeMicroUsdc,
  };
}

export function deriveWalletAddress(privateKey: string): `0x${string}` {
  if (!HEX_PRIVATE_KEY_RE.test(privateKey)) {
    throw new TypeError("privateKey must be a 0x-prefixed 32-byte hex string");
  }
  const account = privateKeyToAccount(privateKey as Hex);
  return account.address.toLowerCase() as `0x${string}`;
}

function normalizeLowSSignature(sigHex: Hex): Hex {
  const raw = sigHex.slice(2);
  if (raw.length !== 130) {
    throw new ProtocolError(`expected 65-byte ECDSA signature, got ${raw.length / 2} bytes`);
  }
  const rHex = raw.slice(0, 64);
  let s = BigInt("0x" + raw.slice(64, 128));
  let v = Number.parseInt(raw.slice(128, 130), 16);
  if (v === 0 || v === 1) {
    v += 27;
  }
  if (v !== 27 && v !== 28) {
    throw new ProtocolError(`invalid signature recovery id: ${v}`);
  }
  if (BigInt("0x" + rHex) === 0n || s === 0n) {
    throw new ProtocolError("zero signature scalar");
  }
  if (s > SECP256K1_N_HALF) {
    s = SECP256K1_N - s;
    v = v === 27 ? 28 : 27;
  }
  const sHex = s.toString(16).padStart(64, "0");
  const vHex = v.toString(16).padStart(2, "0");
  return `0x${rHex}${sHex}${vHex}` as Hex;
}

/**
 * Serializes `PaymentProof` with unquoted JSON integers for `bigint` fields
 * so `serde_json` decodes `MicroUsdc(u64)` with zero floating-point conversion.
 */
export function serializePaymentProofJson(params: {
  protocolVersion: string;
  network: string;
  from: `0x${string}`;
  to: `0x${string}`;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
  signature: Hex;
}): string {
  const value = assertMicroUsdc(params.value, "authorization.value");
  const validAfter = assertMicroUsdc(params.validAfter, "authorization.validAfter");
  const validBefore = assertMicroUsdc(params.validBefore, "authorization.validBefore");

  return (
    `{"protocolVersion":${JSON.stringify(params.protocolVersion)},` +
    `"network":${JSON.stringify(params.network)},` +
    `"authorization":{"from":${JSON.stringify(params.from)},` +
    `"to":${JSON.stringify(params.to)},` +
    `"value":${value.toString()},` +
    `"validAfter":${validAfter.toString()},` +
    `"validBefore":${validBefore.toString()},` +
    `"nonce":${JSON.stringify(params.nonce)}},` +
    `"signature":${JSON.stringify(params.signature)}}`
  );
}

export async function signReceiveWithAuthorization(
  privateKey: string,
  challenge: PaymentChallenge,
  nowSecs?: bigint,
): Promise<string> {
  if (!HEX_PRIVATE_KEY_RE.test(privateKey)) {
    throw new TypeError("privateKey must be a 0x-prefixed 32-byte hex string");
  }
  const value = assertMicroUsdc(challenge.amountMicroUsdc, "amountMicroUsdc");
  const now = nowSecs ?? unixNowSecs();

  let validAfter = now > DEFAULT_VALID_AFTER_SKEW_SECS ? now - DEFAULT_VALID_AFTER_SKEW_SECS : 0n;
  const minValidAfter =
    challenge.validBefore > MAX_AUTH_WINDOW_SECS
      ? challenge.validBefore - MAX_AUTH_WINDOW_SECS
      : 0n;
  if (validAfter < minValidAfter) {
    validAfter = minValidAfter;
  }
  if (validAfter >= challenge.validBefore) {
    throw new ProtocolVerificationError(
      "CHALLENGE_EXPIRED",
      `cannot construct valid window (validAfter=${validAfter.toString()}, validBefore=${challenge.validBefore.toString()})`,
    );
  }

  const account = privateKeyToAccount(privateKey as Hex);
  const rawSig = await account.signTypedData({
    domain: {
      name: challenge.eip712Name,
      version: challenge.eip712Version,
      chainId: challenge.chainId,
      verifyingContract: challenge.asset,
    },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "ReceiveWithAuthorization",
    message: {
      from: account.address,
      to: challenge.payTo,
      value,
      validAfter,
      validBefore: challenge.validBefore,
      nonce: challenge.nonce,
    },
  });

  const sigHex = normalizeLowSSignature(rawSig);
  if (challenge.challengeFormat === "x402") {
    const x402Json = JSON.stringify({
      x402Version: challenge.x402Version ?? 1,
      scheme: "exact",
      network: challenge.rawNetwork ?? challenge.network,
      payload: {
        signature: sigHex,
        authorization: {
          from: account.address.toLowerCase(),
          to: challenge.payTo,
          value: value.toString(),
          validAfter: validAfter.toString(),
          validBefore: challenge.validBefore.toString(),
          nonce: challenge.nonce,
        },
      },
    });
    return encodeBase64JsonString(x402Json);
  }

  const proofJson = serializePaymentProofJson({
    protocolVersion: PROTOCOL_VERSION,
    network: challenge.network,
    from: account.address.toLowerCase() as `0x${string}`,
    to: challenge.payTo,
    value,
    validAfter,
    validBefore: challenge.validBefore,
    nonce: challenge.nonce,
    signature: sigHex,
  });

  return encodeBase64JsonString(proofJson);
}

