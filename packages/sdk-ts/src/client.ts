import util from "node:util";
import {
  assertMicroUsdc,
  deriveWalletAddress,
  HEADER_AGENT_POLICY_KEY,
  HEADER_FIREWALL_DAILY_REMAINING,
  HEADER_PAYMENT,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  parsePaymentChallengeHeader,
  parsePaymentResponseHeader,
  signReceiveWithAuthorization,
  type PaymentChallenge,
  type PaymentResponseHeader,
} from "./crypto.js";
import { GatewayBlockedError, ProtocolError } from "./errors.js";
import type { LocalWalletFirewall } from "./firewall.js";

const UNBILLED_STATUS_CODES = new Set([402, 403, 409, 429, 502, 504]);

export interface Pay402Response {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
  readonly paymentResponse?: PaymentResponseHeader;
  readonly dailyRemainingMicro?: bigint;
  text(): string;
  json<T = unknown>(): T;
}

export interface McpCallResponse<T = unknown> {
  readonly status: number;
  readonly headers: Headers;
  readonly rawJson: Record<string, unknown>;
  readonly result: T;
  readonly paymentResponse?: PaymentResponseHeader;
  readonly dailyRemainingMicro?: bigint;
}

export type SignerFn = (privateKey: string, challenge: PaymentChallenge) => Promise<string>;

export interface Pay402AgentClientOptions {
  readonly privateKey: string;
  readonly firewall: LocalWalletFirewall;
  readonly policyKey?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly signerFn?: SignerFn;
}

function parseDailyRemaining(headers: Headers): bigint | undefined {
  const raw = headers.get(HEADER_FIREWALL_DAILY_REMAINING);
  if (!raw || !raw.trim()) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  return assertMicroUsdc(BigInt(trimmed), HEADER_FIREWALL_DAILY_REMAINING);
}

function makeResponse(
  status: number,
  headers: Headers,
  body: Uint8Array,
  paymentResponse?: PaymentResponseHeader,
): Pay402Response {
  const decoder = new TextDecoder();
  return {
    status,
    headers,
    body,
    paymentResponse,
    dailyRemainingMicro: parseDailyRemaining(headers),
    text() {
      return decoder.decode(body);
    },
    json<T = unknown>(): T {
      return JSON.parse(decoder.decode(body)) as T;
    },
  };
}

async function throwGatewayBlocked(resp: Response): Promise<never> {
  let errorCode = "GATEWAY_BLOCKED";
  let reason: string | undefined;
  let requestId: string | undefined;
  let message = `request blocked with HTTP ${resp.status}`;
  try {
    const body = (await resp.json()) as Record<string, unknown>;
    if (body && typeof body === "object") {
      if (typeof body.errorCode === "string") errorCode = body.errorCode;
      if (typeof body.reason === "string") reason = body.reason;
      if (typeof body.requestId === "string") requestId = body.requestId;
      if (typeof body.message === "string") message = body.message;
    }
  } catch {
    // Keep default envelope metadata when body is not JSON.
  }
  throw new GatewayBlockedError({
    statusCode: resp.status,
    errorCode,
    message,
    reason,
    requestId,
  });
}

export class Pay402AgentClient {
  #privateKey: string;
  #policyKey: string | undefined;
  readonly walletAddress: `0x${string}`;
  readonly firewall: LocalWalletFirewall;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly signerFn: SignerFn;

  constructor(options: Pay402AgentClientOptions) {
    if (typeof options.privateKey !== "string" || !options.privateKey.trim()) {
      throw new TypeError("privateKey must be a non-empty hex string");
    }
    this.#privateKey = options.privateKey.trim();
    this.walletAddress = deriveWalletAddress(this.#privateKey);
    this.#policyKey =
      typeof options.policyKey === "string" && options.policyKey.trim()
        ? options.policyKey.trim()
        : undefined;
    this.firewall = options.firewall;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.signerFn = options.signerFn ?? signReceiveWithAuthorization;
  }

  toJSON(): { walletAddress: string; hasPolicyKey: boolean } {
    return {
      walletAddress: this.walletAddress,
      hasPolicyKey: this.#policyKey !== undefined,
    };
  }

  [util.inspect.custom](): string {
    return `Pay402AgentClient(walletAddress='${this.walletAddress}', hasPolicyKey=${this.#policyKey !== undefined})`;
  }

  toString(): string {
    return this[util.inspect.custom]();
  }

  private buildHeaders(extra?: Record<string, string>): Headers {
    const headers = new Headers(extra);
    if (this.#policyKey !== undefined) {
      headers.set(HEADER_AGENT_POLICY_KEY, this.#policyKey);
    }
    return headers;
  }

  async request(
    method: string,
    url: string,
    options?: {
      body?: Uint8Array | string;
      jsonBody?: unknown;
      headers?: Record<string, string>;
      mcpTool?: string;
    },
  ): Promise<Pay402Response> {
    this.firewall.verifyDomain(url);

    const headers = this.buildHeaders(options?.headers);
    let bodyBytes: Uint8Array;
    if (options?.jsonBody !== undefined) {
      if (options.body !== undefined) {
        throw new Error("pass either body or jsonBody, not both");
      }
      bodyBytes = new TextEncoder().encode(JSON.stringify(options.jsonBody));
      if (!headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
    } else if (typeof options?.body === "string") {
      bodyBytes = new TextEncoder().encode(options.body);
    } else if (options?.body instanceof Uint8Array) {
      bodyBytes = options.body;
    } else {
      bodyBytes = new Uint8Array();
    }

    const upperMethod = method.toUpperCase();
    const initial = await this.fetchImpl(url, {
      method: upperMethod,
      headers,
      body: bodyBytes.byteLength > 0 ? Buffer.from(bodyBytes) : undefined,
    });

    if (initial.status === 403 || initial.status === 409 || initial.status === 429) {
      await throwGatewayBlocked(initial);
    }

    if (initial.status !== 402) {
      const buf = new Uint8Array(await initial.arrayBuffer());
      return makeResponse(initial.status, initial.headers, buf);
    }

    const challengeHeader = initial.headers.get(HEADER_PAYMENT_REQUIRED);
    if (!challengeHeader) {
      throw new ProtocolError(`HTTP 402 response missing ${HEADER_PAYMENT_REQUIRED} header`);
    }

    const challenge = parsePaymentChallengeHeader(challengeHeader);

    // Pre-signing verification & local budget reservation MUST complete before touching #privateKey.
    const reservation = await this.firewall.verifyAndReserve({
      url,
      method: upperMethod,
      body: bodyBytes,
      mcpTool: options?.mcpTool,
      challenge,
    });

    let xPayment: string;
    try {
      xPayment = await this.signerFn(this.#privateKey, challenge);
    } catch (err) {
      await this.firewall.rollback(reservation.reservationId);
      throw err;
    }

    const retryHeaders = new Headers(headers);
    retryHeaders.set(HEADER_PAYMENT, xPayment);

    let paid: Response;
    try {
      paid = await this.fetchImpl(url, {
        method: upperMethod,
        headers: retryHeaders,
        body: bodyBytes.byteLength > 0 ? Buffer.from(bodyBytes) : undefined,
      });
    } catch (err) {
      await this.firewall.rollback(reservation.reservationId);
      throw err;
    }

    if (UNBILLED_STATUS_CODES.has(paid.status) || paid.status >= 500) {
      await this.firewall.rollback(reservation.reservationId);
      if (paid.status === 403 || paid.status === 409 || paid.status === 429) {
        await throwGatewayBlocked(paid);
      }
      const buf = new Uint8Array(await paid.arrayBuffer());
      return makeResponse(paid.status, paid.headers, buf);
    }

    const buf = new Uint8Array(await paid.arrayBuffer());
    const payRespHdr = paid.headers.get(HEADER_PAYMENT_RESPONSE);
    const parsedPayResp = payRespHdr ? parsePaymentResponseHeader(payRespHdr) : undefined;
    return makeResponse(paid.status, paid.headers, buf, parsedPayResp);
  }

  async get(url: string, headers?: Record<string, string>): Promise<Pay402Response> {
    return this.request("GET", url, { headers });
  }

  async postJson(
    url: string,
    payload: unknown,
    headers?: Record<string, string>,
  ): Promise<Pay402Response> {
    return this.request("POST", url, { jsonBody: payload, headers });
  }

  async callMcpTool<T = unknown>(
    url: string,
    toolName: string,
    args: Record<string, unknown> = {},
    options?: {
      requestId?: number | string;
      headers?: Record<string, string>;
    },
  ): Promise<McpCallResponse<T>> {
    if (typeof toolName !== "string" || !toolName.trim()) {
      throw new TypeError("toolName must be a non-empty string");
    }
    const payload = {
      jsonrpc: "2.0",
      id: options?.requestId ?? 1,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    };
    const resp = await this.request("POST", url, {
      jsonBody: payload,
      headers: options?.headers,
      mcpTool: toolName,
    });
    const rawJson = resp.body.byteLength > 0 ? resp.json<Record<string, unknown>>() : {};
    return {
      status: resp.status,
      headers: resp.headers,
      rawJson,
      result: rawJson.result as T,
      paymentResponse: resp.paymentResponse,
      dailyRemainingMicro: resp.dailyRemainingMicro,
    };
  }
}

