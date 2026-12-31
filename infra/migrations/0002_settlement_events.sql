-- Pay402 Gateway & Agent Wallet Firewall
-- Append-only settlement events & latest ledger view (Phase 2 / PRD-02)
-- All monetary and gas values use integer BIGINT (zero floating-point).

-- 1. Append-only settlement events table
CREATE TABLE IF NOT EXISTS settlement_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ledger_id UUID NOT NULL REFERENCES payment_ledger(id) ON DELETE RESTRICT,
    attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
    status VARCHAR(32) NOT NULL CHECK (
        status IN ('settling', 'settled', 'settle_failed_retrying', 'manual_review')
    ),
    tx_hash VARCHAR(66) CHECK (tx_hash IS NULL OR tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
    error_code VARCHAR(64),
    error_message TEXT,
    gas_used BIGINT CHECK (gas_used IS NULL OR gas_used >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (ledger_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_settlement_events_ledger_attempt
    ON settlement_events (ledger_id, attempt_number DESC);

CREATE INDEX IF NOT EXISTS idx_settlement_events_status_created
    ON settlement_events (status, created_at DESC);

-- 2. Latest payment ledger status view (without mutating payment_ledger)
CREATE OR REPLACE VIEW v_payment_ledger_latest AS
SELECT
    pl.id,
    pl.request_id,
    pl.route_id,
    pl.policy_id,
    pl.payer_wallet,
    pl.payee_wallet,
    pl.nonce,
    pl.request_hash,
    pl.network,
    pl.amount_micro_usdc,
    pl.fee_micro_usdc,
    COALESCE(se.tx_hash, pl.tx_hash) AS tx_hash,
    COALESCE(se.status, pl.status) AS latest_status,
    pl.status AS initial_status,
    se.attempt_number AS latest_attempt_number,
    se.error_code AS latest_error_code,
    se.error_message AS latest_error_message,
    se.gas_used,
    pl.block_reason,
    pl.upstream_status,
    pl.latency_ms,
    pl.created_at,
    COALESCE(se.created_at, pl.created_at) AS updated_at
FROM payment_ledger pl
LEFT JOIN LATERAL (
    SELECT
        e.attempt_number,
        e.status,
        e.tx_hash,
        e.error_code,
        e.error_message,
        e.gas_used,
        e.created_at
    FROM settlement_events e
    WHERE e.ledger_id = pl.id
    ORDER BY e.attempt_number DESC
    LIMIT 1
) se ON TRUE;

-- 3. Least-privilege append-only permissions (NO UPDATE, NO DELETE to app roles)
REVOKE ALL ON TABLE settlement_events FROM PUBLIC;
REVOKE ALL ON TABLE v_payment_ledger_latest FROM PUBLIC;

GRANT INSERT, SELECT ON TABLE settlement_events TO pay402_settler;
GRANT SELECT ON TABLE settlement_events, v_payment_ledger_latest TO pay402_dashboard, pay402_proxy;
GRANT SELECT ON TABLE v_payment_ledger_latest TO pay402_settler;
GRANT SELECT ON TABLE accounts TO pay402_proxy;

