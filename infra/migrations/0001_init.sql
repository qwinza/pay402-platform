-- Pay402 Gateway & Agent Wallet Firewall
-- Initial idempotent database schema (Phase 0 / PRD-00)
-- All monetary values are stored as integer micro-USDC (BIGINT, 1 USDC = 1_000_000).

-- 1. Accounts
CREATE TABLE IF NOT EXISTS accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL UNIQUE,
    payout_wallet TEXT CHECK (payout_wallet IS NULL OR payout_wallet ~ '^0x[0-9a-fA-F]{40}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Paid Routes
CREATE TABLE IF NOT EXISTS paid_routes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    slug TEXT NOT NULL UNIQUE,
    protocol TEXT NOT NULL CHECK (protocol IN ('rest', 'mcp')),
    upstream_url TEXT NOT NULL,
    http_method TEXT,
    path_pattern TEXT,
    mcp_tool_name TEXT,
    price_micro_usdc BIGINT NOT NULL CHECK (price_micro_usdc >= 0),
    platform_fee_bps INTEGER NOT NULL CHECK (platform_fee_bps BETWEEN 0 AND 500),
    network TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Agent Policies
CREATE TABLE IF NOT EXISTS agent_policies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    agent_wallet TEXT NOT NULL CHECK (agent_wallet ~ '^0x[0-9a-fA-F]{40}$'),
    policy_api_key_hash TEXT NOT NULL UNIQUE CHECK (policy_api_key_hash ~ '^[0-9a-fA-F]{64}$'),
    max_per_call_micro BIGINT NOT NULL CHECK (max_per_call_micro >= 0),
    daily_limit_micro BIGINT NOT NULL CHECK (daily_limit_micro >= max_per_call_micro),
    max_rpm INTEGER NOT NULL CHECK (max_rpm > 0),
    loop_threshold_10s INTEGER NOT NULL CHECK (loop_threshold_10s > 0),
    allowed_route_slugs TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    is_frozen BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Payment Ledger (append-only financial record for app roles)
CREATE TABLE IF NOT EXISTS payment_ledger (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id UUID NOT NULL UNIQUE,
    route_id UUID NOT NULL REFERENCES paid_routes(id) ON DELETE RESTRICT,
    policy_id UUID REFERENCES agent_policies(id) ON DELETE RESTRICT,
    payer_wallet TEXT CHECK (payer_wallet IS NULL OR payer_wallet ~ '^0x[0-9a-fA-F]{40}$'),
    payee_wallet TEXT CHECK (payee_wallet IS NULL OR payee_wallet ~ '^0x[0-9a-fA-F]{40}$'),
    nonce TEXT NOT NULL UNIQUE CHECK (nonce ~ '^0x[0-9a-fA-F]{64}$'),
    request_hash TEXT NOT NULL CHECK (request_hash ~ '^0x[0-9a-fA-F]{64}$'),
    network TEXT NOT NULL,
    amount_micro_usdc BIGINT NOT NULL CHECK (amount_micro_usdc >= 0),
    fee_micro_usdc BIGINT NOT NULL CHECK (fee_micro_usdc >= 0 AND fee_micro_usdc <= amount_micro_usdc),
    tx_hash TEXT CHECK (tx_hash IS NULL OR tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
    status TEXT NOT NULL CHECK (
        status IN (
            'challenged',
            'reserved',
            'aborted_upstream_fail',
            'settling',
            'settled',
            'settle_failed_retrying',
            'manual_review',
            'blocked_firewall'
        )
    ),
    block_reason TEXT,
    upstream_status INTEGER,
    latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Audit Events (append-only audit trail for app roles)
CREATE TABLE IF NOT EXISTS audit_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID REFERENCES accounts(id) ON DELETE RESTRICT,
    actor_type TEXT NOT NULL,
    event_type TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Composite indexes for dashboard & audit queries
CREATE INDEX IF NOT EXISTS idx_payment_ledger_policy_created_at
    ON payment_ledger (policy_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_ledger_route_created_at
    ON payment_ledger (route_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_ledger_status_created_at
    ON payment_ledger (status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_audit_events_account_created_at
    ON audit_events (account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_paid_routes_account_id
    ON paid_routes (account_id);

CREATE INDEX IF NOT EXISTS idx_agent_policies_account_id
    ON agent_policies (account_id);

-- Restricted NOLOGIN roles enforcing least privilege and append-only audit tables
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pay402_proxy') THEN
        CREATE ROLE pay402_proxy NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pay402_settler') THEN
        CREATE ROLE pay402_settler NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pay402_dashboard') THEN
        CREATE ROLE pay402_dashboard NOLOGIN;
    END IF;
END
$$;

REVOKE ALL ON TABLE payment_ledger, audit_events FROM PUBLIC;

-- Proxy data plane: read config, insert-only into ledger & audit trail
GRANT SELECT ON TABLE paid_routes, agent_policies TO pay402_proxy;
GRANT INSERT ON TABLE payment_ledger, audit_events TO pay402_proxy;

-- Settler worker: read ledger & routes, append audit events (no DELETE/TRUNCATE)
GRANT SELECT ON TABLE paid_routes, payment_ledger TO pay402_settler;
GRANT INSERT ON TABLE audit_events TO pay402_settler;

-- Dashboard control plane: manage config, read-only ledger & append-only audit events
GRANT SELECT, INSERT, UPDATE ON TABLE accounts, paid_routes, agent_policies TO pay402_dashboard;
GRANT SELECT ON TABLE payment_ledger, audit_events TO pay402_dashboard;
GRANT INSERT ON TABLE audit_events TO pay402_dashboard;

