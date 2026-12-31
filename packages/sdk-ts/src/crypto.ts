import { createHash } from "node:crypto";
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

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_N_HALF = SECP256K1_N / 2n;

const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX_PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const INTEGER_LITERAL_RE = /^\d+$/;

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
  };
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

