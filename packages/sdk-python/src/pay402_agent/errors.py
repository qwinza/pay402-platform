"""Exceptions raised by the Pay402 Python Agent SDK."""

from __future__ import annotations

from typing import Optional


class Pay402Error(Exception):
    """Base class for all Pay402 SDK errors."""


class LocalFirewallError(Pay402Error):
    """Raised when the client-side LocalWalletFirewall blocks a request before signing."""

    def __init__(self, reason: str, message: str) -> None:
        self.reason = reason
        self.message = message
        super().__init__(f"{reason}: {message}")


class ProtocolError(Pay402Error):
    """Raised when the HTTP 402 wire format is invalid or oversized."""


class ProtocolVerificationError(ProtocolError):
    """Raised when pre-signing challenge verification detects a mismatch (anti-rogue gateway)."""

    def __init__(self, reason: str, message: str) -> None:
        self.reason = reason
        self.message = message
        super().__init__(f"{reason}: {message}")


class GatewayBlockedError(Pay402Error):
    """Raised when the Pay402 gateway firewall rejects a request (403/409/429)."""

    def __init__(
        self,
        status_code: int,
        error_code: str,
        message: str,
        *,
        reason: Optional[str] = None,
        request_id: Optional[str] = None,
    ) -> None:
        self.status_code = status_code
        self.error_code = error_code
        self.reason = reason
        self.request_id = request_id
        self.message = message
        suffix = f" ({reason})" if reason else ""
        super().__init__(f"HTTP {status_code} {error_code}{suffix}: {message}")

