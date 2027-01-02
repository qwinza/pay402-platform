"""Client-side LocalWalletFirewall enforcing strict integer budgets and pre-signing checks."""

from __future__ import annotations

import asyncio
import ipaddress
import json
import os
import re
import tempfile
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Iterable, Literal, Optional, Protocol
from urllib.parse import urlsplit
from uuid import uuid4

from .crypto import (
    CHAIN_ID_BASE_MAINNET,
    CHAIN_ID_BASE_SEPOLIA,
    DEFAULT_USDC_ASSETS_BY_CHAIN,
    KILL_SWITCH_ENV_VAR,
    MAX_AUTH_WINDOW_SECS,
    MAX_FEE_BPS,
    ZERO_ADDRESS,
    PaymentChallenge,
    compute_nonce,
    compute_request_hash,
    extract_path_and_query,
    normalize_network_and_chain_id,
    require_micro_usdc,
    unix_now_ms,
)
from .errors import LocalFirewallError, ProtocolVerificationError

LOOP_WINDOW_MS = 10_000
FirewallMode = Literal["gateway", "agnostic"]
FirewallDecision = Literal["ALLOW", "BLOCKED"]

_CHAIN_DEFAULT_NETWORK_NAME: dict[int, str] = {
    CHAIN_ID_BASE_MAINNET: "base",
    CHAIN_ID_BASE_SEPOLIA: "base-sepolia",
}
_UINT_STR_RE = re.compile(r"^\d+$")
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_TRUTHY_KILL_SWITCH = frozenset({"1", "true", "yes", "on"})


def _utc_iso_from_ms(ts_ms: int) -> str:
    secs, ms = divmod(ts_ms, 1_000)
    dt = datetime.fromtimestamp(secs, tz=timezone.utc)
    return f"{dt.strftime('%Y-%m-%dT%H:%M:%S')}.{ms:03d}Z"


def _utc_date_from_ms(ts_ms: int) -> str:
    dt = datetime.fromtimestamp(ts_ms // 1_000, tz=timezone.utc)
    return dt.strftime("%Y-%m-%d")


@dataclass(frozen=True)
class FirewallDecisionEvent:
    """Structured audit event emitted on every pre-sign firewall decision."""

    timestamp: str
    timestamp_ms: int
    url: str
    amount_micro_usdc: int
    decision: FirewallDecision
    reason: str
    network: Optional[str] = None
    chain_id: Optional[int] = None
    asset: Optional[str] = None
    request_hash: Optional[str] = None


OnDecisionCallback = Callable[[FirewallDecisionEvent], None]


class SpendStateStore(Protocol):
    """Storage interface for daily UTC micro-USDC spend accounting."""

    def get_daily_spend(self, utc_date: str) -> int: ...

    def add_daily_spend(self, utc_date: str, amount_micro: int) -> int: ...

    def subtract_daily_spend(self, utc_date: str, amount_micro: int) -> int: ...


class InMemorySpendStore:
    """Default ephemeral UTC-day spend store kept purely in process memory."""

    def __init__(self) -> None:
        self._daily_spent: dict[str, int] = {}

    def get_daily_spend(self, utc_date: str) -> int:
        return self._daily_spent.get(utc_date, 0)

    def add_daily_spend(self, utc_date: str, amount_micro: int) -> int:
        amount = require_micro_usdc(amount_micro, "amount_micro")
        updated = self._daily_spent.get(utc_date, 0) + amount
        self._daily_spent[utc_date] = updated
        return updated

    def subtract_daily_spend(self, utc_date: str, amount_micro: int) -> int:
        amount = require_micro_usdc(amount_micro, "amount_micro")
        updated = max(0, self._daily_spent.get(utc_date, 0) - amount)
        self._daily_spent[utc_date] = updated
        return updated


class JsonFileSpendStore:
    """Atomic JSON-file persistent UTC-day spend store (fail-closed on corruption)."""

    def __init__(self, path: str | Path, *, now_ms_fn: Optional[Callable[[], int]] = None) -> None:
        self._path = Path(path)
        self._now_ms_fn = now_ms_fn or unix_now_ms
        self._daily_spent: dict[str, int] = {}
        self._load()

    @property
    def path(self) -> Path:
        return self._path

    def _load(self) -> None:
        if not self._path.exists():
            self._daily_spent = {}
            return
        try:
            raw_text = self._path.read_text(encoding="utf-8")
            parsed = json.loads(raw_text)
        except Exception as exc:
            raise LocalFirewallError(
                "STATE_STORE_CORRUPT",
                f"failed to parse spend state file '{self._path}': {exc}",
            ) from exc

        if not isinstance(parsed, dict) or parsed.get("version") != 1:
            raise LocalFirewallError(
                "STATE_STORE_CORRUPT",
                f"spend state file '{self._path}' has unsupported schema or version",
            )
        daily_raw = parsed.get("dailySpentMicroUsdc")
        if not isinstance(daily_raw, dict):
            raise LocalFirewallError(
                "STATE_STORE_CORRUPT",
                f"spend state file '{self._path}' missing 'dailySpentMicroUsdc' object",
            )
        validated: dict[str, int] = {}
        for day_key, val_raw in daily_raw.items():
            if not isinstance(day_key, str) or not day_key:
                raise LocalFirewallError(
                    "STATE_STORE_CORRUPT",
                    "spend state contains invalid UTC date key",
                )
            if isinstance(val_raw, str) and _UINT_STR_RE.match(val_raw):
                validated[day_key] = int(val_raw, 10)
            elif isinstance(val_raw, int) and not isinstance(val_raw, bool) and val_raw >= 0:
                validated[day_key] = val_raw
            else:
                raise LocalFirewallError(
                    "STATE_STORE_CORRUPT",
                    f"spend state value for '{day_key}' must be a non-negative integer string",
                )
        self._daily_spent = validated

    def _persist(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": 1,
            "dailySpentMicroUsdc": {k: str(v) for k, v in sorted(self._daily_spent.items())},
            "updatedAt": _utc_iso_from_ms(self._now_ms_fn()),
        }
        serialized = json.dumps(payload, indent=2) + "\n"
        fd, tmp_name = tempfile.mkstemp(
            prefix=f".{self._path.name}.",
            suffix=".tmp",
            dir=str(self._path.parent),
        )
        try:
            os.chmod(tmp_name, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
                tmp_file.write(serialized)
                tmp_file.flush()
                os.fsync(tmp_file.fileno())
            os.replace(tmp_name, self._path)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

    def get_daily_spend(self, utc_date: str) -> int:
        return self._daily_spent.get(utc_date, 0)

    def add_daily_spend(self, utc_date: str, amount_micro: int) -> int:
        amount = require_micro_usdc(amount_micro, "amount_micro")
        updated = self._daily_spent.get(utc_date, 0) + amount
        self._daily_spent[utc_date] = updated
        self._persist()
        return updated

    def subtract_daily_spend(self, utc_date: str, amount_micro: int) -> int:
        amount = require_micro_usdc(amount_micro, "amount_micro")
        updated = max(0, self._daily_spent.get(utc_date, 0) - amount)
        self._daily_spent[utc_date] = updated
        self._persist()
        return updated


@dataclass(frozen=True)
class LocalReservation:
    """Opaque handle representing a reserved local session/daily budget slot."""

    reservation_id: str
    amount_micro_usdc: int
    url: str
    request_hash: str
    utc_date: str = ""


class LocalWalletFirewall:
    """Thread/async-safe local spending firewall enforced strictly BEFORE signing.

    All monetary parameters are strict Python `int` values denominated in micro-USDC
    (`1 USDC = 1_000_000`). Passing `float` or `bool` raises `TypeError`.
    """

    def __init__(
        self,
        *,
        mode: FirewallMode = "gateway",
        max_per_call_micro: Optional[int] = None,
        max_per_call_micro_usdc: Optional[int] = None,
        session_budget_micro: Optional[int] = None,
        daily_limit_micro_usdc: Optional[int] = None,
        daily_limit_micro: Optional[int] = None,
        allowed_domains: Iterable[str] = (),
        allow_any_domain: bool = False,
        allowed_networks: Optional[Iterable[str]] = None,
        allowed_chain_ids: Optional[Iterable[int]] = None,
        allowed_assets: Iterable[str] = (),
        allow_any_asset: bool = False,
        allow_insecure_localhost: Optional[bool] = None,
        local_loop_threshold_10s: int = 5,
        state_file: Optional[str | Path] = None,
        spend_store: Optional[SpendStateStore] = None,
        on_decision: Optional[OnDecisionCallback] = None,
        kill_switch_env_var: str = KILL_SWITCH_ENV_VAR,
        now_ms_fn: Optional[Callable[[], int]] = None,
    ) -> None:
        if mode not in ("gateway", "agnostic"):
            raise ValueError(f"mode must be 'gateway' or 'agnostic' (got '{mode}')")
        self._mode: FirewallMode = mode

        if max_per_call_micro is None and max_per_call_micro_usdc is None:
            raise TypeError("max_per_call_micro (or max_per_call_micro_usdc) is required")
        effective_max_per_call = (
            max_per_call_micro_usdc if max_per_call_micro_usdc is not None else max_per_call_micro
        )
        self._max_per_call_micro = require_micro_usdc(effective_max_per_call, "max_per_call_micro")

        effective_daily_limit = (
            daily_limit_micro_usdc if daily_limit_micro_usdc is not None else daily_limit_micro
        )
        if effective_daily_limit is not None:
            self._daily_limit_micro: Optional[int] = require_micro_usdc(
                effective_daily_limit, "daily_limit_micro_usdc"
            )
        else:
            self._daily_limit_micro = None

        if session_budget_micro is None:
            if self._daily_limit_micro is not None:
                effective_session_budget = self._daily_limit_micro
            else:
                raise TypeError("session_budget_micro (or daily_limit_micro_usdc) is required")
        else:
            effective_session_budget = session_budget_micro

        self._session_budget_micro = require_micro_usdc(
            effective_session_budget, "session_budget_micro"
        )
        if self._session_budget_micro < self._max_per_call_micro:
            raise ValueError("session_budget_micro must be >= max_per_call_micro")
        if self._daily_limit_micro is not None and self._daily_limit_micro < self._max_per_call_micro:
            raise ValueError("daily_limit_micro_usdc must be >= max_per_call_micro")

        self._allowed_domains = frozenset(
            d.strip().lower().strip("[]") for d in allowed_domains if d.strip()
        )
        self._allow_any_domain = bool(allow_any_domain)
        if not self._allowed_domains and not self._allow_any_domain:
            raise ValueError("allowed_domains must be non-empty unless allow_any_domain=True")

        if allow_insecure_localhost is None:
            self._allow_insecure_localhost = mode == "gateway"
        else:
            self._allow_insecure_localhost = bool(allow_insecure_localhost)

        resolved_networks: set[str] = set()
        resolved_chain_ids: set[int] = set()

        if allowed_chain_ids is not None:
            for cid in allowed_chain_ids:
                if isinstance(cid, bool) or not isinstance(cid, int) or cid <= 0:
                    raise ValueError(f"allowed_chain_ids entries must be positive ints (got {cid!r})")
                resolved_chain_ids.add(cid)

        if allowed_networks is not None:
            for net in allowed_networks:
                cleaned = net.strip()
                if not cleaned:
                    continue
                resolved_networks.add(cleaned)
                try:
                    norm_net, cid = normalize_network_and_chain_id(cleaned)
                    resolved_networks.add(norm_net)
                    if allowed_chain_ids is None:
                        resolved_chain_ids.add(cid)
                except Exception:
                    pass
        elif allowed_chain_ids is not None:
            for cid in resolved_chain_ids:
                resolved_networks.add(_CHAIN_DEFAULT_NETWORK_NAME.get(cid, f"eip155:{cid}"))
        elif mode == "agnostic":
            resolved_chain_ids.update((CHAIN_ID_BASE_MAINNET, CHAIN_ID_BASE_SEPOLIA))
            resolved_networks.update(("base", "base-sepolia"))
        else:
            resolved_networks.add("base-sepolia")
            resolved_chain_ids.add(CHAIN_ID_BASE_SEPOLIA)

        if not resolved_networks:
            raise ValueError("allowed_networks must be non-empty")
        if allowed_chain_ids is not None and not resolved_chain_ids:
            raise ValueError("allowed_chain_ids must be non-empty")

        self._allowed_networks = frozenset(resolved_networks)
        self._allowed_chain_ids = frozenset(resolved_chain_ids)

        explicit_assets = frozenset(a.strip().lower() for a in allowed_assets if a.strip())
        self._allow_any_asset = bool(allow_any_asset)
        if explicit_assets:
            self._allowed_assets = explicit_assets
        elif mode == "agnostic" and not self._allow_any_asset:
            defaults = {
                DEFAULT_USDC_ASSETS_BY_CHAIN[cid]
                for cid in self._allowed_chain_ids
                if cid in DEFAULT_USDC_ASSETS_BY_CHAIN
            }
            if not defaults:
                raise ValueError("allowed_assets must be non-empty for custom chain IDs")
            self._allowed_assets = frozenset(defaults)
        elif not self._allow_any_asset:
            raise ValueError("allowed_assets must be non-empty unless allow_any_asset=True")
        else:
            self._allowed_assets = frozenset()

        if (
            isinstance(local_loop_threshold_10s, bool)
            or not isinstance(local_loop_threshold_10s, int)
            or local_loop_threshold_10s <= 0
        ):
            raise ValueError("local_loop_threshold_10s must be a positive integer")
        self._loop_threshold = local_loop_threshold_10s
        self._now_ms_fn = now_ms_fn or unix_now_ms
        self._on_decision = on_decision
        self._kill_switch_env_var = kill_switch_env_var

        if state_file is not None and spend_store is not None:
            raise ValueError("pass either state_file or spend_store, not both")
        if state_file is not None:
            self._spend_store: SpendStateStore = JsonFileSpendStore(
                state_file, now_ms_fn=self._now_ms_fn
            )
        elif spend_store is not None:
            self._spend_store = spend_store
        else:
            self._spend_store = InMemorySpendStore()

        self._frozen = False
        self._freeze_reason = "manual freeze"
        self._lock = asyncio.Lock()
        self._spent_micro: int = 0
        self._active_reservations: dict[str, LocalReservation] = {}
        self._rolled_back_ids: set[str] = set()
        self._loop_windows: dict[tuple[str, str], deque[int]] = {}

    @property
    def mode(self) -> FirewallMode:
        return self._mode

    @property
    def max_per_call_micro(self) -> int:
        return self._max_per_call_micro

    @property
    def max_per_call_micro_usdc(self) -> int:
        return self._max_per_call_micro

    @property
    def session_budget_micro(self) -> int:
        return self._session_budget_micro

    @property
    def daily_limit_micro_usdc(self) -> Optional[int]:
        return self._daily_limit_micro

    @property
    def daily_spent_micro(self) -> int:
        utc_date = _utc_date_from_ms(self._now_ms_fn())
        return self._spend_store.get_daily_spend(utc_date)

    @property
    def daily_remaining_micro(self) -> Optional[int]:
        if self._daily_limit_micro is None:
            return None
        return max(0, self._daily_limit_micro - self.daily_spent_micro)

    @property
    def allowed_chain_ids(self) -> frozenset[int]:
        return self._allowed_chain_ids

    @property
    def allowed_assets(self) -> frozenset[str]:
        return self._allowed_assets

    @property
    def spent_micro(self) -> int:
        return self._spent_micro

    @property
    def remaining_budget_micro(self) -> int:
        return self._session_budget_micro - self._spent_micro

    def _env_kill_switch_active(self) -> bool:
        val = os.environ.get(self._kill_switch_env_var, "")
        return val.strip().lower() in _TRUTHY_KILL_SWITCH

    @property
    def is_frozen(self) -> bool:
        return self._frozen or self._env_kill_switch_active()

    def freeze(self, reason: str = "manual freeze") -> None:
        """Activate local kill-switch; blocks all subsequent payments immediately."""
        self._frozen = True
        self._freeze_reason = reason.strip() or "manual freeze"

    def unfreeze(self) -> None:
        """Deactivate programmatic kill-switch (does not override env var)."""
        self._frozen = False
        self._freeze_reason = "manual freeze"

    def _emit_decision(
        self,
        *,
        url: str,
        amount_micro_usdc: int,
        decision: FirewallDecision,
        reason: str,
        now_ms: int,
        network: Optional[str] = None,
        chain_id: Optional[int] = None,
        asset: Optional[str] = None,
        request_hash: Optional[str] = None,
    ) -> None:
        if self._on_decision is None:
            return
        event = FirewallDecisionEvent(
            timestamp=_utc_iso_from_ms(now_ms),
            timestamp_ms=now_ms,
            url=url,
            amount_micro_usdc=amount_micro_usdc,
            decision=decision,
            reason=reason,
            network=network,
            chain_id=chain_id,
            asset=asset,
            request_hash=request_hash,
        )
        if decision == "BLOCKED":
            try:
                self._on_decision(event)
            except Exception:
                # Preserve the original security error even if the audit hook fails.
                pass
        else:
            self._on_decision(event)

    def now_ms(self) -> int:
        """Return current firewall clock timestamp in integer milliseconds."""
        return self._current_ms()

    def _current_ms(self) -> int:
        now_ms = self._now_ms_fn()
        if isinstance(now_ms, bool) or not isinstance(now_ms, int):
            raise TypeError("now_ms_fn must return an integer")
        return now_ms

    def verify_not_frozen(self, url: str = "") -> None:
        """Raise KILL_SWITCH_ACTIVE when frozen manually or via env var."""
        if self._frozen:
            now_ms = self._current_ms()
            self._emit_decision(
                url=url,
                amount_micro_usdc=0,
                decision="BLOCKED",
                reason="KILL_SWITCH_ACTIVE",
                now_ms=now_ms,
            )
            raise LocalFirewallError(
                "KILL_SWITCH_ACTIVE",
                f"local firewall kill-switch is active ({self._freeze_reason})",
            )
        if self._env_kill_switch_active():
            now_ms = self._current_ms()
            self._emit_decision(
                url=url,
                amount_micro_usdc=0,
                decision="BLOCKED",
                reason="KILL_SWITCH_ACTIVE",
                now_ms=now_ms,
            )
            raise LocalFirewallError(
                "KILL_SWITCH_ACTIVE",
                f"local firewall kill-switch is active via env var {self._kill_switch_env_var}",
            )

    def _check_domain_and_scheme(self, url: str) -> None:
        parts = urlsplit(url)
        scheme = (parts.scheme or "").lower()
        if scheme not in ("http", "https"):
            raise LocalFirewallError(
                "INSECURE_SCHEME",
                f"unsupported URL scheme '{scheme}'; only https is allowed",
            )
        host = (parts.hostname or "").lower().rstrip(".")
        if not host:
            raise LocalFirewallError("INVALID_URL", f"URL has no hostname: '{url}'")

        is_ip_literal = False
        is_loopback_ip = False
        try:
            ip_obj = ipaddress.ip_address(host)
            is_ip_literal = True
            if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
                ip_obj = ip_obj.ipv4_mapped
            if ip_obj.is_loopback:
                is_loopback_ip = True
            elif (
                ip_obj.is_private
                or ip_obj.is_link_local
                or ip_obj.is_unspecified
                or ip_obj.is_multicast
                or ip_obj.is_reserved
            ):
                raise LocalFirewallError(
                    "SSRF_BLOCKED",
                    f"blocked non-public IP literal '{host}'",
                )
        except ValueError:
            pass

        is_loopback_host = is_loopback_ip or host in _LOOPBACK_HOSTS
        if is_loopback_ip and not self._allow_insecure_localhost:
            if self._allow_any_domain or self._mode == "agnostic":
                raise LocalFirewallError(
                    "SSRF_BLOCKED",
                    f"loopback IP '{host}' is blocked unless allow_insecure_localhost=True",
                )

        if not self._allow_any_domain and host not in self._allowed_domains:
            raise LocalFirewallError(
                "DOMAIN_NOT_ALLOWED",
                f"domain '{host}' is not in allowed_domains",
            )

        if scheme == "http" and not (self._allow_insecure_localhost and is_loopback_host):
            raise LocalFirewallError(
                "INSECURE_SCHEME",
                f"insecure http:// scheme is blocked for '{host}'; use https://",
            )

        # In agnostic mode, reject loopback hostname even over https unless explicitly allowed.
        if (
            self._mode == "agnostic"
            and is_loopback_host
            and not is_ip_literal
            and not self._allow_insecure_localhost
        ):
            raise LocalFirewallError(
                "SSRF_BLOCKED",
                f"loopback host '{host}' is blocked unless allow_insecure_localhost=True",
            )

    def verify_domain(self, url: str) -> None:
        """Fail-closed hostname allowlist and SSRF-safe scheme check."""
        try:
            self._check_domain_and_scheme(url)
        except LocalFirewallError as exc:
            self._emit_decision(
                url=url,
                amount_micro_usdc=0,
                decision="BLOCKED",
                reason=exc.reason,
                now_ms=self._current_ms(),
            )
            raise

    def verify_challenge_integrity(
        self,
        *,
        url: str,
        method: str,
        body: bytes,
        mcp_tool: Optional[str],
        challenge: PaymentChallenge,
        now_secs: Optional[int] = None,
    ) -> str:
        """Verify all challenge invariants BEFORE touching the private key.

        Returns the locally computed canonical `request_hash`.
        """
        self._check_domain_and_scheme(url)

        if challenge.challenge_format == "x402" and self._mode == "gateway":
            raise ProtocolVerificationError(
                "UNSUPPORTED_PROTOCOL_VERSION",
                "gateway mode only accepts pay402-v1 challenges (use mode='agnostic' for x402)",
            )

        if self._mode == "agnostic":
            if challenge.chain_id not in self._allowed_chain_ids:
                raise LocalFirewallError(
                    "CHAIN_NOT_ALLOWED",
                    f"chain_id {challenge.chain_id} is not in allowed_chain_ids",
                )
        elif challenge.network not in self._allowed_networks:
            raise LocalFirewallError(
                "NETWORK_NOT_ALLOWED",
                f"network '{challenge.network}' is not in allowed_networks",
            )

        if challenge.network not in self._allowed_networks:
            raise LocalFirewallError(
                "NETWORK_NOT_ALLOWED",
                f"network '{challenge.network}' is not in allowed_networks",
            )

        asset_lower = challenge.asset.lower()
        if not self._allow_any_asset:
            if asset_lower not in self._allowed_assets:
                raise LocalFirewallError(
                    "ASSET_NOT_ALLOWED",
                    f"asset '{challenge.asset}' is not in allowed_assets",
                )
            # Prevent cross-chain Circle USDC mismatch (e.g., Base Sepolia USDC on Base mainnet).
            for known_chain_id, known_usdc in DEFAULT_USDC_ASSETS_BY_CHAIN.items():
                if asset_lower == known_usdc and challenge.chain_id != known_chain_id:
                    raise LocalFirewallError(
                        "ASSET_NOT_ALLOWED",
                        f"USDC asset '{challenge.asset}' does not match chain_id {challenge.chain_id}",
                    )

        now = (self._current_ms() // 1_000) if now_secs is None else now_secs
        if challenge.valid_before <= now:
            raise ProtocolVerificationError(
                "CHALLENGE_EXPIRED",
                f"challenge validBefore ({challenge.valid_before}) <= now ({now})",
            )
        if challenge.valid_before > now + MAX_AUTH_WINDOW_SECS:
            raise ProtocolVerificationError(
                "INVALID_EXPIRY_WINDOW",
                f"challenge validBefore ({challenge.valid_before}) exceeds now + {MAX_AUTH_WINDOW_SECS}",
            )

        path_and_query = extract_path_and_query(url)
        expected_request_hash = compute_request_hash(method, path_and_query, mcp_tool, body)

        if challenge.challenge_format == "x402":
            if challenge.scheme.lower() != "exact":
                raise ProtocolVerificationError(
                    "UNSUPPORTED_PAYMENT_SCHEME",
                    f"unsupported x402 scheme '{challenge.scheme}'",
                )
            if challenge.pay_to.lower() == ZERO_ADDRESS:
                raise ProtocolVerificationError(
                    "INVALID_PAY_TO",
                    "x402 payTo address must be non-zero",
                )
            return expected_request_hash

        if challenge.fee_bps > MAX_FEE_BPS:
            raise ProtocolVerificationError(
                "FEE_BPS_EXCEEDED",
                f"challenge feeBps {challenge.fee_bps} exceeds max {MAX_FEE_BPS}",
            )

        if challenge.request_hash.lower() != expected_request_hash.lower():
            raise ProtocolVerificationError(
                "REQUEST_HASH_MISMATCH",
                "gateway challenge requestHash does not match local request commitment",
            )

        expected_nonce = compute_nonce(
            chain_id=challenge.chain_id,
            splitter=challenge.pay_to,
            provider=challenge.provider,
            fee_bps=challenge.fee_bps,
            request_hash=expected_request_hash,
            salt=challenge.salt,
        )
        if challenge.nonce.lower() != expected_nonce.lower():
            raise ProtocolVerificationError(
                "NONCE_MISMATCH",
                "gateway challenge nonce does not match locally computed bound nonce",
            )

        return expected_request_hash

    async def verify_and_reserve(
        self,
        *,
        url: str,
        method: str,
        body: bytes,
        mcp_tool: Optional[str],
        challenge: PaymentChallenge,
    ) -> LocalReservation:
        """Atomically verify kill-switch, challenge integrity, loop breaker, and reserve budget."""
        now_ms = self._current_ms()
        now_secs = now_ms // 1_000
        utc_date = _utc_date_from_ms(now_ms)
        amount = 0
        request_hash: Optional[str] = None

        try:
            if self._frozen:
                raise LocalFirewallError(
                    "KILL_SWITCH_ACTIVE",
                    f"local firewall kill-switch is active ({self._freeze_reason})",
                )
            if self._env_kill_switch_active():
                raise LocalFirewallError(
                    "KILL_SWITCH_ACTIVE",
                    f"local firewall kill-switch is active via env var {self._kill_switch_env_var}",
                )

            amount = require_micro_usdc(challenge.amount_micro_usdc, "amountMicroUsdc")

            request_hash = self.verify_challenge_integrity(
                url=url,
                method=method,
                body=body,
                mcp_tool=mcp_tool,
                challenge=challenge,
                now_secs=now_secs,
            )

            async with self._lock:
                if amount > self._max_per_call_micro:
                    raise LocalFirewallError(
                        "MAX_PER_CALL_EXCEEDED",
                        f"amount {amount} exceeds local max_per_call_micro {self._max_per_call_micro}",
                    )

                if self._spent_micro + amount > self._session_budget_micro:
                    raise LocalFirewallError(
                        "SESSION_BUDGET_EXCEEDED",
                        f"spend {self._spent_micro + amount} exceeds session_budget_micro {self._session_budget_micro}",
                    )

                if self._daily_limit_micro is not None:
                    current_daily = self._spend_store.get_daily_spend(utc_date)
                    if current_daily + amount > self._daily_limit_micro:
                        raise LocalFirewallError(
                            "DAILY_LIMIT_EXCEEDED",
                            f"daily spend {current_daily + amount} exceeds daily_limit_micro_usdc {self._daily_limit_micro}",
                        )

                window_key = (url, request_hash)
                window = self._loop_windows.setdefault(window_key, deque())
                cutoff = now_ms - LOOP_WINDOW_MS
                while window and window[0] <= cutoff:
                    window.popleft()

                if len(window) >= self._loop_threshold:
                    raise LocalFirewallError(
                        "LOCAL_LOOP_DETECTED",
                        f"identical request count reached local loop threshold {self._loop_threshold} within 10s",
                    )

                # Commit reservation only after all checks succeed.
                window.append(now_ms)
                self._spent_micro += amount
                self._spend_store.add_daily_spend(utc_date, amount)
                reservation = LocalReservation(
                    reservation_id=uuid4().hex,
                    amount_micro_usdc=amount,
                    url=url,
                    request_hash=request_hash,
                    utc_date=utc_date,
                )
                self._active_reservations[reservation.reservation_id] = reservation

                try:
                    self._emit_decision(
                        url=url,
                        amount_micro_usdc=amount,
                        decision="ALLOW",
                        reason="OK",
                        now_ms=now_ms,
                        network=challenge.network,
                        chain_id=challenge.chain_id,
                        asset=challenge.asset.lower(),
                        request_hash=request_hash,
                    )
                except Exception:
                    # Fail-closed: rollback reservation if ALLOW audit hook raises.
                    self._active_reservations.pop(reservation.reservation_id, None)
                    self._spent_micro = max(0, self._spent_micro - amount)
                    self._spend_store.subtract_daily_spend(utc_date, amount)
                    if window:
                        window.pop()
                    raise

                return reservation
        except (LocalFirewallError, ProtocolVerificationError) as exc:
            self._emit_decision(
                url=url,
                amount_micro_usdc=amount,
                decision="BLOCKED",
                reason=exc.reason,
                now_ms=now_ms,
                network=challenge.network,
                chain_id=challenge.chain_id,
                asset=challenge.asset.lower(),
                request_hash=request_hash,
            )
            raise
        except Exception as exc:
            self._emit_decision(
                url=url,
                amount_micro_usdc=amount,
                decision="BLOCKED",
                reason=type(exc).__name__,
                now_ms=now_ms,
                network=challenge.network,
                chain_id=challenge.chain_id,
                asset=challenge.asset.lower(),
                request_hash=request_hash,
            )
            raise

    async def rollback(self, reservation_id: str) -> bool:
        """Idempotently restore local session & persistent daily budget for an unbilled call."""
        async with self._lock:
            if reservation_id in self._rolled_back_ids:
                return False
            reservation = self._active_reservations.pop(reservation_id, None)
            if reservation is None:
                return False
            self._rolled_back_ids.add(reservation_id)
            self._spent_micro = max(0, self._spent_micro - reservation.amount_micro_usdc)
            if reservation.utc_date:
                self._spend_store.subtract_daily_spend(
                    reservation.utc_date, reservation.amount_micro_usdc
                )
            return True
