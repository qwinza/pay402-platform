"""Unit tests for facilitator-agnostic standalone SDK firewall (PRD-08)."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from pay402_agent import (
    CHAIN_ID_BASE_MAINNET,
    CHAIN_ID_BASE_SEPOLIA,
    HEADER_PAYMENT,
    HEADER_PAYMENT_REQUIRED,
    HEADER_PAYMENT_RESPONSE,
    HEADER_X402_PAYMENT_REQUIRED,
    HEADER_X402_PAYMENT_RESPONSE,
    HEADER_X402_PAYMENT_SIGNATURE,
    KILL_SWITCH_ENV_VAR,
    MAX_AUTH_WINDOW_SECS,
    MAX_PAYMENT_HEADER_BYTES,
    PROTOCOL_VERSION,
    USDC_BASE_MAINNET,
    USDC_BASE_SEPOLIA,
    FirewallDecisionEvent,
    JsonFileSpendStore,
    LocalFirewallError,
    LocalWalletFirewall,
    Pay402AgentClient,
    Pay402FirewallClient,
    ProtocolError,
    ProtocolVerificationError,
    compute_nonce,
    compute_request_hash,
    decode_base64_json,
    encode_base64_json,
    normalize_network_and_chain_id,
    parse_http_402_challenge,
)

TEST_PK = "0x00000000000000000000000000000000000000000000000000000000000a11ce"
MERCHANT = "0x2222222222222222222222222222222222222222"
SPLITTER = "0x1111111111111111111111111111111111111111"
NOW_MS = 1_900_000_000_000  # 2030-03-17T06:13:20.000Z
NOW_SECS = NOW_MS // 1_000
NEXT_DAY_MS = NOW_MS + 86_400_000


def _x402_v2_header(
    *,
    amount: str = "250000",
    network: str = "eip155:84532",
    asset: str = USDC_BASE_SEPOLIA,
    scheme: str = "exact",
    max_timeout_seconds: int = 60,
    extra_accepts: list[dict[str, object]] | None = None,
) -> str:
    accepts: list[dict[str, object]] = list(extra_accepts) if extra_accepts else []
    accepts.append(
        {
            "scheme": scheme,
            "network": network,
            "amount": amount,
            "asset": asset,
            "payTo": MERCHANT,
            "maxTimeoutSeconds": max_timeout_seconds,
            "extra": {"name": "USDC", "version": "2"},
        }
    )
    return encode_base64_json({"x402Version": 2, "accepts": accepts})


def _pay402_v1_header(request: httpx.Request, *, amount: int = 200_000) -> str:
    path = request.url.path
    if request.url.query:
        path = f"{path}?{request.url.query.decode('ascii')}"
    req_hash = compute_request_hash(request.method, path, None, request.content)
    salt = "0x" + ("55" * 32)
    nonce = compute_nonce(CHAIN_ID_BASE_SEPOLIA, SPLITTER, MERCHANT, 150, req_hash, salt)
    return encode_base64_json(
        {
            "protocolVersion": PROTOCOL_VERSION,
            "requestId": "req-pay402-v1",
            "network": "base-sepolia",
            "chainId": CHAIN_ID_BASE_SEPOLIA,
            "asset": USDC_BASE_SEPOLIA,
            "payTo": SPLITTER,
            "provider": MERCHANT,
            "amountMicroUsdc": amount,
            "feeMicroUsdc": (amount * 150) // 10_000,
            "feeBps": 150,
            "requestHash": req_hash,
            "salt": salt,
            "nonce": nonce,
            "validBefore": NOW_SECS + 60,
            "resource": path,
            "eip712Name": "USDC",
            "eip712Version": "2",
        }
    )


def test_network_normalization_and_validation() -> None:
    assert normalize_network_and_chain_id("base") == ("base", CHAIN_ID_BASE_MAINNET)
    assert normalize_network_and_chain_id("base-mainnet") == ("base", CHAIN_ID_BASE_MAINNET)
    assert normalize_network_and_chain_id("eip155:8453") == ("base", CHAIN_ID_BASE_MAINNET)
    assert normalize_network_and_chain_id("base-sepolia") == ("base-sepolia", CHAIN_ID_BASE_SEPOLIA)
    assert normalize_network_and_chain_id("eip155:84532") == ("base-sepolia", CHAIN_ID_BASE_SEPOLIA)
    assert normalize_network_and_chain_id("eip155:10") == ("eip155:10", 10)
    with pytest.raises(ProtocolError):
        normalize_network_and_chain_id("solana:mainnet")
    with pytest.raises(ProtocolError):
        normalize_network_and_chain_id("eip155:0")


def test_x402_parsing_precedence_multi_accept_timeout_cap_and_rejections() -> None:
    # Multi-accept selects matching allowed chain/asset.
    hdr = _x402_v2_header(
        amount="100000",
        network="eip155:8453",
        asset=USDC_BASE_MAINNET,
        max_timeout_seconds=600,
        extra_accepts=[
            {
                "scheme": "exact",
                "network": "eip155:10",
                "amount": "999999",
                "asset": "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
                "payTo": MERCHANT,
            }
        ],
    )
    parsed = parse_http_402_challenge(
        {HEADER_X402_PAYMENT_REQUIRED: hdr},
        url="https://api.example.com/data",
        now_secs=NOW_SECS,
        allowed_chain_ids={CHAIN_ID_BASE_MAINNET},
        allowed_assets={USDC_BASE_MAINNET},
    )
    assert parsed.challenge_format == "x402"
    assert parsed.chain_id == CHAIN_ID_BASE_MAINNET
    assert parsed.asset == USDC_BASE_MAINNET
    assert parsed.payment_header_name == HEADER_X402_PAYMENT_SIGNATURE
    # Auth window capped at MAX_AUTH_WINDOW_SECS (120s) even when server asks for 600s.
    assert parsed.valid_before == NOW_SECS + MAX_AUTH_WINDOW_SECS

    # Non-exact scheme rejected
    with pytest.raises(ProtocolVerificationError) as exc:
        parse_http_402_challenge(
            {HEADER_X402_PAYMENT_REQUIRED: _x402_v2_header(scheme="upto")},
            now_secs=NOW_SECS,
        )
    assert exc.value.reason == "UNSUPPORTED_PAYMENT_SCHEME"

    # Float / negative / scientific amounts rejected
    for bad_amount in (1.25, "-100", "1e5", True):
        bad_hdr = encode_base64_json(
            {
                "x402Version": 2,
                "accepts": [
                    {
                        "scheme": "exact",
                        "network": "eip155:84532",
                        "amount": bad_amount,
                        "asset": USDC_BASE_SEPOLIA,
                        "payTo": MERCHANT,
                    }
                ],
            }
        )
        with pytest.raises(ProtocolError):
            parse_http_402_challenge({HEADER_X402_PAYMENT_REQUIRED: bad_hdr}, now_secs=NOW_SECS)

    # Oversized body (> 16 KiB) rejected
    with pytest.raises(ProtocolError):
        parse_http_402_challenge({}, body=b"{" + (b" " * MAX_PAYMENT_HEADER_BYTES) + b"}", now_secs=NOW_SECS)


async def test_agnostic_roundtrips_v2_header_v1_body_and_pay402_v1() -> None:
    events: list[FirewallDecisionEvent] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v2":
            if HEADER_X402_PAYMENT_SIGNATURE not in request.headers:
                return httpx.Response(
                    402,
                    headers={HEADER_X402_PAYMENT_REQUIRED: _x402_v2_header(amount="250000")},
                )
            proof = decode_base64_json(request.headers[HEADER_X402_PAYMENT_SIGNATURE])
            assert proof["x402Version"] == 2
            assert proof["scheme"] == "exact"
            assert proof["payload"]["authorization"]["value"] == "250000"
            receipt = encode_base64_json(
                {"success": True, "network": "eip155:84532", "transaction": "0xabc123"}
            )
            return httpx.Response(
                200,
                headers={HEADER_X402_PAYMENT_RESPONSE: receipt},
                json={"source": "x402-v2"},
            )

        if request.url.path == "/v1-body":
            if HEADER_PAYMENT not in request.headers:
                body_payload = {
                    "x402Version": 1,
                    "accepts": [
                        {
                            "scheme": "exact",
                            "network": "base-sepolia",
                            "maxAmountRequired": "150000",
                            "asset": USDC_BASE_SEPOLIA,
                            "payTo": MERCHANT,
                            "maxTimeoutSeconds": 60,
                        }
                    ],
                }
                return httpx.Response(402, json=body_payload)
            proof = decode_base64_json(request.headers[HEADER_PAYMENT])
            assert proof["x402Version"] == 1
            assert proof["payload"]["authorization"]["value"] == "150000"
            return httpx.Response(200, json={"source": "x402-v1"})

        if HEADER_PAYMENT not in request.headers:
            return httpx.Response(402, headers={HEADER_PAYMENT_REQUIRED: _pay402_v1_header(request)})
        pay_resp = encode_base64_json(
            {
                "requestId": "req-pay402-v1",
                "ledgerId": "ledger-1",
                "status": "queued",
                "txHash": None,
                "network": "base-sepolia",
                "payer": "0x0000000000000000000000000000000000000001",
                "amountMicroUsdc": 200_000,
                "feeMicroUsdc": 3_000,
            }
        )
        return httpx.Response(
            200,
            headers={HEADER_PAYMENT_RESPONSE: pay_resp},
            json={"source": "pay402-v1"},
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = Pay402FirewallClient(
            private_key=TEST_PK,
            max_per_call_micro_usdc=500_000,
            daily_limit_micro_usdc=2_000_000,
            allowed_domains=["api.example.com"],
            on_decision=events.append,
            now_ms_fn=lambda: NOW_MS,
            http_client=http,
        )
        r_v2 = await client.get("https://api.example.com/v2")
        assert r_v2.status_code == 200
        assert r_v2.payment_response is not None
        assert r_v2.payment_response.status == "settled"
        assert r_v2.payment_response.tx_hash == "0xabc123"

        r_v1 = await client.get("https://api.example.com/v1-body")
        assert r_v1.status_code == 200
        assert r_v1.json() == {"source": "x402-v1"}

        r_p402 = await client.get("https://api.example.com/pay402")
        assert r_p402.status_code == 200
        assert r_p402.payment_response is not None
        assert r_p402.payment_response.status == "queued"

        assert client.firewall.daily_spent_micro == 600_000
        assert client.firewall.daily_remaining_micro == 1_400_000
        assert [e.decision for e in events] == ["ALLOW", "ALLOW", "ALLOW"]
        assert [e.amount_micro_usdc for e in events] == [250_000, 150_000, 200_000]
        # Secret hygiene check
        for e in events:
            assert TEST_PK not in repr(e)
            assert TEST_PK[2:] not in repr(e)
        assert TEST_PK not in repr(client)
        assert TEST_PK[2:] not in str(client)


async def test_gateway_mode_rejects_generic_x402_downgrade() -> None:
    fw_gw = LocalWalletFirewall(
        mode="gateway",
        max_per_call_micro=500_000,
        session_budget_micro=1_000_000,
        allowed_domains=["api.example.com"],
        allowed_networks=["base-sepolia"],
        allowed_assets=[USDC_BASE_SEPOLIA],
        now_ms_fn=lambda: NOW_MS,
    )
    challenge = parse_http_402_challenge(
        {HEADER_X402_PAYMENT_REQUIRED: _x402_v2_header(amount="100000")},
        url="https://api.example.com/v2",
        now_secs=NOW_SECS,
    )
    with pytest.raises(ProtocolVerificationError) as exc:
        await fw_gw.verify_and_reserve(
            url="https://api.example.com/v2",
            method="GET",
            body=b"",
            mcp_tool=None,
            challenge=challenge,
        )
    assert exc.value.reason == "UNSUPPORTED_PROTOCOL_VERSION"

    # Pay402AgentClient in gateway mode rejects missing X-PAYMENT-REQUIRED header
    def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(402, headers={HEADER_X402_PAYMENT_REQUIRED: _x402_v2_header()})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = Pay402AgentClient(private_key=TEST_PK, firewall=fw_gw, http_client=http)
        with pytest.raises(ProtocolError):
            await client.get("https://api.example.com/v2")


def test_domain_allowlist_ssrf_and_scheme_checks() -> None:
    events: list[FirewallDecisionEvent] = []
    fw_strict = LocalWalletFirewall(
        mode="agnostic",
        max_per_call_micro_usdc=500_000,
        daily_limit_micro_usdc=1_000_000,
        allow_any_domain=True,
        allow_insecure_localhost=False,
        on_decision=events.append,
        now_ms_fn=lambda: NOW_MS,
    )

    # SSRF targets blocked even when allow_any_domain=True
    for ssrf_url in (
        "https://169.254.169.254/latest/meta-data/",
        "https://10.0.0.1/internal",
        "https://192.168.1.5/admin",
        "https://[::ffff:169.254.169.254]/meta",
        "http://127.0.0.1:8080/local",
        "https://localhost/local",
    ):
        with pytest.raises(LocalFirewallError) as exc:
            fw_strict.verify_domain(ssrf_url)
        assert exc.value.reason == "SSRF_BLOCKED", ssrf_url

    # Non-HTTPS scheme blocked
    for insecure_url in ("http://api.example.com/paid", "file:///etc/passwd"):
        with pytest.raises(LocalFirewallError) as exc:
            fw_strict.verify_domain(insecure_url)
        assert exc.value.reason == "INSECURE_SCHEME", insecure_url

    fw_strict.verify_domain("https://api.example.com/paid")

    # allow_insecure_localhost=True permits only loopback http://
    fw_local = LocalWalletFirewall(
        mode="agnostic",
        max_per_call_micro_usdc=500_000,
        daily_limit_micro_usdc=1_000_000,
        allowed_domains=["127.0.0.1", "api.example.com"],
        allow_insecure_localhost=True,
        now_ms_fn=lambda: NOW_MS,
    )
    fw_local.verify_domain("http://127.0.0.1:9000/cheap")
    with pytest.raises(LocalFirewallError) as exc:
        fw_local.verify_domain("http://api.example.com/paid")
    assert exc.value.reason == "INSECURE_SCHEME"


async def test_cross_chain_usdc_mismatch_and_disallowed_chain() -> None:
    fw = LocalWalletFirewall(
        mode="agnostic",
        max_per_call_micro_usdc=500_000,
        daily_limit_micro_usdc=1_000_000,
        allowed_domains=["api.example.com"],
        allowed_chain_ids=[CHAIN_ID_BASE_MAINNET, CHAIN_ID_BASE_SEPOLIA],
        now_ms_fn=lambda: NOW_MS,
    )
    # Base Sepolia USDC address falsely claimed on Base Mainnet (8453)
    bad_challenge = parse_http_402_challenge(
        {
            HEADER_X402_PAYMENT_REQUIRED: _x402_v2_header(
                network="eip155:8453", asset=USDC_BASE_SEPOLIA
            )
        },
        now_secs=NOW_SECS,
    )
    with pytest.raises(LocalFirewallError) as exc:
        await fw.verify_and_reserve(
            url="https://api.example.com/paid",
            method="GET",
            body=b"",
            mcp_tool=None,
            challenge=bad_challenge,
        )
    assert exc.value.reason == "ASSET_NOT_ALLOWED"

    # Disallowed chain ID (Optimism 10)
    op_challenge = parse_http_402_challenge(
        {
            HEADER_X402_PAYMENT_REQUIRED: _x402_v2_header(
                network="eip155:10", asset=USDC_BASE_MAINNET
            )
        },
        now_secs=NOW_SECS,
    )
    with pytest.raises(LocalFirewallError) as exc2:
        await fw.verify_and_reserve(
            url="https://api.example.com/paid",
            method="GET",
            body=b"",
            mcp_tool=None,
            challenge=op_challenge,
        )
    assert exc2.value.reason == "CHAIN_NOT_ALLOWED"


async def test_persistent_daily_cap_rollover_rollback_and_corrupt_state(tmp_path: Path) -> None:
    state_file = tmp_path / "spend-state.json"
    current_ms = [NOW_MS]
    events: list[FirewallDecisionEvent] = []

    fw1 = LocalWalletFirewall(
        mode="agnostic",
        max_per_call_micro_usdc=400_000,
        daily_limit_micro_usdc=700_000,
        allowed_domains=["api.example.com"],
        state_file=state_file,
        on_decision=events.append,
        now_ms_fn=lambda: current_ms[0],
    )
    ch = parse_http_402_challenge(
        {HEADER_X402_PAYMENT_REQUIRED: _x402_v2_header(amount="400000")},
        now_secs=NOW_SECS,
    )
    r1 = await fw1.verify_and_reserve(
        url="https://api.example.com/a", method="GET", body=b"", mcp_tool=None, challenge=ch
    )
    assert state_file.exists()
    raw = json.loads(state_file.read_text(encoding="utf-8"))
    assert raw["dailySpentMicroUsdc"]["2030-03-17"] == "400000"

    # Simulated process restart: fresh firewall reads persisted daily spend
    fw2 = LocalWalletFirewall(
        mode="agnostic",
        max_per_call_micro_usdc=400_000,
        daily_limit_micro_usdc=700_000,
        allowed_domains=["api.example.com"],
        state_file=state_file,
        on_decision=events.append,
        now_ms_fn=lambda: current_ms[0],
    )
    assert fw2.daily_spent_micro == 400_000
    assert fw2.daily_remaining_micro == 300_000

    with pytest.raises(LocalFirewallError) as exc:
        await fw2.verify_and_reserve(
            url="https://api.example.com/b", method="GET", body=b"", mcp_tool=None, challenge=ch
        )
    assert exc.value.reason == "DAILY_LIMIT_EXCEEDED"

    # Rollback on fw1 restores persisted spend
    assert await fw1.rollback(r1.reservation_id) is True
    assert fw1.daily_spent_micro == 0

    # Re-spend on day 1, then advance clock to next UTC day -> rollover resets to 0
    await fw1.verify_and_reserve(
        url="https://api.example.com/c", method="GET", body=b"", mcp_tool=None, challenge=ch
    )
    assert fw1.daily_spent_micro == 400_000
    current_ms[0] = NEXT_DAY_MS
    assert fw1.daily_spent_micro == 0
    assert fw1.daily_remaining_micro == 700_000

    # Fail-closed on corrupt state file
    corrupt_file = tmp_path / "corrupt.json"
    corrupt_file.write_text("{not valid json", encoding="utf-8")
    with pytest.raises(LocalFirewallError) as exc2:
        JsonFileSpendStore(corrupt_file)
    assert exc2.value.reason == "STATE_STORE_CORRUPT"

    bad_type_file = tmp_path / "bad-float.json"
    bad_type_file.write_text(
        json.dumps({"version": 1, "dailySpentMicroUsdc": {"2030-03-17": "12.34"}}),
        encoding="utf-8",
    )
    with pytest.raises(LocalFirewallError) as exc3:
        JsonFileSpendStore(bad_type_file)
    assert exc3.value.reason == "STATE_STORE_CORRUPT"


async def test_loop_breaker_and_kill_switch_freeze_and_env(monkeypatch: pytest.MonkeyPatch) -> None:
    events: list[FirewallDecisionEvent] = []
    sign_calls = 0

    def spy_signer(pk: str, challenge: object) -> str:
        nonlocal sign_calls
        sign_calls += 1
        return encode_base64_json({"mock": True})

    def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(402, headers={HEADER_X402_PAYMENT_REQUIRED: _x402_v2_header(amount="100000")})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = Pay402FirewallClient(
            private_key=TEST_PK,
            max_per_call_micro_usdc=500_000,
            daily_limit_micro_usdc=2_000_000,
            allowed_domains=["api.example.com"],
            local_loop_threshold_10s=2,
            on_decision=events.append,
            now_ms_fn=lambda: NOW_MS,
            http_client=http,
            signer_fn=spy_signer,
        )

        # Manual freeze blocks BEFORE signing or HTTP
        client.freeze("emergency")
        assert client.is_frozen is True
        with pytest.raises(LocalFirewallError) as exc:
            await client.get("https://api.example.com/loop")
        assert exc.value.reason == "KILL_SWITCH_ACTIVE"
        assert sign_calls == 0

        client.unfreeze()
        assert client.is_frozen is False

        # Env var kill-switch blocks immediately
        monkeypatch.setenv(KILL_SWITCH_ENV_VAR, "1")
        assert client.is_frozen is True
        with pytest.raises(LocalFirewallError) as exc2:
            await client.get("https://api.example.com/loop")
        assert exc2.value.reason == "KILL_SWITCH_ACTIVE"
        assert sign_calls == 0
        monkeypatch.delenv(KILL_SWITCH_ENV_VAR, raising=False)

    # Loop breaker in agnostic x402 mode
    fw_loop = LocalWalletFirewall(
        mode="agnostic",
        max_per_call_micro_usdc=500_000,
        daily_limit_micro_usdc=2_000_000,
        allowed_domains=["api.example.com"],
        local_loop_threshold_10s=2,
        on_decision=events.append,
        now_ms_fn=lambda: NOW_MS,
    )
    ch1 = parse_http_402_challenge(
        {HEADER_X402_PAYMENT_REQUIRED: _x402_v2_header(amount="100000")}, now_secs=NOW_SECS
    )
    await fw_loop.verify_and_reserve(
        url="https://api.example.com/same", method="GET", body=b"", mcp_tool=None, challenge=ch1
    )
    await fw_loop.verify_and_reserve(
        url="https://api.example.com/same", method="GET", body=b"", mcp_tool=None, challenge=ch1
    )
    with pytest.raises(LocalFirewallError) as exc3:
        await fw_loop.verify_and_reserve(
            url="https://api.example.com/same", method="GET", body=b"", mcp_tool=None, challenge=ch1
        )
    assert exc3.value.reason == "LOCAL_LOOP_DETECTED"
    assert events[-1].decision == "BLOCKED"
    assert events[-1].reason == "LOCAL_LOOP_DETECTED"

