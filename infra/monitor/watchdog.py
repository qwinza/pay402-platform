#!/usr/bin/env python3
"""Pay402 Production Anomaly & Invariant Watchdog.

Pure Python 3 standard library implementation (zero external pip deps, zero
floating-point arithmetic for monetary/balance/percentage calculations).
Checks 5 critical indicators and dispatches deduplicated alerts via Telegram,
Discord, or Generic Webhook without ever logging secrets or webhook URLs.
"""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import json
import os
import socket
import ssl
import sys
import time
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlparse
from urllib.request import Request, urlopen

DEFAULT_MIN_RELAYER_ETH_WEI = 10_000_000_000_000_000  # 0.01 ETH
DEFAULT_BETA_GLOBAL_DAILY_CAP_MICRO_USDC = 500_000_000  # $500.00
DEFAULT_COOLDOWN_SECS = 300
DEFAULT_DLQ_STREAM_KEY = "stream:settlements:dlq"


@dataclass(frozen=True)
class Alert:
    key: str
    severity: str  # "WARN" | "CRITICAL"
    title: str
    message: str
    details: dict[str, Any]


@dataclass(frozen=True)
class WatchdogConfig:
    rpc_url: str
    redis_url: str
    splitter_address: str
    usdc_address: str
    relayer_address: str
    proxy_health_url: str
    dashboard_health_url: str | None
    min_relayer_eth_wei: int
    beta_global_daily_cap_micro_usdc: int
    dlq_stream_key: str
    cooldown_secs: int
    alert_webhook_url: str | None
    discord_webhook_url: str | None
    telegram_bot_token: str | None
    telegram_chat_id: str | None

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> "WatchdogConfig":
        src = os.environ if env is None else env

        def get(name: str, default: str = "") -> str:
            return src.get(name, default).strip()

        def opt(name: str) -> str | None:
            val = get(name)
            return val if val else None

        return cls(
            rpc_url=get("RPC_URL", "http://127.0.0.1:8545"),
            redis_url=get("REDIS_URL", "redis://127.0.0.1:6379"),
            splitter_address=get("SPLITTER_ADDRESS") or get("SPLITTER_CONTRACT_ADDRESS"),
            usdc_address=get("USDC_ADDRESS") or get("USDC_CONTRACT_ADDRESS"),
            relayer_address=get("RELAYER_ADDRESS"),
            proxy_health_url=get("PROXY_HEALTH_URL", "http://127.0.0.1:8080/healthz"),
            dashboard_health_url=opt("DASHBOARD_HEALTH_URL"),
            min_relayer_eth_wei=int(
                get("ALERT_MIN_RELAYER_ETH_WEI", str(DEFAULT_MIN_RELAYER_ETH_WEI))
            ),
            beta_global_daily_cap_micro_usdc=int(
                get(
                    "PAY402_BETA_GLOBAL_DAILY_CAP_MICRO_USDC",
                    str(DEFAULT_BETA_GLOBAL_DAILY_CAP_MICRO_USDC),
                )
            ),
            dlq_stream_key=get("SETTLEMENT_DLQ_STREAM_KEY", DEFAULT_DLQ_STREAM_KEY),
            cooldown_secs=int(get("ALERT_COOLDOWN_SECS", str(DEFAULT_COOLDOWN_SECS))),
            alert_webhook_url=opt("ALERT_WEBHOOK_URL"),
            discord_webhook_url=opt("DISCORD_WEBHOOK_URL"),
            telegram_bot_token=opt("TELEGRAM_BOT_TOKEN"),
            telegram_chat_id=opt("TELEGRAM_CHAT_ID"),
        )


def log_safe(level: str, msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"{ts} [{level}] watchdog: {msg}", flush=True)


class RespRedisClient:
    """Minimal RESP2 Redis client using Python stdlib sockets."""

    def __init__(self, url: str, timeout: int = 3) -> None:
        self.url = url
        self.timeout = timeout

    def _connect(self) -> socket.socket:
        parsed = urlparse(self.url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 6379
        raw = socket.create_connection((host, port), timeout=self.timeout)
        if parsed.scheme == "rediss":
            ctx = ssl.create_default_context()
            sock: socket.socket = ctx.wrap_socket(raw, server_hostname=host)
        else:
            sock = raw
        sock.settimeout(self.timeout)

        password = unquote(parsed.password) if parsed.password is not None else None
        username = unquote(parsed.username) if parsed.username is not None else None
        if password:
            if username:
                self._exec_on_sock(sock, "AUTH", username, password)
            else:
                self._exec_on_sock(sock, "AUTH", password)

        db_str = parsed.path.lstrip("/")
        if db_str.isdigit() and int(db_str) != 0:
            self._exec_on_sock(sock, "SELECT", db_str)
        return sock

    @staticmethod
    def _encode_cmd(*args: str) -> bytes:
        parts = [f"*{len(args)}\r\n".encode("utf-8")]
        for arg in args:
            data = arg.encode("utf-8")
            parts.append(f"${len(data)}\r\n".encode("utf-8"))
            parts.append(data)
            parts.append(b"\r\n")
        return b"".join(parts)

    @staticmethod
    def _readline(sock: socket.socket) -> bytes:
        buf = bytearray()
        while True:
            ch = sock.recv(1)
            if not ch:
                raise ConnectionError("unexpected EOF from Redis")
            buf.extend(ch)
            if buf.endswith(b"\r\n"):
                return bytes(buf[:-2])

    @classmethod
    def _read_resp(cls, sock: socket.socket) -> Any:
        line = cls._readline(sock)
        if not line:
            raise ConnectionError("empty RESP response")
        prefix = line[:1]
        payload = line[1:]
        if prefix == b"+":
            return payload.decode("utf-8")
        if prefix == b":":
            return int(payload.decode("utf-8"))
        if prefix == b"$":
            length = int(payload.decode("utf-8"))
            if length == -1:
                return None
            data = bytearray()
            while len(data) < length + 2:
                chunk = sock.recv(length + 2 - len(data))
                if not chunk:
                    raise ConnectionError("truncated RESP bulk string")
                data.extend(chunk)
            return bytes(data[:length]).decode("utf-8")
        if prefix == b"-":
            raise RuntimeError(payload.decode("utf-8", errors="replace"))
        raise RuntimeError(f"unsupported RESP prefix: {prefix!r}")

    @classmethod
    def _exec_on_sock(cls, sock: socket.socket, *args: str) -> Any:
        sock.sendall(cls._encode_cmd(*args))
        return cls._read_resp(sock)

    def _cmd(self, *args: str) -> Any:
        sock = self._connect()
        try:
            return self._exec_on_sock(sock, *args)
        finally:
            sock.close()

    def get(self, key: str) -> str | None:
        return self._cmd("GET", key)

    def xlen(self, stream_key: str) -> int:
        return int(self._cmd("XLEN", stream_key))

    def acquire_cooldown(self, alert_key: str, ttl_secs: int) -> bool:
        """Returns True if alert should be sent (cooldown acquired), False if suppressed."""
        res = self._cmd(
            "SET", f"alert:cooldown:{alert_key}", "1", "NX", "EX", str(max(1, ttl_secs))
        )
        return res == "OK"


def _json_rpc_call(rpc_url: str, method: str, params: list[Any], timeout: int = 5) -> Any:
    payload = json.dumps(
        {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    ).encode("utf-8")
    req = Request(
        rpc_url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if "error" in data and data["error"] is not None:
        raise RuntimeError(f"RPC {method} error: {data['error']}")
    return data["result"]


def _eth_get_balance(rpc_url: str, address: str) -> int:
    hex_val = _json_rpc_call(rpc_url, "eth_getBalance", [address, "latest"])
    return int(hex_val, 16)


def _erc20_balance_of(rpc_url: str, token: str, owner: str) -> int:
    owner_clean = owner.lower().removeprefix("0x").rjust(64, "0")
    data = f"0x70a08231{owner_clean}"
    hex_val = _json_rpc_call(rpc_url, "eth_call", [{"to": token, "data": data}, "latest"])
    return int(hex_val, 16)


def _probe_healthz(url: str, timeout: int = 4) -> tuple[bool, str]:
    req = Request(url, method="GET")
    try:
        with urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if 200 <= status < 300:
                return True, f"HTTP {status}"
            return False, f"HTTP {status}"
    except HTTPError as err:
        return False, f"HTTP {err.code}"
    except (URLError, OSError) as err:
        return False, str(err)


def check_relayer_eth_balance(
    cfg: WatchdogConfig,
    get_balance: Callable[[str, str], int] = _eth_get_balance,
) -> Alert | None:
    if not cfg.relayer_address or cfg.min_relayer_eth_wei <= 0:
        return None
    balance_wei = get_balance(cfg.rpc_url, cfg.relayer_address)
    if balance_wei < cfg.min_relayer_eth_wei:
        return Alert(
            key="relayer_low_eth",
            severity="CRITICAL",
            title="Relayer ETH Balance Below Threshold",
            message=(
                f"Relayer {cfg.relayer_address} has {balance_wei} wei "
                f"(minimum required: {cfg.min_relayer_eth_wei} wei)."
            ),
            details={
                "relayer": cfg.relayer_address,
                "balance_wei": balance_wei,
                "threshold_wei": cfg.min_relayer_eth_wei,
            },
        )
    return None


def check_splitter_zero_usdc(
    cfg: WatchdogConfig,
    get_usdc_balance: Callable[[str, str, str], int] = _erc20_balance_of,
) -> Alert | None:
    if not cfg.splitter_address or not cfg.usdc_address:
        return None
    balance_micro = get_usdc_balance(cfg.rpc_url, cfg.usdc_address, cfg.splitter_address)
    if balance_micro > 0:
        return Alert(
            key="splitter_nonzero_usdc",
            severity="CRITICAL",
            title="PaymentSplitter Non-Zero USDC Invariant Breach",
            message=(
                f"PaymentSplitter {cfg.splitter_address} holds {balance_micro} micro-USDC "
                "(expected 0 at rest)."
            ),
            details={
                "splitter": cfg.splitter_address,
                "usdc": cfg.usdc_address,
                "balance_micro_usdc": balance_micro,
            },
        )
    return None


def check_dlq_nonempty(cfg: WatchdogConfig, redis_client: Any) -> Alert | None:
    dlq_len = int(redis_client.xlen(cfg.dlq_stream_key))
    if dlq_len > 0:
        return Alert(
            key="settlement_dlq_nonempty",
            severity="CRITICAL",
            title="Settlement DLQ Non-Empty",
            message=(
                f"Dead-letter stream {cfg.dlq_stream_key} contains {dlq_len} unprocessed message(s)."
            ),
            details={
                "stream": cfg.dlq_stream_key,
                "length": dlq_len,
            },
        )
    return None


def check_beta_daily_cap(
    cfg: WatchdogConfig,
    redis_client: Any,
    utc_date: str | None = None,
) -> Alert | None:
    cap = cfg.beta_global_daily_cap_micro_usdc
    if cap <= 0:
        return None
    date_key = utc_date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    raw = redis_client.get(f"fw:beta:global_daily:{date_key}")
    spent = int(raw) if raw not in (None, "") else 0
    pct_int = (spent * 100) // cap
    if spent >= cap:
        return Alert(
            key="beta_daily_cap_100",
            severity="CRITICAL",
            title="Global Beta Daily Cap Reached (100%)",
            message=(
                f"Global beta spend for {date_key} is {spent}/{cap} micro-USDC ({pct_int}%)."
            ),
            details={
                "utc_date": date_key,
                "spent_micro_usdc": spent,
                "cap_micro_usdc": cap,
                "utilization_pct": pct_int,
            },
        )
    if spent * 100 >= cap * 80:
        return Alert(
            key="beta_daily_cap_80",
            severity="WARN",
            title="Global Beta Daily Cap High Utilization (>=80%)",
            message=(
                f"Global beta spend for {date_key} is {spent}/{cap} micro-USDC ({pct_int}%)."
            ),
            details={
                "utc_date": date_key,
                "spent_micro_usdc": spent,
                "cap_micro_usdc": cap,
                "utilization_pct": pct_int,
            },
        )
    return None


def check_services_health(
    cfg: WatchdogConfig,
    probe: Callable[[str], tuple[bool, str]] = _probe_healthz,
) -> list[Alert]:
    alerts: list[Alert] = []
    targets: list[tuple[str, str]] = [("proxy", cfg.proxy_health_url)]
    if cfg.dashboard_health_url:
        targets.append(("dashboard", cfg.dashboard_health_url))

    for name, url in targets:
        ok, detail = probe(url)
        if not ok:
            alerts.append(
                Alert(
                    key=f"healthz_{name}_down",
                    severity="CRITICAL",
                    title=f"Service Health Check Failed ({name})",
                    message=f"Health endpoint for {name} failed: {detail}",
                    details={"service": name, "status": detail},
                )
            )
    return alerts


def format_generic_webhook_payload(alert: Alert) -> dict[str, Any]:
    return {
        "source": "pay402-watchdog",
        "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        **asdict(alert),
    }


def format_discord_payload(alert: Alert) -> dict[str, Any]:
    color = 0xDC2626 if alert.severity == "CRITICAL" else 0xF59E0B
    return {
        "embeds": [
            {
                "title": f"[{alert.severity}] {alert.title}",
                "description": alert.message,
                "color": color,
                "fields": [
                    {"name": k, "value": str(v), "inline": True}
                    for k, v in alert.details.items()
                ],
                "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
        ]
    }


def format_telegram_payload(alert: Alert, chat_id: str) -> dict[str, Any]:
    text = (
        f"[{alert.severity}] Pay402 — {alert.title}\n"
        f"{alert.message}\n"
        f"key={alert.key}"
    )
    return {"chat_id": chat_id, "text": text, "disable_web_page_preview": True}


def _post_json(url: str, payload: dict[str, Any], channel_name: str, timeout: int = 5) -> bool:
    data = json.dumps(payload).encode("utf-8")
    req = Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if 200 <= status < 300:
                log_safe("INFO", f"alert delivered via {channel_name} (HTTP {status})")
                return True
            log_safe("ERROR", f"alert delivery failed via {channel_name} (HTTP {status})")
            return False
    except HTTPError as err:
        log_safe("ERROR", f"alert delivery failed via {channel_name} (HTTP {err.code})")
        return False
    except (URLError, OSError):
        # Never print raw URL or token in exception messages.
        log_safe("ERROR", f"alert delivery transport error via {channel_name}")
        return False


def dispatch_alert(
    cfg: WatchdogConfig,
    alert: Alert,
    redis_client: Any,
    post_json: Callable[[str, dict[str, Any], str], bool] = _post_json,
) -> bool:
    try:
        should_send = bool(redis_client.acquire_cooldown(alert.key, cfg.cooldown_secs))
    except Exception:
        # Fail open on alerting deduplication: never drop a CRITICAL page during Redis outage.
        log_safe("WARN", f"redis cooldown unavailable for key={alert.key}; sending alert")
        should_send = True

    if not should_send:
        log_safe("INFO", f"suppressed duplicate alert key={alert.key} (cooldown active)")
        return False

    log_safe(alert.severity, f"dispatching alert key={alert.key} title={alert.title}")
    sent_any = False

    if cfg.alert_webhook_url:
        if post_json(
            cfg.alert_webhook_url,
            format_generic_webhook_payload(alert),
            "generic_webhook",
        ):
            sent_any = True

    if cfg.discord_webhook_url:
        if post_json(
            cfg.discord_webhook_url,
            format_discord_payload(alert),
            "discord_webhook",
        ):
            sent_any = True

    if cfg.telegram_bot_token and cfg.telegram_chat_id:
        tg_url = f"https://api.telegram.org/bot{cfg.telegram_bot_token}/sendMessage"
        if post_json(
            tg_url,
            format_telegram_payload(alert, cfg.telegram_chat_id),
            "telegram_bot",
        ):
            sent_any = True

    if not (cfg.alert_webhook_url or cfg.discord_webhook_url or (cfg.telegram_bot_token and cfg.telegram_chat_id)):
        log_safe("WARN", f"no alert channels configured for key={alert.key}")

    return sent_any


def run_checks(
    cfg: WatchdogConfig,
    redis_client: Any,
    get_balance: Callable[[str, str], int] = _eth_get_balance,
    get_usdc_balance: Callable[[str, str, str], int] = _erc20_balance_of,
    probe: Callable[[str], tuple[bool, str]] = _probe_healthz,
    utc_date: str | None = None,
) -> list[Alert]:
    alerts: list[Alert] = []

    try:
        a = check_relayer_eth_balance(cfg, get_balance=get_balance)
        if a:
            alerts.append(a)
    except Exception:
        log_safe("ERROR", "failed checking relayer ETH balance")

    try:
        a = check_splitter_zero_usdc(cfg, get_usdc_balance=get_usdc_balance)
        if a:
            alerts.append(a)
    except Exception:
        log_safe("ERROR", "failed checking PaymentSplitter USDC invariant")

    try:
        a = check_dlq_nonempty(cfg, redis_client)
        if a:
            alerts.append(a)
    except Exception:
        log_safe("ERROR", "failed checking settlement DLQ stream")

    try:
        a = check_beta_daily_cap(cfg, redis_client, utc_date=utc_date)
        if a:
            alerts.append(a)
    except Exception:
        log_safe("ERROR", "failed checking global beta daily cap")

    alerts.extend(check_services_health(cfg, probe=probe))
    return alerts


def run_once(cfg: WatchdogConfig, redis_client: Any) -> list[Alert]:
    alerts = run_checks(cfg, redis_client)
    for alert in alerts:
        dispatch_alert(cfg, alert, redis_client)
    return alerts


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Pay402 anomaly & invariant watchdog")
    parser.add_argument("--once", action="store_true", help="Run a single check cycle and exit")
    parser.add_argument("--interval", type=int, default=30, help="Loop interval in seconds")
    parser.add_argument(
        "--fail-on-critical",
        action="store_true",
        help="Exit non-zero if any CRITICAL alert is active",
    )
    args = parser.parse_args(argv)

    cfg = WatchdogConfig.from_env()
    redis_client = RespRedisClient(cfg.redis_url)

    while True:
        alerts = run_once(cfg, redis_client)
        has_critical = any(a.severity == "CRITICAL" for a in alerts)
        log_safe("INFO", f"check cycle complete: alerts={len(alerts)} critical={has_critical}")
        if args.once:
            if args.fail_on_critical and has_critical:
                return 2
            return 0
        time.sleep(max(1, args.interval))


if __name__ == "__main__":
    sys.exit(main())

