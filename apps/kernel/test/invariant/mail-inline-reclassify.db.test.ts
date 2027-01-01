// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Ludy Mail unused-CID inline raster backfill (#14231, Refs #13355):
// 1. ludy_mail.inline_images_reclassify_due(uuid, integer) is callable exclusively by ludy_worker.
// 2. Human users cannot execute the system-only command mail.attachment.reclassify_inline.
// Part of the invariant suite: imports only package code under test and ./fixtures/*, never helpers from outside test/invariant/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Mail unused-CID backfill security invariants (#14231)', () => {
  const dbName = `ludy_inv_mail_reclassify_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let ids: DbIdentifiers;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient(adminUrl);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    const root = createDbClient(ADMIN as string);
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.role('app');
    appUrl.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 2 });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.role('worker');
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 });

    api = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...mailQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = createDbClient(ADMIN);
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('grants EXECUTE on ludy_mail.inline_images_reclassify_due exclusively to ludy_worker', async () => {
    const executors = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role
         FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'public']) AS r
         WHERE has_function_privilege(r, 'ludy_mail.inline_images_reclassify_due(uuid, integer)', 'EXECUTE')`,
      );
      return rows.map((r) => r.role);
    });
    expect(executors).toEqual(['ludy_worker']);

    await expect(appPool.query('SELECT * FROM ludy_mail.inline_images_reclassify_due(NULL, 50)')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(workerPool.query('SELECT * FROM ludy_mail.inline_images_reclassify_due(NULL, 50)')).resolves.toMatchObject({
      rows: [],
    });
  });

  it('refuses human users calling the system-only command mail.attachment.reclassify_inline', async () => {
    const owner = await upsertIdentity(createDb(appPool), {
      issuer: 'test',
      subject: `owner-${randomUUID().slice(0, 8)}`,
      email: `owner-${randomUUID().slice(0, 8)}@mail-reclassify-inv.test`,
      name: 'Owner',
    });
    const { orgId } = await createOrg(api, asUser(owner), 'Mail Reclassify Inv Org');

    await expect(
      api.execute(
        'mail.attachment.reclassify_inline',
        {
          mailboxId: randomUUID(),
          messageId: randomUUID(),
          expectedSanitizedHtmlKey: null,
          attachmentIds: [randomUUID()],
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});
