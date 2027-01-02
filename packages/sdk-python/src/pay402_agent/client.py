"""Async HTTP 402 client with automatic EIP-3009 negotiation and LocalWalletFirewall."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Optional

import httpx

from .crypto import (
    HEADER_AGENT_POLICY_KEY,
    HEADER_FIREWALL_DAILY_REMAINING,
    HEADER_PAYMENT,
    HEADER_PAYMENT_REQUIRED,
    KILL_SWITCH_ENV_VAR,
    PaymentChallenge,
    PaymentResponse,
    derive_wallet_address,
    parse_http_402_challenge,
    parse_payment_response_header,
    require_micro_usdc,
    sign_receive_with_authorization,
)
from .errors import GatewayBlockedError, ProtocolError
from .firewall import FirewallMode, LocalWalletFirewall, OnDecisionCallback, SpendStateStore

_UNBILLED_STATUS_CODES = frozenset({402, 403, 409, 429, 502, 504})


@dataclass(frozen=True)
class Pay402Response:
    """HTTP response enriched with optional parsed Pay402/x402 settlement metadata."""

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
        mode: Optional[FirewallMode] = None,
        http_client: Optional[httpx.AsyncClient] = None,
        timeout_secs: int = 30,
        signer_fn: Optional[Callable[[str, PaymentChallenge], str]] = None,
    ) -> None:
        if not isinstance(private_key, str) or not private_key.strip():
            raise ValueError("private_key must be a non-empty hex string")
        self._private_key = private_key.strip()
        self._wallet_address = derive_wallet_address(self._private_key)
        self._policy_key = (
            policy_key.strip() if isinstance(policy_key, str) and policy_key.strip() else None
        )
        self._firewall = firewall
        effective_mode = mode if mode is not None else firewall.mode
        if effective_mode not in ("gateway", "agnostic"):
            raise ValueError(f"mode must be 'gateway' or 'agnostic' (got '{effective_mode}')")
        self._mode: FirewallMode = effective_mode
        self._signer_fn = signer_fn or sign_receive_with_authorization
        self._owns_client = http_client is None
        self._http = http_client or httpx.AsyncClient(
            timeout=timeout_secs,
            follow_redirects=False,
        )

    @property
    def wallet_address(self) -> str:
        return self._wallet_address

    @property
    def firewall(self) -> LocalWalletFirewall:
        return self._firewall

    @property
    def mode(self) -> FirewallMode:
        return self._mode

    def __repr__(self) -> str:
        return (
            f"{type(self).__name__}(wallet_address='{self._wallet_address}', "
            f"mode='{self._mode}', has_policy_key={self._policy_key is not None})"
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
        # Fail-closed local kill-switch and domain/SSRF checks before sending initial request.
        self._firewall.verify_not_frozen(url)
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
            follow_redirects=False,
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

        if self._mode == "agnostic":
            challenge = parse_http_402_challenge(
                initial.headers,
                initial.content,
                url=url,
                now_secs=self._firewall.now_ms() // 1_000,
                allowed_chain_ids=self._firewall.allowed_chain_ids,
                allowed_assets=self._firewall.allowed_assets,
            )
        else:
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
            signed_payment = self._signer_fn(self._private_key, challenge)
        except Exception:
            await self._firewall.rollback(reservation.reservation_id)
            raise

        retry_headers = dict(req_headers)
        retry_headers[challenge.payment_header_name or HEADER_PAYMENT] = signed_payment

        try:
            paid = await self._http.request(
                method.upper(),
                url,
                headers=retry_headers,
                content=body_bytes,
                follow_redirects=False,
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

        parsed_pay_resp = parse_payment_response_header(
            paid.headers,
            fallback_amount_micro=challenge.amount_micro_usdc,
        )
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


class Pay402FirewallClient(Pay402AgentClient):
    """Standalone facilitator-agnostic HTTP 402 Firewall client (no proxy or Redis required).

    Supports both Pay402 `X-PAYMENT-REQUIRED` (`pay402-v1`) and standard x402
    `PAYMENT-REQUIRED` / JSON `accepts[]` (`exact` EIP-3009 USDC on Base / Base Sepolia).
    """

    def __init__(
        self,
        *,
        private_key: str,
        firewall: Optional[LocalWalletFirewall] = None,
        max_per_call_micro_usdc: Optional[int] = None,
        daily_limit_micro_usdc: Optional[int] = None,
        session_budget_micro: Optional[int] = None,
        allowed_domains: Iterable[str] = (),
        allow_any_domain: bool = False,
        allowed_chain_ids: Optional[Iterable[int]] = None,
        allowed_networks: Optional[Iterable[str]] = None,
        allowed_assets: Iterable[str] = (),
        allow_any_asset: bool = False,
        allow_insecure_localhost: bool = False,
        local_loop_threshold_10s: int = 5,
        state_file: Optional[str | Path] = None,
        spend_store: Optional[SpendStateStore] = None,
        on_decision: Optional[OnDecisionCallback] = None,
        now_ms_fn: Optional[Callable[[], int]] = None,
        kill_switch_env_var: str = KILL_SWITCH_ENV_VAR,
        policy_key: Optional[str] = None,
        http_client: Optional[httpx.AsyncClient] = None,
        timeout_secs: int = 30,
        signer_fn: Optional[Callable[[str, PaymentChallenge], str]] = None,
    ) -> None:
        if firewall is None:
            firewall = LocalWalletFirewall(
                mode="agnostic",
                max_per_call_micro_usdc=max_per_call_micro_usdc,
                daily_limit_micro_usdc=daily_limit_micro_usdc,
                session_budget_micro=session_budget_micro,
                allowed_domains=allowed_domains,
                allow_any_domain=allow_any_domain,
                allowed_chain_ids=allowed_chain_ids,
                allowed_networks=allowed_networks,
                allowed_assets=allowed_assets,
                allow_any_asset=allow_any_asset,
                allow_insecure_localhost=allow_insecure_localhost,
                local_loop_threshold_10s=local_loop_threshold_10s,
                state_file=state_file,
                spend_store=spend_store,
                on_decision=on_decision,
                now_ms_fn=now_ms_fn,
                kill_switch_env_var=kill_switch_env_var,
            )
        super().__init__(
            private_key=private_key,
            firewall=firewall,
            policy_key=policy_key,
            mode="agnostic",
            http_client=http_client,
            timeout_secs=timeout_secs,
            signer_fn=signer_fn,
        )

    @property
    def is_frozen(self) -> bool:
        return self._firewall.is_frozen

    def freeze(self, reason: str = "manual freeze") -> None:
        self._firewall.freeze(reason)

    def unfreeze(self) -> None:
        self._firewall.unfreeze()
