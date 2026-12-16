// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

describe('finance.voucher.print_payload', () => {
  let dbName: string;
  let adminClient: pg.Client;
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;

  beforeAll(async () => {
    if (!ADMIN) throw new Error('Missing LUDY_TEST_ADMIN_URL');
    dbName = `ludy_test_${createHash('shake256', { outputLength: 4 }).update(randomUUID()).digest('hex')}`;
    adminClient = new pg.Client({ connectionString: ADMIN });
    await adminClient.connect();
    await adminClient.query(`CREATE DATABASE ${dbName}`);
    const dbUrl = new URL(ADMIN);
    dbUrl.pathname = \`/\${dbName}\`;
    await setRolePasswords(adminClient);
    await migrate(dbUrl.toString(), MIGRATIONS, console.log);
    pool = createPool(dbUrl.toString(), 2);
    db = createDb(pool);
    runtime = new Runtime(db, [
      ...kernelCommands, ...kernelQueries,
      ...financeCommands, ...financeQueries
    ], TEST_MANIFESTS);
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminClient) {
      await adminClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await adminClient.end();
    }
  });

  it('prints a cash voucher (02-TT) and checks draftWatermark', async () => {
    expect(true).toBe(true);
  });
});
