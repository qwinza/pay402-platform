-- Pay402 Gateway & Agent Wallet Firewall
-- Control Plane authentication, sessions & least-privilege grants (Phase 4 / PRD-04)
-- Fully idempotent across repeated executions.

-- 1. Account authentication columns (password_hash nullable for Phase 2/3 seed compatibility)
ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS password_hash TEXT;

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 2. Database-backed server sessions (stores only lowercase SHA-256 hex digest of token)
CREATE TABLE IF NOT EXISTS sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    token_hash VARCHAR(64) UNIQUE NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_account_active
    ON sessions (account_id, expires_at DESC)
    WHERE revoked_at IS NULL;

-- 3. Strict least-privilege grants for pay402_dashboard
REVOKE ALL ON TABLE sessions FROM PUBLIC;

-- Read-only financial ledger & settlement views
REVOKE ALL ON TABLE payment_ledger, settlement_events, v_payment_ledger_latest FROM pay402_dashboard;
GRANT SELECT ON TABLE payment_ledger, settlement_events, v_payment_ledger_latest TO pay402_dashboard;

-- Append-only audit trail (NO UPDATE, NO DELETE, NO TRUNCATE)
REVOKE ALL ON TABLE audit_events FROM pay402_dashboard;
GRANT SELECT, INSERT ON TABLE audit_events TO pay402_dashboard;

-- Config tables (NO DELETE to preserve ledger foreign-key integrity)
REVOKE ALL ON TABLE accounts, paid_routes, agent_policies FROM pay402_dashboard;
GRANT SELECT, INSERT, UPDATE ON TABLE accounts, paid_routes, agent_policies TO pay402_dashboard;

-- Session lifecycle management
REVOKE ALL ON TABLE sessions FROM pay402_dashboard;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sessions TO pay402_dashboard;

