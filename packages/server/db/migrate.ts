// Standalone schema-migration runner for deploy-time use (Fly release_command).
// Applies the generated fresh-install schema to the configured database without
// requiring drizzle-kit in the production image.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { buildDatabaseConnectionOptions } from './connectionOptions.js';
import { getDatabaseEnv } from '../config/env.js';

const resolveMigrationsFolder = (): string => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sourceLayout = path.join(here, 'bootstrap');
  if (fs.existsSync(sourceLayout)) {
    return sourceLayout;
  }
  return path.join(process.cwd(), 'packages/server/db/bootstrap');
};

const run = async (): Promise<void> => {
  const { DATABASE_URL, DATABASE_SSL, DATABASE_POOL_MAX } = getDatabaseEnv();
  const pool = new Pool({
    ...buildDatabaseConnectionOptions(DATABASE_URL, DATABASE_SSL),
    max: Math.max(DATABASE_POOL_MAX, 1),
  });
  try {
    await migrate(drizzle(pool), { migrationsFolder: resolveMigrationsFolder() });
  } finally {
    await pool.end();
  }
};

run()
  .then(() => {
    console.log('[db:migrate] schema migrations applied');
  })
  .catch((error) => {
    console.error('[db:migrate] migration failed', error);
    process.exit(1);
  });
