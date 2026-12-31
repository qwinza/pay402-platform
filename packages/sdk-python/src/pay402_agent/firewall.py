"""Client-side LocalWalletFirewall enforcing strict integer budgets and pre-signing checks."""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass
from typing import Callable, Iterable, Optional
from urllib.parse import urlsplit
from uuid import uuid4

from .crypto import (
    MAX_AUTH_WINDOW_SECS,
    MAX_FEE_BPS,
    PaymentChallenge,
    compute_nonce,
    compute_request_hash,
    extract_path_and_query,
    require_micro_usdc,
    unix_now_ms,
)
from .errors import LocalFirewallError, ProtocolVerificationError

LOOP_WINDOW_MS = 10_000


@dataclass(frozen=True)
class LocalReservation:
    """Opaque handle representing a reserved local session budget slot."""

    reservation_id: str
    amount_micro_usdc: int
    url: str
    request_hash: str


class LocalWalletFirewall:
    """Thread/async-safe local spending firewall enforced strictly BEFORE signing.

    All monetary parameters are strict Python `int` values denominated in micro-USDC
    (`1 USDC = 1_000_000`). Passing `float` or `bool` raises `TypeError`.
    """

    def __init__(
        self,
        *,
        max_per_call_micro: int,
        session_budget_micro: int,
        allowed_domains: Iterable[str] = (),
        allow_any_domain: bool = False,
        allowed_networks: Iterable[str] = ("base-sepolia",),
        allowed_assets: Iterable[str] = (),
        allow_any_asset: bool = False,
        local_loop_threshold_10s: int = 5,
        now_ms_fn: Optional[Callable[[], int]] = None,
    ) -> None:
        self._max_per_call_micro = require_micro_usdc(max_per_call_micro, "max_per_call_micro")
        self._session_budget_micro = require_micro_usdc(session_budget_micro, "session_budget_micro")
        if self._session_budget_micro < self._max_per_call_micro:
            raise ValueError("session_budget_micro must be >= max_per_call_micro")

        self._allowed_domains = frozenset(d.strip().lower() for d in allowed_domains if d.strip())
        self._allow_any_domain = bool(allow_any_domain)
        if not self._allowed_domains and not self._allow_any_domain:
            raise ValueError("allowed_domains must be non-empty unless allow_any_domain=True")

        self._allowed_networks = frozenset(n.strip() for n in allowed_networks if n.strip())
        if not self._allowed_networks:
            raise ValueError("allowed_networks must be non-empty")

        self._allowed_assets = frozenset(a.strip().lower() for a in allowed_assets if a.strip())
        self._allow_any_asset = bool(allow_any_asset)
        if not self._allowed_assets and not self._allow_any_asset:
            raise ValueError("allowed_assets must be non-empty unless allow_any_asset=True")

        if (
            isinstance(local_loop_threshold_10s, bool)
            or not isinstance(local_loop_threshold_10s, int)
            or local_loop_threshold_10s <= 0
        ):
            raise ValueError("local_loop_threshold_10s must be a positive integer")
        self._loop_threshold = local_loop_threshold_10s
        self._now_ms_fn = now_ms_fn or unix_now_ms

        self._lock = asyncio.Lock()
        self._spent_micro: int = 0
        self._active_reservations: dict[str, LocalReservation] = {}
        self._rolled_back_ids: set[str] = set()
        self._loop_windows: dict[tuple[str, str], deque[int]] = {}

    @property
    def max_per_call_micro(self) -> int:
        return self._max_per_call_micro

    @property
    def session_budget_micro(self) -> int:
        return self._session_budget_micro

    @property
    def spent_micro(self) -> int:
        return self._spent_micro

    @property
    def remaining_budget_micro(self) -> int:
        return self._session_budget_micro - self._spent_micro

    def verify_domain(self, url: str) -> None:
        """Fail-closed hostname allowlist check."""
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        if not host:
            raise LocalFirewallError("INVALID_URL", f"URL has no hostname: '{url}'")
        if not self._allow_any_domain and host not in self._allowed_domains:
            raise LocalFirewallError(
                "DOMAIN_NOT_ALLOWED",
                f"domain '{host}' is not in allowed_domains",
            )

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
        self.verify_domain(url)

        if challenge.network not in self._allowed_networks:
            raise LocalFirewallError(
                "NETWORK_NOT_ALLOWED",
                f"network '{challenge.network}' is not in allowed_networks",
            )

        asset_lower = challenge.asset.lower()
        if not self._allow_any_asset and asset_lower not in self._allowed_assets:
            raise LocalFirewallError(
                "ASSET_NOT_ALLOWED",
                f"asset '{challenge.asset}' is not in allowed_assets",
            )

        if challenge.fee_bps > MAX_FEE_BPS:
            raise ProtocolVerificationError(
                "FEE_BPS_EXCEEDED",
                f"challenge feeBps {challenge.fee_bps} exceeds max {MAX_FEE_BPS}",
            )

        now = (self._now_ms_fn() // 1_000) if now_secs is None else now_secs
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
        """Atomically verify challenge integrity, loop breaker, and reserve local budget."""
        now_ms = self._now_ms_fn()
        if isinstance(now_ms, bool) or not isinstance(now_ms, int):
            raise TypeError("now_ms_fn must return an integer")
        now_secs = now_ms // 1_000

        request_hash = self.verify_challenge_integrity(
            url=url,
            method=method,
            body=body,
            mcp_tool=mcp_tool,
            challenge=challenge,
            now_secs=now_secs,
        )

        amount = require_micro_usdc(challenge.amount_micro_usdc, "amountMicroUsdc")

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
            reservation = LocalReservation(
                reservation_id=uuid4().hex,
                amount_micro_usdc=amount,
                url=url,
                request_hash=request_hash,
            )
            self._active_reservations[reservation.reservation_id] = reservation
            return reservation

    async def rollback(self, reservation_id: str) -> bool:
        """Idempotently restore local session budget for a failed/unbilled call."""
        async with self._lock:
            if reservation_id in self._rolled_back_ids:
                return False
            reservation = self._active_reservations.pop(reservation_id, None)
            if reservation is None:
                return False
            self._rolled_back_ids.add(reservation_id)
            self._spent_micro = max(0, self._spent_micro - reservation.amount_micro_usdc)
            return True

