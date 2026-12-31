use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use pay402_core::MicroUsdc;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{Executor, PgPool};
use uuid::Uuid;

const MAX_ROUTE_CACHE_ENTRIES: usize = 1_024;

#[derive(Debug, Clone)]
struct RouteCacheEntry {
    route: PaidRouteRecord,
    expires_at: Instant,
}

#[derive(Clone)]
pub struct ProxyDb {
    pool: PgPool,
    route_cache: Arc<RwLock<HashMap<(String, String), RouteCacheEntry>>>,
    route_cache_ttl: Duration,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct PaidRouteRecord {
    pub id: Uuid,
    pub account_id: Uuid,
    pub slug: String,
    pub upstream_url: String,
    pub mcp_tool_name: Option<String>,
    pub price_micro_usdc: i64,
    pub platform_fee_bps: i32,
    pub network: String,
    pub payout_wallet: Option<String>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct AgentPolicyRecord {
    pub id: Uuid,
    pub agent_wallet: String,
    pub policy_api_key_hash: String,
    pub max_per_call_micro: i64,
    pub daily_limit_micro: i64,
    pub max_rpm: i32,
    pub loop_threshold_10s: i32,
    pub allowed_route_slugs: Vec<String>,
    pub is_frozen: bool,
}

#[derive(Debug, Clone)]
pub struct NewLedgerRow {
    pub id: Uuid,
    pub request_id: Uuid,
    pub route_id: Uuid,
    pub policy_id: Option<Uuid>,
    pub payer_wallet: String,
    pub payee_wallet: String,
    pub nonce: String,
    pub request_hash: String,
    pub network: String,
    pub amount_micro_usdc: MicroUsdc,
    pub fee_micro_usdc: MicroUsdc,
    pub status: &'static str,
    pub block_reason: Option<String>,
    pub upstream_status: Option<i32>,
    pub latency_ms: i32,
}

#[derive(Debug, Clone)]
pub struct NewAuditEvent {
    pub account_id: Option<Uuid>,
    pub actor_type: &'static str,
    pub event_type: &'static str,
    pub metadata: serde_json::Value,
}

impl ProxyDb {
    /// Connects to PostgreSQL and enforces least-privilege `SET ROLE pay402_proxy` on every connection.
    /// Configures a bounded short-TTL in-memory cache strictly for active `PaidRouteRecord` lookups.
    /// Agent policies and kill-switch flags are NEVER cached.
    pub async fn connect(
        database_url: &str,
        route_cache_ttl: Duration,
    ) -> Result<Self, sqlx::Error> {
        let options: PgConnectOptions = database_url.parse()?;
        let pool = PgPoolOptions::new()
            .max_connections(32)
            .min_connections(4)
            .acquire_timeout(Duration::from_secs(5))
            .after_connect(|conn, _meta| {
                Box::pin(async move {
                    conn.execute("SET ROLE pay402_proxy").await?;
                    Ok(())
                })
            })
            .connect_with(options)
            .await?;
        Ok(Self {
            pool,
            route_cache: Arc::new(RwLock::new(HashMap::new())),
            route_cache_ttl,
        })
    }

    pub async fn find_active_route(
        &self,
        slug: &str,
        protocol: &str,
    ) -> Result<Option<PaidRouteRecord>, sqlx::Error> {
        let cache_key = (slug.to_owned(), protocol.to_owned());
        if !self.route_cache_ttl.is_zero() {
            if let Ok(guard) = self.route_cache.read() {
                if let Some(entry) = guard.get(&cache_key) {
                    if Instant::now() < entry.expires_at {
                        return Ok(Some(entry.route.clone()));
                    }
                }
            }
        }

        let record = sqlx::query_as::<_, PaidRouteRecord>(
            r#"
            SELECT
                r.id,
                r.account_id,
                r.slug,
                r.upstream_url,
                r.mcp_tool_name,
                r.price_micro_usdc,
                r.platform_fee_bps,
                r.network,
                a.payout_wallet
            FROM paid_routes r
            INNER JOIN accounts a ON a.id = r.account_id
            WHERE r.slug = $1
              AND r.protocol = $2
              AND r.is_active = TRUE
            LIMIT 1
            "#,
        )
        .bind(slug)
        .bind(protocol)
        .fetch_optional(&self.pool)
        .await?;

        // Cache ONLY positive active-route results (never cache None or Err — fail closed).
        if let Some(ref found) = record {
            if !self.route_cache_ttl.is_zero() {
                if let Ok(mut guard) = self.route_cache.write() {
                    let now = Instant::now();
                    if guard.len() >= MAX_ROUTE_CACHE_ENTRIES {
                        guard.retain(|_, entry| now < entry.expires_at);
                        if guard.len() >= MAX_ROUTE_CACHE_ENTRIES {
                            guard.clear();
                        }
                    }
                    guard.insert(
                        cache_key,
                        RouteCacheEntry {
                            route: found.clone(),
                            expires_at: now + self.route_cache_ttl,
                        },
                    );
                }
            }
        }

        Ok(record)
    }

    pub async fn find_policy_by_key_hash(
        &self,
        key_hash_hex: &str,
    ) -> Result<Option<AgentPolicyRecord>, sqlx::Error> {
        sqlx::query_as::<_, AgentPolicyRecord>(
            r#"
            SELECT
                id,
                agent_wallet,
                policy_api_key_hash,
                max_per_call_micro,
                daily_limit_micro,
                max_rpm,
                loop_threshold_10s,
                allowed_route_slugs,
                is_frozen
            FROM agent_policies
            WHERE policy_api_key_hash = $1
            LIMIT 1
            "#,
        )
        .bind(key_hash_hex)
        .fetch_optional(&self.pool)
        .await
    }

    /// Pure append-only INSERT into `payment_ledger` (zero UPDATE, zero DELETE).
    /// Does not use `RETURNING` so `pay402_proxy` never requires SELECT on `payment_ledger`.
    pub async fn insert_ledger(&self, row: &NewLedgerRow) -> Result<(), sqlx::Error> {
        let amount_i64 = i64::try_from(row.amount_micro_usdc.as_u64())
            .map_err(|_| sqlx::Error::Protocol("amount exceeds BIGINT max".to_owned()))?;
        let fee_i64 = i64::try_from(row.fee_micro_usdc.as_u64())
            .map_err(|_| sqlx::Error::Protocol("fee exceeds BIGINT max".to_owned()))?;

        sqlx::query(
            r#"
            INSERT INTO payment_ledger (
                id,
                request_id,
                route_id,
                policy_id,
                payer_wallet,
                payee_wallet,
                nonce,
                request_hash,
                network,
                amount_micro_usdc,
                fee_micro_usdc,
                status,
                block_reason,
                upstream_status,
                latency_ms
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15
            )
            "#,
        )
        .bind(row.id)
        .bind(row.request_id)
        .bind(row.route_id)
        .bind(row.policy_id)
        .bind(&row.payer_wallet)
        .bind(&row.payee_wallet)
        .bind(&row.nonce)
        .bind(&row.request_hash)
        .bind(&row.network)
        .bind(amount_i64)
        .bind(fee_i64)
        .bind(row.status)
        .bind(row.block_reason.as_deref())
        .bind(row.upstream_status)
        .bind(row.latency_ms)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// Append-only INSERT for firewall-blocked requests using `ON CONFLICT DO NOTHING`
    /// so replay attempts never fail and `pay402_proxy` stays strictly INSERT-only
    /// (zero SELECT/UPDATE/DELETE privileges on `payment_ledger`).
    pub async fn insert_blocked_ledger(&self, row: &NewLedgerRow) -> Result<(), sqlx::Error> {
        let amount_i64 = i64::try_from(row.amount_micro_usdc.as_u64())
            .map_err(|_| sqlx::Error::Protocol("amount exceeds BIGINT max".to_owned()))?;
        let fee_i64 = i64::try_from(row.fee_micro_usdc.as_u64())
            .map_err(|_| sqlx::Error::Protocol("fee exceeds BIGINT max".to_owned()))?;

        sqlx::query(
            r#"
            INSERT INTO payment_ledger (
                id,
                request_id,
                route_id,
                policy_id,
                payer_wallet,
                payee_wallet,
                nonce,
                request_hash,
                network,
                amount_micro_usdc,
                fee_micro_usdc,
                status,
                block_reason,
                upstream_status,
                latency_ms
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15
            )
            ON CONFLICT DO NOTHING
            "#,
        )
        .bind(row.id)
        .bind(row.request_id)
        .bind(row.route_id)
        .bind(row.policy_id)
        .bind(&row.payer_wallet)
        .bind(&row.payee_wallet)
        .bind(&row.nonce)
        .bind(&row.request_hash)
        .bind(&row.network)
        .bind(amount_i64)
        .bind(fee_i64)
        .bind(row.status)
        .bind(row.block_reason.as_deref())
        .bind(row.upstream_status)
        .bind(row.latency_ms)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// Pure append-only INSERT into `audit_events`.
    pub async fn insert_audit_event(&self, event: &NewAuditEvent) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            INSERT INTO audit_events (
                account_id,
                actor_type,
                event_type,
                metadata
            ) VALUES ($1, $2, $3, $4)
            "#,
        )
        .bind(event.account_id)
        .bind(event.actor_type)
        .bind(event.event_type)
        .bind(&event.metadata)
        .execute(&self.pool)
        .await?;

        Ok(())
    }
}
