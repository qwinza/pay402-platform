import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { getDatabaseUrl } from "./config";

const globalForDb = globalThis as typeof globalThis & {
  __pay402PgPool?: pg.Pool;
  __pay402BoundClients?: WeakSet<pg.PoolClient>;
};

function getPool(): pg.Pool {
  if (!globalForDb.__pay402PgPool) {
    globalForDb.__pay402PgPool = new pg.Pool({
      connectionString: getDatabaseUrl(),
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return globalForDb.__pay402PgPool;
}

function getBoundClients(): WeakSet<pg.PoolClient> {
  if (!globalForDb.__pay402BoundClients) {
    globalForDb.__pay402BoundClients = new WeakSet<pg.PoolClient>();
  }
  return globalForDb.__pay402BoundClients;
}

/**
 * Checks out a PoolClient and deterministically enforces `SET ROLE pay402_dashboard`
 * before any application query runs on that connection.
 */
export async function withDashboardClient<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const pool = getPool();
  const boundClients = getBoundClients();
  const client = await pool.connect();
  let destroy = false;

  try {
    if (!boundClients.has(client)) {
      try {
        await client.query("SET ROLE pay402_dashboard");
        boundClients.add(client);
      } catch (roleErr) {
        destroy = true;
        throw roleErr;
      }
    }
    return await fn(client);
  } finally {
    client.release(destroy);
  }
}

export async function queryDashboard<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  values?: unknown[],
): Promise<pg.QueryResult<T>> {
  return withDashboardClient((client) => client.query<T>(text, values));
}

export async function withDashboardTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return withDashboardClient(async (client) => {
    await client.query("BEGIN");
    try {
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  });
}

export interface AuditEventInput {
  accountId: string | null;
  actorType: string;
  eventType: string;
  metadata?: Record<string, unknown>;
}

/**
 * Pure append-only INSERT into `audit_events`.
 * Never pass plaintext passwords, password hashes, session tokens, or policy API keys in metadata.
 */
export async function insertAuditEvent(
  event: AuditEventInput,
  client?: pg.PoolClient,
): Promise<void> {
  const sql = `
    INSERT INTO audit_events (account_id, actor_type, event_type, metadata)
    VALUES ($1, $2, $3, $4::jsonb)
  `;
  const values = [
    event.accountId,
    event.actorType,
    event.eventType,
    JSON.stringify(event.metadata ?? {}),
  ];
  if (client) {
    await client.query(sql, values);
  } else {
    await queryDashboard(sql, values);
  }
}

export function newRequestId(): string {
  return createHash("sha256").update(randomBytes(32)).digest("hex").slice(0, 16);
}

