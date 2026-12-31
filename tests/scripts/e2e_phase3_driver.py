"""Python E2E driver for Phase 3 (invoked by tests/scripts/e2e-phase3.sh)."""

from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path

import httpx

SDK_SRC = Path(__file__).resolve().parents[2] / "packages" / "sdk-python" / "src"
if str(SDK_SRC) not in sys.path:
    sys.path.insert(0, str(SDK_SRC))

from pay402_agent import (  # noqa: E402
    HEADER_AGENT_POLICY_KEY,
    HEADER_PAYMENT,
    HEADER_PAYMENT_REQUIRED,
    GatewayBlockedError,
    LocalFirewallError,
    LocalWalletFirewall,
    Pay402AgentClient,
    PaymentChallenge,
    sign_receive_with_authorization,
)


def _env(name: str) -> str:
    val = os.environ.get(name, "").strip()
    if not val:
        raise RuntimeError(f"missing required env var: {name}")
    return val


async def scenario_1_python_sdk() -> dict[str, str]:
    proxy_url = _env("E2E_PROXY_URL")
    usdc = _env("USDC_CONTRACT_ADDRESS")
    payer_pk = _env("E2E_PAYER_PRIVATE_KEY")
    main_key = _env("E2E_MAIN_POLICY_KEY")

    fw = LocalWalletFirewall(
        max_per_call_micro=2_000_000,
        session_budget_micro=10_000_000,
        allowed_domains=["127.0.0.1"],
        allowed_networks=["base-sepolia"],
        allowed_assets=[usdc],
        local_loop_threshold_10s=10,
    )
    async with Pay402AgentClient(
        private_key=payer_pk,
        policy_key=main_key,
        firewall=fw,
    ) as client:
        rest_resp = await client.post_json(
            f"{proxy_url}/p/p3-rest-paid",
            {"sdk": "python", "step": "rest"},
        )
        assert rest_resp.status_code == 200, f"expected 200, got {rest_resp.status_code}"
        assert rest_resp.daily_remaining_micro == 9_000_000, rest_resp.daily_remaining_micro
        assert rest_resp.payment_response is not None
        assert rest_resp.payment_response.ledger_id is not None

        mcp_resp = await client.call_mcp_tool(
            f"{proxy_url}/mcp/p3-mcp-paid",
            "weather_lookup",
            {"city": "Bandung", "sdk": "python"},
        )
        assert mcp_resp.status_code == 200, f"expected 200, got {mcp_resp.status_code}"
        assert mcp_resp.daily_remaining_micro == 8_000_000, mcp_resp.daily_remaining_micro
        assert mcp_resp.payment_response is not None
        assert mcp_resp.payment_response.ledger_id is not None
        assert fw.spent_micro == 2_000_000

        return {
            "rest_ledger_id": rest_resp.payment_response.ledger_id,
            "mcp_ledger_id": mcp_resp.payment_response.ledger_id,
        }


async def scenario_3_concurrency_race() -> dict[str, object]:
    proxy_url = _env("E2E_PROXY_URL")
    payer_pk = _env("E2E_PAYER_PRIVATE_KEY")
    race_key = _env("E2E_RACE_POLICY_KEY")
    total = 20

    async with httpx.AsyncClient(timeout=20) as http:
        prepared: list[tuple[bytes, str]] = []
        for idx in range(total):
            body = json.dumps({"race_idx": idx}, separators=(",", ":")).encode("utf-8")
            unpaid = await http.post(
                f"{proxy_url}/p/p3-rest-paid",
                headers={
                    "Content-Type": "application/json",
                    HEADER_AGENT_POLICY_KEY: race_key,
                },
                content=body,
            )
            assert unpaid.status_code == 402, f"challenge {idx} returned {unpaid.status_code}"
            challenge = PaymentChallenge.from_header(unpaid.headers[HEADER_PAYMENT_REQUIRED])
            x_payment = sign_receive_with_authorization(payer_pk, challenge)
            prepared.append((body, x_payment))

        async def fire(body: bytes, x_payment: str) -> tuple[int, str, str | None, str | None]:
            resp = await http.post(
                f"{proxy_url}/p/p3-rest-paid",
                headers={
                    "Content-Type": "application/json",
                    HEADER_AGENT_POLICY_KEY: race_key,
                    HEADER_PAYMENT: x_payment,
                },
                content=body,
            )
            if resp.status_code == 200:
                from pay402_agent import HEADER_PAYMENT_RESPONSE, PaymentResponse

                pr = PaymentResponse.from_header(resp.headers[HEADER_PAYMENT_RESPONSE])
                return (200, "OK", None, pr.ledger_id)
            data = resp.json()
            return (resp.status_code, str(data.get("errorCode")), data.get("reason"), None)

        results = await asyncio.gather(*(fire(b, p) for b, p in prepared))

    ok_items = [r for r in results if r[0] == 200]
    blocked_items = [
        r for r in results if r[0] == 403 and r[1] == "FIREWALL_POLICY_BLOCKED" and r[2] == "DAILY_LIMIT_EXCEEDED"
    ]
    other_items = [r for r in results if r not in ok_items and r not in blocked_items]
    assert len(ok_items) == 2, f"expected EXACTLY 2 ok, got {len(ok_items)}; others={other_items}"
    assert len(blocked_items) == 18, f"expected EXACTLY 18 blocked, got {len(blocked_items)}; others={other_items}"
    assert not other_items, f"unexpected responses: {other_items}"

    return {
        "ok_count": len(ok_items),
        "blocked_count": len(blocked_items),
        "ledger_ids": [r[3] for r in ok_items],
    }


async def scenario_4_loop_breaker() -> dict[str, object]:
    proxy_url = _env("E2E_PROXY_URL")
    usdc = _env("USDC_CONTRACT_ADDRESS")
    payer_pk = _env("E2E_PAYER_PRIVATE_KEY")
    loop_key = _env("E2E_LOOP_POLICY_KEY")

    fw = LocalWalletFirewall(
        max_per_call_micro=2_000_000,
        session_budget_micro=10_000_000,
        allowed_domains=["127.0.0.1"],
        allowed_networks=["base-sepolia"],
        allowed_assets=[usdc],
        local_loop_threshold_10s=20,
    )
    ledger_ids: list[str] = []
    async with Pay402AgentClient(private_key=payer_pk, policy_key=loop_key, firewall=fw) as client:
        for i in range(3):
            resp = await client.post_json(f"{proxy_url}/p/p3-rest-paid", {"loop": "identical"})
            assert resp.status_code == 200, f"call {i+1} failed: {resp.status_code}"
            assert resp.payment_response is not None and resp.payment_response.ledger_id is not None
            ledger_ids.append(resp.payment_response.ledger_id)

        try:
            await client.post_json(f"{proxy_url}/p/p3-rest-paid", {"loop": "identical"})
        except GatewayBlockedError as err:
            assert err.status_code == 429, err.status_code
            assert err.error_code == "FIREWALL_LOOP_DETECTED", err.error_code
            assert err.reason == "LOOP_DETECTED", err.reason
            return {"ledger_ids": ledger_ids, "fourth_status": err.status_code, "fourth_code": err.error_code}
        raise AssertionError("expected 4th identical call to trigger 429 FIREWALL_LOOP_DETECTED")


async def scenario_5_kill_switch() -> dict[str, object]:
    proxy_url = _env("E2E_PROXY_URL")
    usdc = _env("USDC_CONTRACT_ADDRESS")
    payer_pk = _env("E2E_PAYER_PRIVATE_KEY")
    kill_key = _env("E2E_KILL_POLICY_KEY")

    fw = LocalWalletFirewall(
        max_per_call_micro=2_000_000,
        session_budget_micro=10_000_000,
        allowed_domains=["127.0.0.1"],
        allowed_networks=["base-sepolia"],
        allowed_assets=[usdc],
        local_loop_threshold_10s=10,
    )
    async with Pay402AgentClient(private_key=payer_pk, policy_key=kill_key, firewall=fw) as client:
        try:
            await client.post_json(f"{proxy_url}/p/p3-rest-paid", {"kill": "test"})
        except GatewayBlockedError as err:
            assert err.status_code == 403, err.status_code
            assert err.error_code == "FIREWALL_POLICY_BLOCKED", err.error_code
            assert err.reason == "KILL_SWITCH_ACTIVE", err.reason
            return {"status": err.status_code, "reason": err.reason}
        raise AssertionError("expected frozen policy to return 403 KILL_SWITCH_ACTIVE")


async def scenario_6_upstream_500_rollback() -> dict[str, object]:
    proxy_url = _env("E2E_PROXY_URL")
    usdc = _env("USDC_CONTRACT_ADDRESS")
    payer_pk = _env("E2E_PAYER_PRIVATE_KEY")
    main_key = _env("E2E_MAIN_POLICY_KEY")

    captured_payment: list[str] = []

    def spy_sign(pk: str, challenge: PaymentChallenge) -> str:
        encoded = sign_receive_with_authorization(pk, challenge)
        captured_payment.append(encoded)
        return encoded

    fw = LocalWalletFirewall(
        max_per_call_micro=2_000_000,
        session_budget_micro=10_000_000,
        allowed_domains=["127.0.0.1"],
        allowed_networks=["base-sepolia"],
        allowed_assets=[usdc],
        local_loop_threshold_10s=10,
    )
    payload = {"trigger": "upstream-500-rollback"}
    async with Pay402AgentClient(
        private_key=payer_pk,
        policy_key=main_key,
        firewall=fw,
        signer_fn=spy_sign,
    ) as client:
        resp = await client.post_json(f"{proxy_url}/p/p3-rest-500", payload)
        assert resp.status_code == 502, f"expected 502, got {resp.status_code}"
        assert fw.spent_micro == 0, f"expected local spent_micro rollback to 0, got {fw.spent_micro}"

    assert len(captured_payment) == 1
    async with httpx.AsyncClient(timeout=15) as http:
        replay = await http.post(
            f"{proxy_url}/p/p3-rest-500",
            headers={
                "Content-Type": "application/json",
                HEADER_AGENT_POLICY_KEY: main_key,
                HEADER_PAYMENT: captured_payment[0],
            },
            content=json.dumps(payload, separators=(",", ":")).encode("utf-8"),
        )
        assert replay.status_code == 409, f"expected 409 replay, got {replay.status_code}"
        rj = replay.json()
        assert rj.get("errorCode") == "NONCE_REPLAY_DETECTED", rj
    return {"status_500": 502, "replay_status": 409, "local_spent_after_rollback": 0}


async def scenario_7_local_firewall() -> dict[str, object]:
    proxy_url = _env("E2E_PROXY_URL")
    usdc = _env("USDC_CONTRACT_ADDRESS")
    payer_pk = _env("E2E_PAYER_PRIVATE_KEY")
    main_key = _env("E2E_MAIN_POLICY_KEY")

    http_calls = 0
    sign_calls = 0

    def spy_sign(pk: str, challenge: PaymentChallenge) -> str:
        nonlocal sign_calls
        sign_calls += 1
        raise AssertionError("signer MUST NOT be invoked when local cap blocks")

    async def count_request(request: httpx.Request) -> None:
        nonlocal http_calls
        http_calls += 1

    fw = LocalWalletFirewall(
        max_per_call_micro=500_000,
        session_budget_micro=1_000_000,
        allowed_domains=["127.0.0.1"],
        allowed_networks=["base-sepolia"],
        allowed_assets=[usdc],
    )
    async with httpx.AsyncClient(event_hooks={"request": [count_request]}, timeout=15) as http:
        client = Pay402AgentClient(
            private_key=payer_pk,
            policy_key=main_key,
            firewall=fw,
            http_client=http,
            signer_fn=spy_sign,
        )
        try:
            await client.post_json(f"{proxy_url}/p/p3-rest-paid", {"local_block": True})
        except LocalFirewallError as err:
            assert err.reason == "MAX_PER_CALL_EXCEEDED", err.reason
            assert http_calls == 1, f"expected 1 request (402 only), got {http_calls}"
            assert sign_calls == 0
            return {"reason": err.reason, "http_calls": http_calls, "sign_calls": sign_calls}
        raise AssertionError("expected LocalFirewallError MAX_PER_CALL_EXCEEDED")


async def scenario_8_binding_whitelist_invalid_key() -> dict[str, object]:
    proxy_url = _env("E2E_PROXY_URL")
    usdc = _env("USDC_CONTRACT_ADDRESS")
    wrong_pk = _env("E2E_WRONG_PAYER_PRIVATE_KEY")
    payer_pk = _env("E2E_PAYER_PRIVATE_KEY")
    wl_key = _env("E2E_WHITELIST_POLICY_KEY")

    def fw() -> LocalWalletFirewall:
        return LocalWalletFirewall(
            max_per_call_micro=2_000_000,
            session_budget_micro=10_000_000,
            allowed_domains=["127.0.0.1"],
            allowed_networks=["base-sepolia"],
            allowed_assets=[usdc],
        )

    # 8a. Invalid policy key
    async with Pay402AgentClient(
        private_key=payer_pk,
        policy_key="pk_p3_definitely_invalid_key",
        firewall=fw(),
    ) as client:
        try:
            await client.post_json(f"{proxy_url}/p/p3-rest-paid", {"case": "invalid-key"})
        except GatewayBlockedError as err:
            assert err.status_code == 403 and err.reason == "INVALID_POLICY_KEY", err
        else:
            raise AssertionError("expected INVALID_POLICY_KEY")

    # 8b. Wrong signer wallet (wallet binding mismatch)
    async with Pay402AgentClient(
        private_key=wrong_pk,
        policy_key=wl_key,
        firewall=fw(),
    ) as client:
        try:
            await client.post_json(f"{proxy_url}/p/p3-rest-paid", {"case": "wrong-wallet"})
        except GatewayBlockedError as err:
            assert err.status_code == 403 and err.reason == "WALLET_BINDING_MISMATCH", err
        else:
            raise AssertionError("expected WALLET_BINDING_MISMATCH")

    # 8c. Route not whitelisted
    async with Pay402AgentClient(
        private_key=payer_pk,
        policy_key=wl_key,
        firewall=fw(),
    ) as client:
        try:
            await client.post_json(f"{proxy_url}/p/p3-rest-forbidden", {"case": "forbidden-route"})
        except GatewayBlockedError as err:
            assert err.status_code == 403 and err.reason == "ROUTE_NOT_WHITELISTED", err
        else:
            raise AssertionError("expected ROUTE_NOT_WHITELISTED")

    return {"checked": ["INVALID_POLICY_KEY", "WALLET_BINDING_MISMATCH", "ROUTE_NOT_WHITELISTED"]}


async def main() -> None:
    scenario = sys.argv[1]
    handlers = {
        "s1": scenario_1_python_sdk,
        "s3": scenario_3_concurrency_race,
        "s4": scenario_4_loop_breaker,
        "s5": scenario_5_kill_switch,
        "s6": scenario_6_upstream_500_rollback,
        "s7": scenario_7_local_firewall,
        "s8": scenario_8_binding_whitelist_invalid_key,
    }
    if scenario not in handlers:
        raise ValueError(f"unknown scenario '{scenario}'")
    out = await handlers[scenario]()
    print(json.dumps(out))


if __name__ == "__main__":
    asyncio.run(main())

