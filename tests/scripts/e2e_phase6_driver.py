#!/usr/bin/env python3
"""Phase 6 E2E Driver: PROD-01..PROD-05 verification helpers.

Runs:
  - mock_servers: hosts Mock AWS KMS HTTP server (SigV4 check, SPKI DER public key,
    high-s ASN.1 DER ECDSA signing for Anvil Account #2) and Mock Webhook receiver.
  - run_scenarios: executes PROD-01, PROD-02, PROD-04, and PROD-05 assertions.
"""

from __future__ import annotations

import base64
from datetime import datetime, timezone
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from typing import Any

from eth_account import Account
from eth_keys import keys
import httpx

SECP256K1_N = int("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141", 16)
SECP256K1_N_HALF = SECP256K1_N // 2

# DER prefix for X.509 SubjectPublicKeyInfo wrapping a 65-byte uncompressed secp256k1 point:
# SEQUENCE { SEQUENCE { OID ecPublicKey, OID secp256k1 }, BIT STRING (66 bytes, 0 unused) }
SECP256K1_SPKI_PREFIX = bytes.fromhex(
    "3056301006072a8648ce3d020106052b8104000a034200"
)


def encode_der_int(value: int) -> bytes:
    raw = value.to_bytes((value.bit_length() + 7) // 8 or 1, "big")
    if raw[0] & 0x80:
        raw = b"\x00" + raw
    return b"\x02" + bytes([len(raw)]) + raw


def encode_der_sig(r: int, s: int) -> bytes:
    ri = encode_der_int(r)
    si = encode_der_int(s)
    return b"\x30" + bytes([len(ri) + len(si)]) + ri + si


def spki_der_for_privkey(pk_hex: str) -> bytes:
    raw_pk = bytes.fromhex(pk_hex.removeprefix("0x"))
    sk = keys.PrivateKey(raw_pk)
    uncompressed = b"\x04" + sk.public_key.to_bytes()
    assert len(uncompressed) == 65
    return SECP256K1_SPKI_PREFIX + uncompressed


def run_mock_servers(
    kms_port: int,
    webhook_port: int,
    relayer_pk_hex: str,
    webhook_log_path: str,
) -> None:
    raw_pk = bytes.fromhex(relayer_pk_hex.removeprefix("0x"))
    relayer_sk = keys.PrivateKey(raw_pk)
    spki_b64 = base64.b64encode(spki_der_for_privkey(relayer_pk_hex)).decode("ascii")
    webhook_events: list[dict[str, Any]] = []
    lock = threading.Lock()
    log_file = Path(webhook_log_path)

    class KmsHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            auth = self.headers.get("Authorization", "")
            target = self.headers.get("X-Amz-Target", "")
            if not auth.startswith("AWS4-HMAC-SHA256 Credential="):
                self.send_response(403)
                self.end_headers()
                self.wfile.write(b'{"__type":"UnrecognizedClientException"}')
                return

            if target == "TrentService.GetPublicKey":
                resp = json.dumps({"PublicKey": spki_b64}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/x-amz-json-1.1")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)
                return

            if target == "TrentService.Sign":
                payload = json.loads(body.decode("utf-8"))
                digest = base64.b64decode(payload["Message"])
                sig = relayer_sk.sign_msg_hash(digest)
                # Intentionally emit high-s DER to prove Rust AwsKmsSigner normalizes EIP-2 low-s.
                s_val = sig.s if sig.s > SECP256K1_N_HALF else (SECP256K1_N - sig.s)
                der_b64 = base64.b64encode(encode_der_sig(sig.r, s_val)).decode("ascii")
                resp = json.dumps(
                    {
                        "KeyId": payload.get("KeyId", ""),
                        "Signature": der_b64,
                        "SigningAlgorithm": "ECDSA_SHA_256",
                    }
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/x-amz-json-1.1")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)
                return

            self.send_response(400)
            self.end_headers()
            self.wfile.write(b'{"__type":"UnsupportedOperationException"}')

    class WebhookHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            event = json.loads(raw.decode("utf-8"))
            with lock:
                webhook_events.append(event)
                log_file.write_text(json.dumps(webhook_events), encoding="utf-8")
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')

    class ReusableServer(ThreadingHTTPServer):
        allow_reuse_address = True

    kms_srv = ReusableServer(("127.0.0.1", kms_port), KmsHandler)
    wh_srv = ReusableServer(("127.0.0.1", webhook_port), WebhookHandler)

    t1 = threading.Thread(target=kms_srv.serve_forever, daemon=True)
    t2 = threading.Thread(target=wh_srv.serve_forever, daemon=True)
    t1.start()
    t2.start()
    print(f"MOCK_SERVERS_READY kms=http://127.0.0.1:{kms_port} webhook=http://127.0.0.1:{webhook_port}", flush=True)

    try:
        while True:
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        kms_srv.shutdown()
        wh_srv.shutdown()


def sign_challenge(payer_pk: str, challenge: dict[str, Any]) -> str:
    now = int(time.time())
    valid_after = max(0, now - 5)
    valid_before = min(int(challenge["validBefore"]), now + 55)
    if valid_before <= valid_after + 15:
        valid_before = valid_after + 60

    domain = {
        "name": challenge["eip712Name"],
        "version": challenge["eip712Version"],
        "chainId": int(challenge["chainId"]),
        "verifyingContract": challenge["asset"],
    }
    types = {
        "ReceiveWithAuthorization": [
            {"name": "from", "type": "address"},
            {"name": "to", "type": "address"},
            {"name": "value", "type": "uint256"},
            {"name": "validAfter", "type": "uint256"},
            {"name": "validBefore", "type": "uint256"},
            {"name": "nonce", "type": "bytes32"},
        ]
    }
    acct = Account.from_key(payer_pk)
    msg = {
        "from": acct.address,
        "to": challenge["payTo"],
        "value": int(challenge["amountMicroUsdc"]),
        "validAfter": valid_after,
        "validBefore": valid_before,
        "nonce": challenge["nonce"],
    }
    signed = acct.sign_typed_data(domain, types, msg)
    sig_hex = signed.signature.hex()
    if not sig_hex.startswith("0x"):
        sig_hex = "0x" + sig_hex

    proof = {
        "protocolVersion": "pay402-v1",
        "network": challenge["network"],
        "authorization": {
            "from": acct.address,
            "to": challenge["payTo"],
            "value": int(challenge["amountMicroUsdc"]),
            "validAfter": valid_after,
            "validBefore": valid_before,
            "nonce": challenge["nonce"],
        },
        "signature": sig_hex,
    }
    return base64.b64encode(json.dumps(proof).encode("utf-8")).decode("ascii")


def paid_post(client: httpx.Client, url: str, body: bytes, payer_pk: str) -> tuple[httpx.Response, str | None]:
    ch_resp = client.post(url, content=body, headers={"Content-Type": "application/json"})
    if ch_resp.status_code != 402:
        return ch_resp, None
    ch_raw = base64.b64decode(ch_resp.headers["X-PAYMENT-REQUIRED"])
    challenge = json.loads(ch_raw.decode("utf-8"))
    payment_hdr = sign_challenge(payer_pk, challenge)
    pay_resp = client.post(
        url,
        content=body,
        headers={
            "Content-Type": "application/json",
            "X-PAYMENT": payment_hdr,
        },
    )
    ledger_id = None
    if "X-PAYMENT-RESPONSE" in pay_resp.headers:
        pr = json.loads(base64.b64decode(pay_resp.headers["X-PAYMENT-RESPONSE"]).decode("utf-8"))
        ledger_id = pr.get("ledgerId")
    return pay_resp, ledger_id


def redis_cli(*args: str) -> str:
    res = subprocess.run(
        ["docker", "compose", "-f", "infra/docker-compose.yml", "exec", "-T", "redis", "redis-cli", *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout.strip()


def run_scenarios() -> None:
    proxy_url = os.environ["P6_PROXY_URL"]
    proxy_metrics_url = os.environ["P6_PROXY_METRICS_URL"]
    settler_metrics_url = os.environ["P6_SETTLER_METRICS_URL"]
    payer_pk = os.environ["P6_PAYER_PK"]
    rpc_url = os.environ["RPC_URL"]
    usdc_addr = os.environ["USDC_CONTRACT_ADDRESS"]
    splitter_addr = os.environ["SPLITTER_CONTRACT_ADDRESS"]
    relayer_addr = os.environ["P6_RELAYER_ADDR"]
    webhook_url = os.environ["P6_WEBHOOK_URL"]
    webhook_log = Path(os.environ["P6_WEBHOOK_LOG"])
    utc_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")

    client = httpx.Client(timeout=15.0)
    body = b'{"query":"phase6"}'

    # --- PROD-01: Global Emergency Pause ---
    # Warm up route cache and HTTP keep-alive connection before measuring pause latency.
    r_warm = client.post(f"{proxy_url}/p/p6-rest-paid", content=body, headers={"Content-Type": "application/json"})
    assert r_warm.status_code == 402, f"expected 402 warm-up, got {r_warm.status_code}: {r_warm.text}"

    redis_cli("SET", "fw:global:paused", "1")
    t0 = time.monotonic()
    r_paused = client.post(f"{proxy_url}/p/p6-rest-paid", content=body, headers={"Content-Type": "application/json"})
    elapsed_ms = (time.monotonic() - t0) * 1000
    assert r_paused.status_code == 503, f"expected 503 when paused, got {r_paused.status_code}: {r_paused.text}"
    paused_json = r_paused.json()
    assert paused_json["errorCode"] == "GATEWAY_PAUSED", paused_json
    assert elapsed_ms < 50.0, f"pause check too slow: {elapsed_ms:.2f}ms"
    redis_cli("DEL", "fw:global:paused")
    r_resumed = client.post(f"{proxy_url}/p/p6-rest-paid", content=body, headers={"Content-Type": "application/json"})
    assert r_resumed.status_code == 402, f"expected 402 after unpause, got {r_resumed.status_code}"
    print(f"[PASS] PROD-01 Global Emergency Pause: 503 GATEWAY_PAUSED in {elapsed_ms:.2f}ms -> resumed 402")

    # --- PROD-02: Capped Beta Per-Tx, Global Daily Cap & Upstream 500 Rollback ---
    r_big = client.post(f"{proxy_url}/p/p6-rest-overcap", content=body, headers={"Content-Type": "application/json"})
    assert r_big.status_code == 403, f"expected 403 overcap, got {r_big.status_code}: {r_big.text}"
    assert r_big.json()["errorCode"] == "BETA_CAP_EXCEEDED", r_big.json()

    # Upstream 500 must roll back global beta daily quota to 0
    r_500, _ = paid_post(client, f"{proxy_url}/p/p6-rest-500", body, payer_pk)
    assert r_500.status_code == 502, f"expected 502 from fail-500 route, got {r_500.status_code}"
    daily_after_500 = redis_cli("GET", f"fw:beta:global_daily:{utc_date}")
    assert daily_after_500 in ("0", ""), f"expected global beta daily rolled back to 0, got {daily_after_500!r}"

    # 2 paid calls of 1_000_000 each fill global cap of 2_000_000
    ledger_ids: list[str] = []
    for idx in range(2):
        r_ok, lid = paid_post(client, f"{proxy_url}/p/p6-rest-paid", body, payer_pk)
        assert r_ok.status_code == 200, f"paid call {idx+1} failed: {r_ok.status_code} {r_ok.text}"
        assert lid is not None
        ledger_ids.append(lid)

    daily_full = redis_cli("GET", f"fw:beta:global_daily:{utc_date}")
    assert daily_full == "2000000", f"expected global beta daily=2000000, got {daily_full!r}"

    # 3rd paid call exceeds global daily cap -> 403 BETA_CAP_EXCEEDED
    r_cap, _ = paid_post(client, f"{proxy_url}/p/p6-rest-paid", body, payer_pk)
    assert r_cap.status_code == 403, f"expected 403 global daily cap, got {r_cap.status_code}: {r_cap.text}"
    assert r_cap.json()["errorCode"] == "BETA_CAP_EXCEEDED", r_cap.json()
    print(f"[PASS] PROD-02 Capped Beta: per-tx 403, 500 rollback={daily_after_500}, 2/2 settled, 3rd blocked 403")

    # Wait for Mock AWS KMS settler to settle both transactions on Anvil
    deadline = time.monotonic() + 30.0
    while time.monotonic() < deadline:
        done = True
        for lid in ledger_ids:
            out = subprocess.run(
                [
                    "docker", "compose", "-f", "infra/docker-compose.yml", "exec", "-T", "postgres",
                    "psql", "-tA", "-U", os.environ.get("POSTGRES_USER", "pay402"),
                    "-d", os.environ.get("POSTGRES_DB", "pay402_dev"),
                    "-c", f"SELECT latest_status FROM v_payment_ledger_latest WHERE id = '{lid}'",
                ],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            if out == "manual_review":
                raise AssertionError(f"ledger {lid} entered manual_review!")
            if out != "settled":
                done = False
        if done:
            break
        time.sleep(0.3)
    else:
        raise AssertionError("timed out waiting for Mock AWS KMS settlement on Anvil")

    # --- PROD-04: Internal Prometheus /metrics & Public Isolation ---
    r_pub_metrics = client.get(f"{proxy_url}/metrics")
    assert r_pub_metrics.status_code == 404, f"public /metrics MUST NOT be exposed (got {r_pub_metrics.status_code})"

    p_metrics = client.get(proxy_metrics_url)
    assert p_metrics.status_code == 200
    assert "pay402_proxy_requests_total" in p_metrics.text
    assert 'pay402_proxy_beta_cap_blocks_total{reason="GATEWAY_PAUSED"} 1' in p_metrics.text
    assert 'pay402_proxy_beta_cap_blocks_total{reason="BETA_MAX_PER_TX_EXCEEDED"} 1' in p_metrics.text
    assert 'pay402_proxy_beta_cap_blocks_total{reason="BETA_GLOBAL_DAILY_CAP_EXCEEDED"} 1' in p_metrics.text

    s_metrics = client.get(settler_metrics_url)
    assert s_metrics.status_code == 200
    assert 'pay402_settler_tx_total{outcome="settled"} 2' in s_metrics.text
    print("[PASS] PROD-04 Prometheus /metrics isolated & exact counters verified")

    # --- PROD-05: Watchdog Anomaly Alerting + Redis Cooldown ---
    redis_cli("XADD", "stream:settlements:dlq", "*", "error_code", "SIMULATED_TEST", "payload", "{}")
    env = {
        **os.environ,
        "RPC_URL": rpc_url,
        "REDIS_URL": os.environ["REDIS_URL"],
        "SPLITTER_ADDRESS": splitter_addr,
        "USDC_ADDRESS": usdc_addr,
        "RELAYER_ADDRESS": relayer_addr,
        "PROXY_HEALTH_URL": f"{proxy_url}/healthz",
        "PAY402_BETA_GLOBAL_DAILY_CAP_MICRO_USDC": "2000000",
        "ALERT_WEBHOOK_URL": webhook_url,
        "ALERT_COOLDOWN_SECS": "300",
    }
    w1 = subprocess.run([sys.executable, "infra/monitor/watchdog.py", "--once"], env=env, capture_output=True, text=True, check=True)
    assert webhook_url not in w1.stdout and webhook_url not in w1.stderr
    events_1 = json.loads(webhook_log.read_text(encoding="utf-8"))
    keys_1 = [e["key"] for e in events_1]
    assert "settlement_dlq_nonempty" in keys_1, f"expected DLQ alert, got {keys_1}"
    assert "beta_daily_cap_100" in keys_1, f"expected beta cap 100% alert, got {keys_1}"
    assert all(e["severity"] == "CRITICAL" for e in events_1 if e["key"] in ("settlement_dlq_nonempty", "beta_daily_cap_100"))
    count_after_first = len(events_1)

    # Second run inside cooldown window must send 0 duplicate alerts
    w2 = subprocess.run([sys.executable, "infra/monitor/watchdog.py", "--once"], env=env, capture_output=True, text=True, check=True)
    assert webhook_url not in w2.stdout and webhook_url not in w2.stderr
    events_2 = json.loads(webhook_log.read_text(encoding="utf-8"))
    assert len(events_2) == count_after_first, f"expected cooldown suppression: {count_after_first} vs {len(events_2)}"
    print(f"[PASS] PROD-05 Watchdog Alerting: {count_after_first} CRITICAL alert(s) delivered, 2nd run suppressed by cooldown")

    print("PHASE6_LEDGER_IDS=" + json.dumps(ledger_ids))


def main() -> None:
    mode = sys.argv[1]
    if mode == "mock_servers":
        run_mock_servers(
            kms_port=int(sys.argv[2]),
            webhook_port=int(sys.argv[3]),
            relayer_pk_hex=sys.argv[4],
            webhook_log_path=sys.argv[5],
        )
    elif mode == "run_scenarios":
        run_scenarios()
    else:
        raise SystemExit(f"unknown mode: {mode}")


if __name__ == "__main__":
    main()

