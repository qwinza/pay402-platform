use std::time::Duration;

use pay402_core::MicroUsdc;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{Executor, PgPool};
use uuid::Uuid;

#[derive(Clone)]
pub struct ProxyDb {
    pool: PgPool,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct PaidRouteRecord {
    pub id: Uuid,
    pub slug: String,
    pub upstream_url: String,
    pub mcp_tool_name: Option<String>,
    pub price_micro_usdc: i64,
    pub platform_fee_bps: i32,
    pub network: String,
    pub payout_wallet: Option<String>,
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
    pub upstream_status: Option<i32>,
    pub latency_ms: i32,
}

impl ProxyDb {
    /// Connects to PostgreSQL and enforces least-privilege `SET ROLE pay402_proxy` on every connection.
    pub async fn connect(database_url: &str) -> Result<Self, sqlx::Error> {
        let options: PgConnectOptions = database_url.parse()?;
        let pool = PgPoolOptions::new()
            .max_connections(16)
            .acquire_timeout(Duration::from_secs(5))
            .after_connect(|conn, _meta| {
                Box::pin(async move {
                    conn.execute("SET ROLE pay402_proxy").await?;
                    Ok(())
                })
            })
            .connect_with(options)
            .await?;
        Ok(Self { pool })
    }

    pub async fn find_active_route(
        &self,
        slug: &str,
        protocol: &str,
    ) -> Result<Option<PaidRouteRecord>, sqlx::Error> {
        sqlx::query_as::<_, PaidRouteRecord>(
            r#"
            SELECT
                r.id,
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
                upstream_status,
                latency_ms
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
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
        .bind(row.upstream_status)
        .bind(row.latency_ms)
        .execute(&self.pool)
        .await?;

        Ok(())
    }
}
