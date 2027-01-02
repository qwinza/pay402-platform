import util from "node:util";
import {
  assertMicroUsdc,
  deriveWalletAddress,
  HEADER_AGENT_POLICY_KEY,
  HEADER_FIREWALL_DAILY_REMAINING,
  HEADER_PAYMENT,
  HEADER_PAYMENT_REQUIRED,
  parseHttp402Challenge,
  parsePaymentChallengeHeader,
  parsePaymentResponseFromHeaders,
  signReceiveWithAuthorization,
  type PaymentChallenge,
  type PaymentResponseHeader,
} from "./crypto.js";
import { GatewayBlockedError, ProtocolError } from "./errors.js";
import {
  LocalWalletFirewall,
  type FirewallMode,
  type LocalWalletFirewallOptions,
} from "./firewall.js";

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
  readonly mode?: FirewallMode;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly signerFn?: SignerFn;
}

export interface Pay402FirewallClientOptions
  extends Omit<LocalWalletFirewallOptions, "mode"> {
  readonly privateKey: string;
  readonly firewall?: LocalWalletFirewall;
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
  readonly mode: FirewallMode;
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
    const effectiveMode = options.mode ?? options.firewall.mode;
    if (effectiveMode !== "gateway" && effectiveMode !== "agnostic") {
      throw new Error(`mode must be 'gateway' or 'agnostic' (got '${String(effectiveMode)}')`);
    }
    this.mode = effectiveMode;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.signerFn = options.signerFn ?? signReceiveWithAuthorization;
  }

  toJSON(): { walletAddress: string; mode: FirewallMode; hasPolicyKey: boolean } {
    return {
      walletAddress: this.walletAddress,
      mode: this.mode,
      hasPolicyKey: this.#policyKey !== undefined,
    };
  }

  [util.inspect.custom](): string {
    return `${this.constructor.name}(walletAddress='${this.walletAddress}', mode='${this.mode}', hasPolicyKey=${this.#policyKey !== undefined})`;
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
    this.firewall.verifyNotFrozen(url);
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
      redirect: "manual",
    });

    if (initial.status === 403 || initial.status === 409 || initial.status === 429) {
      await throwGatewayBlocked(initial);
    }

    if (initial.status !== 402) {
      const buf = new Uint8Array(await initial.arrayBuffer());
      return makeResponse(initial.status, initial.headers, buf);
    }

    let challenge: PaymentChallenge;
    if (this.mode === "agnostic") {
      const initialBody = new Uint8Array(await initial.arrayBuffer());
      challenge = parseHttp402Challenge({
        headers: initial.headers,
        body: initialBody,
        url,
        nowSecs: this.firewall.nowMs() / 1000n,
        allowedChainIds: this.firewall.allowedChainIds,
        allowedAssets: this.firewall.allowedAssets,
      });
    } else {
      const challengeHeader = initial.headers.get(HEADER_PAYMENT_REQUIRED);
      if (!challengeHeader) {
        throw new ProtocolError(`HTTP 402 response missing ${HEADER_PAYMENT_REQUIRED} header`);
      }
      challenge = parsePaymentChallengeHeader(challengeHeader);
    }

    // Pre-signing verification & local budget reservation MUST complete before touching #privateKey.
    const reservation = await this.firewall.verifyAndReserve({
      url,
      method: upperMethod,
      body: bodyBytes,
      mcpTool: options?.mcpTool,
      challenge,
    });

    let signedPayment: string;
    try {
      signedPayment = await this.signerFn(this.#privateKey, challenge);
    } catch (err) {
      await this.firewall.rollback(reservation.reservationId);
      throw err;
    }

    const retryHeaders = new Headers(headers);
    retryHeaders.set(challenge.paymentHeaderName ?? HEADER_PAYMENT, signedPayment);

    let paid: Response;
    try {
      paid = await this.fetchImpl(url, {
        method: upperMethod,
        headers: retryHeaders,
        body: bodyBytes.byteLength > 0 ? Buffer.from(bodyBytes) : undefined,
        redirect: "manual",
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
    const parsedPayResp = parsePaymentResponseFromHeaders(paid.headers, challenge.amountMicroUsdc);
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

export class Pay402FirewallClient extends Pay402AgentClient {
  constructor(options: Pay402FirewallClientOptions) {
    const firewall =
      options.firewall ??
      new LocalWalletFirewall({
        mode: "agnostic",
        maxPerCallMicro: options.maxPerCallMicro,
        maxPerCallMicroUsdc: options.maxPerCallMicroUsdc,
        sessionBudgetMicro: options.sessionBudgetMicro,
        dailyLimitMicroUsdc: options.dailyLimitMicroUsdc,
        dailyLimitMicro: options.dailyLimitMicro,
        allowedDomains: options.allowedDomains,
        allowAnyDomain: options.allowAnyDomain,
        allowedNetworks: options.allowedNetworks,
        allowedChainIds: options.allowedChainIds,
        allowedAssets: options.allowedAssets,
        allowAnyAsset: options.allowAnyAsset,
        allowInsecureLocalhost: options.allowInsecureLocalhost ?? false,
        localLoopThreshold10s: options.localLoopThreshold10s,
        stateFile: options.stateFile,
        spendStore: options.spendStore,
        onDecision: options.onDecision,
        killSwitchEnvVar: options.killSwitchEnvVar,
        nowMsFn: options.nowMsFn,
      });

    super({
      privateKey: options.privateKey,
      firewall,
      policyKey: options.policyKey,
      mode: "agnostic",
      fetchImpl: options.fetchImpl,
      signerFn: options.signerFn,
    });
  }

  get isFrozen(): boolean {
    return this.firewall.isFrozen;
  }

  freeze(reason = "manual freeze"): void {
    this.firewall.freeze(reason);
  }

  unfreeze(): void {
    this.firewall.unfreeze();
  }

  wrapFetch(): typeof globalThis.fetch {
    const self = this;
    return async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const reqHeaders: Record<string, string> = {};
      if (input instanceof Request) {
        input.headers.forEach((v, k) => {
          reqHeaders[k] = v;
        });
      }
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          reqHeaders[k] = v;
        });
      }

      let bodyBytes: Uint8Array | undefined;
      if (typeof init?.body === "string") {
        bodyBytes = new TextEncoder().encode(init.body);
      } else if (init?.body instanceof Uint8Array) {
        bodyBytes = init.body;
      } else if (init?.body instanceof ArrayBuffer) {
        bodyBytes = new Uint8Array(init.body);
      } else if (ArrayBuffer.isView(init?.body)) {
        bodyBytes = new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength);
      } else if (input instanceof Request && input.body !== null) {
        bodyBytes = new Uint8Array(await input.arrayBuffer());
      }

      const resp = await self.request(method, url, {
        headers: reqHeaders,
        body: bodyBytes,
      });
      return new Response(Buffer.from(resp.body), {
        status: resp.status,
        headers: resp.headers,
      });
    };
  }
}

export function createFirewallFetch(options: Pay402FirewallClientOptions): typeof globalThis.fetch {
  return new Pay402FirewallClient(options).wrapFetch();
}
