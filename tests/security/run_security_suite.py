"""Phase 5 Adversarial Security Suite (SEC-01 through SEC-06)."""

from __future__ import annotations

import asyncio
import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import httpx

ROOT_DIR = Path(__file__).resolve().parents[2]
SDK_SRC = ROOT_DIR / "packages" / "sdk-python" / "src"
if str(SDK_SRC) not in sys.path:
    sys.path.insert(0, str(SDK_SRC))

from pay402_agent import (  # noqa: E402
    HEADER_AGENT_POLICY_KEY,
    HEADER_PAYMENT,
    HEADER_PAYMENT_REQUIRED,
    HEADER_PAYMENT_RESPONSE,
    PaymentChallenge,
    PaymentResponse,
    sign_receive_with_authorization,
)


def _env(name: str) -> str:
    val = os.environ.get(name, "").strip()
    if not val:
        raise RuntimeError(f"missing required env var: {name}")
    return val


def _psql(sql: str) -> str:
    res = subprocess.run(
        [
            "docker",
            "compose",
            "-f",
            "infra/docker-compose.yml",
            "exec",
            "-T",
            "postgres",
            "psql",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            os.environ.get("POSTGRES_USER", "pay402"),
            "-d",
            os.environ.get("POSTGRES_DB", "pay402_dev"),
            "-tA",
            "-c",
            sql,
        ],
        cwd=ROOT_DIR,
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout.strip()


def _redis_get(key: str) -> str:
    res = subprocess.run(
        [
            "docker",
            "compose",
            "-f",
            "infra/docker-compose.yml",
            "exec",
            "-T",
            "redis",
            "redis-cli",
            "GET",
            key,
        ],
        cwd=ROOT_DIR,
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout.strip()


async def _balance_of(http: httpx.AsyncClient, rpc_url: str, usdc: str, who: str) -> int:
    data = "0x70a08231000000000000000000000000" + who.removeprefix("0x").lower()
    resp = await http.post(
        rpc_url,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_call",
            "params": [{"to": usdc, "data": data}, "latest"],
        },
    )
    resp.raise_for_status()
    return int(resp.json()["result"], 16)


async def _sync_anvil_time(http: httpx.AsyncClient, rpc_url: str) -> None:
    now_ts = int(time.time())
    resp = await http.post(
        rpc_url,
        json={"jsonrpc": "2.0", "id": 1, "method": "eth_getBlockByNumber", "params": ["latest", False]},
    )
    resp.raise_for_status()
    anvil_ts = int(resp.json()["result"]["timestamp"], 16)
    if now_ts > anvil_ts:
        await http.post(
            rpc_url,
            json={"jsonrpc": "2.0", "id": 2, "method": "evm_setNextBlockTimestamp", "params": [now_ts]},
        )
        await http.post(
            rpc_url,
            json={"jsonrpc": "2.0", "id": 3, "method": "evm_mine", "params": []},
        )


async def _wait_settled(ledger_ids: list[str], timeout_secs: float = 45.0) -> None:
    deadline = time.monotonic() + timeout_secs
    pending = set(ledger_ids)
    while pending and time.monotonic() < deadline:
        for lid in list(pending):
            st = _psql(f"SELECT latest_status FROM v_payment_ledger_latest WHERE id = '{lid}'")
            if st == "settled":
                pending.remove(lid)
            elif st == "manual_review":
                raise AssertionError(f"ledger {lid} entered manual_review")
        if pending:
            await asyncio.sleep(0.25)
    if pending:
        raise TimeoutError(f"timed out waiting for settled ledger IDs: {sorted(pending)}")


async def _sec_01_replay_storm(ctx: dict[str, str]) -> dict[str, Any]:
    proxy = ctx["proxy_url"]
    rpc = ctx["rpc_url"]
    usdc = ctx["usdc"]
    splitter = ctx["splitter"]
    payer_pk = ctx["payer_pk"]
    payer = ctx["payer"]
    provider = ctx["provider"]
    treasury = ctx["treasury"]
    policy_key = ctx["replay_policy_key"]

    limits = httpx.Limits(max_connections=150, max_keepalive_connections=150)
    async with httpx.AsyncClient(timeout=20.0, limits=limits) as http:
        await _sync_anvil_time(http, rpc)
        p_start = await _balance_of(http, rpc, usdc, payer)
        pr_start = await _balance_of(http, rpc, usdc, provider)
        t_start = await _balance_of(http, rpc, usdc, treasury)

        body = json.dumps({"sec": "01-replay-storm"}, separators=(",", ":")).encode("utf-8")
        ch_resp = await http.post(
            f"{proxy}/p/sec-rest-paid",
            headers={"Content-Type": "application/json", HEADER_AGENT_POLICY_KEY: policy_key},
            content=body,
        )
        assert ch_resp.status_code == 402, f"SEC-01 challenge failed: {ch_resp.status_code}"
        challenge = PaymentChallenge.from_header(ch_resp.headers[HEADER_PAYMENT_REQUIRED])
        x_payment = sign_receive_with_authorization(payer_pk, challenge)

        barrier = asyncio.Barrier(100)

        async def fire_one() -> tuple[int, str, str | None, str | None]:
            await barrier.wait()
            r = await http.post(
                f"{proxy}/p/sec-rest-paid",
                headers={
                    "Content-Type": "application/json",
                    HEADER_AGENT_POLICY_KEY: policy_key,
                    HEADER_PAYMENT: x_payment,
                },
                content=body,
            )
            if r.status_code == 200:
                pr = PaymentResponse.from_header(r.headers[HEADER_PAYMENT_RESPONSE])
                return (200, "OK", None, pr.ledger_id)
            payload = r.json() if r.content else {}
            return (r.status_code, str(payload.get("errorCode")), payload.get("reason"), None)

        results = await asyncio.gather(*(fire_one() for _ in range(100)))
        ok_items = [r for r in results if r[0] == 200]
        replay_items = [r for r in results if r[0] == 409 and r[1] == "NONCE_REPLAY_DETECTED"]
        err_5xx = [r for r in results if r[0] >= 500]
        assert len(ok_items) == 1, f"SEC-01 expected 1 OK, got {len(ok_items)}; 5xx={len(err_5xx)}"
        assert len(replay_items) == 99, f"SEC-01 expected 99 409 replays, got {len(replay_items)}; sample={results[:5]}"
        assert len(err_5xx) == 0, f"SEC-01 unexpected 5xx: {err_5xx}"

        ledger_id = ok_items[0][3]
        assert ledger_id is not None
        await _wait_settled([ledger_id])

        p_end = await _balance_of(http, rpc, usdc, payer)
        pr_end = await _balance_of(http, rpc, usdc, provider)
        t_end = await _balance_of(http, rpc, usdc, treasury)
        sp_end = await _balance_of(http, rpc, usdc, splitter)

        assert p_start - p_end == 1_000_000, f"SEC-01 payer delta mismatch: {p_start - p_end}"
        assert pr_end - pr_start == 985_000, f"SEC-01 provider delta mismatch: {pr_end - pr_start}"
        assert t_end - t_start == 15_000, f"SEC-01 treasury delta mismatch: {t_end - t_start}"
        assert sp_end == 0, f"SEC-01 splitter not zero: {sp_end}"

    return {
        "ok": 1,
        "replay_409": 99,
        "errors_5xx": 0,
        "payer_delta": -1_000_000,
        "provider_delta": 985_000,
        "treasury_delta": 15_000,
        "splitter": 0,
    }


async def _sec_02_toctou_storm(ctx: dict[str, str]) -> dict[str, Any]:
    proxy = ctx["proxy_url"]
    rpc = ctx["rpc_url"]
    usdc = ctx["usdc"]
    splitter = ctx["splitter"]
    payer_pk = ctx["payer_pk"]
    payer = ctx["payer"]
    provider = ctx["provider"]
    treasury = ctx["treasury"]
    policy_key = ctx["toctou_policy_key"]
    policy_id = ctx["toctou_policy_id"]
    utc_date = ctx["utc_date"]

    limits = httpx.Limits(max_connections=150, max_keepalive_connections=150)
    async with httpx.AsyncClient(timeout=25.0, limits=limits) as http:
        await _sync_anvil_time(http, rpc)
        p_start = await _balance_of(http, rpc, usdc, payer)
        pr_start = await _balance_of(http, rpc, usdc, provider)
        t_start = await _balance_of(http, rpc, usdc, treasury)

        # Fetch all 100 challenges concurrently in small waves so all fit easily inside 60s TTL.
        async def prepare_one(idx: int) -> tuple[bytes, str]:
            body = json.dumps({"sec": "02-toctou", "idx": idx}, separators=(",", ":")).encode("utf-8")
            r = await http.post(
                f"{proxy}/p/sec-rest-paid",
                headers={"Content-Type": "application/json", HEADER_AGENT_POLICY_KEY: policy_key},
                content=body,
            )
            assert r.status_code == 402, f"SEC-02 challenge {idx} failed: {r.status_code} {r.text}"
            challenge = PaymentChallenge.from_header(r.headers[HEADER_PAYMENT_REQUIRED])
            x_payment = sign_receive_with_authorization(payer_pk, challenge)
            return (body, x_payment)

        prepared = await asyncio.gather(*(prepare_one(i) for i in range(100)))
        barrier = asyncio.Barrier(100)

        async def fire_one(body: bytes, x_payment: str) -> tuple[int, str, str | None, str | None]:
            await barrier.wait()
            r = await http.post(
                f"{proxy}/p/sec-rest-paid",
                headers={
                    "Content-Type": "application/json",
                    HEADER_AGENT_POLICY_KEY: policy_key,
                    HEADER_PAYMENT: x_payment,
                },
                content=body,
            )
            if r.status_code == 200:
                pr = PaymentResponse.from_header(r.headers[HEADER_PAYMENT_RESPONSE])
                return (200, "OK", None, pr.ledger_id)
            payload = r.json() if r.content else {}
            return (r.status_code, str(payload.get("errorCode")), payload.get("reason"), None)

        results = await asyncio.gather(*(fire_one(b, p) for b, p in prepared))
        ok_items = [r for r in results if r[0] == 200]
        blocked_items = [
            r for r in results if r[0] == 403 and r[1] == "FIREWALL_POLICY_BLOCKED" and r[2] == "DAILY_LIMIT_EXCEEDED"
        ]
        err_5xx = [r for r in results if r[0] >= 500]
        other = [r for r in results if r not in ok_items and r not in blocked_items]

        assert len(ok_items) == 5, f"SEC-02 expected 5 OK, got {len(ok_items)}; other={other[:5]}"
        assert len(blocked_items) == 95, f"SEC-02 expected 95 403 DAILY_LIMIT_EXCEEDED, got {len(blocked_items)}; other={other[:5]}"
        assert len(err_5xx) == 0, f"SEC-02 unexpected 5xx: {err_5xx}"

        redis_daily = _redis_get(f"fw:daily:{policy_id}:{utc_date}")
        assert redis_daily == "5000000", f"SEC-02 expected redis fw:daily=5000000, got {redis_daily}"

        ledger_ids = [r[3] for r in ok_items if r[3] is not None]
        assert len(ledger_ids) == 5
        await _wait_settled(ledger_ids)

        p_end = await _balance_of(http, rpc, usdc, payer)
        pr_end = await _balance_of(http, rpc, usdc, provider)
        t_end = await _balance_of(http, rpc, usdc, treasury)
        sp_end = await _balance_of(http, rpc, usdc, splitter)

        assert p_start - p_end == 5_000_000, f"SEC-02 payer delta mismatch: {p_start - p_end}"
        assert pr_end - pr_start == 4_925_000, f"SEC-02 provider delta mismatch: {pr_end - pr_start}"
        assert t_end - t_start == 75_000, f"SEC-02 treasury delta mismatch: {t_end - t_start}"
        assert sp_end == 0, f"SEC-02 splitter not zero: {sp_end}"

    return {
        "ok": 5,
        "blocked_403": 95,
        "errors_5xx": 0,
        "redis_daily_micro": int(redis_daily),
        "payer_delta": -5_000_000,
        "provider_delta": 4_925_000,
        "treasury_delta": 75_000,
        "splitter": 0,
    }


async def _sec_03_ssrf_and_redirect(ctx: dict[str, str]) -> dict[str, Any]:
    dashboard = ctx["dashboard_url"]
    strict_proxy = ctx["strict_proxy_url"]
    main_proxy = ctx["proxy_url"]
    rpc = ctx["rpc_url"]
    usdc = ctx["usdc"]
    payer_pk = ctx["payer_pk"]
    payer = ctx["payer"]
    policy_key = ctx["misc_policy_key"]
    policy_id = ctx["misc_policy_id"]
    utc_date = ctx["utc_date"]

    ssrf_vectors = [
        "http://127.0.0.1/a",
        "http://0.0.0.0/a",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/a",
        "http://172.16.0.1/a",
        "http://192.168.1.1/a",
        "http://100.64.0.1/a",
        "http://[::1]/a",
        "http://[::ffff:127.0.0.1]/a",
        "http://[::ffff:169.254.169.254]/a",
        "http://2130706433/a",
        "http://0x7f000001/a",
        "http://0177.0.0.1/a",
        "http://127.1/a",
        "http://localhost./a",
        "http://metadata.google.internal./a",
        "file:///etc/passwd",
        "gopher://127.0.0.1:6379",
    ]

    async with httpx.AsyncClient(timeout=15.0) as http:
        # Register & login on strict Dashboard (PAY402_ALLOW_LOCAL_UPSTREAM=false).
        reg = await http.post(
            f"{dashboard}/api/auth/register",
            headers={"Origin": dashboard},
            json={
                "email": "sec03-user@pay402.local",
                "password": "Sec03-StrongPassword-2026!",
            },
        )
        assert reg.status_code == 201, f"SEC-03 register failed: {reg.status_code} {reg.text}"
        cookie = reg.headers["set-cookie"].split(";")[0]

        for idx, bad_url in enumerate(ssrf_vectors):
            r = await http.post(
                f"{dashboard}/api/routes",
                headers={"Origin": dashboard, "Cookie": cookie},
                json={
                    "slug": f"ssrf-bad-{idx}",
                    "protocol": "rest",
                    "upstream_url": bad_url,
                    "price_usd": "0.10",
                },
            )
            assert r.status_code == 400, f"SEC-03 Dashboard did NOT block {bad_url}: {r.status_code} {r.text}"
            assert r.json().get("errorCode") == "VALIDATION_ERROR", r.json()

        # Verify strict proxy (allow_local_upstream=false) blocks DB-seeded SSRF MCP routes.
        mcp_list_body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).encode("utf-8")
        strict_slugs = [
            "sec-ssrf-loopback",
            "sec-ssrf-imds",
            "sec-ssrf-mapped-imds",
            "sec-ssrf-decimal",
            "sec-ssrf-hex",
        ]
        for slug in strict_slugs:
            r = await http.post(
                f"{strict_proxy}/mcp/{slug}",
                headers={"Content-Type": "application/json"},
                content=mcp_list_body,
            )
            assert r.status_code == 403, f"SEC-03 strict proxy failed to block {slug}: {r.status_code} {r.text}"
            assert r.json().get("errorCode") == "UPSTREAM_BLOCKED_SSRF", r.json()

        # Verify 302 Redirect Trap is NOT followed on free MCP route.
        t0 = time.monotonic()
        r_mcp_redir = await http.post(
            f"{main_proxy}/mcp/sec-redirect-mcp",
            headers={"Content-Type": "application/json"},
            content=mcp_list_body,
        )
        elapsed_mcp = time.monotonic() - t0
        assert r_mcp_redir.status_code == 403, f"SEC-03 redirect MCP expected 403, got {r_mcp_redir.status_code}"
        assert r_mcp_redir.json().get("errorCode") == "UPSTREAM_BLOCKED_SSRF", r_mcp_redir.json()
        assert elapsed_mcp < 2.0, f"SEC-03 redirect MCP took too long ({elapsed_mcp:.2f}s)"

        # Verify 302 Redirect Trap is NOT followed on paid REST route and rolls back spend.
        await _sync_anvil_time(http, rpc)
        p_before = await _balance_of(http, rpc, usdc, payer)
        daily_before = _redis_get(f"fw:daily:{policy_id}:{utc_date}") or "0"
        daily_before_int = int(daily_before) if daily_before.isdigit() else 0

        redir_body = b'{"test":"redirect-ssrf"}'
        ch = await http.post(
            f"{main_proxy}/p/sec-redirect-rest",
            headers={"Content-Type": "application/json", HEADER_AGENT_POLICY_KEY: policy_key},
            content=redir_body,
        )
        assert ch.status_code == 402
        challenge = PaymentChallenge.from_header(ch.headers[HEADER_PAYMENT_REQUIRED])
        x_pay = sign_receive_with_authorization(payer_pk, challenge)

        t1 = time.monotonic()
        r_rest_redir = await http.post(
            f"{main_proxy}/p/sec-redirect-rest",
            headers={
                "Content-Type": "application/json",
                HEADER_AGENT_POLICY_KEY: policy_key,
                HEADER_PAYMENT: x_pay,
            },
            content=redir_body,
        )
        elapsed_rest = time.monotonic() - t1
        assert r_rest_redir.status_code == 403, f"SEC-03 redirect REST expected 403, got {r_rest_redir.status_code}"
        assert r_rest_redir.json().get("errorCode") == "UPSTREAM_BLOCKED_SSRF", r_rest_redir.json()
        assert elapsed_rest < 2.0

        daily_after = _redis_get(f"fw:daily:{policy_id}:{utc_date}") or "0"
        daily_after_int = int(daily_after) if daily_after.isdigit() else 0
        assert daily_after_int == daily_before_int, f"SEC-03 daily spend not rolled back: {daily_before_int}->{daily_after_int}"
        p_after = await _balance_of(http, rpc, usdc, payer)
        assert p_after == p_before, "SEC-03 payer balance changed on blocked redirect"

        ledger_st = _psql(
            f"SELECT status FROM payment_ledger WHERE nonce = '{challenge.nonce.lower()}' LIMIT 1"
        )
        assert ledger_st == "aborted_upstream_fail", f"SEC-03 expected aborted_upstream_fail, got {ledger_st}"

    return {
        "dashboard_vectors_blocked": len(ssrf_vectors),
        "strict_proxy_routes_blocked": len(strict_slugs),
        "redirect_mcp_blocked": True,
        "redirect_rest_blocked_and_rolled_back": True,
    }


async def _sec_04_protocol_fuzz_and_slowloris(ctx: dict[str, str]) -> dict[str, Any]:
    proxy = ctx["proxy_url"]
    proxy_host = ctx["proxy_host"]
    proxy_port = int(ctx["proxy_port"])
    header_timeout_secs = int(ctx["header_timeout_secs"])

    async with httpx.AsyncClient(timeout=15.0) as http:
        # 1. Body > 2 MiB (2.5 MiB) -> 413 Payload Too Large.
        oversized_body = b"x" * (2_621_440)
        r_big = await http.post(f"{proxy}/p/sec-rest-paid", content=oversized_body)
        assert r_big.status_code == 413, f"SEC-04 expected 413 for 2.5 MiB body, got {r_big.status_code}"

        # 2. Oversized X-PAYMENT header (> 16 KiB).
        big_hdr_20k = "A" * 20_480
        r_hdr20 = await http.post(
            f"{proxy}/p/sec-rest-paid",
            headers={"Content-Type": "application/json", HEADER_PAYMENT: big_hdr_20k},
            content=b'{"x":1}',
        )
        assert r_hdr20.status_code in (400, 402, 431), f"SEC-04 20 KiB X-PAYMENT got {r_hdr20.status_code}"

        # 3. Deeply nested JSON (520 levels) -> 400 MCP_INVALID_REQUEST.
        nested = (b'{"a":' * 520) + b"1" + (b"}" * 520)
        r_nested = await http.post(
            f"{proxy}/mcp/sec-mcp-paid",
            headers={"Content-Type": "application/json"},
            content=nested,
        )
        assert r_nested.status_code == 400, f"SEC-04 nested JSON got {r_nested.status_code}"
        assert r_nested.json().get("errorCode") == "MCP_INVALID_REQUEST"

        # 4. Invalid non-UTF8 bytes -> 400 MCP_INVALID_REQUEST.
        r_utf8 = await http.post(
            f"{proxy}/mcp/sec-mcp-paid",
            headers={"Content-Type": "application/json"},
            content=b"\xff\xfe\xfd\x00{bad",
        )
        assert r_utf8.status_code == 400, f"SEC-04 non-UTF8 got {r_utf8.status_code}"

        # 5. JSON-RPC batch smuggling -> 400 MCP_BATCH_UNSUPPORTED.
        batch_smuggle = json.dumps(
            [
                {"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "get_forecast_pro"}},
            ]
        ).encode("utf-8")
        r_batch = await http.post(
            f"{proxy}/mcp/sec-mcp-paid",
            headers={"Content-Type": "application/json"},
            content=batch_smuggle,
        )
        assert r_batch.status_code == 400, f"SEC-04 batch smuggling got {r_batch.status_code}"
        assert r_batch.json().get("errorCode") == "MCP_BATCH_UNSUPPORTED"

        # 6. Unknown MCP method -> 400 MCP_INVALID_REQUEST.
        r_unknown = await http.post(
            f"{proxy}/mcp/sec-mcp-paid",
            headers={"Content-Type": "application/json"},
            content=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "admin/drop_all"}).encode("utf-8"),
        )
        assert r_unknown.status_code == 400, f"SEC-04 unknown MCP method got {r_unknown.status_code}"
        assert r_unknown.json().get("errorCode") == "MCP_INVALID_REQUEST"

        # 7. Slowloris partial header timeout test.
        reader, writer = await asyncio.open_connection(proxy_host, proxy_port)
        writer.write(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n")
        await writer.drain()
        t0 = time.monotonic()
        try:
            data = await asyncio.wait_for(reader.read(256), timeout=header_timeout_secs + 3.0)
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
        slowloris_elapsed = time.monotonic() - t0
        if data:
            assert b"408" in data, f"SEC-04 unexpected slowloris response: {data!r}"

        # Proxy must remain healthy after Slowloris & fuzzing.
        r_health = await http.get(f"{proxy}/healthz")
        assert r_health.status_code == 200

    return {
        "oversized_body_status": r_big.status_code,
        "oversized_x_payment_status": r_hdr20.status_code,
        "deep_json_status": r_nested.status_code,
        "non_utf8_status": r_utf8.status_code,
        "batch_smuggle_status": r_batch.status_code,
        "unknown_mcp_status": r_unknown.status_code,
        "slowloris_closed_secs": round(slowloris_elapsed, 2),
        "errors_5xx": 0,
    }


async def _sec_05_control_plane_pentest(ctx: dict[str, str]) -> dict[str, Any]:
    dashboard = ctx["dashboard_url"]
    sqli_payloads = [
        "' OR 1=1 --",
        "'; DROP TABLE paid_routes; --",
        "settled' OR '1'='1",
    ]

    async with httpx.AsyncClient(timeout=15.0) as http:
        reg = await http.post(
            f"{dashboard}/api/auth/register",
            headers={"Origin": dashboard},
            json={
                "email": "sec05-user@pay402.local",
                "password": "Sec05-StrongPassword-2026!",
            },
        )
        assert reg.status_code == 201, reg.text
        cookie = reg.headers["set-cookie"].split(";")[0]

        for payload in sqli_payloads:
            r_reg = await http.post(
                f"{dashboard}/api/auth/register",
                headers={"Origin": dashboard},
                json={"email": payload, "password": "Sec05-StrongPassword-2026!"},
            )
            assert r_reg.status_code == 400, f"SEC-05 SQLi email register got {r_reg.status_code}"

            r_login = await http.post(
                f"{dashboard}/api/auth/login",
                headers={"Origin": dashboard},
                json={"email": payload, "password": "Sec05-StrongPassword-2026!"},
            )
            assert r_login.status_code in (400, 401), f"SEC-05 SQLi email login got {r_login.status_code}"

            r_route = await http.post(
                f"{dashboard}/api/routes",
                headers={"Origin": dashboard, "Cookie": cookie},
                json={
                    "slug": payload,
                    "protocol": "mcp",
                    "upstream_url": "https://api.example.com/mcp",
                    "mcp_tool_name": payload,
                    "price_usd": "1.00",
                },
            )
            assert r_route.status_code == 400, f"SEC-05 SQLi route got {r_route.status_code}"

            r_ledger = await http.get(
                f"{dashboard}/api/ledger",
                params={"status": payload},
                headers={"Cookie": cookie},
            )
            assert r_ledger.status_code == 400, f"SEC-05 SQLi ledger status got {r_ledger.status_code}"

        # CSRF checks: missing Origin AND cross-origin Origin must return 403.
        r_csrf_missing = await http.post(
            f"{dashboard}/api/routes",
            headers={"Cookie": cookie},
            json={
                "slug": "csrf-missing-test",
                "protocol": "rest",
                "upstream_url": "https://api.example.com/v1",
                "price_usd": "1.00",
            },
        )
        assert r_csrf_missing.status_code == 403, f"SEC-05 missing Origin got {r_csrf_missing.status_code}"
        assert r_csrf_missing.json().get("errorCode") == "CSRF_ORIGIN_MISMATCH"

        r_csrf_cross = await http.post(
            f"{dashboard}/api/routes",
            headers={"Cookie": cookie, "Origin": "https://evil.attacker.invalid"},
            json={
                "slug": "csrf-cross-test",
                "protocol": "rest",
                "upstream_url": "https://api.example.com/v1",
                "price_usd": "1.00",
            },
        )
        assert r_csrf_cross.status_code == 403, f"SEC-05 cross Origin got {r_csrf_cross.status_code}"
        assert r_csrf_cross.json().get("errorCode") == "CSRF_ORIGIN_MISMATCH"

        # Verify revoked session cookie after logout returns 401.
        r_logout = await http.post(
            f"{dashboard}/api/auth/logout",
            headers={"Cookie": cookie, "Origin": dashboard},
        )
        assert r_logout.status_code == 200
        for path in ("/api/auth/me", "/api/routes"):
            r_reuse = await http.get(f"{dashboard}{path}", headers={"Cookie": cookie})
            assert r_reuse.status_code == 401, f"SEC-05 revoked cookie on {path} got {r_reuse.status_code}"

        # Confirm critical tables remain intact.
        for tbl in ("accounts", "paid_routes", "agent_policies", "payment_ledger", "sessions"):
            cnt = int(_psql(f"SELECT COUNT(*) FROM {tbl}"))
            assert cnt >= 0

    return {
        "sqli_payloads_rejected": len(sqli_payloads),
        "csrf_missing_origin_status": r_csrf_missing.status_code,
        "csrf_cross_origin_status": r_csrf_cross.status_code,
        "revoked_session_status": 401,
        "tables_intact": True,
    }


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


async def _sec_06_timeout_rollback_and_fail_closed(ctx: dict[str, str]) -> dict[str, Any]:
    proxy = ctx["proxy_url"]
    rpc = ctx["rpc_url"]
    usdc = ctx["usdc"]
    payer_pk = ctx["payer_pk"]
    payer = ctx["payer"]
    policy_key = ctx["misc_policy_key"]
    policy_id = ctx["misc_policy_id"]
    utc_date = ctx["utc_date"]

    async with httpx.AsyncClient(timeout=15.0) as http:
        # Part A: Upstream timeout -> 504 UPSTREAM_TIMEOUT, rollback daily spend, aborted ledger, Anvil unchanged.
        await _sync_anvil_time(http, rpc)
        p_before = await _balance_of(http, rpc, usdc, payer)
        daily_before_raw = _redis_get(f"fw:daily:{policy_id}:{utc_date}") or "0"
        daily_before = int(daily_before_raw) if daily_before_raw.isdigit() else 0

        slow_body = b'{"test":"slow-timeout"}'
        ch = await http.post(
            f"{proxy}/p/sec-slow",
            headers={"Content-Type": "application/json", HEADER_AGENT_POLICY_KEY: policy_key},
            content=slow_body,
        )
        assert ch.status_code == 402
        challenge = PaymentChallenge.from_header(ch.headers[HEADER_PAYMENT_REQUIRED])
        x_pay = sign_receive_with_authorization(payer_pk, challenge)

        t0 = time.monotonic()
        r_timeout = await http.post(
            f"{proxy}/p/sec-slow",
            headers={
                "Content-Type": "application/json",
                HEADER_AGENT_POLICY_KEY: policy_key,
                HEADER_PAYMENT: x_pay,
            },
            content=slow_body,
        )
        elapsed_timeout = time.monotonic() - t0
        assert r_timeout.status_code == 504, f"SEC-06 expected 504, got {r_timeout.status_code} {r_timeout.text}"
        assert r_timeout.json().get("errorCode") == "UPSTREAM_TIMEOUT", r_timeout.json()

        daily_after_raw = _redis_get(f"fw:daily:{policy_id}:{utc_date}") or "0"
        daily_after = int(daily_after_raw) if daily_after_raw.isdigit() else 0
        assert daily_after == daily_before, f"SEC-06 daily spend not rolled back: {daily_before}->{daily_after}"

        ledger_st = _psql(
            f"SELECT status FROM payment_ledger WHERE nonce = '{challenge.nonce.lower()}' LIMIT 1"
        )
        assert ledger_st == "aborted_upstream_fail", f"SEC-06 expected aborted_upstream_fail, got {ledger_st}"

        p_after = await _balance_of(http, rpc, usdc, payer)
        assert p_after == p_before, "SEC-06 payer balance changed on timeout"

        # Part B: Fail-closed when Redis becomes unreachable (proxy #3 via killable TCP relay).
        relay_port = _find_free_port()
        proxy3_port = _find_free_port()
        relay_conns: set[asyncio.StreamWriter] = set()

        async def pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                while chunk := await reader.read(65536):
                    writer.write(chunk)
                    await writer.drain()
            except Exception:
                pass
            finally:
                try:
                    writer.close()
                except Exception:
                    pass

        async def handle_client(c_reader: asyncio.StreamReader, c_writer: asyncio.StreamWriter) -> None:
            relay_conns.add(c_writer)
            try:
                u_reader, u_writer = await asyncio.open_connection("127.0.0.1", 6379)
                relay_conns.add(u_writer)
                await asyncio.gather(pipe(c_reader, u_writer), pipe(u_reader, c_writer))
            except Exception:
                try:
                    c_writer.close()
                except Exception:
                    pass

        relay_server = await asyncio.start_server(handle_client, "127.0.0.1", relay_port)
        proxy_bin = ROOT_DIR / "target" / "debug" / "pay402-proxy"
        env = {k: v for k, v in os.environ.items() if k != "RELAYER_PRIVATE_KEY"}
        env.update(
            {
                "PROXY_BIND_ADDR": f"127.0.0.1:{proxy3_port}",
                "REDIS_URL": f"redis://127.0.0.1:{relay_port}",
                "PAY402_ALLOW_LOCAL_UPSTREAM": "true",
                "UPSTREAM_TIMEOUT_SECS": "2",
                "RUST_LOG": "warn",
            }
        )
        proc = subprocess.Popen(
            [str(proxy_bin)],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            # Wait for proxy3 healthz while relay is live.
            ready = False
            for _ in range(40):
                try:
                    rh = await http.get(f"http://127.0.0.1:{proxy3_port}/healthz")
                    if rh.status_code == 200:
                        ready = True
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.2)
            assert ready, "SEC-06 temporary proxy3 did not become healthy"

            # Sever Redis connectivity completely.
            relay_server.close()
            for w in list(relay_conns):
                try:
                    w.close()
                except Exception:
                    pass
            await relay_server.wait_closed()

            r_fail_closed = await http.post(
                f"http://127.0.0.1:{proxy3_port}/p/sec-rest-paid",
                headers={"Content-Type": "application/json", HEADER_AGENT_POLICY_KEY: policy_key},
                content=b'{"test":"redis-down"}',
                timeout=10.0,
            )
            assert r_fail_closed.status_code == 503, (
                f"SEC-06 fail-closed expected 503 when Redis down, got {r_fail_closed.status_code} {r_fail_closed.text}"
            )
            assert r_fail_closed.json().get("errorCode") == "SERVICE_UNAVAILABLE", r_fail_closed.json()
        finally:
            if proc.poll() is None:
                proc.send_signal(signal.SIGTERM)
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

    return {
        "timeout_status": r_timeout.status_code,
        "timeout_elapsed_secs": round(elapsed_timeout, 2),
        "daily_spend_rolled_back": True,
        "ledger_status": ledger_st,
        "redis_down_status": r_fail_closed.status_code,
    }


async def main() -> None:
    ctx = {
        "proxy_url": _env("SEC_PROXY_URL"),
        "proxy_host": _env("SEC_PROXY_HOST"),
        "proxy_port": _env("SEC_PROXY_PORT"),
        "header_timeout_secs": _env("SEC_HEADER_TIMEOUT_SECS"),
        "strict_proxy_url": _env("SEC_STRICT_PROXY_URL"),
        "dashboard_url": _env("SEC_DASHBOARD_URL"),
        "rpc_url": _env("RPC_URL"),
        "usdc": _env("USDC_CONTRACT_ADDRESS"),
        "splitter": _env("SPLITTER_CONTRACT_ADDRESS"),
        "payer_pk": _env("SEC_PAYER_PK"),
        "payer": _env("SEC_PAYER_ADDR"),
        "provider": _env("SEC_PROVIDER_ADDR"),
        "treasury": _env("SEC_TREASURY_ADDR"),
        "replay_policy_key": _env("SEC_REPLAY_POLICY_KEY"),
        "toctou_policy_key": _env("SEC_TOCTOU_POLICY_KEY"),
        "toctou_policy_id": _env("SEC_TOCTOU_POLICY_ID"),
        "misc_policy_key": _env("SEC_MISC_POLICY_KEY"),
        "misc_policy_id": _env("SEC_MISC_POLICY_ID"),
        "utc_date": _env("SEC_UTC_DATE"),
    }

    summary: dict[str, Any] = {}
    summary["SEC-01"] = await _sec_01_replay_storm(ctx)
    print(f"[PASS] SEC-01 (100-Way Nonce Replay Storm): {json.dumps(summary['SEC-01'])}")

    summary["SEC-02"] = await _sec_02_toctou_storm(ctx)
    print(f"[PASS] SEC-02 (100-Way TOCTOU Daily Cap Storm): {json.dumps(summary['SEC-02'])}")

    summary["SEC-03"] = await _sec_03_ssrf_and_redirect(ctx)
    print(f"[PASS] SEC-03 (SSRF Bypass & 302 Redirect Trap): {json.dumps(summary['SEC-03'])}")

    summary["SEC-04"] = await _sec_04_protocol_fuzz_and_slowloris(ctx)
    print(f"[PASS] SEC-04 (HTTP/MCP Fuzzing, 413 DoS & Slowloris): {json.dumps(summary['SEC-04'])}")

    summary["SEC-05"] = await _sec_05_control_plane_pentest(ctx)
    print(f"[PASS] SEC-05 (SQLi, CSRF & Revoked Session): {json.dumps(summary['SEC-05'])}")

    summary["SEC-06"] = await _sec_06_timeout_rollback_and_fail_closed(ctx)
    print(f"[PASS] SEC-06 (Timeout 504 Rollback & Fail-Closed 503): {json.dumps(summary['SEC-06'])}")

    print("SECURITY_SUITE_SUMMARY=" + json.dumps(summary))


if __name__ == "__main__":
    asyncio.run(main())

