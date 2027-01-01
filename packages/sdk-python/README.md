# pay402-agent

Python SDK for the [Pay402 Gateway & Agent Wallet Firewall](https://github.com/qwinza/pay402-platform). Enables autonomous AI agents to pay per request over HTTP `402 Payment Required` (REST and MCP JSON-RPC 2.0) using EIP-3009 (`receiveWithAuthorization`) signatures in Base USDC, guarded by a pre-signing `LocalWalletFirewall`.

## Highlights

- **Zero floating-point money:** Every amount is a strict Python `int` denominated in micro-USDC (`1 USDC = 1_000_000`). Passing `float` or `bool` raises `TypeError`.
- **Pre-signing `LocalWalletFirewall`:** Enforces domain, network, and asset allowlists, per-call and session budgets, and loop detection strictly before touching the private key.
- **Automatic HTTP 402 negotiation:** Handles REST (`get`, `post_json`, `request`) and MCP `tools/call` (`call_mcp_tool`) with automatic rollback on unbilled/5xx responses.
- **Secret redaction:** `private_key` and `policy_key` are redacted from `__repr__` and `__str__`.

## Installation

Requires Python 3.11+.

```bash
pip install pay402-agent
```

## Quickstart

```python
import asyncio
import os

from pay402_agent import (
    GatewayBlockedError,
    LocalFirewallError,
    LocalWalletFirewall,
    Pay402AgentClient,
)


async def main() -> None:
    firewall = LocalWalletFirewall(
        max_per_call_micro=100_000,       # $0.10 USDC
        session_budget_micro=1_000_000,   # $1.00 USDC
        allowed_domains=["pay402.example.com"],
        allowed_networks=["base-sepolia"],
        allowed_assets=["0x036CbD53842c5426634e7929541eC2318f3dCF7e"],
    )

    async with Pay402AgentClient(
        private_key=os.environ["AGENT_PRIVATE_KEY"],
        firewall=firewall,
        policy_key=os.environ.get("AGENT_POLICY_KEY"),
    ) as client:
        try:
            # Paid REST request
            resp = await client.get("https://pay402.example.com/v1/weather")
            print(resp.status_code, resp.json(), resp.daily_remaining_micro)

            # Paid MCP JSON-RPC 2.0 tools/call
            mcp = await client.call_mcp_tool(
                "https://pay402.example.com/mcp",
                "search_docs",
                {"query": "eip-3009"},
            )
            print(mcp.status_code, mcp.result)
        except LocalFirewallError as exc:
            print(f"Blocked locally ({exc.reason}): {exc}")
        except GatewayBlockedError as exc:
            print(f"Blocked by gateway ({exc.status_code} {exc.error_code}): {exc}")


asyncio.run(main())
```

## Error Types

- `LocalFirewallError`: Rejected locally before signing (domain, budget, loop, or policy mismatch).
- `GatewayBlockedError`: Gateway returned `403`, `409`, or `429` with structured error metadata.
- `ProtocolVerificationError`: Challenge integrity verification failed before signing.
- `ProtocolError`: Malformed HTTP 402 protocol header or missing `X-PAYMENT-REQUIRED`.

## Links

- Repository: https://github.com/qwinza/pay402-platform
- Issues: https://github.com/qwinza/pay402-platform/issues
- Releases: https://github.com/qwinza/pay402-platform/releases

## License

MIT
