"""Unit tests for pay402_agent.client."""

from __future__ import annotations

import json

import httpx
import pytest

from pay402_agent import (
    HEADER_AGENT_POLICY_KEY,
    HEADER_FIREWALL_DAILY_REMAINING,
    HEADER_PAYMENT,
    HEADER_PAYMENT_REQUIRED,
    HEADER_PAYMENT_RESPONSE,
    PROTOCOL_VERSION,
    GatewayBlockedError,
    LocalFirewallError,
    LocalWalletFirewall,
    Pay402AgentClient,
    ProtocolVerificationError,
    compute_nonce,
    compute_request_hash,
    encode_base64_json,
)
from pay402_agent.crypto import unix_now_secs

TEST_PK = "0x00000000000000000000000000000000000000000000000000000000000a11ce"
POLICY_KEY = "pk_super_secret_never_leak_in_repr"
SPLITTER = "0x1111111111111111111111111111111111111111"
PROVIDER = "0x2222222222222222222222222222222222222222"
USDC = "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9"


def _build_challenge_header(
    request: httpx.Request,
    *,
    mcp_tool: str | None = None,
    amount: int = 1_000_000,
    tamper_nonce: bool = False,
) -> str:
    path = request.url.path
    if request.url.query:
        path = f"{path}?{request.url.query.decode('ascii')}"
    req_hash = compute_request_hash(request.method, path, mcp_tool, request.content)
    salt = "0x" + ("42" * 32)
    nonce = compute_nonce(84_532, SPLITTER, PROVIDER, 150, req_hash, salt)
    if tamper_nonce:
        nonce = "0x" + ("de" * 32)
    return encode_base64_json(
        {
            "protocolVersion": PROTOCOL_VERSION,
            "requestId": "00000000-0000-0000-0000-000000000010",
            "network": "base-sepolia",
            "chainId": 84_532,
            "asset": USDC.lower(),
            "payTo": SPLITTER,
            "provider": PROVIDER,
            "amountMicroUsdc": amount,
            "feeMicroUsdc": (amount * 150) // 10_000,
            "feeBps": 150,
            "requestHash": req_hash,
            "salt": salt,
            "nonce": nonce,
            "validBefore": unix_now_secs() + 60,
            "resource": path,
            "eip712Name": "USD Coin",
            "eip712Version": "2",
        }
    )


def _firewall(max_per_call: int = 1_000_000, budget: int = 5_000_000) -> LocalWalletFirewall:
    return LocalWalletFirewall(
        max_per_call_micro=max_per_call,
        session_budget_micro=budget,
        allowed_domains=["127.0.0.1"],
        allowed_networks=["base-sepolia"],
        allowed_assets=[USDC],
        local_loop_threshold_10s=5,
    )


def test_repr_and_str_redact_secrets() -> None:
    client = Pay402AgentClient(
        private_key=TEST_PK,
        policy_key=POLICY_KEY,
        firewall=_firewall(),
    )
    for text in (repr(client), str(client)):
        assert TEST_PK not in text
        assert TEST_PK[2:] not in text
        assert POLICY_KEY not in text
        assert client.wallet_address in text
        assert "has_policy_key=True" in text


async def test_rest_402_negotiation_and_mcp_call_tool() -> None:
    seen_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append(request)
        assert request.headers.get(HEADER_AGENT_POLICY_KEY) == POLICY_KEY
        if HEADER_PAYMENT not in request.headers:
            mcp_tool = "weather_lookup" if request.url.path.startswith("/mcp/") else None
            return httpx.Response(
                402,
                headers={HEADER_PAYMENT_REQUIRED: _build_challenge_header(request, mcp_tool=mcp_tool)},
                json={"errorCode": "PAYMENT_REQUIRED"},
            )
        pay_resp = encode_base64_json(
            {
                "requestId": "00000000-0000-0000-0000-000000000010",
                "ledgerId": "00000000-0000-0000-0000-000000000099",
                "status": "queued",
                "txHash": None,
                "network": "base-sepolia",
                "payer": "0x0000000000000000000000000000000000000001",
                "amountMicroUsdc": 1_000_000,
                "feeMicroUsdc": 15_000,
            }
        )
        if request.url.path.startswith("/mcp/"):
            parsed = json.loads(request.content.decode("utf-8"))
            assert parsed["method"] == "tools/call"
            assert parsed["params"]["name"] == "weather_lookup"
            return httpx.Response(
                200,
                headers={
                    HEADER_PAYMENT_RESPONSE: pay_resp,
                    HEADER_FIREWALL_DAILY_REMAINING: "3000000",
                },
                json={"jsonrpc": "2.0", "id": parsed["id"], "result": {"temp": "28C"}},
            )
        return httpx.Response(
            200,
            headers={
                HEADER_PAYMENT_RESPONSE: pay_resp,
                HEADER_FIREWALL_DAILY_REMAINING: "4000000",
            },
            json={"ok": True},
        )

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as http_client:
        client = Pay402AgentClient(
            private_key=TEST_PK,
            policy_key=POLICY_KEY,
            firewall=_firewall(),
            http_client=http_client,
        )
        rest_resp = await client.post_json("http://127.0.0.1:8080/p/demo", {"q": "rest"})
        assert rest_resp.status_code == 200
        assert rest_resp.daily_remaining_micro == 4_000_000
        assert rest_resp.payment_response is not None
        assert rest_resp.payment_response.status == "queued"

        mcp_resp = await client.call_mcp_tool(
            "http://127.0.0.1:8080/mcp/weather",
            "weather_lookup",
            {"city": "Jakarta"},
        )
        assert mcp_resp.status_code == 200
        assert mcp_resp.result == {"temp": "28C"}
        assert mcp_resp.daily_remaining_micro == 3_000_000
        assert client.firewall.spent_micro == 2_000_000
        assert len(seen_requests) == 4


async def test_rogue_gateway_and_local_cap_abort_before_signing() -> None:
    sign_calls = 0

    def spy_signer(pk: str, challenge: object) -> str:
        nonlocal sign_calls
        sign_calls += 1
        raise AssertionError("signer must not be called when verification fails")

    def rogue_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            402,
            headers={HEADER_PAYMENT_REQUIRED: _build_challenge_header(request, tamper_nonce=True)},
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(rogue_handler)) as http_client:
        client = Pay402AgentClient(
            private_key=TEST_PK,
            firewall=_firewall(),
            http_client=http_client,
            signer_fn=spy_signer,
        )
        with pytest.raises(ProtocolVerificationError) as exc:
            await client.post_json("http://127.0.0.1:8080/p/demo", {"q": "x"})
        assert exc.value.reason == "NONCE_MISMATCH"
        assert sign_calls == 0

    seen = 0

    def expensive_handler(request: httpx.Request) -> httpx.Response:
        nonlocal seen
        seen += 1
        return httpx.Response(
            402,
            headers={HEADER_PAYMENT_REQUIRED: _build_challenge_header(request, amount=1_000_000)},
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(expensive_handler)) as http_client:
        client = Pay402AgentClient(
            private_key=TEST_PK,
            firewall=_firewall(max_per_call=500_000, budget=2_000_000),
            http_client=http_client,
            signer_fn=spy_signer,
        )
        with pytest.raises(LocalFirewallError) as exc2:
            await client.post_json("http://127.0.0.1:8080/p/demo", {"q": "x"})
        assert exc2.value.reason == "MAX_PER_CALL_EXCEEDED"
        assert sign_calls == 0
        assert seen == 1


@pytest.mark.parametrize("fail_status", [502, 504])
async def test_502_504_rolls_back_local_budget(fail_status: int) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if HEADER_PAYMENT not in request.headers:
            return httpx.Response(
                402,
                headers={HEADER_PAYMENT_REQUIRED: _build_challenge_header(request)},
            )
        return httpx.Response(fail_status, json={"errorCode": "UPSTREAM_BAD_RESPONSE"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        fw = _firewall()
        client = Pay402AgentClient(private_key=TEST_PK, firewall=fw, http_client=http_client)
        resp = await client.post_json("http://127.0.0.1:8080/p/fail", {"q": "x"})
        assert resp.status_code == fail_status
        assert fw.spent_micro == 0


async def test_gateway_blocked_raises_and_rolls_back() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if HEADER_PAYMENT not in request.headers:
            return httpx.Response(
                402,
                headers={HEADER_PAYMENT_REQUIRED: _build_challenge_header(request)},
            )
        return httpx.Response(
            429,
            json={
                "errorCode": "FIREWALL_LOOP_DETECTED",
                "reason": "LOOP_DETECTED",
                "message": "loop detected",
                "requestId": "00000000-0000-0000-0000-000000000011",
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        fw = _firewall()
        client = Pay402AgentClient(private_key=TEST_PK, firewall=fw, http_client=http_client)
        with pytest.raises(GatewayBlockedError) as exc:
            await client.post_json("http://127.0.0.1:8080/p/loop", {"q": "x"})
        assert exc.value.status_code == 429
        assert exc.value.error_code == "FIREWALL_LOOP_DETECTED"
        assert exc.value.reason == "LOOP_DETECTED"
        assert fw.spent_micro == 0

