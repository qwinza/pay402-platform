"""Unit tests for pay402_agent.crypto."""

from __future__ import annotations

import pytest
from eth_account import Account

from pay402_agent import (
    MAX_PAYMENT_HEADER_BYTES,
    PROTOCOL_VERSION,
    PaymentChallenge,
    ProtocolError,
    compute_nonce,
    compute_request_hash,
    decode_base64_json,
    encode_base64_json,
    encode_nonce_preimage,
    normalize_request_path,
    require_micro_usdc,
    sign_receive_with_authorization,
)
from pay402_agent.crypto import SECP256K1_N_HALF, unix_now_secs

CANONICAL_NONCE_VECTOR = "0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e"
TEST_PK = "0x00000000000000000000000000000000000000000000000000000000000a11ce"
SPLITTER = "0x1111111111111111111111111111111111111111"
PROVIDER = "0x2222222222222222222222222222222222222222"
USDC = "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9"


def test_compute_nonce_matches_phase1_reference_vector() -> None:
    req_hash = "0x" + ("00" * 31) + "01"
    salt = "0x" + ("00" * 31) + "02"
    preimage = encode_nonce_preimage(84_532, SPLITTER, PROVIDER, 150, req_hash, salt)
    assert len(preimage) == 192
    nonce = compute_nonce(84_532, SPLITTER, PROVIDER, 150, req_hash, salt)
    assert nonce == CANONICAL_NONCE_VECTOR


def test_request_hash_normalizes_path_and_detects_single_byte_change() -> None:
    assert normalize_request_path("//p/demo/?a=1") == "/p/demo?a=1"
    h1 = compute_request_hash("post", "//p/demo/", None, b'{"payload":"original"}')
    h2 = compute_request_hash("POST", "/p/demo", None, b'{"payload":"original"}')
    assert h1 == h2

    h3 = compute_request_hash("POST", "/p/demo", None, b'{"payload":"origina1"}')
    assert h1 != h3

    h_mcp_1 = compute_request_hash("POST", "/mcp/demo", "tool_a", b"{}")
    h_mcp_2 = compute_request_hash("POST", "/mcp/demo", "tool_b", b"{}")
    assert h_mcp_1 != h_mcp_2


@pytest.mark.parametrize("bad_value", [1.0, 0.5, 100.1, True, False, "1000", None])
def test_require_micro_usdc_rejects_non_int_and_bool(bad_value: object) -> None:
    with pytest.raises(TypeError):
        require_micro_usdc(bad_value)


def test_require_micro_usdc_rejects_negative_int() -> None:
    with pytest.raises(ValueError):
        require_micro_usdc(-1)
    assert require_micro_usdc(0) == 0
    assert require_micro_usdc(1_000_000) == 1_000_000


def test_decode_rejects_oversized_header() -> None:
    with pytest.raises(ProtocolError):
        decode_base64_json("!" * (MAX_PAYMENT_HEADER_BYTES + 1))


def test_sign_receive_with_authorization_produces_low_s_proof() -> None:
    now = unix_now_secs()
    body = b'{"hello":"world"}'
    req_hash = compute_request_hash("POST", "/p/demo", None, body)
    salt = "0x" + ("11" * 32)
    nonce = compute_nonce(84_532, SPLITTER, PROVIDER, 150, req_hash, salt)

    challenge = PaymentChallenge(
        protocol_version=PROTOCOL_VERSION,
        request_id="00000000-0000-0000-0000-000000000001",
        network="base-sepolia",
        chain_id=84_532,
        asset=USDC.lower(),
        pay_to=SPLITTER,
        provider=PROVIDER,
        amount_micro_usdc=1_000_000,
        fee_micro_usdc=15_000,
        fee_bps=150,
        request_hash=req_hash,
        salt=salt,
        nonce=nonce,
        valid_before=now + 60,
        resource="/p/demo",
        eip712_name="USD Coin",
        eip712_version="2",
    )

    encoded = sign_receive_with_authorization(TEST_PK, challenge, now_secs=now)
    decoded = decode_base64_json(encoded)
    assert decoded["protocolVersion"] == PROTOCOL_VERSION
    assert decoded["network"] == "base-sepolia"
    auth = decoded["authorization"]
    assert auth["from"] == Account.from_key(TEST_PK).address.lower()
    assert auth["to"] == SPLITTER.lower()
    assert auth["value"] == 1_000_000
    assert type(auth["value"]) is int
    assert auth["nonce"] == nonce
    assert auth["validBefore"] - auth["validAfter"] <= 120

    sig_hex = decoded["signature"]
    assert sig_hex.startswith("0x") and len(sig_hex) == 132
    sig_bytes = bytes.fromhex(sig_hex[2:])
    s_val = int.from_bytes(sig_bytes[32:64], "big")
    assert 0 < s_val <= SECP256K1_N_HALF
    assert sig_bytes[64] in (27, 28)

    # Round-trip helper sanity
    assert decode_base64_json(encode_base64_json({"ok": True})) == {"ok": True}

