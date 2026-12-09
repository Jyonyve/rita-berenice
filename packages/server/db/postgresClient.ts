import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Client, Pool } from 'pg';
import { buildDatabaseConnectionOptions } from './connectionOptions.js';
import { getDatabaseEnv } from '../config/env.js';
import * as schema from './schema.js';

let pool: Pool | undefined;
let database: NodePgDatabase<typeof schema> | undefined;

export const getDatabase = (): NodePgDatabase<typeof schema> => {
  if (!database) {
    const env = getDatabaseEnv();
    pool = new Pool({
      ...buildDatabaseConnectionOptions(env.DATABASE_URL, env.DATABASE_SSL),
      max: env.DATABASE_POOL_MAX,
    });
    database = drizzle(pool, { schema });
  }
  return database;
};

export const closeDatabase = async (): Promise<void> => {
  await pool?.end();
  pool = undefined;
  database = undefined;
};

/**
 * Runs `operation` on one dedicated connection rather than on the shared pool.
 *
 * A pool hands each statement to whichever connection is free, so a multi-statement transaction
 * written directly against `$client` would silently become a series of autocommitted statements
 * with no rollback. Anything that needs `BEGIN`/`COMMIT` around raw SQL must pin a connection, and
 * it must also avoid starving `DATABASE_POOL_MAX=1` while a worker is using the pool.
 *
 * PostgreSQL releases an advisory lock automatically when a process or connection dies, so a lock
 * taken here cannot outlive a crash.
 */
export const withDedicatedDatabaseClient = async <T>(operation: (client: Client) => Promise<T>): Promise<T> => {
  const env = getDatabaseEnv();
  const client = new Client(buildDatabaseConnectionOptions(env.DATABASE_URL, env.DATABASE_SSL));
  await client.connect();
  let connectionError: Error | undefined;
  client.on('error', (error: Error) => {
    connectionError = error;
  });
  try {
    const result = await operation(client);
    if (connectionError) throw connectionError;
    return result;
  } finally {
    // end also releases any advisory lock this connection took, including after a failed worker.
    await client.end();
  }
};

/** A dedicated connection avoids starving DATABASE_POOL_MAX=1 while a worker uses the pool. */
export const withDatabaseJobLock = async <T>(key: string, operation: () => Promise<T>): Promise<T> =>
  withDedicatedDatabaseClient(async (client) => {
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [key]);
    return operation();
  });

export const tryWithDatabaseJobLock = async <T>(key: string, operation: () => Promise<T>): Promise<T | undefined> =>
  withDedicatedDatabaseClient(async (client) => {
    const result = await client.query<{ acquired: boolean }>(
      'select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired',
      [key],
    );
    return result.rows[0]?.acquired ? operation() : undefined;
  });
