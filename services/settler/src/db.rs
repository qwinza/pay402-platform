use std::time::Duration;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{Executor, PgPool};
use uuid::Uuid;

#[derive(Clone)]
pub struct SettlerDb {
    pool: PgPool,
}

#[derive(Debug, Clone)]
pub struct NewSettlementEvent {
    pub ledger_id: Uuid,
    pub attempt_number: i32,
    pub status: &'static str,
    pub tx_hash: Option<String>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub gas_used: Option<i64>,
}

impl SettlerDb {
    /// Connects to PostgreSQL and enforces least-privilege `SET ROLE pay402_settler`.
    pub async fn connect(database_url: &str) -> Result<Self, sqlx::Error> {
        let options: PgConnectOptions = database_url.parse()?;
        let pool = PgPoolOptions::new()
            .max_connections(8)
            .acquire_timeout(Duration::from_secs(5))
            .after_connect(|conn, _meta| {
                Box::pin(async move {
                    conn.execute("SET ROLE pay402_settler").await?;
                    Ok(())
                })
            })
            .connect_with(options)
            .await?;
        Ok(Self { pool })
    }

    /// Returns `true` if `ledger_id` already has a terminal settlement event
    /// (`settled` or `manual_review`).
    pub async fn is_already_terminal(&self, ledger_id: Uuid) -> Result<bool, sqlx::Error> {
        let exists: bool = sqlx::query_scalar(
            r#"
            SELECT EXISTS(
                SELECT 1
                FROM settlement_events
                WHERE ledger_id = $1
                  AND status IN ('settled', 'manual_review')
            )
            "#,
        )
        .bind(ledger_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(exists)
    }

    /// Returns the next monotonic `attempt_number` for a given `ledger_id`.
    pub async fn next_attempt_number(&self, ledger_id: Uuid) -> Result<i32, sqlx::Error> {
        let max_attempt: Option<i32> = sqlx::query_scalar(
            r#"
            SELECT MAX(attempt_number)
            FROM settlement_events
            WHERE ledger_id = $1
            "#,
        )
        .bind(ledger_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(max_attempt.unwrap_or(0).saturating_add(1))
    }

    /// Pure append-only INSERT into `settlement_events` (zero UPDATE, zero DELETE).
    pub async fn insert_settlement_event(
        &self,
        event: &NewSettlementEvent,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            INSERT INTO settlement_events (
                ledger_id,
                attempt_number,
                status,
                tx_hash,
                error_code,
                error_message,
                gas_used
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7
            )
            "#,
        )
        .bind(event.ledger_id)
        .bind(event.attempt_number)
        .bind(event.status)
        .bind(event.tx_hash.as_deref())
        .bind(event.error_code.as_deref())
        .bind(event.error_message.as_deref())
        .bind(event.gas_used)
        .execute(&self.pool)
        .await?;

        Ok(())
    }
}
