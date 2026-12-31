-- Pay402 Gateway & Agent Wallet Firewall
-- Firewall lookup indexes & explicit least-privilege grants (Phase 3 / PRD-03)
-- Fully idempotent; zero UPDATE/DELETE/TRUNCATE granted to pay402_proxy.

-- 1. Active policy API key hash lookup index and audit event lookup index
CREATE INDEX IF NOT EXISTS idx_agent_policies_key_hash_active
    ON agent_policies (policy_api_key_hash)
    WHERE is_frozen = FALSE;

CREATE INDEX IF NOT EXISTS idx_audit_events_event_type_created
    ON audit_events (event_type, created_at DESC);

-- 2. Explicit least-privilege enforcement for pay402_proxy
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE agent_policies, audit_events, payment_ledger FROM pay402_proxy;
GRANT SELECT ON TABLE agent_policies TO pay402_proxy;
GRANT INSERT ON TABLE audit_events, payment_ledger TO pay402_proxy;

