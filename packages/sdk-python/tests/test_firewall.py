"""Unit tests for pay402_agent.firewall."""

from __future__ import annotations

import asyncio

import pytest

from pay402_agent import (
    PROTOCOL_VERSION,
    LocalFirewallError,
    LocalWalletFirewall,
    PaymentChallenge,
    ProtocolVerificationError,
    compute_nonce,
    compute_request_hash,
)

SPLITTER = "0x1111111111111111111111111111111111111111"
PROVIDER = "0x2222222222222222222222222222222222222222"
USDC = "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9"
NOW_MS = 1_900_000_000_000
NOW_SECS = NOW_MS // 1_000


def _make_challenge(
    *,
    method: str = "POST",
    path: str = "/p/demo",
    body: bytes = b'{"q":"hi"}',
    mcp_tool: str | None = None,
    salt_byte: int = 1,
    amount: int = 1_000_000,
    fee_bps: int = 150,
    network: str = "base-sepolia",
    asset: str = USDC,
    valid_before: int = NOW_SECS + 60,
    override_request_hash: str | None = None,
    override_nonce: str | None = None,
) -> PaymentChallenge:
    req_hash = compute_request_hash(method, path, mcp_tool, body)
    salt = "0x" + f"{salt_byte:02x}" * 32
    nonce = (
        compute_nonce(84_532, SPLITTER, PROVIDER, fee_bps, req_hash, salt)
        if fee_bps <= 500
        else "0x" + ("00" * 32)
    )
    return PaymentChallenge(
        protocol_version=PROTOCOL_VERSION,
        request_id="00000000-0000-0000-0000-000000000001",
        network=network,
        chain_id=84_532,
        asset=asset.lower(),
        pay_to=SPLITTER,
        provider=PROVIDER,
        amount_micro_usdc=amount,
        fee_micro_usdc=(amount * fee_bps) // 10_000,
        fee_bps=fee_bps,
        request_hash=override_request_hash or req_hash,
        salt=salt,
        nonce=override_nonce or nonce,
        valid_before=valid_before,
        resource=path,
        eip712_name="USD Coin",
        eip712_version="2",
    )


def _make_firewall(**kwargs: object) -> LocalWalletFirewall:
    defaults: dict[str, object] = {
        "max_per_call_micro": 1_000_000,
        "session_budget_micro": 2_000_000,
        "allowed_domains": ["127.0.0.1", "gateway.pay402.dev"],
        "allowed_networks": ["base-sepolia"],
        "allowed_assets": [USDC],
        "local_loop_threshold_10s": 2,
        "now_ms_fn": lambda: NOW_MS,
    }
    defaults.update(kwargs)
    return LocalWalletFirewall(**defaults)  # type: ignore[arg-type]


def test_constructor_rejects_float_bool_and_empty_allowlists() -> None:
    with pytest.raises(TypeError):
        _make_firewall(max_per_call_micro=1.5)
    with pytest.raises(TypeError):
        _make_firewall(session_budget_micro=True)
    with pytest.raises(ValueError):
        _make_firewall(allowed_domains=[], allow_any_domain=False)
    with pytest.raises(ValueError):
        _make_firewall(allowed_assets=[], allow_any_asset=False)


async def test_allowlists_and_rogue_gateway_checks() -> None:
    fw = _make_firewall()

    # Domain mismatch
    with pytest.raises(LocalFirewallError) as exc:
        await fw.verify_and_reserve(
            url="https://evil.example/p/demo",
            method="POST",
            body=b'{"q":"hi"}',
            mcp_tool=None,
            challenge=_make_challenge(),
        )
    assert exc.value.reason == "DOMAIN_NOT_ALLOWED"

    # Network mismatch
    with pytest.raises(LocalFirewallError) as exc:
        await fw.verify_and_reserve(
            url="http://127.0.0.1:8080/p/demo",
            method="POST",
            body=b'{"q":"hi"}',
            mcp_tool=None,
            challenge=_make_challenge(network="ethereum-mainnet"),
        )
    assert exc.value.reason == "NETWORK_NOT_ALLOWED"

    # Asset mismatch
    with pytest.raises(LocalFirewallError) as exc:
        await fw.verify_and_reserve(
            url="http://127.0.0.1:8080/p/demo",
            method="POST",
            body=b'{"q":"hi"}',
            mcp_tool=None,
            challenge=_make_challenge(asset="0x9999999999999999999999999999999999999999"),
        )
    assert exc.value.reason == "ASSET_NOT_ALLOWED"

    # feeBps > 500
    with pytest.raises(ProtocolVerificationError) as exc2:
        await fw.verify_and_reserve(
            url="http://127.0.0.1:8080/p/demo",
            method="POST",
            body=b'{"q":"hi"}',
            mcp_tool=None,
            challenge=_make_challenge(fee_bps=501),
        )
    assert exc2.value.reason == "FEE_BPS_EXCEEDED"

    # Expiry too far in future
    with pytest.raises(ProtocolVerificationError) as exc2:
        await fw.verify_and_reserve(
            url="http://127.0.0.1:8080/p/demo",
            method="POST",
            body=b'{"q":"hi"}',
            mcp_tool=None,
            challenge=_make_challenge(valid_before=NOW_SECS + 121),
        )
    assert exc2.value.reason == "INVALID_EXPIRY_WINDOW"

    # Expired challenge
    with pytest.raises(ProtocolVerificationError) as exc2:
        await fw.verify_and_reserve(
            url="http://127.0.0.1:8080/p/demo",
            method="POST",
            body=b'{"q":"hi"}',
            mcp_tool=None,
            challenge=_make_challenge(valid_before=NOW_SECS),
        )
    assert exc2.value.reason == "CHALLENGE_EXPIRED"

    # Rogue gateway requestHash mismatch
    with pytest.raises(ProtocolVerificationError) as exc2:
        await fw.verify_and_reserve(
            url="http://127.0.0.1:8080/p/demo",
            method="POST",
            body=b'{"q":"hi"}',
            mcp_tool=None,
            challenge=_make_challenge(override_request_hash="0x" + ("ff" * 32)),
        )
    assert exc2.value.reason == "REQUEST_HASH_MISMATCH"

    # Rogue gateway nonce mismatch
    with pytest.raises(ProtocolVerificationError) as exc2:
        await fw.verify_and_reserve(
            url="http://127.0.0.1:8080/p/demo",
            method="POST",
            body=b'{"q":"hi"}',
            mcp_tool=None,
            challenge=_make_challenge(override_nonce="0x" + ("ee" * 32)),
        )
    assert exc2.value.reason == "NONCE_MISMATCH"


async def test_budget_cap_loop_breaker_rollback_and_concurrency() -> None:
    fw = _make_firewall(
        max_per_call_micro=1_000_000,
        session_budget_micro=2_000_000,
        local_loop_threshold_10s=2,
    )

    # Per-call cap
    with pytest.raises(LocalFirewallError) as exc:
        await fw.verify_and_reserve(
            url="http://127.0.0.1:8080/p/demo",
            method="POST",
            body=b'{"q":"1"}',
            mcp_tool=None,
            challenge=_make_challenge(body=b'{"q":"1"}', amount=1_000_001),
        )
    assert exc.value.reason == "MAX_PER_CALL_EXCEEDED"

    # 10 concurrent reservations against budget 2_000_000 (price 1_000_000) -> exactly 2 pass
    async def attempt(i: int) -> bool:
        body = f'{{"idx":{i}}}'.encode("utf-8")
        try:
            await fw.verify_and_reserve(
                url="http://127.0.0.1:8080/p/demo",
                method="POST",
                body=body,
                mcp_tool=None,
                challenge=_make_challenge(body=body, salt_byte=i + 1),
            )
            return True
        except LocalFirewallError as err:
            assert err.reason == "SESSION_BUDGET_EXCEEDED"
            return False

    results = await asyncio.gather(*(attempt(i) for i in range(10)))
    assert results.count(True) == 2
    assert results.count(False) == 8
    assert fw.spent_micro == 2_000_000
    assert fw.remaining_budget_micro == 0

    # Loop breaker test with fresh firewall
    fw_loop = _make_firewall(
        max_per_call_micro=1_000_000,
        session_budget_micro=5_000_000,
        local_loop_threshold_10s=2,
    )
    r1 = await fw_loop.verify_and_reserve(
        url="http://127.0.0.1:8080/p/demo",
        method="POST",
        body=b'{"same":true}',
        mcp_tool=None,
        challenge=_make_challenge(body=b'{"same":true}', salt_byte=1),
    )
    await fw_loop.verify_and_reserve(
        url="http://127.0.0.1:8080/p/demo",
        method="POST",
        body=b'{"same":true}',
        mcp_tool=None,
        challenge=_make_challenge(body=b'{"same":true}', salt_byte=2),
    )
    with pytest.raises(LocalFirewallError) as exc:
        await fw_loop.verify_and_reserve(
            url="http://127.0.0.1:8080/p/demo",
            method="POST",
            body=b'{"same":true}',
            mcp_tool=None,
            challenge=_make_challenge(body=b'{"same":true}', salt_byte=3),
        )
    assert exc.value.reason == "LOCAL_LOOP_DETECTED"

    # Idempotent rollback restores spend once
    assert await fw_loop.rollback(r1.reservation_id) is True
    assert fw_loop.spent_micro == 1_000_000
    assert await fw_loop.rollback(r1.reservation_id) is False
    assert fw_loop.spent_micro == 1_000_000
