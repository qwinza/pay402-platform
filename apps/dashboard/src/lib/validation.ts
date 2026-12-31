import { isIP } from "node:net";
import { MAX_FEE_BPS, MoneyError, parseMicroUsdcString, parseUsdToMicroUsdc } from "./money";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EVM_ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;
const ZERO_EVM_ADDRESS = "0x0000000000000000000000000000000000000000";
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const NETWORK_REGEX = /^[a-z0-9-]{2,40}$/;
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
]);

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export function isValidUuid(raw: string): boolean {
  return UUID_REGEX.test(raw.trim());
}

export function validateEmail(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, error: "email must be a string" };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length < 5 || normalized.length > 254 || !EMAIL_REGEX.test(normalized)) {
    return { ok: false, error: "email format is invalid" };
  }
  return { ok: true, value: normalized };
}

export function validatePassword(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, error: "password must be a string" };
  }
  if (raw.length < 10) {
    return { ok: false, error: "password must be at least 10 characters" };
  }
  if (raw.length > 128) {
    return { ok: false, error: "password must be at most 128 characters" };
  }
  return { ok: true, value: raw };
}

export function validateEvmAddress(
  raw: unknown,
  fieldName = "address",
): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, error: `${fieldName} must be a string` };
  }
  const trimmed = raw.trim();
  if (!EVM_ADDRESS_REGEX.test(trimmed)) {
    return { ok: false, error: `${fieldName} must match 0x followed by 40 hex chars` };
  }
  if (trimmed.toLowerCase() === ZERO_EVM_ADDRESS) {
    return { ok: false, error: `${fieldName} cannot be the zero address` };
  }
  return { ok: true, value: trimmed };
}

export function validateSlug(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, error: "slug must be a string" };
  }
  const normalized = raw.trim().toLowerCase();
  if (!SLUG_REGEX.test(normalized)) {
    return {
      ok: false,
      error: "slug must be 3-64 chars of lowercase letters, digits, or hyphens",
    };
  }
  return { ok: true, value: normalized };
}

export function validateFeeBps(raw: unknown): ValidationResult<number> {
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return { ok: false, error: "platform_fee_bps must be an integer" };
  }
  if (raw < 0 || raw > MAX_FEE_BPS) {
    return { ok: false, error: `platform_fee_bps must be between 0 and ${MAX_FEE_BPS}` };
  }
  return { ok: true, value: raw };
}

export function validatePositiveInt(
  raw: unknown,
  fieldName: string,
  maxValue = 1_000_000,
): ValidationResult<number> {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0 || raw > maxValue) {
    return {
      ok: false,
      error: `${fieldName} must be an integer between 1 and ${maxValue}`,
    };
  }
  return { ok: true, value: raw };
}

function validateIpv4Literal(octets: [number, number, number, number], allowLocal: boolean): string | null {
  const [a, b, c] = octets;

  // 127.0.0.0/8 loopback
  if (a === 127) {
    return allowLocal ? null : "loopback IPv4 address is blocked";
  }
  // 0.0.0.0/8
  if (a === 0) return "unspecified IPv4 range 0.0.0.0/8 is blocked";
  // 10.0.0.0/8 RFC 1918
  if (a === 10) return "private IPv4 range 10.0.0.0/8 is blocked";
  // 100.64.0.0/10 CGNAT
  if (a === 100 && b >= 64 && b <= 127) return "CGNAT range 100.64.0.0/10 is blocked";
  // 169.254.0.0/16 link-local & cloud metadata
  if (a === 169 && b === 254) return "link-local/metadata range 169.254.0.0/16 is blocked";
  // 172.16.0.0/12 RFC 1918
  if (a === 172 && b >= 16 && b <= 31) return "private IPv4 range 172.16.0.0/12 is blocked";
  // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 0) return "protocol assignment range 192.0.0.0/24 is blocked";
  // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 0 && c === 2) return "TEST-NET-1 range 192.0.2.0/24 is blocked";
  // 192.168.0.0/16 RFC 1918
  if (a === 192 && b === 168) return "private IPv4 range 192.168.0.0/16 is blocked";
  // 198.18.0.0/15
  if (a === 198 && (b === 18 || b === 19)) return "benchmark range 198.18.0.0/15 is blocked";
  // 198.51.100.0/24 TEST-NET-2
  if (a === 198 && b === 51 && c === 100) return "TEST-NET-2 range 198.51.100.0/24 is blocked";
  // 203.0.113.0/24 TEST-NET-3
  if (a === 203 && b === 0 && c === 113) return "TEST-NET-3 range 203.0.113.0/24 is blocked";
  // 224.0.0.0/4 multicast
  if (a >= 224 && a <= 239) return "multicast range 224.0.0.0/4 is blocked";
  // 240.0.0.0/4 reserved & broadcast
  if (a >= 240) return "reserved range 240.0.0.0/4 is blocked";

  return null;
}

function expandIpv6ToWords(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  const zoneIndex = addr.indexOf("%");
  if (zoneIndex !== -1) {
    addr = addr.slice(0, zoneIndex);
  }

  // Handle dotted IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4Parts = addr.slice(lastColon + 1).split(".");
    if (v4Parts.length !== 4) return null;
    const nums = v4Parts.map((p) => Number.parseInt(p, 10));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = nums;
    const hi = ((o0 << 8) | o1).toString(16);
    const lo = ((o2 << 8) | o3).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const words: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      words.push(Number.parseInt(token, 16));
    }
    return words;
  };

  if (halves.length === 1) {
    const words = parseGroups(halves[0] ?? "");
    return words && words.length === 8 ? words : null;
  }

  const left = parseGroups(halves[0] ?? "");
  const right = parseGroups(halves[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function validateIpv6Literal(raw: string, allowLocal: boolean): string | null {
  const words = expandIpv6ToWords(raw);
  if (!words || words.length !== 8) {
    return "malformed IPv6 host literal";
  }
  const [w0 = 0, w1 = 0, w2 = 0, w3 = 0, w4 = 0, w5 = 0, w6 = 0, w7 = 0] = words;

  const extractTailIpv4 = (): [number, number, number, number] => [
    (w6 >> 8) & 0xff,
    w6 & 0xff,
    (w7 >> 8) & 0xff,
    w7 & 0xff,
  ];

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    return validateIpv4Literal(extractTailIpv4(), allowLocal);
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return validateIpv4Literal(extractTailIpv4(), allowLocal);
  }
  // ::/128 unspecified
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0 && w7 === 0) {
    return "unspecified IPv6 address :: is blocked";
  }
  // ::1/128 loopback
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0 && w7 === 1) {
    return allowLocal ? null : "IPv6 loopback ::1 is blocked";
  }
  // Deprecated IPv4-compatible IPv6 (::a.b.c.d)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return "deprecated IPv4-compatible IPv6 address is blocked";
  }
  // fc00::/7 ULA
  if ((w0 & 0xfe00) === 0xfc00) {
    return "IPv6 ULA fc00::/7 is blocked";
  }
  // fe80::/10 link-local
  if ((w0 & 0xffc0) === 0xfe80) {
    return "IPv6 link-local fe80::/10 is blocked";
  }
  // ff00::/8 multicast
  if ((w0 & 0xff00) === 0xff00) {
    return "IPv6 multicast ff00::/8 is blocked";
  }

  return null;
}

function extractRawAuthorityHost(raw: string): string | null {
  const schemeIdx = raw.indexOf("://");
  if (schemeIdx === -1) return null;
  const afterScheme = raw.slice(schemeIdx + 3);
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
  const atIdx = authority.lastIndexOf("@");
  const hostPort = (atIdx === -1 ? authority : authority.slice(atIdx + 1)).trim();
  if (!hostPort) return null;
  if (hostPort.startsWith("[")) {
    const closeIdx = hostPort.indexOf("]");
    return closeIdx === -1 ? null : hostPort.slice(1, closeIdx);
  }
  return hostPort.split(":", 1)[0] ?? null;
}

const CANONICAL_IPV4_REGEX = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

/**
 * Pre-validates upstream URLs against SSRF targets.
 * Mirrors `services/proxy/src/ssrf.rs` deny-lists (loopback allowed only if `allowLocal === true`).
 * Rejects obfuscated IPv4 notations (decimal, hex, octal, shorthand) and trailing-dot bypasses.
 */
export function validateUpstreamUrl(
  raw: unknown,
  allowLocal: boolean,
): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, error: "upstream_url must be a string" };
  }
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "upstream_url is not a valid URL" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "upstream_url must use http or https scheme" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, error: "upstream_url must not contain userinfo credentials" };
  }
  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost) {
    return { ok: false, error: "upstream_url is missing a host" };
  }

  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  const hostNoTrailingDot = unbracketed.replace(/\.+$/, "");
  if (!hostNoTrailingDot) {
    return { ok: false, error: "upstream_url is missing a host" };
  }

  if (
    BLOCKED_METADATA_HOSTS.has(hostNoTrailingDot) ||
    hostNoTrailingDot.endsWith(".internal")
  ) {
    return { ok: false, error: "cloud metadata / internal hostnames are blocked" };
  }

  if (hostNoTrailingDot === "localhost" || hostNoTrailingDot.endsWith(".localhost")) {
    if (!allowLocal) {
      return { ok: false, error: "localhost upstream URL is blocked" };
    }
    return { ok: true, value: parsed.toString() };
  }

  const ipVersion = isIP(hostNoTrailingDot);
  if (ipVersion === 4) {
    const rawAuthorityHost = extractRawAuthorityHost(trimmed)?.replace(/\.+$/, "").toLowerCase() ?? "";
    if (!CANONICAL_IPV4_REGEX.test(rawAuthorityHost)) {
      return { ok: false, error: "non-canonical or obfuscated IPv4 host notation is blocked" };
    }
    const octets = hostNoTrailingDot.split(".").map((p) => Number.parseInt(p, 10));
    const tuple: [number, number, number, number] = [
      octets[0] ?? 0,
      octets[1] ?? 0,
      octets[2] ?? 0,
      octets[3] ?? 0,
    ];
    const blocked = validateIpv4Literal(tuple, allowLocal);
    if (blocked) {
      return { ok: false, error: blocked };
    }
  } else if (ipVersion === 6) {
    const blocked = validateIpv6Literal(hostNoTrailingDot, allowLocal);
    if (blocked) {
      return { ok: false, error: blocked };
    }
  } else if (hostNoTrailingDot.includes(":")) {
    // Defense-in-depth for non-standard IPv6 forms
    const blocked = validateIpv6Literal(hostNoTrailingDot, allowLocal);
    if (blocked) {
      return { ok: false, error: blocked };
    }
  }

  return { ok: true, value: parsed.toString() };
}

export interface ParsedRouteCreate {
  slug: string;
  protocol: "rest" | "mcp";
  upstream_url: string;
  http_method: string | null;
  path_pattern: string | null;
  mcp_tool_name: string | null;
  price_micro_usdc: bigint;
  platform_fee_bps: number;
  network: string;
  is_active: boolean;
}

export function validateRoutePriceInput(body: Record<string, unknown>): ValidationResult<bigint> {
  try {
    if (typeof body.price_usd === "string" && body.price_usd.trim() !== "") {
      return { ok: true, value: parseUsdToMicroUsdc(body.price_usd) };
    }
    if (typeof body.price_micro_usdc === "string" || typeof body.price_micro_usdc === "bigint") {
      return { ok: true, value: parseMicroUsdcString(body.price_micro_usdc) };
    }
    return {
      ok: false,
      error: "provide price_usd (decimal string) or price_micro_usdc (integer string)",
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof MoneyError ? err.message : "invalid route price",
    };
  }
}

export function validateRouteCreateInput(
  rawBody: unknown,
  allowLocal: boolean,
  defaultNetwork: string,
): ValidationResult<ParsedRouteCreate> {
  if (!rawBody || typeof rawBody !== "object") {
    return { ok: false, error: "request body must be a JSON object" };
  }
  const body = rawBody as Record<string, unknown>;

  const slug = validateSlug(body.slug);
  if (!slug.ok) return slug;

  const protocol = body.protocol;
  if (protocol !== "rest" && protocol !== "mcp") {
    return { ok: false, error: "protocol must be 'rest' or 'mcp'" };
  }

  const upstream = validateUpstreamUrl(body.upstream_url, allowLocal);
  if (!upstream.ok) return upstream;

  const price = validateRoutePriceInput(body);
  if (!price.ok) return price;

  const feeRaw = body.platform_fee_bps === undefined ? 150 : body.platform_fee_bps;
  const fee = validateFeeBps(feeRaw);
  if (!fee.ok) return fee;

  const networkRaw =
    typeof body.network === "string" && body.network.trim() !== ""
      ? body.network.trim().toLowerCase()
      : defaultNetwork;
  if (!NETWORK_REGEX.test(networkRaw)) {
    return { ok: false, error: "network identifier is invalid" };
  }

  let httpMethod: string | null = null;
  let pathPattern: string | null = null;
  let mcpToolName: string | null = null;

  if (protocol === "rest") {
    const methodRaw =
      typeof body.http_method === "string" && body.http_method.trim() !== ""
        ? body.http_method.trim().toUpperCase()
        : "POST";
    if (!HTTP_METHODS.has(methodRaw)) {
      return { ok: false, error: "http_method must be GET, POST, PUT, PATCH, or DELETE" };
    }
    httpMethod = methodRaw;
    pathPattern =
      typeof body.path_pattern === "string" && body.path_pattern.trim() !== ""
        ? body.path_pattern.trim()
        : "/*";
  } else {
    httpMethod = "POST";
    if (typeof body.mcp_tool_name === "string" && body.mcp_tool_name.trim() !== "") {
      mcpToolName = body.mcp_tool_name.trim();
      if (mcpToolName.length > 128) {
        return { ok: false, error: "mcp_tool_name is too long" };
      }
    } else {
      return { ok: false, error: "mcp_tool_name is required for MCP routes" };
    }
  }

  const isActive = body.is_active === undefined ? true : Boolean(body.is_active);

  return {
    ok: true,
    value: {
      slug: slug.value,
      protocol,
      upstream_url: upstream.value,
      http_method: httpMethod,
      path_pattern: pathPattern,
      mcp_tool_name: mcpToolName,
      price_micro_usdc: price.value,
      platform_fee_bps: fee.value,
      network: networkRaw,
      is_active: isActive,
    },
  };
}

export function validatePolicyMicroField(
  usdValue: unknown,
  microValue: unknown,
  fieldLabel: string,
): ValidationResult<bigint> {
  try {
    if (typeof usdValue === "string" && usdValue.trim() !== "") {
      return { ok: true, value: parseUsdToMicroUsdc(usdValue) };
    }
    if (typeof microValue === "string" || typeof microValue === "bigint") {
      return { ok: true, value: parseMicroUsdcString(microValue) };
    }
    return {
      ok: false,
      error: `provide ${fieldLabel}_usd (decimal string) or ${fieldLabel}_micro (integer string)`,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof MoneyError ? err.message : `invalid ${fieldLabel}`,
    };
  }
}

export function validateAllowedRouteSlugs(raw: unknown): ValidationResult<string[]> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "allowed_route_slugs must be an array of route slugs" };
  }
  const unique = new Set<string>();
  for (const item of raw) {
    const validated = validateSlug(item);
    if (!validated.ok) {
      return { ok: false, error: `invalid slug in allowed_route_slugs: ${validated.error}` };
    }
    unique.add(validated.value);
  }
  return { ok: true, value: Array.from(unique) };
}

export interface ParsedPolicyCreate {
  name: string;
  agent_wallet: string;
  max_per_call_micro: bigint;
  daily_limit_micro: bigint;
  max_rpm: number;
  loop_threshold_10s: number;
  allowed_route_slugs: string[];
}

export function validatePolicyCreateInput(rawBody: unknown): ValidationResult<ParsedPolicyCreate> {
  if (!rawBody || typeof rawBody !== "object") {
    return { ok: false, error: "request body must be a JSON object" };
  }
  const body = rawBody as Record<string, unknown>;

  if (typeof body.name !== "string" || body.name.trim().length < 2 || body.name.trim().length > 80) {
    return { ok: false, error: "name must be between 2 and 80 characters" };
  }
  const name = body.name.trim();

  const wallet = validateEvmAddress(body.agent_wallet, "agent_wallet");
  if (!wallet.ok) return wallet;

  const maxPerCall = validatePolicyMicroField(
    body.max_per_call_usd,
    body.max_per_call_micro,
    "max_per_call",
  );
  if (!maxPerCall.ok) return maxPerCall;

  const dailyLimit = validatePolicyMicroField(
    body.daily_limit_usd,
    body.daily_limit_micro,
    "daily_limit",
  );
  if (!dailyLimit.ok) return dailyLimit;

  if (dailyLimit.value < maxPerCall.value) {
    return {
      ok: false,
      error: "daily_limit_micro must be greater than or equal to max_per_call_micro",
    };
  }

  const maxRpm = validatePositiveInt(body.max_rpm ?? 60, "max_rpm", 10_000);
  if (!maxRpm.ok) return maxRpm;

  const loopThreshold = validatePositiveInt(
    body.loop_threshold_10s ?? 5,
    "loop_threshold_10s",
    1_000,
  );
  if (!loopThreshold.ok) return loopThreshold;

  const slugs = validateAllowedRouteSlugs(body.allowed_route_slugs);
  if (!slugs.ok) return slugs;

  return {
    ok: true,
    value: {
      name,
      agent_wallet: wallet.value,
      max_per_call_micro: maxPerCall.value,
      daily_limit_micro: dailyLimit.value,
      max_rpm: maxRpm.value,
      loop_threshold_10s: loopThreshold.value,
      allowed_route_slugs: slugs.value,
    },
  };
}

