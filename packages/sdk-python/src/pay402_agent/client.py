"""Async HTTP 402 client with automatic EIP-3009 negotiation and LocalWalletFirewall."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional

import httpx

from .crypto import (
    HEADER_AGENT_POLICY_KEY,
    HEADER_FIREWALL_DAILY_REMAINING,
    HEADER_PAYMENT,
    HEADER_PAYMENT_REQUIRED,
    HEADER_PAYMENT_RESPONSE,
    PaymentChallenge,
    PaymentResponse,
    derive_wallet_address,
    require_micro_usdc,
    sign_receive_with_authorization,
)
from .errors import GatewayBlockedError, ProtocolError
from .firewall import LocalWalletFirewall

_UNBILLED_STATUS_CODES = frozenset({402, 403, 409, 429, 502, 504})


@dataclass(frozen=True)
class Pay402Response:
    """HTTP response enriched with optional parsed Pay402 settlement metadata."""

    status_code: int
    headers: httpx.Headers
    content: bytes
    payment_response: Optional[PaymentResponse] = None
    daily_remaining_micro: Optional[int] = None

    def json(self) -> Any:
        return json.loads(self.content.decode("utf-8"))

    @property
    def text(self) -> str:
        return self.content.decode("utf-8", errors="replace")


@dataclass(frozen=True)
class McpCallResponse:
    """Structured response returned by `Pay402AgentClient.call_mcp_tool`."""

    status_code: int
    headers: httpx.Headers
    raw_json: dict[str, Any]
    result: Any
    payment_response: Optional[PaymentResponse] = None
    daily_remaining_micro: Optional[int] = None


def _parse_daily_remaining(headers: httpx.Headers) -> Optional[int]:
    raw = headers.get(HEADER_FIREWALL_DAILY_REMAINING)
    if raw is None or not raw.strip():
        return None
    try:
        val = int(raw.strip(), 10)
    except ValueError:
        return None
    return require_micro_usdc(val, HEADER_FIREWALL_DAILY_REMAINING)


def _raise_for_gateway_block(response: httpx.Response) -> None:
    error_code = "GATEWAY_BLOCKED"
    reason: Optional[str] = None
    request_id: Optional[str] = None
    message = f"request blocked with HTTP {response.status_code}"
    try:
        body = response.json()
        if isinstance(body, dict):
            error_code = str(body.get("errorCode", error_code))
            raw_reason = body.get("reason")
            reason = str(raw_reason) if raw_reason is not None else None
            raw_req_id = body.get("requestId")
            request_id = str(raw_req_id) if raw_req_id is not None else None
            message = str(body.get("message", message))
    except Exception:
        pass
    raise GatewayBlockedError(
        status_code=response.status_code,
        error_code=error_code,
        message=message,
        reason=reason,
        request_id=request_id,
    )


class Pay402AgentClient:
    """Pay402 autonomous agent HTTP client wrapping `httpx.AsyncClient`.

    Secrets (`private_key`, `policy_key`) are redacted from `__repr__` and `__str__`.
    """

    def __init__(
        self,
        *,
        private_key: str,
        firewall: LocalWalletFirewall,
        policy_key: Optional[str] = None,
        http_client: Optional[httpx.AsyncClient] = None,
        timeout_secs: int = 30,
        signer_fn: Optional[Callable[[str, PaymentChallenge], str]] = None,
    ) -> None:
        if not isinstance(private_key, str) or not private_key.strip():
            raise ValueError("private_key must be a non-empty hex string")
        self._private_key = private_key.strip()
        self._wallet_address = derive_wallet_address(self._private_key)
        self._policy_key = policy_key.strip() if isinstance(policy_key, str) and policy_key.strip() else None
        self._firewall = firewall
        self._signer_fn = signer_fn or sign_receive_with_authorization
        self._owns_client = http_client is None
        self._http = http_client or httpx.AsyncClient(timeout=timeout_secs)

    @property
    def wallet_address(self) -> str:
        return self._wallet_address

    @property
    def firewall(self) -> LocalWalletFirewall:
        return self._firewall

    def __repr__(self) -> str:
        return (
            f"Pay402AgentClient(wallet_address='{self._wallet_address}', "
            f"has_policy_key={self._policy_key is not None})"
        )

    def __str__(self) -> str:
        return self.__repr__()

    async def __aenter__(self) -> "Pay402AgentClient":
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        if self._owns_client:
            await self._http.aclose()

    def _build_headers(self, extra: Optional[Mapping[str, str]]) -> dict[str, str]:
        out: dict[str, str] = {}
        if extra:
            for k, v in extra.items():
                out[k] = v
        if self._policy_key is not None:
            out[HEADER_AGENT_POLICY_KEY] = self._policy_key
        return out

    async def request(
        self,
        method: str,
        url: str,
        *,
        content: Optional[bytes] = None,
        json_body: Any = None,
        headers: Optional[Mapping[str, str]] = None,
        mcp_tool: Optional[str] = None,
    ) -> Pay402Response:
        # Fail-closed local domain check before sending even the initial request.
        self._firewall.verify_domain(url)

        req_headers = self._build_headers(headers)
        if json_body is not None:
            if content is not None:
                raise ValueError("pass either content or json_body, not both")
            body_bytes = json.dumps(json_body, separators=(",", ":")).encode("utf-8")
            if not any(k.lower() == "content-type" for k in req_headers):
                req_headers["Content-Type"] = "application/json"
        else:
            body_bytes = content if content is not None else b""

        initial = await self._http.request(
            method.upper(),
            url,
            headers=req_headers,
            content=body_bytes,
        )

        if initial.status_code in (403, 409, 429):
            _raise_for_gateway_block(initial)

        if initial.status_code != 402:
            return Pay402Response(
                status_code=initial.status_code,
                headers=initial.headers,
                content=initial.content,
                daily_remaining_micro=_parse_daily_remaining(initial.headers),
            )

        challenge_header = initial.headers.get(HEADER_PAYMENT_REQUIRED)
        if not challenge_header:
            raise ProtocolError(f"HTTP 402 response missing {HEADER_PAYMENT_REQUIRED} header")

        challenge = PaymentChallenge.from_header(challenge_header)

        # Pre-signing verification & local budget reservation MUST complete before touching _private_key.
        reservation = await self._firewall.verify_and_reserve(
            url=url,
            method=method,
            body=body_bytes,
            mcp_tool=mcp_tool,
            challenge=challenge,
        )

        try:
            x_payment = self._signer_fn(self._private_key, challenge)
        except Exception:
            await self._firewall.rollback(reservation.reservation_id)
            raise

        retry_headers = dict(req_headers)
        retry_headers[HEADER_PAYMENT] = x_payment

        try:
            paid = await self._http.request(
                method.upper(),
                url,
                headers=retry_headers,
                content=body_bytes,
            )
        except Exception:
            await self._firewall.rollback(reservation.reservation_id)
            raise

        if paid.status_code in _UNBILLED_STATUS_CODES or paid.status_code >= 500:
            await self._firewall.rollback(reservation.reservation_id)
            if paid.status_code in (403, 409, 429):
                _raise_for_gateway_block(paid)
            return Pay402Response(
                status_code=paid.status_code,
                headers=paid.headers,
                content=paid.content,
                daily_remaining_micro=_parse_daily_remaining(paid.headers),
            )

        pay_resp_hdr = paid.headers.get(HEADER_PAYMENT_RESPONSE)
        parsed_pay_resp = PaymentResponse.from_header(pay_resp_hdr) if pay_resp_hdr else None
        return Pay402Response(
            status_code=paid.status_code,
            headers=paid.headers,
            content=paid.content,
            payment_response=parsed_pay_resp,
            daily_remaining_micro=_parse_daily_remaining(paid.headers),
        )

    async def get(
        self,
        url: str,
        *,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Pay402Response:
        return await self.request("GET", url, headers=headers)

    async def post_json(
        self,
        url: str,
        payload: Any,
        *,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Pay402Response:
        return await self.request("POST", url, json_body=payload, headers=headers)

    async def call_mcp_tool(
        self,
        url: str,
        tool_name: str,
        arguments: Optional[Mapping[str, Any]] = None,
        *,
        request_id: int | str = 1,
        headers: Optional[Mapping[str, str]] = None,
    ) -> McpCallResponse:
        """Invoke an MCP JSON-RPC 2.0 `tools/call` method with automatic HTTP 402 payment."""
        if not isinstance(tool_name, str) or not tool_name.strip():
            raise ValueError("tool_name must be a non-empty string")
        payload = {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": dict(arguments) if arguments is not None else {},
            },
        }
        resp = await self.request(
            "POST",
            url,
            json_body=payload,
            headers=headers,
            mcp_tool=tool_name,
        )
        raw_json = resp.json() if resp.content else {}
        result = raw_json.get("result") if isinstance(raw_json, dict) else None
        return McpCallResponse(
            status_code=resp.status_code,
            headers=resp.headers,
            raw_json=raw_json if isinstance(raw_json, dict) else {},
            result=result,
            payment_response=resp.payment_response,
            daily_remaining_micro=resp.daily_remaining_micro,
        )

