// SPDX-License-Identifier: AGPL-3.0-only
import pg from 'pg';

export async function createTestDatabase(adminConnectionString: string, dbName: string): Promise<void> {
  const root = new pg.Client({ connectionString: adminConnectionString });
  await root.connect();
  try {
    await root.query(`CREATE DATABASE ${pg.escapeIdentifier(dbName)}`);
  } finally {
    await root.end();
  }
}

export async function dropTestDatabase(adminConnectionString: string, dbName: string): Promise<void> {
  const root = new pg.Client({ connectionString: adminConnectionString });
  await root.connect();
  try {
    // pool.end() can resolve on the client side before PostgreSQL finishes closing every backend
    // for dbName. Drain remaining sessions briefly before DROP DATABASE ... WITH (FORCE) so
    // backends close cleanly without racing into 57P01 termination errors.
    for (let i = 0; i < 50; i += 1) {
      const { rows } = await root.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()',
        [dbName],
      );
      if ((rows[0]?.n ?? 0) === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await root.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(dbName)} WITH (FORCE)`);
  } finally {
    await root.end();
  }
}
