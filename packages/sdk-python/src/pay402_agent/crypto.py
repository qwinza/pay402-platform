"""Cryptographic helpers and wire types for Pay402 (zero floating-point)."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import secrets
import time
from collections.abc import Collection
from dataclasses import dataclass
from typing import Any, Literal, Mapping, Optional
from urllib.parse import urlsplit

from eth_abi import encode as abi_encode
from eth_account import Account
from eth_utils import keccak, to_checksum_address

from .errors import ProtocolError, ProtocolVerificationError

PROTOCOL_VERSION = "pay402-v1"
MAX_PAYMENT_HEADER_BYTES = 16 * 1024
MAX_FEE_BPS = 500
MAX_AUTH_WINDOW_SECS = 120
DEFAULT_VALID_AFTER_SKEW_SECS = 15

HEADER_PAYMENT_REQUIRED = "X-PAYMENT-REQUIRED"
HEADER_PAYMENT = "X-PAYMENT"
HEADER_PAYMENT_RESPONSE = "X-PAYMENT-RESPONSE"
HEADER_AGENT_POLICY_KEY = "X-AGENT-POLICY-KEY"
HEADER_FIREWALL_DAILY_REMAINING = "X-FIREWALL-DAILY-REMAINING"

HEADER_X402_PAYMENT_REQUIRED = "PAYMENT-REQUIRED"
HEADER_X402_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE"
HEADER_X402_PAYMENT_RESPONSE = "PAYMENT-RESPONSE"
KILL_SWITCH_ENV_VAR = "PAY402_KILL_SWITCH"

CHAIN_ID_BASE_MAINNET = 8453
CHAIN_ID_BASE_SEPOLIA = 84532
USDC_BASE_MAINNET = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
USDC_BASE_SEPOLIA = "0x036cbd53842c5426634e7929541ec2318f3dcf7e"
DEFAULT_USDC_ASSETS_BY_CHAIN: dict[int, str] = {
    CHAIN_ID_BASE_MAINNET: USDC_BASE_MAINNET,
    CHAIN_ID_BASE_SEPOLIA: USDC_BASE_SEPOLIA,
}
DEFAULT_EIP712_DOMAIN_BY_CHAIN: dict[int, tuple[str, str]] = {
    CHAIN_ID_BASE_MAINNET: ("USD Coin", "2"),
    CHAIN_ID_BASE_SEPOLIA: ("USDC", "2"),
}
ZERO_BYTES32 = "0x" + ("00" * 32)
ZERO_ADDRESS = "0x" + ("00" * 40)

# Canonical low-s upper bound for secp256k1 signatures (N // 2), matching ECDSA.sol.
SECP256K1_N = int("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141", 16)
SECP256K1_N_HALF = SECP256K1_N // 2

_HEX_ADDRESS_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")
_HEX_BYTES32_RE = re.compile(r"^0x[0-9a-fA-F]{64}$")
_UINT_STR_RE = re.compile(r"^\d+$")
_CAIP2_EIP155_RE = re.compile(r"^eip155:(\d+)$")


def require_micro_usdc(value: object, name: str = "amount_micro_usdc") -> int:
    """Validate that a monetary value is a strict non-negative int (rejects bool and float)."""
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(
            f"{name} must be an integer micro-USDC value (got {type(value).__name__})"
        )
    if value < 0:
        raise ValueError(f"{name} must be non-negative (got {value})")
    return value


def unix_now_secs() -> int:
    """Return current Unix epoch timestamp in integer seconds (zero floats)."""
    return time.time_ns() // 1_000_000_000


def unix_now_ms() -> int:
    """Return current Unix epoch timestamp in integer milliseconds (zero floats)."""
    return time.time_ns() // 1_000_000


def _require_hex_address(value: object, field_name: str) -> str:
    if not isinstance(value, str) or not _HEX_ADDRESS_RE.match(value):
        raise ProtocolError(f"invalid EVM address for field '{field_name}'")
    return value.lower()


def _require_bytes32_hex(value: object, field_name: str) -> str:
    if not isinstance(value, str) or not _HEX_BYTES32_RE.match(value):
        raise ProtocolError(f"invalid bytes32 hex for field '{field_name}'")
    return value.lower()


def _hex_to_bytes32(value: str, field_name: str) -> bytes:
    normalized = _require_bytes32_hex(value, field_name)
    return bytes.fromhex(normalized[2:])


def normalize_request_path(path_and_query: str) -> str:
    """Normalize path matching crates/pay402-core/src/eip3009.rs::normalize_request_path."""
    if "?" in path_and_query:
        raw_path, query = path_and_query.split("?", 1)
    else:
        raw_path, query = path_and_query, None

    collapsed_chars: list[str] = []
    prev_slash = False
    for ch in raw_path:
        if ch == "/":
            if not prev_slash:
                collapsed_chars.append("/")
            prev_slash = True
        else:
            collapsed_chars.append(ch)
            prev_slash = False

    collapsed = "".join(collapsed_chars)
    if not collapsed.startswith("/"):
        collapsed = "/" + collapsed
    while len(collapsed) > 1 and collapsed.endswith("/"):
        collapsed = collapsed[:-1]

    if query:
        return f"{collapsed}?{query}"
    return collapsed


def extract_path_and_query(url: str) -> str:
    """Extract normalized path and optional query string from a full URL."""
    parts = urlsplit(url)
    path = parts.path or "/"
    if parts.query:
        return f"{path}?{parts.query}"
    return path


def compute_request_hash(
    method: str,
    path: str,
    mcp_tool: Optional[str],
    body: bytes,
) -> str:
    """Compute canonical SHA-256 request commitment as lowercase 0x-prefixed hex."""
    normalized = normalize_request_path(path)
    hasher = hashlib.sha256()
    hasher.update(method.strip().upper().encode("ascii"))
    hasher.update(b"\n")
    hasher.update(normalized.encode("utf-8"))
    hasher.update(b"\n")
    hasher.update((mcp_tool or "").encode("utf-8"))
    hasher.update(b"\n")
    hasher.update(body)
    return "0x" + hasher.hexdigest()


def encode_nonce_preimage(
    chain_id: int,
    splitter: str,
    provider: str,
    fee_bps: int,
    request_hash: str,
    salt: str,
) -> bytes:
    """Encode the canonical 192-byte ABI preimage matching PaymentSplitter.computeNonce."""
    if isinstance(chain_id, bool) or not isinstance(chain_id, int) or chain_id <= 0:
        raise ValueError("chain_id must be a positive integer")
    if isinstance(fee_bps, bool) or not isinstance(fee_bps, int) or not (0 <= fee_bps <= MAX_FEE_BPS):
        raise ValueError(f"fee_bps must be an integer in 0..={MAX_FEE_BPS}")

    splitter_addr = _require_hex_address(splitter, "splitter")
    provider_addr = _require_hex_address(provider, "provider")
    req_hash_bytes = _hex_to_bytes32(request_hash, "request_hash")
    salt_bytes = _hex_to_bytes32(salt, "salt")

    encoded = abi_encode(
        ["uint256", "address", "address", "uint16", "bytes32", "bytes32"],
        [chain_id, splitter_addr, provider_addr, fee_bps, req_hash_bytes, salt_bytes],
    )
    if len(encoded) != 192:
        raise ProtocolError(f"expected 192-byte ABI preimage, got {len(encoded)} bytes")
    return encoded


def compute_nonce(
    chain_id: int,
    splitter: str,
    provider: str,
    fee_bps: int,
    request_hash: str,
    salt: str,
) -> str:
    """Compute canonical bound EIP-3009 nonce identical to PaymentSplitter.computeNonce."""
    preimage = encode_nonce_preimage(chain_id, splitter, provider, fee_bps, request_hash, salt)
    return "0x" + keccak(preimage).hex()


def encode_base64_json(payload: Mapping[str, Any]) -> str:
    """Serialize mapping as compact UTF-8 JSON and Base64-encode with 16 KiB limit."""
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    encoded = base64.b64encode(raw).decode("ascii")
    if len(encoded) > MAX_PAYMENT_HEADER_BYTES:
        raise ProtocolError(
            f"encoded payment header ({len(encoded)} bytes) exceeds limit {MAX_PAYMENT_HEADER_BYTES}"
        )
    return encoded


def decode_base64_json(encoded: str) -> dict[str, Any]:
    """Decode Base64 JSON header with strict 16 KiB limit before and after decoding."""
    if not isinstance(encoded, str):
        raise ProtocolError("payment header must be a string")
    if len(encoded) > MAX_PAYMENT_HEADER_BYTES:
        raise ProtocolError(
            f"payment header ({len(encoded)} bytes) exceeds limit {MAX_PAYMENT_HEADER_BYTES}"
        )
    try:
        decoded_bytes = base64.b64decode(encoded, validate=True)
    except Exception as exc:
        raise ProtocolError(f"invalid base64 payment header: {exc}") from exc
    if len(decoded_bytes) > MAX_PAYMENT_HEADER_BYTES:
        raise ProtocolError(
            f"decoded payment payload ({len(decoded_bytes)} bytes) exceeds limit {MAX_PAYMENT_HEADER_BYTES}"
        )
    try:
        parsed = json.loads(decoded_bytes.decode("utf-8"))
    except Exception as exc:
        raise ProtocolError(f"invalid JSON in payment header: {exc}") from exc
    if not isinstance(parsed, dict):
        raise ProtocolError("payment header JSON must be an object")
    return parsed


def _parse_strict_uint(value: object, field_name: str) -> int:
    """Parse strict unsigned integer from int (non-bool) or decimal digit string."""
    if isinstance(value, bool):
        raise ProtocolError(f"field '{field_name}' must be an unsigned integer (got bool)")
    if isinstance(value, int):
        if value < 0:
            raise ProtocolError(f"field '{field_name}' must be non-negative (got {value})")
        return value
    if isinstance(value, str):
        if not _UINT_STR_RE.match(value):
            raise ProtocolError(f"field '{field_name}' must be a decimal unsigned integer string")
        return int(value, 10)
    raise ProtocolError(
        f"field '{field_name}' must be an unsigned integer (got {type(value).__name__})"
    )


def normalize_network_and_chain_id(network: str) -> tuple[str, int]:
    """Normalize Pay402/x402 network names and CAIP-2 IDs into `(network, chain_id)`."""
    if not isinstance(network, str) or not network.strip():
        raise ProtocolError("challenge field 'network' must be a non-empty string")
    raw = network.strip().lower()
    if raw in ("base", "base-mainnet", "eip155:8453"):
        return ("base", CHAIN_ID_BASE_MAINNET)
    if raw in ("base-sepolia", "eip155:84532"):
        return ("base-sepolia", CHAIN_ID_BASE_SEPOLIA)
    match = _CAIP2_EIP155_RE.match(raw)
    if match:
        chain_id = int(match.group(1), 10)
        if chain_id <= 0:
            raise ProtocolError(f"invalid CAIP-2 chain id in network '{network}'")
        return (f"eip155:{chain_id}", chain_id)
    raise ProtocolError(f"unsupported payment network '{network}'")


def _lookup_header_ci(headers: Mapping[str, str], target: str) -> Optional[str]:
    target_lower = target.lower()
    for key, value in headers.items():
        if key.lower() == target_lower:
            return value
    return None


def _decode_header_or_json(raw: str) -> dict[str, Any]:
    """Decode Base64 JSON (primary) or raw JSON object within the 16 KiB header limit."""
    if not isinstance(raw, str):
        raise ProtocolError("payment header must be a string")
    if len(raw.encode("utf-8")) > MAX_PAYMENT_HEADER_BYTES:
        raise ProtocolError(
            f"payment header exceeds limit {MAX_PAYMENT_HEADER_BYTES} bytes"
        )
    stripped = raw.strip()
    if not stripped:
        raise ProtocolError("payment header must be non-empty")
    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
        except Exception as exc:
            raise ProtocolError(f"invalid JSON in payment header: {exc}") from exc
        if not isinstance(parsed, dict):
            raise ProtocolError("payment header JSON must be an object")
        return parsed
    return decode_base64_json(stripped)


@dataclass(frozen=True)
class PaymentChallenge:
    """Parsed `X-PAYMENT-REQUIRED` or normalized x402 HTTP 402 payment challenge."""

    protocol_version: str
    request_id: str
    network: str
    chain_id: int
    asset: str
    pay_to: str
    provider: str
    amount_micro_usdc: int
    fee_micro_usdc: int
    fee_bps: int
    request_hash: str
    salt: str
    nonce: str
    valid_before: int
    resource: str
    eip712_name: str
    eip712_version: str
    challenge_format: Literal["pay402-v1", "x402"] = "pay402-v1"
    x402_version: Optional[int] = None
    scheme: str = "exact"
    raw_network: Optional[str] = None
    payment_header_name: str = HEADER_PAYMENT

    @classmethod
    def from_header(cls, header_value: str) -> "PaymentChallenge":
        return cls.from_dict(decode_base64_json(header_value))

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "PaymentChallenge":
        required_keys = (
            "protocolVersion",
            "requestId",
            "network",
            "chainId",
            "asset",
            "payTo",
            "provider",
            "amountMicroUsdc",
            "feeMicroUsdc",
            "feeBps",
            "requestHash",
            "salt",
            "nonce",
            "validBefore",
            "resource",
            "eip712Name",
            "eip712Version",
        )
        for key in required_keys:
            if key not in data:
                raise ProtocolError(f"missing challenge field '{key}'")

        protocol_version = str(data["protocolVersion"])
        if protocol_version != PROTOCOL_VERSION:
            raise ProtocolVerificationError(
                "UNSUPPORTED_PROTOCOL_VERSION",
                f"expected '{PROTOCOL_VERSION}', got '{protocol_version}'",
            )

        chain_id = data["chainId"]
        if isinstance(chain_id, bool) or not isinstance(chain_id, int) or chain_id <= 0:
            raise ProtocolError("challenge field 'chainId' must be a positive integer")

        fee_bps = data["feeBps"]
        if isinstance(fee_bps, bool) or not isinstance(fee_bps, int) or fee_bps < 0:
            raise ProtocolError("challenge field 'feeBps' must be a non-negative integer")

        valid_before = data["validBefore"]
        if isinstance(valid_before, bool) or not isinstance(valid_before, int) or valid_before <= 0:
            raise ProtocolError("challenge field 'validBefore' must be a positive integer")

        try:
            amount_micro_usdc = require_micro_usdc(data["amountMicroUsdc"], "amountMicroUsdc")
            fee_micro_usdc = require_micro_usdc(data["feeMicroUsdc"], "feeMicroUsdc")
        except (TypeError, ValueError) as exc:
            raise ProtocolError(str(exc)) from exc

        return cls(
            protocol_version=protocol_version,
            request_id=str(data["requestId"]),
            network=str(data["network"]),
            chain_id=chain_id,
            asset=_require_hex_address(data["asset"], "asset"),
            pay_to=_require_hex_address(data["payTo"], "payTo"),
            provider=_require_hex_address(data["provider"], "provider"),
            amount_micro_usdc=amount_micro_usdc,
            fee_micro_usdc=fee_micro_usdc,
            fee_bps=fee_bps,
            request_hash=_require_bytes32_hex(data["requestHash"], "requestHash"),
            salt=_require_bytes32_hex(data["salt"], "salt"),
            nonce=_require_bytes32_hex(data["nonce"], "nonce"),
            valid_before=valid_before,
            resource=str(data["resource"]),
            eip712_name=str(data["eip712Name"]),
            eip712_version=str(data["eip712Version"]),
        )


@dataclass(frozen=True)
class PaymentResponse:
    """Parsed `X-PAYMENT-RESPONSE` or `PAYMENT-RESPONSE` confirmation header."""

    request_id: str
    ledger_id: Optional[str]
    status: str
    tx_hash: Optional[str]
    network: str
    payer: str
    amount_micro_usdc: int
    fee_micro_usdc: int

    @classmethod
    def from_header(cls, header_value: str) -> "PaymentResponse":
        data = decode_base64_json(header_value)
        return cls(
            request_id=str(data["requestId"]),
            ledger_id=str(data["ledgerId"]) if data.get("ledgerId") is not None else None,
            status=str(data["status"]),
            tx_hash=str(data["txHash"]) if data.get("txHash") is not None else None,
            network=str(data["network"]),
            payer=str(data["payer"]),
            amount_micro_usdc=require_micro_usdc(data["amountMicroUsdc"], "amountMicroUsdc"),
            fee_micro_usdc=require_micro_usdc(data["feeMicroUsdc"], "feeMicroUsdc"),
        )


def _parse_x402_accept_candidate(
    accept: Mapping[str, Any],
    *,
    x402_version: int,
    payment_header_name: str,
    url: str,
    now_secs: int,
    envelope_resource: str,
) -> PaymentChallenge:
    scheme = str(accept.get("scheme", "")).strip().lower()
    if scheme != "exact":
        raise ProtocolVerificationError(
            "UNSUPPORTED_PAYMENT_SCHEME",
            f"unsupported x402 scheme '{scheme}', only 'exact' is allowed",
        )

    raw_network_obj = accept.get("network")
    if not isinstance(raw_network_obj, str) or not raw_network_obj.strip():
        raise ProtocolError("missing x402 field 'network'")
    raw_network = raw_network_obj.strip()
    norm_network, chain_id = normalize_network_and_chain_id(raw_network)

    if "amount" in accept:
        amount = _parse_strict_uint(accept["amount"], "amount")
    elif "maxAmountRequired" in accept:
        amount = _parse_strict_uint(accept["maxAmountRequired"], "maxAmountRequired")
    else:
        raise ProtocolError("missing x402 amount field ('amount' or 'maxAmountRequired')")

    asset = _require_hex_address(accept.get("asset"), "asset")
    pay_to = _require_hex_address(accept.get("payTo"), "payTo")
    if pay_to == ZERO_ADDRESS:
        raise ProtocolError("x402 field 'payTo' must be a non-zero address")

    if "validBefore" in accept and accept["validBefore"] is not None:
        valid_before = _parse_strict_uint(accept["validBefore"], "validBefore")
        if valid_before <= 0:
            raise ProtocolError("x402 field 'validBefore' must be positive")
    else:
        raw_timeout = accept.get("maxTimeoutSeconds", 60)
        timeout_secs = _parse_strict_uint(raw_timeout, "maxTimeoutSeconds")
        if timeout_secs <= 0:
            raise ProtocolError("x402 field 'maxTimeoutSeconds' must be positive")
        capped_timeout = min(timeout_secs, MAX_AUTH_WINDOW_SECS)
        valid_before = now_secs + capped_timeout

    extra = accept.get("extra") if isinstance(accept.get("extra"), Mapping) else {}
    default_name, default_version = DEFAULT_EIP712_DOMAIN_BY_CHAIN.get(chain_id, ("USD Coin", "2"))
    eip712_name = str(extra.get("name") or default_name)
    eip712_version = str(extra.get("version") or default_version)

    raw_nonce = accept.get("nonce")
    nonce = (
        _require_bytes32_hex(raw_nonce, "nonce")
        if raw_nonce is not None
        else "0x" + secrets.token_hex(32)
    )

    resource_raw = accept.get("resource") or envelope_resource or (extract_path_and_query(url) if url else "/")
    request_id = str(accept.get("requestId") or "")

    return PaymentChallenge(
        protocol_version=f"x402-v{x402_version}",
        request_id=request_id,
        network=norm_network,
        chain_id=chain_id,
        asset=asset,
        pay_to=pay_to,
        provider=pay_to,
        amount_micro_usdc=amount,
        fee_micro_usdc=0,
        fee_bps=0,
        request_hash=ZERO_BYTES32,
        salt=ZERO_BYTES32,
        nonce=nonce,
        valid_before=valid_before,
        resource=str(resource_raw),
        eip712_name=eip712_name,
        eip712_version=eip712_version,
        challenge_format="x402",
        x402_version=x402_version,
        scheme="exact",
        raw_network=raw_network,
        payment_header_name=payment_header_name,
    )


def _parse_x402_envelope(
    data: Mapping[str, Any],
    *,
    from_v2_header: bool,
    url: str,
    now_secs: int,
    allowed_chain_ids: Optional[Collection[int]],
    allowed_assets: Optional[Collection[str]],
) -> PaymentChallenge:
    raw_version = data.get("x402Version")
    if raw_version is not None:
        if isinstance(raw_version, bool) or not isinstance(raw_version, int) or raw_version <= 0:
            raise ProtocolError("x402Version must be a positive integer")
        x402_version = raw_version
    else:
        x402_version = 2 if from_v2_header else 1

    payment_header_name = (
        HEADER_X402_PAYMENT_SIGNATURE if (from_v2_header or x402_version >= 2) else HEADER_PAYMENT
    )

    envelope_resource = ""
    raw_resource = data.get("resource")
    if isinstance(raw_resource, str):
        envelope_resource = raw_resource
    elif isinstance(raw_resource, Mapping) and isinstance(raw_resource.get("url"), str):
        envelope_resource = raw_resource["url"]

    raw_accepts = data.get("accepts")
    if isinstance(raw_accepts, list):
        candidates_raw = raw_accepts
    elif "scheme" in data:
        candidates_raw = [data]
    else:
        raise ProtocolError("x402 402 challenge missing 'accepts' array")

    exact_candidates: list[PaymentChallenge] = []
    last_scheme_error: Optional[ProtocolVerificationError] = None
    for item in candidates_raw:
        if not isinstance(item, Mapping):
            continue
        scheme = str(item.get("scheme", "")).strip().lower()
        if scheme != "exact":
            last_scheme_error = ProtocolVerificationError(
                "UNSUPPORTED_PAYMENT_SCHEME",
                f"unsupported x402 scheme '{scheme}', only 'exact' is allowed",
            )
            continue
        exact_candidates.append(
            _parse_x402_accept_candidate(
                item,
                x402_version=x402_version,
                payment_header_name=payment_header_name,
                url=url,
                now_secs=now_secs,
                envelope_resource=envelope_resource,
            )
        )

    if not exact_candidates:
        if last_scheme_error is not None:
            raise last_scheme_error
        raise ProtocolVerificationError(
            "UNSUPPORTED_PAYMENT_SCHEME",
            "x402 challenge contains no supported 'exact' payment options",
        )

    allowed_chains = set(allowed_chain_ids) if allowed_chain_ids else None
    allowed_asset_set = {a.strip().lower() for a in allowed_assets} if allowed_assets else None
    if allowed_chains or allowed_asset_set:
        for candidate in exact_candidates:
            chain_ok = allowed_chains is None or candidate.chain_id in allowed_chains
            asset_ok = allowed_asset_set is None or candidate.asset.lower() in allowed_asset_set
            if chain_ok and asset_ok:
                return candidate

    return exact_candidates[0]


def parse_http_402_challenge(
    headers: Mapping[str, str],
    body: bytes = b"",
    *,
    url: str = "",
    now_secs: Optional[int] = None,
    allowed_chain_ids: Optional[Collection[int]] = None,
    allowed_assets: Optional[Collection[str]] = None,
) -> PaymentChallenge:
    """Normalize HTTP 402 challenge from Pay402 `X-PAYMENT-REQUIRED` or standard x402."""
    now = unix_now_secs() if now_secs is None else now_secs
    if isinstance(now, bool) or not isinstance(now, int):
        raise TypeError("now_secs must be an integer")

    # 1. X-PAYMENT-REQUIRED header (Pay402 pay402-v1 or x402)
    pay402_header = _lookup_header_ci(headers, HEADER_PAYMENT_REQUIRED)
    if pay402_header is not None and pay402_header.strip():
        data = _decode_header_or_json(pay402_header)
        if "protocolVersion" in data:
            return PaymentChallenge.from_dict(data)
        return _parse_x402_envelope(
            data,
            from_v2_header=False,
            url=url,
            now_secs=now,
            allowed_chain_ids=allowed_chain_ids,
            allowed_assets=allowed_assets,
        )

    # 2. PAYMENT-REQUIRED header (x402 v2)
    x402_header = _lookup_header_ci(headers, HEADER_X402_PAYMENT_REQUIRED)
    if x402_header is not None and x402_header.strip():
        data = _decode_header_or_json(x402_header)
        if "protocolVersion" in data:
            return PaymentChallenge.from_dict(data)
        return _parse_x402_envelope(
            data,
            from_v2_header=True,
            url=url,
            now_secs=now,
            allowed_chain_ids=allowed_chain_ids,
            allowed_assets=allowed_assets,
        )

    # 3. HTTP 402 JSON body (`accepts[]`, x402 v1)
    if body:
        if len(body) > MAX_PAYMENT_HEADER_BYTES:
            raise ProtocolError(
                f"HTTP 402 challenge body ({len(body)} bytes) exceeds limit {MAX_PAYMENT_HEADER_BYTES}"
            )
        try:
            parsed = json.loads(body.decode("utf-8"))
        except Exception as exc:
            raise ProtocolError(f"invalid JSON in HTTP 402 challenge body: {exc}") from exc
        if not isinstance(parsed, dict):
            raise ProtocolError("HTTP 402 challenge body must be a JSON object")
        if "protocolVersion" in parsed:
            return PaymentChallenge.from_dict(parsed)
        return _parse_x402_envelope(
            parsed,
            from_v2_header=False,
            url=url,
            now_secs=now,
            allowed_chain_ids=allowed_chain_ids,
            allowed_assets=allowed_assets,
        )

    raise ProtocolError(
        f"HTTP 402 response missing {HEADER_PAYMENT_REQUIRED}, {HEADER_X402_PAYMENT_REQUIRED}, or x402 body"
    )


def parse_payment_response_header(
    headers: Mapping[str, str],
    *,
    fallback_amount_micro: int = 0,
) -> Optional[PaymentResponse]:
    """Parse Pay402 `X-PAYMENT-RESPONSE` or generic x402 `PAYMENT-RESPONSE` header."""
    raw = _lookup_header_ci(headers, HEADER_PAYMENT_RESPONSE)
    if raw is not None and raw.strip():
        data = _decode_header_or_json(raw)
        if "amountMicroUsdc" in data and "requestId" in data:
            return PaymentResponse.from_header(raw)
        return _parse_generic_payment_response(data, fallback_amount_micro)

    raw_x402 = _lookup_header_ci(headers, HEADER_X402_PAYMENT_RESPONSE)
    if raw_x402 is not None and raw_x402.strip():
        data = _decode_header_or_json(raw_x402)
        return _parse_generic_payment_response(data, fallback_amount_micro)

    return None


def _parse_generic_payment_response(
    data: Mapping[str, Any],
    fallback_amount_micro: int,
) -> PaymentResponse:
    tx_hash_raw = data.get("txHash") or data.get("transaction")
    success = data.get("success")
    if "status" in data and data["status"] is not None:
        status = str(data["status"])
    elif success is True:
        status = "settled"
    elif success is False:
        status = "failed"
    else:
        status = "unknown"
    amount = (
        _parse_strict_uint(data["amountMicroUsdc"], "amountMicroUsdc")
        if "amountMicroUsdc" in data
        else require_micro_usdc(fallback_amount_micro, "fallback_amount_micro")
    )
    fee = (
        _parse_strict_uint(data["feeMicroUsdc"], "feeMicroUsdc")
        if "feeMicroUsdc" in data
        else 0
    )
    return PaymentResponse(
        request_id=str(data.get("requestId", "")),
        ledger_id=str(data["ledgerId"]) if data.get("ledgerId") is not None else None,
        status=status,
        tx_hash=str(tx_hash_raw) if tx_hash_raw is not None else None,
        network=str(data.get("network", "")),
        payer=str(data.get("payer", "")),
        amount_micro_usdc=amount,
        fee_micro_usdc=fee,
    )


def _normalize_low_s_signature(sig_bytes: bytes) -> str:
    if len(sig_bytes) != 65:
        raise ProtocolError(f"expected 65-byte ECDSA signature, got {len(sig_bytes)}")
    r = int.from_bytes(sig_bytes[0:32], "big")
    s = int.from_bytes(sig_bytes[32:64], "big")
    v = sig_bytes[64]
    if v in (0, 1):
        v += 27
    if v not in (27, 28):
        raise ProtocolError(f"invalid signature recovery id: {v}")
    if r == 0 or s == 0:
        raise ProtocolError("zero signature scalar")
    if s > SECP256K1_N_HALF:
        s = SECP256K1_N - s
        v = 28 if v == 27 else 27
    out = r.to_bytes(32, "big") + s.to_bytes(32, "big") + bytes([v])
    return "0x" + out.hex()


def derive_wallet_address(private_key: str) -> str:
    """Derive lowercase public wallet address from private key without leaking the key."""
    account = Account.from_key(private_key)
    return str(account.address).lower()


def sign_receive_with_authorization(
    private_key: str,
    challenge: PaymentChallenge,
    *,
    now_secs: Optional[int] = None,
) -> str:
    """Sign an EIP-3009 ReceiveWithAuthorization for `challenge` and return Base64 `X-PAYMENT`."""
    now = unix_now_secs() if now_secs is None else now_secs
    if isinstance(now, bool) or not isinstance(now, int):
        raise TypeError("now_secs must be an integer")

    account = Account.from_key(private_key)
    from_addr = to_checksum_address(account.address)
    to_addr = to_checksum_address(challenge.pay_to)
    usdc_addr = to_checksum_address(challenge.asset)

    # MockUSDC enforces block.timestamp > validAfter && block.timestamp < validBefore,
    # and pay402-core enforces validBefore - validAfter <= 120.
    valid_after = max(0, now - DEFAULT_VALID_AFTER_SKEW_SECS)
    min_valid_after = max(0, challenge.valid_before - MAX_AUTH_WINDOW_SECS)
    if valid_after < min_valid_after:
        valid_after = min_valid_after
    if valid_after >= challenge.valid_before:
        raise ProtocolVerificationError(
            "CHALLENGE_EXPIRED",
            f"cannot construct valid window (validAfter={valid_after}, validBefore={challenge.valid_before})",
        )

    nonce_bytes = _hex_to_bytes32(challenge.nonce, "nonce")

    domain_data = {
        "name": challenge.eip712_name,
        "version": challenge.eip712_version,
        "chainId": challenge.chain_id,
        "verifyingContract": usdc_addr,
    }
    message_types = {
        "ReceiveWithAuthorization": [
            {"name": "from", "type": "address"},
            {"name": "to", "type": "address"},
            {"name": "value", "type": "uint256"},
            {"name": "validAfter", "type": "uint256"},
            {"name": "validBefore", "type": "uint256"},
            {"name": "nonce", "type": "bytes32"},
        ]
    }
    message_data = {
        "from": from_addr,
        "to": to_addr,
        "value": require_micro_usdc(challenge.amount_micro_usdc, "amount_micro_usdc"),
        "validAfter": valid_after,
        "validBefore": challenge.valid_before,
        "nonce": nonce_bytes,
    }

    signed = Account.sign_typed_data(private_key, domain_data, message_types, message_data)
    sig_hex = _normalize_low_s_signature(bytes(signed.signature))

    if challenge.challenge_format == "x402":
        x402_proof = {
            "x402Version": challenge.x402_version or 1,
            "scheme": "exact",
            "network": challenge.raw_network or challenge.network,
            "payload": {
                "signature": sig_hex,
                "authorization": {
                    "from": from_addr.lower(),
                    "to": to_addr.lower(),
                    "value": str(challenge.amount_micro_usdc),
                    "validAfter": str(valid_after),
                    "validBefore": str(challenge.valid_before),
                    "nonce": challenge.nonce,
                },
            },
        }
        return encode_base64_json(x402_proof)

    proof = {
        "protocolVersion": PROTOCOL_VERSION,
        "network": challenge.network,
        "authorization": {
            "from": from_addr.lower(),
            "to": to_addr.lower(),
            "value": challenge.amount_micro_usdc,
            "validAfter": valid_after,
            "validBefore": challenge.valid_before,
            "nonce": challenge.nonce,
        },
        "signature": sig_hex,
    }
    return encode_base64_json(proof)

