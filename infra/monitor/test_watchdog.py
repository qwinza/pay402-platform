from __future__ import annotations

import importlib.util
from pathlib import Path
import sys
from typing import Any

import pytest

WATCHDOG_PATH = Path(__file__).resolve().parent / "watchdog.py"
SPEC = importlib.util.spec_from_file_location("watchdog", WATCHDOG_PATH)
assert SPEC is not None and SPEC.loader is not None
watchdog = importlib.util.module_from_spec(SPEC)
sys.modules["watchdog"] = watchdog
SPEC.loader.exec_module(watchdog)


class FakeRedis:
    def __init__(self) -> None:
        self.kv: dict[str, str] = {}
        self.streams: dict[str, int] = {}
        self.cooldowns: dict[str, int] = {}
        self.fail_cooldown = False

    def get(self, key: str) -> str | None:
        return self.kv.get(key)

    def xlen(self, stream_key: str) -> int:
        return self.streams.get(stream_key, 0)

    def acquire_cooldown(self, alert_key: str, ttl_secs: int) -> bool:
        if self.fail_cooldown:
            raise ConnectionError("redis down")
        if alert_key in self.cooldowns:
            return False
        self.cooldowns[alert_key] = ttl_secs
        return True


def make_cfg(**overrides: Any) -> Any:
    defaults: dict[str, Any] = {
        "rpc_url": "http://127.0.0.1:8545",
        "redis_url": "redis://127.0.0.1:6379",
        "splitter_address": "0x1111111111111111111111111111111111111111",
        "usdc_address": "0x2222222222222222222222222222222222222222",
        "relayer_address": "0x3333333333333333333333333333333333333333",
        "proxy_health_url": "http://127.0.0.1:8080/healthz",
        "dashboard_health_url": "http://127.0.0.1:3000/api/healthz",
        "min_relayer_eth_wei": 10_000_000_000_000_000,
        "beta_global_daily_cap_micro_usdc": 100_000_000,
        "dlq_stream_key": "stream:settlements:dlq",
        "cooldown_secs": 300,
        "alert_webhook_url": "https://hooks.example.invalid/secret-webhook",
        "discord_webhook_url": "https://discord.example.invalid/secret-discord",
        "telegram_bot_token": "123456:SECRET_TG_TOKEN",
        "telegram_chat_id": "-100999888",
    }
    defaults.update(overrides)
    return watchdog.WatchdogConfig(**defaults)


def test_detector_1_relayer_eth_balance() -> None:
    cfg = make_cfg()
    assert watchdog.check_relayer_eth_balance(cfg, lambda _r, _a: 20_000_000_000_000_000) is None
    alert = watchdog.check_relayer_eth_balance(cfg, lambda _r, _a: 5_000_000_000_000_000)
    assert alert is not None
    assert alert.key == "relayer_low_eth"
    assert alert.severity == "CRITICAL"


def test_detector_2_splitter_zero_usdc_invariant() -> None:
    cfg = make_cfg()
    assert watchdog.check_splitter_zero_usdc(cfg, lambda _r, _t, _o: 0) is None
    alert = watchdog.check_splitter_zero_usdc(cfg, lambda _r, _t, _o: 1)
    assert alert is not None
    assert alert.key == "splitter_nonzero_usdc"
    assert alert.severity == "CRITICAL"
    assert alert.details["balance_micro_usdc"] == 1


def test_detector_3_dlq_nonempty() -> None:
    cfg = make_cfg()
    redis = FakeRedis()
    redis.streams["stream:settlements:dlq"] = 0
    assert watchdog.check_dlq_nonempty(cfg, redis) is None
    redis.streams["stream:settlements:dlq"] = 3
    alert = watchdog.check_dlq_nonempty(cfg, redis)
    assert alert is not None
    assert alert.key == "settlement_dlq_nonempty"
    assert alert.severity == "CRITICAL"
    assert alert.details["length"] == 3


def test_detector_4_beta_daily_cap_boundaries() -> None:
    cfg = make_cfg(beta_global_daily_cap_micro_usdc=100_000_000)
    redis = FakeRedis()

    redis.kv["fw:beta:global_daily:2027-01-01"] = "79999999"
    assert watchdog.check_beta_daily_cap(cfg, redis, utc_date="2027-01-01") is None

    redis.kv["fw:beta:global_daily:2027-01-01"] = "80000000"
    warn = watchdog.check_beta_daily_cap(cfg, redis, utc_date="2027-01-01")
    assert warn is not None
    assert warn.key == "beta_daily_cap_80"
    assert warn.severity == "WARN"

    redis.kv["fw:beta:global_daily:2027-01-01"] = "100000000"
    crit = watchdog.check_beta_daily_cap(cfg, redis, utc_date="2027-01-01")
    assert crit is not None
    assert crit.key == "beta_daily_cap_100"
    assert crit.severity == "CRITICAL"


def test_detector_5_healthz_checks() -> None:
    cfg = make_cfg()
    assert watchdog.check_services_health(cfg, lambda _u: (True, "HTTP 200")) == []

    def probe(url: str) -> tuple[bool, str]:
        if "8080" in url:
            return False, "connection refused"
        return True, "HTTP 200"

    alerts = watchdog.check_services_health(cfg, probe)
    assert len(alerts) == 1
    assert alerts[0].key == "healthz_proxy_down"
    assert alerts[0].severity == "CRITICAL"


def test_payload_formatters_and_redis_cooldown_and_no_secret_leak(
    capsys: pytest.CaptureFixture[str],
) -> None:
    cfg = make_cfg()
    redis = FakeRedis()
    alert = watchdog.Alert(
        key="splitter_nonzero_usdc",
        severity="CRITICAL",
        title="PaymentSplitter Non-Zero USDC Invariant Breach",
        message="balance=1",
        details={"balance_micro_usdc": 1},
    )

    sent: list[tuple[str, dict[str, Any]]] = []

    def fake_post(url: str, payload: dict[str, Any], channel: str) -> bool:
        sent.append((channel, payload))
        return True

    # First dispatch sends to all 3 channels
    assert watchdog.dispatch_alert(cfg, alert, redis, post_json=fake_post) is True
    assert [c for c, _ in sent] == ["generic_webhook", "discord_webhook", "telegram_bot"]
    assert sent[0][1]["severity"] == "CRITICAL"
    assert "embeds" in sent[1][1]
    assert sent[2][1]["chat_id"] == "-100999888"

    # Second dispatch within cooldown is suppressed
    sent.clear()
    assert watchdog.dispatch_alert(cfg, alert, redis, post_json=fake_post) is False
    assert sent == []

    # After cooldown expires, dispatch fires again
    redis.cooldowns.clear()
    assert watchdog.dispatch_alert(cfg, alert, redis, post_json=fake_post) is True
    assert len(sent) == 3

    # Fail-open when Redis cooldown fails
    redis.fail_cooldown = True
    sent.clear()
    assert watchdog.dispatch_alert(cfg, alert, redis, post_json=fake_post) is True
    assert len(sent) == 3

    # Verify zero secrets or webhook URLs leaked to stdout
    captured = capsys.readouterr()
    for secret in [
        "SECRET_TG_TOKEN",
        "secret-webhook",
        "secret-discord",
    ]:
        assert secret not in captured.out
        assert secret not in captured.err

