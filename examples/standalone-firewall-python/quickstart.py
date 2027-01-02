"""Pay402 Standalone Firewall — 5-Minute Zero-Infra Python Quickstart.

Run directly with zero external API keys, proxy, or Redis:
    packages/sdk-python/.venv/bin/python examples/standalone-firewall-python/quickstart.py
"""

from __future__ import annotations

import asyncio
import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

from pay402_agent import (
    HEADER_X402_PAYMENT_REQUIRED,
    HEADER_X402_PAYMENT_RESPONSE,
    HEADER_X402_PAYMENT_SIGNATURE,
    USDC_BASE_SEPOLIA,
    LocalFirewallError,
    Pay402FirewallClient,
)

# Public Anvil/Hardhat dummy test key — NEVER use real funds!
DEMO_PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
MERCHANT_ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"


def _make_mock_x402_server() -> tuple[HTTPServer, int]:
    prices = {"/cheap": "100000", "/expensive": "2000000"}  # $0.10 and $2.00 USDC

    class MockX402Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            amount = prices.get(self.path, "100000")
            if HEADER_X402_PAYMENT_SIGNATURE not in self.headers:
                challenge = {
                    "x402Version": 2,
                    "accepts": [{
                        "scheme": "exact",
                        "network": "eip155:84532",
                        "amount": amount,
                        "asset": USDC_BASE_SEPOLIA,
                        "payTo": MERCHANT_ADDRESS,
                        "maxTimeoutSeconds": 60,
                        "extra": {"name": "USDC", "version": "2"},
                    }],
                }
                b64 = base64.b64encode(json.dumps(challenge).encode()).decode()
                self.send_response(402)
                self.send_header("Content-Type", "application/json")
                self.send_header(HEADER_X402_PAYMENT_REQUIRED, b64)
                self.end_headers()
                self.wfile.write(json.dumps(challenge).encode())
                return

            receipt = base64.b64encode(
                json.dumps({"success": True, "network": "eip155:84532", "transaction": "0xmock"}).encode()
            ).decode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header(HEADER_X402_PAYMENT_RESPONSE, receipt)
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True, "paidMicroUsdc": amount}).encode())

    server = HTTPServer(("127.0.0.1", 0), MockX402Handler)
    return server, int(server.server_address[1])


async def run_quickstart(base_url: str) -> None:
    # --- Core Firewall Usage (< 25 lines) ---
    client = Pay402FirewallClient(
        private_key=DEMO_PRIVATE_KEY,
        max_per_call_micro_usdc=500_000,   # $0.50 max per request
        daily_limit_micro_usdc=2_000_000,  # $2.00 daily cap
        allowed_domains=["127.0.0.1"],
        allow_insecure_localhost=True,     # dev-only for local mock server
        on_decision=lambda e: print(f"[audit] {e.decision:7s} {e.reason:21s} {e.amount_micro_usdc:>8} uUSDC  {e.url}"),
    )
    async with client:
        ok = await client.get(f"{base_url}/cheap")       # $0.10 -> ALLOW & 200 OK
        print(f"1) /cheap     -> HTTP {ok.status_code} {ok.json()}")

        try:
            await client.get(f"{base_url}/expensive")    # $2.00 -> BLOCKED pre-sign
        except LocalFirewallError as err:
            print(f"2) /expensive -> BLOCKED ({err.reason})")

        client.freeze("incident response")               # Local Kill-Switch ON
        try:
            await client.get(f"{base_url}/cheap")        # $0.10 -> BLOCKED pre-sign
        except LocalFirewallError as err:
            print(f"3) /cheap     -> BLOCKED ({err.reason})")
    # --- End Core Firewall Usage ---


def main() -> None:
    server, port = _make_mock_x402_server()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        asyncio.run(run_quickstart(f"http://127.0.0.1:{port}"))
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()

