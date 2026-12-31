"""Cryptographic helpers and wire types for Pay402 (zero floating-point)."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import time
from dataclasses import dataclass
from typing import Any, Mapping, Optional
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

# Canonical low-s upper bound for secp256k1 signatures (N // 2), matching ECDSA.sol.
SECP256K1_N = int("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141", 16)
SECP256K1_N_HALF = SECP256K1_N // 2

_HEX_ADDRESS_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")
_HEX_BYTES32_RE = re.compile(r"^0x[0-9a-fA-F]{64}$")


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


@dataclass(frozen=True)
class PaymentChallenge:
    """Parsed `X-PAYMENT-REQUIRED` challenge matching pay402-core wire format."""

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
    """Parsed `X-PAYMENT-RESPONSE` confirmation header."""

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

